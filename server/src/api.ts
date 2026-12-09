// Web server. Owner screens need a session; a friend link opens only its own island.
// Everything is read-only except sign-in and sign-out.
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { z, ZodError } from 'zod';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { DB } from './db.ts';
import { dataVersion } from './db.ts';
import { config } from './config.ts';
import { nowS } from './time.ts';
import { islandView } from './calc/island.ts';
import { storedOverview } from './calc/overview.ts';
import { modelScores } from './calc/scores.ts';
import { categorize, scale, ktToKmh, type Agency } from './calc/severity.ts';
import { distanceKm } from './geo.ts';
import { motion } from './calc/storm.ts';
import { activeAlerts, likelihoods, mmsIslandView } from './sources/mms.ts';
import { statedMotion, type Reasoning } from './sources/jtwc.ts';
import { imdStageNow, imdStages, imdStatedStages, type Bulletin } from './sources/imd.ts';
import { createSession, endSession, friendIsland, passphraseOk, sessionValid, SqliteRateStore, FRIEND_TOKEN, SESSION_DAYS } from './auth.ts';

const WEB = fileURLToPath(new URL('../../web/', import.meta.url));
const COOKIE = config.secureCookies ? '__Host-sid' : 'sid';
const MAX_STREAMS = 100;

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const IslandParams = z.object({ id: z.string().regex(/^[a-z0-9-]{1,64}$/) }).strict();
const FriendParams = z.object({ token: z.string().regex(FRIEND_TOKEN) }).strict();
const LoginBody = z.object({ passphrase: z.string().min(1).max(200) }).strict();
const NoQuery = z.object({}).strict();
const IslandQuery = z.object({ span: z.enum(['storm', 'today']).optional() }).strict();
// Ensemble members (GEFS, ECMWF, MOGREPS, Canadian): their spread gives the cone.
const ENSEMBLE_MEMBER = /^(AP|EE|EN|UE|CP)\d\d$/;
const CONE_MIN_MEMBERS = 5;

function cookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** Newest successful fetch per source group, for "Updated … ago" and the stale banner. */
function sourceAges(db: DB) {
  const rows = db.prepare('SELECT source, last_ok_at FROM source_status').all() as { source: string; last_ok_at: number | null }[];
  const newest = (pred: (s: string) => boolean) => rows.filter((r) => pred(r.source)).reduce<number | null>((m, r) => (r.last_ok_at && (!m || r.last_ok_at > m) ? r.last_ok_at : m), null);
  return {
    mms: newest((s) => s === 'mms'),
    storms: newest((s) => s === 'jtwc' || s === 'imd'),
    models: newest((s) => s.startsWith('model:')),
    waves: newest((s) => s.startsWith('wave:')),
    measured: newest((s) => s === 'metar'),
    seaLevel: newest((s) => s.startsWith('ioc:')),
  };
}

type AdvisoryRow = { id: number; agency: Agency; number: string; base_time: number };
type Peaks = NonNullable<Reasoning['modelPeaks']>;

/** Tracks for the map: the leading agency's latest advisory with categories, three earlier ones, the
 * observed track and its stages, the ensemble cone, and JTWC's warning alongside when IMD leads. */
export function stormsForMap(db: DB, now = nowS()) {
  const storms = db.prepare('SELECT id, name, basin FROM storms WHERE last_seen > ? ORDER BY id').all(now - 18 * 3600) as { id: string; name: string | null; basin: string }[];
  const cycloneAlerts = activeAlerts(db, now)
    .filter((a) => /cyclone/i.test(a.event))
    .sort((a, b) => b.sent - a.sent);
  return storms.map((s) => {
    // MMS's latest cyclone alert naming this storm, in IMD's probability terms ("very likely" = 50–75%).
    const alert = s.name ? cycloneAlerts.find((a) => a.description.toLowerCase().includes(s.name!.toLowerCase())) : undefined;
    const statements = alert ? likelihoods(alert.description) : [];
    // IMD's bulletin and its track page can both give a forecast from the same time: the bulletin's
    // (issued_at set) is preferred, as it states IMD's wind ranges and stages.
    const advsOf = (agency: Agency) =>
      (
        db
          .prepare('SELECT id, agency, number, base_time FROM advisories WHERE storm_id = ? AND agency = ? ORDER BY base_time DESC, issued_at IS NULL, id DESC LIMIT 60')
          .all(s.id, agency) as AdvisoryRow[]
      ).filter((a, i, all) => i === 0 || all[i - 1].base_time !== a.base_time);
    const jtwcAdvs = advsOf('JTWC');
    const imdAdvs = s.basin === 'NIO' ? advsOf('IMD') : [];
    // IMD is the WMO centre for the North Indian Ocean, so its track leads there, but only while it is as
    // new as JTWC's latest: IMD's track page can lag its own bulletins by 9 hours or more.
    const imdLeads = !!imdAdvs[0] && (!jtwcAdvs[0] || imdAdvs[0].base_time >= jtwcAdvs[0].base_time);
    const advs = imdLeads ? imdAdvs : jtwcAdvs;
    const agency: Agency = imdLeads ? 'IMD' : 'JTWC';
    const points = (id: number) =>
      db.prepare('SELECT tau, valid_time, lat, lon, vmax_kt, gust_kt, radii FROM advisory_points WHERE advisory_id = ? ORDER BY tau').all(id) as {
        tau: number;
        valid_time: number;
        lat: number;
        lon: number;
        vmax_kt: number | null;
        gust_kt: number | null;
        radii: string | null;
      }[];
    // Mean 34-knot (gale) radius over the quadrants given, in km.
    const galeKm = (radii: string | null) => {
      const q = radii ? (JSON.parse(radii) as Record<string, Record<string, number>>)['34'] : undefined;
      const v = q ? Object.values(q).filter((x) => x > 0) : [];
      return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 1.852) : null;
    };
    const kmh = (kt: number | null) => (kt === null ? null : Math.round(ktToKmh(kt)));
    const latest = advs[0];
    const bulletinOf = (advisoryId: number) => {
      const row = db.prepare('SELECT parsed FROM imd_bulletins WHERE advisory_id = ?').get(advisoryId) as { parsed: string } | undefined;
      return row ? (JSON.parse(row.parsed) as Bulletin) : null;
    };
    // IMD's bulletin states each point's wind as a range and its stage by name; those are shown as stated.
    const bulletin = imdLeads && latest ? bulletinOf(latest.id) : null;
    // IMD gives no wind radii, so its track borrows JTWC's gale radius, interpolated in time between
    // JTWC forecast points; outside JTWC's forecast, or next to a point without radii, there is none.
    const jtwcGale = imdLeads && jtwcAdvs[0] ? points(jtwcAdvs[0].id).map((p) => ({ t: p.valid_time, km: galeKm(p.radii) })) : [];
    const galeAt = (t: number) => {
      for (let i = 0; i < jtwcGale.length; i++) {
        const a = jtwcGale[i];
        if (a.t === t) return a.km;
        const b = jtwcGale[i + 1];
        if (b && a.t < t && t < b.t) return a.km === null || b.km === null ? null : Math.round(a.km + ((b.km - a.km) * (t - a.t)) / (b.t - a.t));
      }
      return null;
    };
    const track = latest
      ? points(latest.id).map((p) => {
          const stated = bulletin?.points.find((b) => b.t === p.valid_time);
          return {
            t: p.valid_time,
            tau: p.tau,
            lat: p.lat,
            lon: p.lon,
            windKmh: kmh(p.vmax_kt),
            windRangeKmh: stated ? ([stated.minKmh, stated.maxKmh] as [number, number]) : null,
            gustKmh: kmh(p.gust_kt),
            category: stated ? stated.category : p.vmax_kt === null ? null : categorize(agency, p.vmax_kt).code,
            galeKm: imdLeads ? galeAt(p.valid_time) : galeKm(p.radii),
          };
        })
      : [];
    const cone = coneFor(db, s.id, track, now);
    // Earlier forecasts spread by age, not the last few: with a bulletin every 3 h those span only hours,
    // too short to show a turn that develops over a day or two. An age the leading agency has nothing
    // for (IMD's history is short) comes from the other agency, labelled with it.
    const latestBase = advs[0]?.base_time ?? 0;
    const others = imdLeads ? jtwcAdvs : imdAdvs;
    const inSlot = (h: number) => (a: AdvisoryRow) => a.base_time <= latestBase - h * 3600 && a.base_time > latestBase - (h + 6) * 3600;
    const earlierAdvs = [6, 12, 24, 48]
      .map((h) => advs.find(inSlot(h)) ?? others.find(inSlot(h)))
      .filter((a, i, all): a is AdvisoryRow => !!a && all.indexOf(a) === i);
    const earlier = earlierAdvs.map((a) => ({ agency: a.agency, baseTime: a.base_time, points: points(a.id).map((p) => ({ t: p.valid_time, lat: p.lat, lon: p.lon })) }));
    // IMD's stages as its bulletins state them; a stage worked out from a range's midpoint can differ.
    const imdSaid = s.basin === 'NIO' ? imdStatedStages(db, s.id) : new Map<number, string>();
    // The leading agency's own observed track, so its winds (IMD 3-minute, JTWC 1-minute) take its own categories.
    const best = (
      db
        .prepare(`SELECT run_time t, lat, lon, vmax_kt kt FROM model_tracks WHERE storm_id = ? AND model = ? AND tau = 0 ORDER BY run_time`)
        .all(s.id, imdLeads ? 'IMD_OBS' : 'BEST') as { t: number; lat: number; lon: number; kt: number | null }[]
    ).map((b) => ({ t: b.t, lat: b.lat, lon: b.lon, windKmh: kmh(b.kt), category: (imdLeads ? imdSaid.get(b.t) : undefined) ?? (b.kt === null ? null : categorize(agency, b.kt).code) }));
    const lastSeen = best.length ? best[best.length - 1].t : -Infinity;
    // Forward speed into each point: along the observed track, then on through the forecast beyond it.
    type Fix = { t: number; lat: number; lon: number };
    const speedInto = (prev: Fix | undefined, p: Fix) => {
      const m = prev ? motion(prev, p) : null;
      return m ? Math.round(m.kmh) : null;
    };
    const lastFix: Fix | undefined = best[best.length - 1];
    const firstAhead = track.findIndex((p) => p.t > lastSeen);
    const bestOut = best.map((b, i) => ({ ...b, speedKmh: speedInto(best[i - 1], b) }));
    const trackOut = track.map((p, i) => ({ ...p, speedKmh: speedInto(i === firstAhead && lastFix ? lastFix : track[i - 1], p) }));
    // Movement now: as the leading agency's latest warning or bulletin states it, since a re-analysis can
    // move a past fix by 100 km; IMD's track page states none, so from its observed track over at least 6 h.
    const stated = !imdLeads && latest ? statedMotion((db.prepare('SELECT raw FROM advisories WHERE id = ?').get(latest.id) as { raw: string }).raw) : null;
    const sixBack = lastFix ? [...best].reverse().find((b) => b.t <= lastFix.t - 6 * 3600) : undefined;
    const mObs = imdLeads && sixBack && lastFix ? motion(sixBack, lastFix) : null;
    const imdMotion = bulletin?.motion;
    const motionNow =
      stated && latest
        ? { kmh: Math.round(stated.kt * 1.852), bearingDeg: stated.deg, from: latest.base_time - 6 * 3600, to: latest.base_time, source: 'JTWC' as const }
        : imdMotion && latest
          ? { kmh: imdMotion.kmh, bearingDeg: imdMotion.bearingDeg, from: latest.base_time - imdMotion.hours * 3600, to: latest.base_time, source: 'IMD' as const }
          : mObs && sixBack && lastFix
          ? { kmh: Math.round(mObs.kmh), bearingDeg: Math.round(mObs.bearing), from: sixBack.t, to: lastFix.t, source: 'IMD track' as const }
          : null;
    // When it became each stage, rises and falls alike: IMD's observed track, then the stages its bulletin
    // headline gave after that (its track page can lag a cycle or more), then the forecast beyond both.
    const headlines = imdLeads ? imdStages(db, s.id).filter((h) => h.seenAt > lastSeen && h.seenAt <= now) : [];
    // The stage now is IMD's latest bulletin headline whichever track leads: it is the official name.
    const stageNow = s.basin === 'NIO' ? imdStageNow(db, s.id, now) : null;
    type Staged = { t: number; category: string | null };
    const stagesOf = (ag: Agency, obs: Staged[], heads: { category: string; seenAt: number }[], fc: Staged[]) => {
      const known = Math.max(obs.length ? obs[obs.length - 1].t : -Infinity, ...heads.map((h) => h.seenAt));
      const out: { code: string; name: string; from: number; basis: 'observed' | 'bulletin' | 'forecast'; forecast: boolean }[] = [];
      for (const p of [
        ...obs.map((b) => ({ code: b.category, t: b.t, basis: 'observed' as const })),
        ...heads.map((h) => ({ code: h.category, t: h.seenAt, basis: 'bulletin' as const })),
        ...fc.filter((q) => q.t > known).map((q) => ({ code: q.category, t: q.t, basis: 'forecast' as const })),
      ])
        if (p.code && p.code !== out[out.length - 1]?.code)
          out.push({ code: p.code, name: scale(ag).find((c) => c.code === p.code)?.name ?? p.code, from: p.t, basis: p.basis, forecast: p.basis === 'forecast' });
      return out;
    };
    const stages = stagesOf(agency, best, headlines, track);
    // IMD's own view when JTWC's newer warning leads: its stages and forecast peak keep the official names
    // (IMD is the WMO centre for the Maldives) while the map follows the newer track.
    const imdAdv = !imdLeads && s.basin === 'NIO' ? imdAdvs[0] : undefined;
    const imd = imdAdv
      ? (() => {
          const bul = bulletinOf(imdAdv.id);
          const fc = points(imdAdv.id).map((p) => {
            const said = bul?.points.find((b) => b.t === p.valid_time);
            return {
              t: p.valid_time,
              windKmh: kmh(p.vmax_kt),
              windRangeKmh: said ? ([said.minKmh, said.maxKmh] as [number, number]) : null,
              gustKmh: kmh(p.gust_kt),
              category: said ? said.category : p.vmax_kt === null ? null : categorize('IMD', p.vmax_kt).code,
            };
          });
          const obs = (
            db.prepare(`SELECT run_time t, vmax_kt kt FROM model_tracks WHERE storm_id = ? AND model = 'IMD_OBS' AND tau = 0 ORDER BY run_time`).all(s.id) as { t: number; kt: number | null }[]
          ).map((b) => ({ t: b.t, category: imdSaid.get(b.t) ?? (b.kt === null ? null : categorize('IMD', b.kt).code) }));
          const seen = obs.length ? obs[obs.length - 1].t : -Infinity;
          const heads = imdStages(db, s.id).filter((h) => h.seenAt > seen && h.seenAt <= now);
          const peak = fc.reduce<(typeof fc)[number] | null>((m, p) => ((p.windKmh ?? -1) > (m?.windKmh ?? -1) ? p : m), null);
          return {
            advisory: { number: imdAdv.number, baseTime: imdAdv.base_time },
            scale: categoryScale('IMD'),
            stages: stagesOf('IMD', obs, heads, fc),
            now: fc[0] ?? null,
            peak,
            until: fc.length ? fc[fc.length - 1].t : imdAdv.base_time,
          };
        })()
      : null;
    const adt = db
      .prepare(`SELECT run_time t, vmax_kt kt, mslp_hpa mslp, lat, lon FROM model_tracks WHERE storm_id = ? AND model = 'ADT' AND run_time > ? ORDER BY run_time`)
      .all(s.id, now - 3 * 86400) as { t: number; kt: number | null; mslp: number | null; lat: number; lon: number }[];
    // Storm surge as IMD's latest national bulletin on this storm states it; null if that bulletin gives none.
    const latestBulletin = db.prepare('SELECT parsed, issued_at FROM imd_bulletins WHERE storm_id = ? ORDER BY issued_at DESC LIMIT 1').get(s.id) as
      | { parsed: string; issued_at: number | null }
      | undefined;
    const surge = latestBulletin ? (JSON.parse(latestBulletin.parsed) as Bulletin).surge : null;
    const jt = jtwcAdvs[0];
    const jtPeak = jt ? (db.prepare('SELECT MAX(vmax_kt) kt FROM advisory_points WHERE advisory_id = ?').get(jt.id) as { kt: number | null }).kt : null;
    const jtNow = jt ? (db.prepare('SELECT vmax_kt kt FROM advisory_points WHERE advisory_id = ? AND tau = 0').get(jt.id) as { kt: number | null } | undefined) : undefined;
    const reasoning = jt
      ? (db.prepare('SELECT confidence, model_peaks FROM advisory_reasoning WHERE advisory_id = ?').get(jt.id) as { confidence: string | null; model_peaks: string | null } | undefined)
      : undefined;
    return {
      id: s.id,
      name: s.name,
      basin: s.basin,
      agency: latest ? agency : null,
      advisory: latest ? { number: latest.number, baseTime: latest.base_time } : null,
      track: trackOut,
      earlier,
      best: bestOut,
      motionNow,
      stages,
      stageNow,
      imd,
      cone,
      surge: surge ? { ...surge, issuedAt: latestBulletin!.issued_at } : null,
      // Whose wind radii track[].galeKm comes from: always JTWC's, as IMD gives none.
      galeSource: track.some((p) => p.galeKm !== null) ? ('JTWC' as const) : null,
      scale: latest ? categoryScale(agency) : [],
      outlook: alert && statements.length ? { source: 'MMS' as const, issuedAt: alert.sent, url: alert.url, statements } : null,
      // CIMSS satellite estimates between official updates: not official, never used for the category.
      satellite: adt.length ? { source: 'CIMSS ADT' as const, windAvgMin: 1, points: adt.map((a) => ({ t: a.t, windKmh: kmh(a.kt), mslp: a.mslp, lat: a.lat, lon: a.lon })) } : null,
      // JTWC's latest warning (1-minute winds, US categories) and its forecaster's reasoning; null parts were not given.
      jtwc: jt
        ? {
            advisory: { number: jt.number, baseTime: jt.base_time },
            // JTWC's own current strength, shown beside IMD's when IMD leads (different scales, never converted).
            now: jtNow?.kt != null ? { kmh: kmh(jtNow.kt), category: categorize('JTWC', jtNow.kt).code } : null,
            peakKmh: kmh(jtPeak),
            category: jtPeak === null ? null : categorize('JTWC', jtPeak).code,
            confidence: reasoning?.confidence ? (JSON.parse(reasoning.confidence) as NonNullable<Reasoning['confidence']>) : null,
            modelPeaks: reasoning?.model_peaks ? (JSON.parse(reasoning.model_peaks) as Peaks) : null,
          }
        : null,
    };
  });
}

/** The agency's category scale in km/h, for the category ladder. */
function categoryScale(agency: Agency) {
  return scale(agency).map((c) => ({
    code: c.code,
    name: c.name,
    minKmh: Math.round(ktToKmh(c.minKt)),
    maxKmh: c.maxKt === null ? null : Math.round(ktToKmh(c.maxKt)),
    usEquivalent: agency === 'JTWC' ? null : usEquivalent(c.minKt, c.maxKt),
  }));
}

/** The US (Saffir-Simpson) categories whose wind range overlaps [minKt, maxKt], e.g. "Category 1–2".
 * Approximate: IMD uses 3-minute and MFR 10-minute mean winds, the US scale 1-minute. Below a
 * depression there is no equivalent: a low is not a tropical depression on either scale. */
function usEquivalent(minKt: number, maxKt: number | null): string | null {
  if (minKt < 17) return null;
  const hit = scale('JTWC').filter((u) => u.minKt <= (maxKt ?? Infinity) && (u.maxKt ?? Infinity) >= minKt);
  if (!hit.length) return null;
  const first = hit[0].name;
  const last = hit[hit.length - 1].name;
  if (first === last) return first;
  return first.startsWith('Category ') && last.startsWith('Category ') ? `${first}–${last.slice('Category '.length)}` : `${first}–${last}`;
}

/** Cone radius at each forecast point: the distance 80% of ensemble members fall within. */
function coneFor(db: DB, stormId: string, track: { t: number; tau: number; lat: number; lon: number }[], now: number) {
  const rows = db
    .prepare(
      `SELECT m.model, m.run_time + m.tau * 3600 t, m.lat, m.lon FROM model_tracks m
       JOIN (SELECT model, MAX(run_time) rt FROM model_tracks WHERE storm_id = ? AND run_time > ? GROUP BY model) l
         ON l.model = m.model AND l.rt = m.run_time
       WHERE m.storm_id = ? ORDER BY m.model, m.tau`,
    )
    .all(stormId, now - 86400, stormId) as { model: string; t: number; lat: number; lon: number }[];
  const members = new Map<string, { t: number; lat: number; lon: number }[]>();
  for (const r of rows) if (ENSEMBLE_MEMBER.test(r.model)) members.set(r.model, [...(members.get(r.model) ?? []), r]);
  const at = (pts: { t: number; lat: number; lon: number }[], t: number) => {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      if (a.t <= t && t <= b.t) {
        const f = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
        return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
      }
    }
    return null;
  };
  return track
    .filter((p) => p.tau > 0)
    .map((p) => {
      const d = [...members.values()].map((m) => at(m, p.t)).filter((x) => x !== null).map((x) => distanceKm(p, x)).sort((a, b) => a - b);
      return { t: p.t, km: d.length >= CONE_MIN_MEMBERS ? Math.round(d[Math.floor(0.8 * (d.length - 1))]) : null };
    });
}

/** What a friend sees: their island's alert, impact, timing and storm summary. No other islands. */
function friendView(v: NonNullable<ReturnType<typeof islandView>>) {
  return {
    island: { name: v.island.name, atoll: v.island.atoll },
    generatedAt: v.generatedAt,
    latestRun: v.latestRun,
    times: v.times,
    alerts: v.alerts.map((a) => ({ level: a.level, headline: a.headline, event: a.event, sent: a.sent, onset: a.onset, expires: a.expires, description: a.description })),
    impact: v.impact,
    storms: v.storms.map((s) => ({
      name: s.name,
      agency: s.agency,
      now: { category: s.now.category, windKmh: s.now.windKmh, distanceKm: s.now.distanceKm, bearingFromPlace: s.now.bearingFromPlace },
      closest: s.closest,
      motion: s.motion,
    })),
    wind: { median: v.blend.wind.median, p90: v.blend.wind.p90 },
    gust: { p90: v.blend.gust.p90 },
    rain: { median: v.blend.rain.median, rolling24: v.blend.rain.rolling24 },
    waves: { hs: v.blend.waves.hs },
    boats: v.blend.boats,
  };
}

export function startServer(db: DB): { server: Server; close: () => void } {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          // EOX serves the islands map's optional satellite tiles.
          imgSrc: ["'self'", 'data:', 'https://tiles.maps.eox.at'],
          connectSrc: ["'self'"],
          fontSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          // No upgrade-insecure-requests: opened by IP over http it rewrote the script's URL to https,
          // which the app doesn't serve, and the page stayed on "Loading…". Cloudflare upgrades to https.
        },
      },
      // Friend links carry their token in the URL; never leak it to another site.
      referrerPolicy: { policy: 'no-referrer' },
      strictTransportSecurity: config.secureCookies,
    }),
  );

  // Same-origin by default; listed origins may read public GET responses only.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && config.corsOrigins.includes(origin) && req.method === 'GET') {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    next();
  });

  const limiter = (prefix: string, windowMs: number, limit: number, failedOnly = false) =>
    rateLimit({
      windowMs,
      limit,
      skipSuccessfulRequests: failedOnly,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      store: new SqliteRateStore(db, prefix),
      message: { error: { code: 'rate_limited', message: 'Too many requests. Try again shortly.' } },
    });

  app.use('/api', limiter('api:', 60_000, 300));
  app.use(express.json({ limit: '2kb' }));

  const isOwner = (req: Request) => sessionValid(db, cookie(req, COOKIE));
  const requireOwner = (req: Request, _res: Response, next: NextFunction) => {
    if (!isOwner(req)) throw new HttpError(401, 'unauthorized', 'Sign in to see this.');
    next();
  };

  app.get('/healthz', (_req, res) => {
    db.prepare('SELECT 1').get();
    res.json({ ok: true });
  });

  // Only wrong passphrases count toward the limit.
  app.post('/api/login', limiter('login:', 15 * 60_000, 5, true), (req, res) => {
    const { passphrase } = LoginBody.parse(req.body);
    if (!config.ownerPassphrase) throw new HttpError(503, 'not_configured', 'Owner sign-in is not set up on this server.');
    if (!passphraseOk(passphrase)) throw new HttpError(401, 'wrong_passphrase', 'That passphrase is not right.');
    res.cookie(COOKIE, createSession(db), { httpOnly: true, secure: config.secureCookies, sameSite: 'strict', path: '/', maxAge: SESSION_DAYS * 86400_000 });
    res.json({ ok: true });
  });

  app.post('/api/logout', (req, res) => {
    endSession(db, cookie(req, COOKIE));
    res.clearCookie(COOKIE, { httpOnly: true, secure: config.secureCookies, sameSite: 'strict', path: '/' });
    res.json({ ok: true });
  });

  app.get('/api/me', (req, res) => {
    NoQuery.parse(req.query);
    res.json({ owner: isOwner(req) });
  });

  // All islands, or all resorts and airports: the same summary, stored by the scheduler.
  for (const [path, which] of [['/api/overview', 'islands'], ['/api/resorts', 'resorts']] as const)
    app.get(path, requireOwner, (req, res) => {
      NoQuery.parse(req.query);
      const o = storedOverview(db, which);
      if (!o) throw new HttpError(503, 'warming_up', 'The first forecasts are still being collected.');
      const issued = Math.max(0, ...activeAlerts(db).map((a) => a.sent)) || null;
      res.type('application/json').send(`{"ages":${JSON.stringify(sourceAges(db))},"version":${dataVersion(db)},"mmsIssued":${issued},"overview":${o}}`);
    });

  app.get('/api/islands', requireOwner, (req, res) => {
    NoQuery.parse(req.query);
    const islands = db.prepare('SELECT id, name, atoll, lat, lon FROM islands ORDER BY atoll, name').all();
    const places = db.prepare('SELECT island_id, label FROM places ORDER BY sort').all() as { island_id: string; label: string }[];
    res.json({ islands, places: places.map((p) => ({ id: p.island_id, label: p.label })) });
  });

  app.get('/api/island/:id', requireOwner, (req, res) => {
    const { id } = IslandParams.parse(req.params);
    const { span } = IslandQuery.parse(req.query);
    const v = islandView(db, id, undefined, span);
    if (!v) throw new HttpError(404, 'not_found', 'No island with that name.');
    const { island: i, ...rest } = v;
    const island = { id: i.id, name: i.name, atoll: i.atoll, lat: i.lat, lon: i.lon, kind: i.kind, forecastKm: i.forecastKm, iata: i.iata, icao: i.icao };
    res.json({ ages: sourceAges(db), version: dataVersion(db), island, ...rest, mms: mmsIslandView(db, i) });
  });

  app.get('/api/storms', requireOwner, (req, res) => {
    NoQuery.parse(req.query);
    res.json({ ages: sourceAges(db), storms: stormsForMap(db) });
  });

  app.get('/api/scores', requireOwner, (req, res) => {
    NoQuery.parse(req.query);
    res.json({ scores: modelScores(db) });
  });

  app.get('/api/status', requireOwner, (req, res) => {
    NoQuery.parse(req.query);
    const sources = db.prepare('SELECT source, last_attempt_at, last_ok_at, last_data_time, last_error FROM source_status ORDER BY source').all();
    const jobs = db.prepare('SELECT name, next_at, lease_until FROM jobs ORDER BY name').all();
    res.json({ now: nowS(), version: dataVersion(db), sources, jobs });
  });

  // Live updates: one poll of the shared data version per process, fanned out to open pages.
  const streams = new Set<Response>();
  app.get('/api/events', requireOwner, (req, res) => {
    NoQuery.parse(req.query);
    if (streams.size >= MAX_STREAMS) throw new HttpError(503, 'busy', 'Too many open pages.');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`retry: 10000\nevent: version\ndata: ${dataVersion(db)}\n\n`);
    streams.add(res);
    req.on('close', () => streams.delete(res));
  });
  let lastVersion = dataVersion(db);
  let ticks = 0;
  const poll = setInterval(() => {
    const v = dataVersion(db);
    const msg = v !== lastVersion ? `event: version\ndata: ${v}\n\n` : ++ticks % 5 === 0 ? ': ping\n\n' : '';
    lastVersion = v;
    if (msg) for (const s of streams) s.write(msg);
  }, 5000);

  app.get('/api/f/:token', limiter('friend:', 60_000, 60), (req, res) => {
    const { token } = FriendParams.parse(req.params);
    NoQuery.parse(req.query);
    const islandId = friendIsland(db, token);
    if (!islandId) throw new HttpError(404, 'not_found', 'This link is not active.');
    const v = islandView(db, islandId);
    if (!v) throw new HttpError(404, 'not_found', 'This link is not active.');
    res.json({ ages: sourceAges(db), ...friendView(v) });
  });

  app.use('/api', () => {
    throw new HttpError(404, 'not_found', 'Unknown address.');
  });

  // Static files: fixed folders only, never a path built from the request beyond express.static's own checks.
  const staticOpts = { index: false, dotfiles: 'deny' as const, fallthrough: true, maxAge: 0 };
  app.use('/assets', express.static(`${WEB}public`, staticOpts));
  app.use('/assets', express.static(`${WEB}dist`, staticOpts));
  app.get('/f/:token', (req, res) => {
    FriendParams.parse(req.params);
    res.sendFile(`${WEB}public/friend.html`);
  });
  app.get(['/', '/all', '/resorts', '/island/:id', '/analysis/:id'], (_req, res) => res.sendFile(`${WEB}public/index.html`));

  app.use(() => {
    throw new HttpError(404, 'not_found', 'Unknown address.');
  });

  // The one error handler: one shape, no stack traces to clients.
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    let status = 500;
    let code = 'internal';
    let message = 'Something went wrong.';
    if (err instanceof HttpError) ({ status, code, message } = err);
    else if (err instanceof ZodError) [status, code, message] = [400, 'invalid_request', 'The request is not valid.'];
    // Body-parser errors (bad JSON, too large) carry their own 4xx status.
    else if (err instanceof Error && 'status' in err && typeof err.status === 'number' && err.status >= 400 && err.status < 500)
      [status, code, message] = [err.status, 'invalid_request', 'The request is not valid.'];
    else console.error(`${req.method} ${req.path}`, err);
    if (res.headersSent) return res.end();
    res.status(status).json({ error: { code, message } });
  });

  const server = app.listen(config.port, config.host);
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return {
    server,
    close: () => {
      clearInterval(poll);
      for (const s of streams) s.end();
      streams.clear();
      server.close();
      server.closeIdleConnections();
    },
  };
}
