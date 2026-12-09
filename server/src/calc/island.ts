// Assemble everything one island's screen needs, from stored data only.
import type { DB } from '../db.ts';
import { config, MODELS, WAVE_MODELS, THRESHOLDS } from '../config.ts';
import { distanceKm, bearingDeg, compass16 } from '../geo.ts';
import { nowS, MVT_OFFSET_S } from '../time.ts';
import { loadSeries, type Series } from '../series.ts';
import { blend, rollingSum, windows } from './series.ts';
import { categorize, categoryChanges, rapidIntensification, scale, ktToKmh, AVERAGING_MIN, type Agency } from './severity.ts';
import { hourlyTrack, closestApproach, windowsInsideRadius, motion, distanceSeries, type AdvPoint } from './storm.ts';
import { hazardLevels, levelReason } from './levels.ts';
import { activeAlerts, alertsAt, atollForAlerts, levelRank, type ParsedAlert } from '../sources/mms.ts';
import { trustTiers, type Tier } from './scores.ts';

const H = 3600;
const ATMOS = ['wind', 'gust', 'rain', 'mslp', 'cape'] as const;
const MARINE = ['hs', 'sw_h', 'sw_t', 'sw_dir', 'ws_h', 'ws_t', 'sea_level'] as const;

export interface Island {
  id: string;
  name: string;
  atoll: string;
  lat: number;
  lon: number;
  location_id: string;
}

export function getIsland(db: DB, id: string): Island | undefined {
  return db.prepare('SELECT id, name, atoll, lat, lon, location_id FROM islands WHERE id = ?').get(id) as Island | undefined;
}

/** Hour axis: from 00:00 Maldives time today to 4 days later. */
/** Hourly axis from Maldives midnight on the day of `since` (default: a day back) to 4 days ahead. */
export function axis(now = nowS(), since = now - 24 * H, days = 4): number[] {
  const midnight = (t: number) => Math.floor((t + MVT_OFFSET_S) / 86400) * 86400 - MVT_OFFSET_S;
  const start = midnight(Math.min(since, now));
  const end = midnight(now) + days * 86400;
  return Array.from({ length: (end - start) / H + 1 }, (_, i) => start + i * H);
}

/**
 * Per model: for each hour, the value from that model's most recent run (issued at or before
 * `asOf`) that covers the hour. This is "the latest forecast available at asOf".
 */
function latestPerModel(series: Series[], times: number[], asOf: number): Map<string, Float64Array> {
  const byModel = new Map<string, Series[]>();
  for (const s of series) if (s.runTime <= asOf) (byModel.get(s.model) ?? byModel.set(s.model, []).get(s.model)!).push(s);
  const out = new Map<string, Float64Array>();
  for (const [model, runs] of byModel) {
    runs.sort((a, b) => b.runTime - a.runTime);
    const row = new Float64Array(times.length).fill(NaN);
    times.forEach((t, i) => {
      for (const r of runs) {
        const k = (t - r.start) / r.step;
        if (k >= 0 && k < r.values.length && Number.isInteger(k) && !Number.isNaN(r.values[k])) {
          row[i] = r.values[k];
          break;
        }
      }
    });
    out.set(model, row);
  }
  return out;
}

function arr(a: ArrayLike<number>): (number | null)[] {
  return Array.from(a, (v) => (Number.isNaN(v) ? null : Math.round(v * 100) / 100));
}

export interface StormView {
  id: string;
  name: string | null;
  agency: Agency;
  windAvgMin: number;
  advisory: { number: string; baseTime: number };
  /** First best-track fix or analysis: when it formed, as far as the data goes. */
  formed: number;
  now: { lat: number; lon: number; windKmh: number | null; gustKmh: number | null; category: ReturnType<typeof categorize> | null; distanceKm: number; bearingFromPlace: string };
  motion: { kmh: number; toward: string } | null;
  closest: { t: number; km: number; direction: string; category: ReturnType<typeof categorize> | null; windKmh: number | null } | null;
  inside: Record<'34' | '50' | '64', { start: number; end: number }[]>;
  scale: { code: string; name: string; minKmh: number }[];
  strength: { t: number; kmh: number; kind: 'observed' | 'forecast' }[];
  categoryChanges: { t: number; from: string; to: string; toCode: string; kind: 'observed' | 'forecast' }[];
  rapid: { start: number; end: number; riseKmh: number }[];
  distance: { t: number; km: number }[];
  speed: { t: number; kmh: number }[];
  earlier: { baseTime: number; closestT: number | null; closestKm: number | null; speedKmh: number | null }[];
}

function advisoryPoints(db: DB, advId: number): AdvPoint[] {
  return (db.prepare('SELECT tau, valid_time, lat, lon, vmax_kt, radii FROM advisory_points WHERE advisory_id = ? ORDER BY tau').all(advId) as {
    tau: number;
    valid_time: number;
    lat: number;
    lon: number;
    vmax_kt: number | null;
    radii: string | null;
  }[]).map((r) => ({ tau: r.tau, validTime: r.valid_time, lat: r.lat, lon: r.lon, vmaxKt: r.vmax_kt, radii: r.radii ? (JSON.parse(r.radii) as AdvPoint['radii']) : {} }));
}

export function stormViews(db: DB, place: { lat: number; lon: number }, now = nowS()): StormView[] {
  const storms = db.prepare('SELECT id, name, basin, first_seen FROM storms WHERE last_seen > ? ORDER BY id').all(now - 18 * H) as { id: string; name: string | null; basin: string; first_seen: number }[];
  const out: StormView[] = [];
  for (const s of storms) {
    const advs = db
      .prepare(`SELECT id, agency, number, base_time, wind_avg_min FROM advisories WHERE storm_id = ? ORDER BY base_time DESC`)
      .all(s.id) as { id: number; agency: Agency; number: string; base_time: number; wind_avg_min: number }[];
    if (!advs.length) continue;
    // Prefer the responsible RSMC (IMD for the North Indian Ocean, MFR for the South-West) when present.
    const preferred: Agency = s.basin === 'NIO' ? 'IMD' : 'MFR';
    const agency: Agency = advs.some((a) => a.agency === preferred) ? preferred : 'JTWC';
    const mine = advs.filter((a) => a.agency === agency);
    const latest = mine[0];
    const pts = advisoryPoints(db, latest.id);
    const track = hourlyTrack(pts);
    const t0 = pts[0];
    const gust0 = (db.prepare('SELECT gust_kt FROM advisory_points WHERE advisory_id = ? AND tau = 0').get(latest.id) as { gust_kt: number | null } | undefined)?.gust_kt ?? null;
    const ca = closestApproach(track, place);
    const caPt = ca ? track.find((p) => p.t === ca.t) : undefined;
    // Observed strength: analysis points of all advisories from this agency, plus best track.
    const analyses = mine
      .map((a) => ({ t: a.base_time, pt: advisoryPoints(db, a.id)[0] }))
      .filter((x) => x.pt && x.pt.vmaxKt !== null)
      .sort((a, b) => a.t - b.t);
    const best = (db.prepare(`SELECT run_time t, lat, lon, vmax_kt kt FROM model_tracks WHERE storm_id = ? AND model = 'BEST' AND tau = 0 ORDER BY run_time`).all(s.id) as {
      t: number;
      lat: number;
      lon: number;
      kt: number | null;
    }[]).filter((b) => b.kt !== null);
    // Best track carries JTWC's 1-minute winds: only mix it in when JTWC is the agency shown.
    const obsWinds = new Map<number, number>();
    if (agency === 'JTWC') for (const b of best) obsWinds.set(b.t, b.kt!);
    for (const a of analyses) obsWinds.set(a.t, a.pt.vmaxKt!);
    const obsList = [...obsWinds.entries()].sort((a, b) => a[0] - b[0]).map(([t, kt]) => ({ t, kt }));
    const fcList = pts.filter((p) => p.tau > 0 && p.vmaxKt !== null).map((p) => ({ t: p.validTime, kt: p.vmaxKt! }));
    const strength = [
      ...obsList.map((x) => ({ t: x.t, kmh: ktToKmh(x.kt), kind: 'observed' as const })),
      ...fcList.map((x) => ({ t: x.t, kmh: ktToKmh(x.kt), kind: 'forecast' as const })),
    ];
    const changes = categoryChanges(agency, [...obsList, ...fcList]).map((c) => ({
      t: c.t,
      from: c.from.name,
      to: c.to.name,
      toCode: c.to.code,
      kind: c.t <= latest.base_time ? ('observed' as const) : ('forecast' as const),
    }));
    // Forward speed: between successive observed fixes (best track and analyses), then along the forecast.
    const fixes = new Map<number, { t: number; lat: number; lon: number }>();
    if (agency === 'JTWC') for (const b of best) fixes.set(b.t, b);
    for (const a of analyses) fixes.set(a.t, { t: a.t, lat: a.pt.lat, lon: a.pt.lon });
    const fixList = [...fixes.values()].sort((a, b) => a.t - b.t);
    const fcFixes = pts.filter((p) => p.tau > 0).map((p) => ({ t: p.validTime, lat: p.lat, lon: p.lon }));
    const allFixes = [...fixList, ...fcFixes];
    const speed: { t: number; kmh: number }[] = [];
    for (let i = 1; i < allFixes.length; i++) {
      const m = motion(allFixes[i - 1], allFixes[i]);
      if (m) speed.push({ t: allFixes[i].t, kmh: m.kmh });
    }
    const lastTwo = fixList.slice(-2);
    const mNow = lastTwo.length === 2 ? motion(lastTwo[0], lastTwo[1]) : null;
    const earlier = mine.slice(1, 4).map((a) => {
      const p = advisoryPoints(db, a.id);
      const c = closestApproach(hourlyTrack(p), place);
      const sp = p.length > 1 ? motion({ t: p[0].validTime, ...p[0] }, { t: p[1].validTime, ...p[1] }) : null;
      return { baseTime: a.base_time, closestT: c?.t ?? null, closestKm: c ? Math.round(c.km) : null, speedKmh: sp ? Math.round(sp.kmh * 10) / 10 : null };
    });
    out.push({
      id: s.id,
      name: s.name,
      agency,
      windAvgMin: AVERAGING_MIN[agency],
      advisory: { number: latest.number, baseTime: latest.base_time },
      formed: Math.min(s.first_seen, best[0]?.t ?? Infinity, analyses[0]?.t ?? Infinity),
      now: {
        lat: t0.lat,
        lon: t0.lon,
        windKmh: t0.vmaxKt !== null ? Math.round(ktToKmh(t0.vmaxKt)) : null,
        gustKmh: gust0 !== null ? Math.round(ktToKmh(gust0)) : null,
        category: t0.vmaxKt !== null ? categorize(agency, t0.vmaxKt) : null,
        distanceKm: Math.round(distanceKm(place, t0)),
        bearingFromPlace: compass16(bearingDeg(place, t0)),
      },
      motion: mNow ? { kmh: Math.round(mNow.kmh * 10) / 10, toward: compass16(mNow.bearing) } : null,
      closest: ca
        ? {
            t: ca.t,
            km: Math.round(ca.km),
            direction: compass16(ca.bearingFromPlace),
            category: caPt?.vmaxKt != null ? categorize(agency, caPt.vmaxKt) : null,
            windKmh: caPt?.vmaxKt != null ? Math.round(ktToKmh(caPt.vmaxKt)) : null,
          }
        : null,
      inside: {
        '34': windowsInsideRadius(track, place, '34'),
        '50': windowsInsideRadius(track, place, '50'),
        '64': windowsInsideRadius(track, place, '64'),
      },
      scale: scale(agency).map((c) => ({ code: c.code, name: c.name, minKmh: Math.round(ktToKmh(c.minKt)) })),
      strength,
      categoryChanges: changes,
      // Rises of 30 kt or more within 24 h, in km/h.
      rapid: rapidIntensification([...obsList, ...fcList]).map((r) => ({ start: r.start, end: r.end, riseKmh: Math.round(ktToKmh(r.riseKt)) })),
      distance: distanceSeries(track, place).filter((_, i) => i % 3 === 0).map((d) => ({ t: d.t, km: Math.round(d.km) })),
      speed: speed.map((x) => ({ t: x.t, kmh: Math.round(x.kmh * 10) / 10 })),
      earlier,
    });
  }
  return out;
}

/** Local high tides: local maxima of the tide/sea-level series. */
function highTideHours(sea: ArrayLike<number>): boolean[] {
  const out = new Array<boolean>(sea.length).fill(false);
  for (let i = 1; i < sea.length - 1; i++) {
    if (!Number.isNaN(sea[i]) && sea[i] >= sea[i - 1] && sea[i] > sea[i + 1]) out[i] = true;
  }
  return out;
}

export interface IssueBlend {
  asOf: number;
  wind: (number | null)[];
  rain: (number | null)[];
  sea: (number | null)[];
  peakWind: { v: number; t: number } | null;
  worstStart: number | null;
  worstEnd: number | null;
  maxLevel: number;
  rain24Peak: number | null;
}

/** Forecast for one location, as of a given time (the blend of each model's latest run). */
function forecastAsOf(db: DB, locationId: string, times: number[], asOf: number, tiers: Map<string, Tier>, cache: Map<string, Series[]>) {
  const get = (v: string) => {
    const k = v;
    if (!cache.has(k)) cache.set(k, loadSeries(db, locationId, v, { sinceRun: times[0] - 10 * 86400 }));
    return cache.get(k)!;
  };
  const per: Record<string, Map<string, Float64Array>> = {};
  for (const v of [...ATMOS, ...MARINE]) per[v] = latestPerModel(get(v), times, asOf);
  const included = (m: string) => (tiers.get(m)?.tier ?? 'unproven') !== 'demoted';
  const rowsFor = (v: string) => [...per[v].entries()].filter(([m]) => included(m)).map(([, r]) => r);
  return { per, blendOf: (v: string) => blend(rowsFor(v)) };
}

/** `since`: where the time axis starts (default a day back; the analysis asks for the storm's start). */
/** Axis to the end of the model data, starting with span 'today' at Maldives midnight today, with 'storm'
 * when the storm coming closest formed (at most a week back); by default a day back, 4 days ahead. */
export function islandView(db: DB, islandId: string, now = nowS(), span?: 'storm' | 'today') {
  const isl = getIsland(db, islandId);
  if (!isl) return null;
  const storms = stormViews(db, isl, now);
  const mainStorm = [...storms].sort((a, b) => (a.closest?.km ?? 1e9) - (b.closest?.km ?? 1e9))[0];
  const days = Math.ceil(config.forecastHours / 24);
  const times =
    span === 'today' ? axis(now, now, days) : span === 'storm' && mainStorm ? axis(now, Math.max(mainStorm.formed, now - 7 * 86400), days) : axis(now);
  const tiers = trustTiers(db);
  const cache = new Map<string, Series[]>();
  const latestRun = (db.prepare(`SELECT MAX(run_time) m FROM runs WHERE source = 'open-meteo' AND complete = 1`).get() as { m: number | null }).m ?? now;
  const fc = forecastAsOf(db, isl.location_id, times, now, tiers, cache);
  const wind = fc.blendOf('wind');
  const gust = fc.blendOf('gust');
  const rain = fc.blendOf('rain');
  const mslp = fc.blendOf('mslp');
  const hs = fc.blendOf('hs');
  const swH = fc.blendOf('sw_h');
  const swT = fc.blendOf('sw_t');
  const swDir = fc.blendOf('sw_dir');
  const wsH = fc.blendOf('ws_h');
  const wsT = fc.blendOf('ws_t');
  const sea = fc.blendOf('sea_level');

  const insideAt = (lvl: '34' | '50') => times.map((t) => storms.some((s) => s.inside[lvl].some((w) => t >= w.start && t <= w.end)));
  const inside34 = insideAt('34');
  const inside50 = insideAt('50');
  // Swell-flood screening: long-period swell (≥ 12 s, ≥ 1.5 m) within 2 h of a local high tide.
  const ht = highTideHours(sea.median);
  const swellFlood = times.map((_, i) => {
    const nearHigh = ht.slice(Math.max(0, i - 2), i + 3).some(Boolean);
    return nearHigh && swT.median[i] >= 12 && swH.median[i] >= 1.5 ? 1 : 0;
  });
  const hz = hazardLevels({ wind: wind.median, gust: gust.median, rain: rain.median, swellFlood, inside34, inside50 });
  const levels = hz.levels;
  const future = times.map((t) => t >= now - H);
  const maxLevel = Math.max(0, ...levels.filter((_, i) => future[i]));
  const worst = maxLevel > 0 ? windows(times, levels.map((l, i) => (future[i] ? l : 0)), (l) => l >= maxLevel)[0] ?? null : null;
  // The same rules on the 1-in-10 high values give the earliest and latest plausible hours.
  const levelsHigh = hazardLevels({ wind: wind.p90, gust: gust.p90, rain: rain.p90, swellFlood, inside34, inside50 }).levels;
  const range = worst
    ? (windows(times, levelsHigh.map((l, i) => (future[i] ? l : 0)), (l) => l >= maxLevel).find((w) => w.start <= worst.end && w.end >= worst.start) ?? null)
    : null;

  const rain24 = rollingSum(rain.median, 24);
  const boats = times.map((_, i) => (wind.median[i] >= THRESHOLDS.boatsWind || hs.median[i] >= THRESHOLDS.boatsWave ? 1 : 0));

  // Earlier forecasts: as of 6, 12 and 18 hours before the latest model cycle.
  const issues: IssueBlend[] = [];
  let prevLevels: number[] = [];
  for (const back of [0, 6, 12, 18]) {
    const asOf = back === 0 ? now : latestRun - back * H + 1;
    const f = back === 0 ? fc : forecastAsOf(db, isl.location_id, times, asOf, tiers, cache);
    const w = f.blendOf('wind').median;
    const r = f.blendOf('rain').median;
    const s = f.blendOf('sea_level').median;
    let pk: { v: number; t: number } | null = null;
    w.forEach((v, i) => {
      if (future[i] && !Number.isNaN(v) && (!pk || v > pk.v)) pk = { v, t: times[i] };
    });
    const lv = hazardLevels({ wind: w, gust: f.blendOf('gust').median, rain: r, swellFlood, inside34, inside50 }).levels;
    const ws = windows(times, lv.map((l, i) => (future[i] ? l : 0)), (l) => l >= Math.max(1, maxLevel))[0];
    if (back === 6) prevLevels = lv;
    const r24 = rollingSum(r, 24).filter((_, i) => future[i]).filter((x) => !Number.isNaN(x));
    issues.push({
      asOf: back === 0 ? latestRun : latestRun - back * H,
      wind: arr(w),
      rain: arr(r),
      sea: arr(s),
      peakWind: pk,
      worstStart: ws?.start ?? null,
      worstEnd: ws?.end ?? null,
      maxLevel: Math.max(0, ...lv.filter((_, i) => future[i])),
      rain24Peak: r24.length ? Math.round(Math.max(...r24)) : null,
    });
  }

  // Observations: nearest airport within 60 km, nearest tide gauge within 60 km.
  const stations = db.prepare(`SELECT source, station, name, lat, lon FROM stations`).all() as { source: string; station: string; name: string | null; lat: number; lon: number }[];
  const nearest = (src: string) =>
    stations
      .filter((s) => s.source === src)
      .map((s) => ({ ...s, km: distanceKm(isl, s) }))
      .filter((s) => s.km <= 60)
      .sort((a, b) => a.km - b.km)[0];
  const airport = nearest('metar');
  const gauge = nearest('ioc');
  const obs = (src: string, st: string, v: string) =>
    db.prepare(`SELECT obs_time t, value v FROM observations WHERE source = ? AND station = ? AND variable = ? AND obs_time >= ? ORDER BY obs_time`).all(src, st, v, times[0] - 6 * H) as { t: number; v: number }[];
  const measured = airport
    ? { station: airport.station, name: airport.name, km: Math.round(airport.km), wind: obs('metar', airport.station, 'wind'), gust: obs('metar', airport.station, 'gust'), mslp: obs('metar', airport.station, 'mslp') }
    : null;
  let pressureTrend: { now: number; change3h: number; at: number } | null = null;
  if (measured && measured.mslp.length) {
    const last = measured.mslp[measured.mslp.length - 1];
    const prev = [...measured.mslp].reverse().find((p) => p.t <= last.t - 3 * H + 600);
    if (prev) pressureTrend = { now: last.v, change3h: Math.round((last.v - prev.v) * 10) / 10, at: last.t };
  }
  let gaugeSeries: { station: string; km: number; points: { t: number; v: number }[]; note: string } | null = null;
  if (gauge) {
    const rows = db
      .prepare(`SELECT obs_time t, AVG(value) v FROM observations WHERE source = 'ioc' AND station = ? AND variable LIKE 'sea_level_%' AND obs_time >= ? GROUP BY obs_time / 600 ORDER BY t`)
      .all(gauge.station, times[0] - 6 * H) as { t: number; v: number }[];
    const mean = db.prepare(`SELECT AVG(value) m FROM observations WHERE source = 'ioc' AND station = ? AND variable LIKE 'sea_level_%'`).get(gauge.station) as { m: number };
    gaugeSeries = {
      station: gauge.station,
      km: Math.round(gauge.km),
      points: rows.map((r) => ({ t: r.t, v: Math.round((r.v - mean.m) * 1000) / 1000 })),
      note: "Measured sea level relative to the gauge's own mean over the stored record, not MSL.",
    };
  }

  // Official alerts for this island's atoll.
  const alerts = activeAlerts(db, now).filter((a) => a.atolls.length === 0 || a.atolls.includes(atollForAlerts(isl.atoll)));
  const topAlert = alerts.reduce<ParsedAlert | null>((m, a) => (!m || levelRank(a.level) > levelRank(m.level) ? a : m), null);
  // MMS level for the atoll when the earlier forecast came out, for "was yellow".
  const prevAlert = issues[1]
    ? alertsAt(db, issues[1].asOf)
        .filter((a) => a.atolls.length === 0 || a.atolls.includes(atollForAlerts(isl.atoll)))
        .reduce<ParsedAlert['level'] | null>((m, a) => (!m || levelRank(a.level) > levelRank(m) ? a.level : m), null)
    : null;

  const fcModels = [...fc.per.wind.keys()].map((m) => ({
    model: m,
    label: MODELS.find((x) => x.id === m)?.label ?? m,
    tier: tiers.get(m) ?? { tier: 'unproven' as const, reason: 'not scored yet' },
    wind: arr(fc.per.wind.get(m)!),
    rain: arr(fc.per.rain.get(m) ?? []),
  }));

  return {
    island: isl,
    generatedAt: now,
    times,
    latestRun,
    alerts,
    topAlert,
    prevAlert,
    storms,
    impact: {
      levels,
      prevLevels,
      maxLevel,
      worst,
      range: range ? { start: range.start, end: range.end } : null,
      // What set the level, at its first hour.
      reason: worst ? levelReason(hz, { wind: wind.median, gust: gust.median, rain: rain.median }, times.indexOf(worst.start), worst.start) : null,
    },
    blend: {
      wind: {
        median: arr(wind.median),
        p10: arr(wind.p10),
        p90: arr(wind.p90),
        n: wind.n,
        chance63: arr(wind.above(THRESHOLDS.gale)),
        chanceBoats: arr(wind.above(THRESHOLDS.boatsWind)),
      },
      gust: { median: arr(gust.median), p90: arr(gust.p90) },
      rain: { median: arr(rain.median), p90: arr(rain.p90), chance10: arr(rain.above(THRESHOLDS.heavyRain)), rolling24: arr(rain24), rolling48: arr(rollingSum(rain.median, 48)), rolling72: arr(rollingSum(rain.median, 72)) },
      mslp: arr(mslp.median),
      waves: { hs: arr(hs.median), chanceBoats: arr(hs.above(THRESHOLDS.boatsWave)), swellH: arr(swH.median), swellT: arr(swT.median), swellDir: arr(swDir.median), windSeaH: arr(wsH.median), windSeaT: arr(wsT.median) },
      sea: { level: arr(sea.median), setup: arr(Array.from(hs.median, (v) => v * 0.15)), highTide: ht },
      boats,
      swellFlood,
    },
    models: fcModels,
    waveModels: WAVE_MODELS.filter((m) => m.id !== 'meteofrance_currents').map((m) => m.label),
    issues,
    measured,
    pressureTrend,
    gauge: gaugeSeries,
  };
}
