// Assemble everything one island's screen needs, from stored data only.
import type { DB } from '../db.ts';
import { config, MODELS, WAVE_MODELS, THRESHOLDS } from '../config.ts';
import { distanceKm, bearingDeg, compass16 } from '../geo.ts';
import { nowS, MVT_OFFSET_S } from '../time.ts';
import { loadSeries, type Series } from '../series.ts';
import { blend, rollingSum, windows } from './series.ts';
import { categorize, categoryChanges, rapidIntensification, scale, ktToKmh, AVERAGING_MIN, type Agency } from './severity.ts';
import { hourlyTrack, closestApproach, windowsInsideRadius, motion, distanceSeries, type AdvPoint } from './storm.ts';
import { hazardLevels, levelReason, rainLevels, rainAtHighTide, rainOutlook, pastRain } from './levels.ts';
import { cellKey, resortPlaces } from '../islands.ts';
import { imdStageNow, imdStatedStages } from '../sources/imd.ts';
import { activeAlerts, alertsAt, atollForAlerts, levelRank, type ParsedAlert } from '../sources/mms.ts';
import { rainTiers, trustTiers, type Tier } from './scores.ts';

const H = 3600;
const ATMOS = ['wind', 'gust', 'rain', 'mslp', 'cape'] as const;
const MARINE = ['hs', 'sw_h', 'sw_t', 'sw_dir', 'ws_h', 'ws_t', 'sea_level'] as const;

/** An inhabited island, or a resort or airport, which is viewed the same way. */
export interface Island {
  id: string;
  name: string;
  atoll: string;
  lat: number;
  lon: number;
  location_id: string;
  kind: 'island' | 'resort' | 'airport';
  /** Resorts and airports only: how far away their forecast is read. */
  forecastKm: number | null;
  iata: string | null;
  icao: string | null;
}

export function getIsland(db: DB, id: string): Island | undefined {
  const isl = db.prepare('SELECT id, name, atoll, lat, lon, location_id FROM islands WHERE id = ?').get(id) as Omit<Island, 'kind' | 'forecastKm' | 'iata' | 'icao'> | undefined;
  if (isl) return { ...isl, kind: 'island', forecastKm: null, iata: null, icao: null };
  const p = resortPlaces(db).find((r) => r.id === id);
  return p && { id: p.id, name: p.name, atoll: p.atoll, lat: p.lat, lon: p.lon, location_id: p.location_id, kind: p.kind, forecastKm: p.forecastKm, iata: p.iata, icao: p.icao };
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
  /** Whose names and strengths: the official centre (IMD for the Maldives) whenever it has a forecast. */
  agency: Agency;
  windAvgMin: number;
  advisory: { number: string; baseTime: number };
  /** Whose position, distance, closest approach and motion: the newest warning, which can be JTWC's. */
  track: { agency: Agency; baseTime: number };
  /** First best-track fix or analysis: when it formed, as far as the data goes. */
  formed: number;
  now: { lat: number; lon: number; windKmh: number | null; gustKmh: number | null; category: ReturnType<typeof categorize> | null; distanceKm: number; bearingFromPlace: string };
  motion: { kmh: number; toward: string } | null;
  closest: { t: number; km: number; direction: string; category: ReturnType<typeof categorize> | null; windKmh: number | null } | null;
  inside: Record<'34' | '50' | '64', { start: number; end: number }[]>;
  scale: { code: string; name: string; minKmh: number }[];
  strength: { t: number; kmh: number; kind: 'observed' | 'forecast' }[];
  /** CIMSS satellite estimates (1-minute wind), unofficial: drawn as context, never used for the category. */
  satellite: { t: number; kmh: number }[];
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
    // IMD's bulletin and its track page can both give an advisory for the same time: the bulletin
    // (it has an issue time) comes first and the copy is dropped, as in the API.
    const seen = new Set<string>();
    const advs = (
      db
        .prepare(`SELECT id, agency, number, base_time, wind_avg_min FROM advisories WHERE storm_id = ? ORDER BY base_time DESC, issued_at IS NULL, id DESC`)
        .all(s.id) as { id: number; agency: Agency; number: string; base_time: number; wind_avg_min: number }[]
    ).filter((a) => {
      const k = `${a.agency} ${a.base_time}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (!advs.length) continue;
    // Prefer the responsible RSMC (IMD for the North Indian Ocean, MFR for the South-West) when present.
    // The newest track leads: an RSMC advisory older than JTWC's newest gives way (same rule as the API).
    const preferred: Agency = s.basin === 'NIO' ? 'IMD' : 'MFR';
    const jtwc = advs.find((a) => a.agency === 'JTWC');
    const pref = advs.find((a) => a.agency === preferred);
    const agency: Agency = pref && (!jtwc || pref.base_time >= jtwc.base_time) ? preferred : 'JTWC';
    const mine = advs.filter((a) => a.agency === agency);
    const latest = mine[0];
    const pts = advisoryPoints(db, latest.id);
    const track = hourlyTrack(pts);
    // IMD publishes no wind radii, so who is inside the gale area comes from JTWC's latest radii.
    const radiiTrack = agency !== 'JTWC' && jtwc ? hourlyTrack(advisoryPoints(db, jtwc.id)) : track;
    const t0 = pts[0];
    const ca = closestApproach(track, place);
    // Names and strengths are the official centre's whenever it has a forecast, so they don't flip with
    // whichever warning came out last; positions and timing above follow the newest one.
    const namer: Agency = pref ? preferred : agency;
    const named = namer === agency ? mine : advs.filter((a) => a.agency === namer);
    const namedLatest = named[0];
    const namedPts = namer === agency ? pts : advisoryPoints(db, namedLatest.id);
    const namedTrack = namer === agency ? track : hourlyTrack(namedPts);
    const caPt = ca ? namedTrack.find((p) => p.t === ca.t) : undefined;
    // Observed strength (and, from the leading agency, observed positions): analysis points of its
    // advisories, plus its own observed track, so winds match its averaging: JTWC's best track, IMD's page.
    const analysesOf = (list: typeof advs) =>
      list
        .map((a) => ({ t: a.base_time, pt: advisoryPoints(db, a.id)[0] }))
        .filter((x) => x.pt && x.pt.vmaxKt !== null)
        .sort((a, b) => a.t - b.t);
    const observedOf = (ag: Agency) =>
      (db.prepare(`SELECT run_time t, lat, lon, vmax_kt kt FROM model_tracks WHERE storm_id = ? AND model = ? AND tau = 0 ORDER BY run_time`).all(s.id, ag === 'JTWC' ? 'BEST' : ag === 'IMD' ? 'IMD_OBS' : '') as {
        t: number;
        lat: number;
        lon: number;
        kt: number | null;
      }[]).filter((b) => b.kt !== null);
    const analyses = analysesOf(mine);
    const best = observedOf(agency);
    const namedAnalyses = namer === agency ? analyses : analysesOf(named);
    const namedBest = namer === agency ? best : observedOf(namer);
    const obsWinds = new Map<number, number>();
    for (const b of namedBest) obsWinds.set(b.t, b.kt!);
    for (const a of namedAnalyses) obsWinds.set(a.t, a.pt.vmaxKt!);
    // IMD's stages as its bulletins state them, where they cover the time; otherwise from the wind.
    const stated = namer === 'IMD' ? imdStatedStages(db, s.id) : new Map<number, string>();
    const obsList = [...obsWinds.entries()].sort((a, b) => a[0] - b[0]).map(([t, kt]) => ({ t, kt, code: stated.get(t) }));
    // Strength now: the naming agency's latest analysis point (its own averaging), gust likewise.
    const n0 = namedPts[0];
    const gust0 = (db.prepare('SELECT gust_kt FROM advisory_points WHERE advisory_id = ? AND tau = 0').get(namedLatest.id) as { gust_kt: number | null } | undefined)?.gust_kt ?? null;
    const fcList = namedPts.filter((p) => p.tau > 0 && p.vmaxKt !== null).map((p) => ({ t: p.validTime, kt: p.vmaxKt!, code: stated.get(p.validTime) }));
    // The stage in force at a time: the last stated or worked-out one at or before it, on the naming scale.
    const stageAt = (t: number) => {
      const p = [...obsList, ...fcList].filter((x) => x.t <= t).pop();
      return p ? ((p.code ? scale(namer).find((c) => c.code === p.code) : undefined) ?? categorize(namer, p.kt)) : null;
    };
    const satellite = (
      db.prepare(`SELECT run_time t, vmax_kt kt FROM model_tracks WHERE storm_id = ? AND model = 'ADT' AND run_time > ? AND vmax_kt IS NOT NULL ORDER BY run_time`).all(s.id, now - 3 * 86400) as {
        t: number;
        kt: number;
      }[]
    ).map((a) => ({ t: a.t, kmh: Math.round(ktToKmh(a.kt)) }));
    const strength = [
      ...obsList.map((x) => ({ t: x.t, kmh: ktToKmh(x.kt), kind: 'observed' as const })),
      ...fcList.map((x) => ({ t: x.t, kmh: ktToKmh(x.kt), kind: 'forecast' as const })),
    ];
    const changes = categoryChanges(namer, [...obsList, ...fcList]).map((c) => ({
      t: c.t,
      from: c.from.name,
      to: c.to.name,
      toCode: c.to.code,
      kind: c.t <= namedLatest.base_time ? ('observed' as const) : ('forecast' as const),
    }));
    // Forward speed: between successive observed fixes (best track and analyses), then along the forecast.
    const fixes = new Map<number, { t: number; lat: number; lon: number }>();
    for (const b of best) fixes.set(b.t, b);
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
      agency: namer,
      windAvgMin: AVERAGING_MIN[namer],
      advisory: { number: namedLatest.number, baseTime: namedLatest.base_time },
      track: { agency, baseTime: latest.base_time },
      formed: Math.min(s.first_seen, best[0]?.t ?? Infinity, analyses[0]?.t ?? Infinity),
      now: {
        lat: t0.lat,
        lon: t0.lon,
        windKmh: n0?.vmaxKt != null ? Math.round(ktToKmh(n0.vmaxKt)) : null,
        gustKmh: gust0 !== null ? Math.round(ktToKmh(gust0)) : null,
        // IMD's bulletin headline can name a newer stage than its track's last point.
        category: (namer === 'IMD' ? scale(namer).find((c) => c.code === imdStageNow(db, s.id)?.category) : undefined) ?? (n0?.vmaxKt != null ? categorize(namer, n0.vmaxKt) : null),
        distanceKm: Math.round(distanceKm(place, t0)),
        bearingFromPlace: compass16(bearingDeg(place, t0)),
      },
      motion: mNow ? { kmh: Math.round(mNow.kmh * 10) / 10, toward: compass16(mNow.bearing) } : null,
      closest: ca
        ? {
            t: ca.t,
            km: Math.round(ca.km),
            direction: compass16(ca.bearingFromPlace),
            category: stageAt(ca.t) ?? (caPt?.vmaxKt != null ? categorize(namer, caPt.vmaxKt) : null),
            windKmh: caPt?.vmaxKt != null ? Math.round(ktToKmh(caPt.vmaxKt)) : null,
          }
        : null,
      inside: {
        '34': windowsInsideRadius(radiiTrack, place, '34'),
        '50': windowsInsideRadius(radiiTrack, place, '50'),
        '64': windowsInsideRadius(radiiTrack, place, '64'),
      },
      scale: scale(namer).map((c) => ({ code: c.code, name: c.name, minKmh: Math.round(ktToKmh(c.minKt)) })),
      strength,
      satellite,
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
  /** Wettest nearby 6-h total that 2 models reach, as in `rain.wet6h`, for comparing forecasts. */
  rain6: (number | null)[];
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
  return { per, included, blendOf: (v: string) => blend(rowsFor(v)) };
}

// A station this close is on the airfield itself.
const AIRFIELD_KM = 3;
type NearStation = { station: string; name: string | null; km: number };

/** An airport's own latest report: its METAR, and the MMS station on the airfield (which reports rain only). */
function airportReport(db: DB, metar: NearStation | undefined, mms: NearStation | undefined) {
  const m = metar && metar.km <= AIRFIELD_KM ? metar : undefined;
  const g = mms && mms.km <= AIRFIELD_KM ? mms : undefined;
  const rows = m
    ? (db
        .prepare(`SELECT variable, value, obs_time t FROM observations WHERE source = 'metar' AND station = ? AND obs_time = (SELECT MAX(obs_time) FROM observations WHERE source = 'metar' AND station = ?)`)
        .all(m.station, m.station) as { variable: string; value: number; t: number }[])
    : [];
  const v = (k: string) => rows.find((r) => r.variable === k)?.value ?? null;
  const t = rows[0]?.t;
  const rain = g ? (db.prepare(`SELECT obs_time t, value v FROM observations WHERE source = 'mms' AND station = ? AND variable = 'rain_1h' ORDER BY obs_time DESC LIMIT 1`).get(g.station) as { t: number; v: number } | undefined) : undefined;
  return {
    metar:
      m && t !== undefined
        ? {
            station: m.station,
            name: m.name,
            t,
            wind: v('wind'),
            gust: v('gust'),
            wdir: v('wdir'),
            mslp: v('mslp'),
            temp: v('temp'),
            raw: (db.prepare(`SELECT raw FROM raw_reports WHERE source = 'metar' AND station = ? AND obs_time = ?`).get(m.station, t) as { raw: string } | undefined)?.raw ?? null,
          }
        : null,
    mmsRain: g && rain ? { station: g.station, name: g.name, t: rain.t, mm: rain.v } : null,
  };
}

/** Axis to the end of the model data, starting with span 'today' at Maldives midnight the day before (a
 * full day of what happened), with 'storm' when the storm coming closest formed (at most a week back);
 * by default a day back, 4 days ahead. */
export function islandView(db: DB, island: string | Island, now = nowS(), span?: 'storm' | 'today') {
  const isl = typeof island === 'string' ? getIsland(db, island) : island;
  if (!isl) return null;
  const storms = stormViews(db, isl, now);
  const mainStorm = [...storms].sort((a, b) => (a.closest?.km ?? 1e9) - (b.closest?.km ?? 1e9))[0];
  const days = Math.ceil(config.forecastHours / 24);
  const times =
    span === 'today' ? axis(now, now - 24 * H, days) : span === 'storm' && mainStorm ? axis(now, Math.max(mainStorm.formed, now - 7 * 86400), days) : axis(now);
  const tiers = trustTiers(db);
  const rainTier = rainTiers(db);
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

  // Rain is judged per model (see levels.ts), at the island's own location and the neighbouring grid
  // cells that are already fetched because islands sit in them; cells with no island are not fetched.
  // A model's rain record decides whether it counts. Until it has one, its wind record does: in a
  // replay of 9–10 Dec 2026 against MMS gauges that caught the heavy rain that counting every model missed.
  const countsForRain = (f: ReturnType<typeof forecastAsOf>, m: string) => {
    const t = rainTier.get(m)?.tier ?? 'unproven';
    return t === 'unproven' ? f.included(m) : t !== 'demoted';
  };
  const nearCells = [-1, 0, 1].flatMap((a) => [-1, 0, 1].map((b) => cellKey(isl.lat + a * config.cellDeg, isl.lon + b * config.cellDeg))).filter((id) => id !== isl.location_id);
  const nearIds = (db.prepare(`SELECT id FROM locations WHERE id IN (${nearCells.map(() => '?').join(',')})`).all(...nearCells) as { id: string }[]).map((r) => r.id);
  const nearRain = nearIds.map((id) => loadSeries(db, id, 'rain', { sinceRun: times[0] - 10 * 86400 }));
  const rainFor = (f: ReturnType<typeof forecastAsOf>, asOf: number, agree?: number) => {
    const near = nearRain.map((sr) => latestPerModel(sr, times, asOf));
    const models = [...f.per.rain.entries()].filter(([m]) => countsForRain(f, m)).map(([m, own]) => [own, ...near.map((n) => n.get(m)).filter((r): r is Float64Array => !!r)]);
    return rainLevels(models, agree);
  };
  const rainNow = rainFor(fc, now);

  const insideAt = (lvl: '34' | '50') => times.map((t) => storms.some((s) => s.inside[lvl].some((w) => t >= w.start && t <= w.end)));
  const inside34 = insideAt('34');
  const inside50 = insideAt('50');
  // Swell-flood screening: long-period swell (≥ 12 s, ≥ 1.5 m) within 2 h of a local high tide.
  const ht = highTideHours(sea.median);
  const nearHigh = times.map((_, i) => ht.slice(Math.max(0, i - 2), i + 3).some(Boolean));
  const swellFlood = times.map((_, i) => (nearHigh[i] && swT.median[i] >= 12 && swH.median[i] >= 1.5 ? 1 : 0));
  const rainTide = rainAtHighTide(rain.median, nearHigh);
  const hz = hazardLevels({ wind: wind.median, gust: gust.median, rainLevel: rainNow.level, swellFlood, inside34, inside50 });
  const levels = hz.levels;
  const future = times.map((t) => t >= now - H);
  const maxLevel = Math.max(0, ...levels.filter((_, i) => future[i]));
  const worst = maxLevel > 0 ? windows(times, levels.map((l, i) => (future[i] ? l : 0)), (l) => l >= maxLevel)[0] ?? null : null;
  // The same rules on the 1-in-10 high values (and one model alone for rain) give the earliest and latest plausible hours.
  const levelsHigh = hazardLevels({ wind: wind.p90, gust: gust.p90, rainLevel: rainFor(fc, now, 1).level, swellFlood, inside34, inside50 }).levels;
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
    const rl = back === 0 ? rainNow : rainFor(f, asOf);
    let pk: { v: number; t: number } | null = null;
    w.forEach((v, i) => {
      if (future[i] && !Number.isNaN(v) && (!pk || v > pk.v)) pk = { v, t: times[i] };
    });
    const lv = hazardLevels({ wind: w, gust: f.blendOf('gust').median, rainLevel: rl.level, swellFlood, inside34, inside50 }).levels;
    const ws = windows(times, lv.map((l, i) => (future[i] ? l : 0)), (l) => l >= Math.max(1, maxLevel))[0];
    if (back === 6) prevLevels = lv;
    const r24 = rollingSum(r, 24).filter((_, i) => future[i]).filter((x) => !Number.isNaN(x));
    issues.push({
      asOf: back === 0 ? latestRun : latestRun - back * H,
      wind: arr(w),
      rain: arr(r),
      rain6: arr(rl.wet6h),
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
  const nearest = (src: string, maxKm = 60) =>
    stations
      .filter((s) => s.source === src)
      .map((s) => ({ ...s, km: distanceKm(isl, s) }))
      .filter((s) => s.km <= maxKm)
      .sort((a, b) => a.km - b.km)[0];
  const airport = nearest('metar');
  const gauge = nearest('ioc');
  const obs = (src: string, st: string, v: string) =>
    db.prepare(`SELECT obs_time t, value v FROM observations WHERE source = ? AND station = ? AND variable = ? AND obs_time >= ? ORDER BY obs_time`).all(src, st, v, times[0] - 6 * H) as { t: number; v: number }[];
  const measured = airport
    ? { station: airport.station, name: airport.name, km: Math.round(airport.km), wind: obs('metar', airport.station, 'wind'), gust: obs('metar', airport.station, 'gust'), mslp: obs('metar', airport.station, 'mslp') }
    : null;
  // Rain already fallen: the nearest MMS rain gauge's hours where it has them, the blend otherwise. Island
  // showers are local (9 mm at Hulhulé, 0.6 mm at Dhiffushi 35 km away, the same evening), so only a
  // gauge within 15 km stands for the island.
  const rainGauge = nearest('mms', 15);
  const here = isl.kind === 'airport' ? airportReport(db, airport, rainGauge) : null;
  const nowH = Math.floor(now / H) * H;
  const measuredRain = new Map<number, number>(
    rainGauge
      ? (db.prepare(`SELECT obs_time t, value v FROM observations WHERE source = 'mms' AND station = ? AND variable = 'rain_1h' AND obs_time > ? AND obs_time <= ?`).all(rainGauge.station, nowH - 72 * H, nowH) as { t: number; v: number }[]).map(
          (o) => [o.t, o.v],
        )
      : [],
  );
  const pastAxis = Array.from({ length: 72 }, (_, k) => nowH - (71 - k) * H);
  const pastPer = latestPerModel(cache.get('rain') ?? [], pastAxis, now);
  const pastBlend = blend([...pastPer.entries()].filter(([m]) => fc.included(m)).map(([, r]) => r)).median;
  const past = pastRain(nowH, measuredRain, (t) => pastBlend[(t - pastAxis[0]) / H] ?? NaN);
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
      reason: worst ? levelReason(hz, { wind: wind.median, gust: gust.median }, rainNow, times.indexOf(worst.start), worst.start) : null,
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
    rain: {
      level: rainNow.level,
      reach: rainNow.reach,
      of: rainNow.of,
      wet1h: arr(rainNow.wet1h),
      wet6h: arr(rainNow.wet6h),
      chance: rainNow.chance.map((c) => ({ hours: c.hours, mm: c.mm, level: c.level, p: arr(c.p) })),
      chanceAny: arr(rainNow.chanceAny),
      cells: 1 + nearIds.length,
      highTide: rainTide,
      outlook: rainOutlook(rainNow, rainTide, rain.median, future.indexOf(true)),
      past: { ...past, gauge: rainGauge ? { name: rainGauge.name ?? rainGauge.station, km: Math.round(rainGauge.km) } : null },
    },
    models: fcModels,
    waveModels: WAVE_MODELS.filter((m) => m.id !== 'meteofrance_currents').map((m) => m.label),
    issues,
    measured,
    here,
    pressureTrend,
    gauge: gaugeSeries,
  };
}
