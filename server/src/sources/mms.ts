// Maldives Meteorological Service official alerts, from the open JSON behind meteorology.gov.mv.
// Each alert lists the atolls it covers (by code) and a colour level.
import type { DB } from '../db.ts';
import { tx, markSource, kvGet, kvSet } from '../db.ts';
import { fetchJson } from '../net.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { MVT_OFFSET_S, nowS } from '../time.ts';
import { TIDE_GAUGES } from '../config.ts';
import { distanceKm, type LatLon } from '../geo.ts';
import { pack, unpack } from '../series.ts';

const URL_DASHBOARD = 'https://interlink.meteorology.gov.mv/api/dashboard';
const URL_GENERAL = 'https://interlink.meteorology.gov.mv/api/general';
const URL_ISLANDS = 'https://interlink.meteorology.gov.mv/api/islands';

const LEVELS = ['white', 'yellow', 'orange', 'red'] as const;
export type AlertLevel = (typeof LEVELS)[number];

// MMS atoll codes -> the atoll names used in our island list.
export const ATOLL_CODES: Record<string, string> = {
  HA: 'Haa Alifu',
  HDH: 'Haa Dhaalu',
  SH: 'Shaviyani',
  N: 'Noonu',
  R: 'Raa',
  B: 'Baa',
  LH: 'Lhaviyani',
  K: 'Kaafu',
  AA: 'Alifu Alifu',
  ADH: 'Alifu Dhaalu',
  V: 'Vaavu',
  M: 'Meemu',
  F: 'Faafu',
  DH: 'Dhaalu',
  TH: 'Thaa',
  L: 'Laamu',
  GA: 'Gaafu Alifu',
  GDH: 'Gaafu Dhaalu',
  GN: 'Fuvahmulah',
  S: 'Addu',
};
// Malé City falls within Kaafu for alerting purposes.
export const atollForAlerts = (atoll: string) => (atoll === 'Malé City' ? 'Kaafu' : atoll);

interface MmsAlert {
  id?: string;
  url?: string;
  event?: string;
  headline?: string;
  description?: string;
  sent?: string;
  onset?: string;
  expires?: string;
  area?: string;
  atolls?: string[];
  level_color?: string;
}

export interface ParsedAlert {
  capId: string;
  event: string;
  headline: string;
  description: string;
  level: AlertLevel;
  sent: number;
  onset: number | null;
  expires: number | null;
  areaText: string;
  atolls: string[]; // our atoll names
  url: string | null;
}

const ts = (s: unknown) => (typeof s === 'string' && !Number.isNaN(Date.parse(s)) ? Math.floor(Date.parse(s) / 1000) : null);
const str = (s: unknown, max = 2000) => (typeof s === 'string' ? s.slice(0, max) : '');

/** Validate and normalise one alert. Pure, for testing. */
export function parseAlert(a: MmsAlert): ParsedAlert | null {
  const level = LEVELS.find((l) => l === a.level_color);
  const sent = ts(a.sent);
  if (!level || sent === null || typeof a.id !== 'string') return null;
  const atolls = (Array.isArray(a.atolls) ? a.atolls : []).map((c) => ATOLL_CODES[c]).filter((x): x is string => !!x);
  const url = typeof a.url === 'string' && /^https:\/\/cap\.meteorology\.gov\.mv\//.test(a.url) ? a.url : null;
  return {
    capId: a.id.slice(0, 200),
    event: str(a.event, 200),
    headline: str(a.headline, 200),
    description: str(a.description),
    level,
    sent,
    onset: ts(a.onset),
    expires: ts(a.expires),
    areaText: str(a.area, 300),
    atolls,
    url,
  };
}

export async function syncMms(db: DB): Promise<number> {
  try {
    const d = await fetchJson<{ allAlerts?: MmsAlert[]; tideSeries?: unknown; forecastSource?: unknown }>(URL_DASHBOARD, { maxBytes: 5 * 1024 * 1024 });
    const alerts = (Array.isArray(d.allAlerts) ? d.allAlerts : []).map(parseAlert).filter((x): x is ParsedAlert => !!x);
    let n = 0;
    const now = nowS();
    tx(db, () => {
      const ins = db.prepare(
        `INSERT OR IGNORE INTO official_alerts (agency, area, level, issued_at, fetched_at, headline, raw) VALUES ('MMS', ?, ?, ?, ?, ?, ?)`,
      );
      for (const a of alerts) n += Number(ins.run(a.capId, a.level, a.sent, now, a.headline, JSON.stringify(a)).changes);
    });
    // An empty list is a valid answer (no alerts in force); record when we last confirmed it.
    db.prepare(`INSERT INTO kv (k, v) VALUES ('mms_last_list', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run(
      JSON.stringify({ at: now, ids: alerts.map((a) => a.capId) }),
    );
    markSource(db, 'mms', true, { dataTime: alerts.reduce((m, a) => Math.max(m, a.sent), 0) || undefined });
    // The same response carries the tide gauges and the current island-forecast run: kept, no extra request.
    n += storeTides(db, parseTides(d.tideSeries), now);
    const run = ForecastSource.safeParse(d.forecastSource);
    if (run.success) kvSet(db, 'mms_forecast_run', String(run.data.run));
    return n;
  } catch (e) {
    markSource(db, 'mms', false, { error: (e as Error).message });
    throw e;
  }
}

/** Alerts in force at time t, as published in the most recent list we fetched. */
export function activeAlerts(db: DB, t = nowS()): ParsedAlert[] {
  const row = db.prepare(`SELECT v FROM kv WHERE k = 'mms_last_list'`).get() as { v: string } | undefined;
  if (!row) return [];
  const ids = (JSON.parse(row.v) as { ids: string[] }).ids;
  // Only the alerts in the latest list, never the whole archive.
  const rows = db
    .prepare(`SELECT raw FROM official_alerts WHERE agency = 'MMS' AND area IN (SELECT value FROM json_each(?)) ORDER BY issued_at DESC`)
    .all(JSON.stringify(ids)) as { raw: string }[];
  const out: ParsedAlert[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const a = JSON.parse(r.raw) as ParsedAlert;
    if (seen.has(a.capId)) continue;
    seen.add(a.capId);
    if (a.expires !== null && a.expires < t) continue;
    out.push(a);
  }
  return out;
}

/** Alerts that were in force at a past time t, from the stored archive (issued up to 3 days before t). */
export function alertsAt(db: DB, t: number): ParsedAlert[] {
  const rows = db
    .prepare(`SELECT raw FROM official_alerts WHERE agency = 'MMS' AND issued_at <= ? AND issued_at > ? ORDER BY issued_at DESC LIMIT 200`)
    .all(t, t - 3 * 86400) as { raw: string }[];
  const seen = new Set<string>();
  return rows
    .map((r) => JSON.parse(r.raw) as ParsedAlert)
    .filter((a) => {
      if (seen.has(a.capId)) return false;
      seen.add(a.capId);
      return a.expires === null || a.expires >= t;
    });
}

export const levelRank = (l: AlertLevel) => LEVELS.indexOf(l) + 1;

// IMD's standard probability terms (Forecasting SOP, Table 1.7), which MMS uses in its cyclone alerts.
// "Unlikely" is matched as its own word, so it is never read as "likely".
const TERMS = [
  { term: 'most likely', minPct: 75, maxPct: 100 },
  { term: 'very likely', minPct: 50, maxPct: 75 },
  { term: 'unlikely', minPct: 0, maxPct: 25 },
  { term: 'likely', minPct: 25, maxPct: 50 },
] as const;
const STAGE_CODES = {
  'super cyclonic storm': 'SUCS',
  'extremely severe cyclonic storm': 'ESCS',
  'very severe cyclonic storm': 'VSCS',
  'severe cyclonic storm': 'SCS',
  'cyclonic storm': 'CS',
  'deep depression': 'DD',
  depression: 'D',
} as const;
// Alternatives longest first, so "severe cyclonic storm" is never read as "cyclonic storm".
const STAGE_RE = new RegExp(Object.keys(STAGE_CODES).join('|'), 'g');

export interface Likelihood {
  term: (typeof TERMS)[number]['term'];
  minPct: number;
  maxPct: number;
  category: (typeof STAGE_CODES)[keyof typeof STAGE_CODES] | null; // the IMD stage the sentence forecasts, when it names one
  sentence: string;
}

/** Each sentence that uses one of the probability terms, with its chance band. Pure, for testing. */
export function likelihoods(text: string): Likelihood[] {
  const out: Likelihood[] = [];
  for (const raw of text.split(/(?<=\.)\s+/)) {
    const sentence = raw.trim();
    const lower = sentence.toLowerCase();
    const t = TERMS.find((x) => new RegExp(`\\b${x.term}\\b`).test(lower));
    if (!t) continue;
    // The stage it is forecast to become is the last one named after the term; one named before it
    // ("The Cyclonic Storm named Kaani is likely to move ...") is its current stage, not a forecast.
    const after = [...lower.matchAll(STAGE_RE)].filter((m) => m.index > lower.indexOf(t.term));
    const category = after.length ? STAGE_CODES[after[after.length - 1][0] as keyof typeof STAGE_CODES] : null;
    out.push({ term: t.term, minPct: t.minPct, maxPct: t.maxPct, category, sentence });
  }
  return out;
}

interface RainDashboard {
  station?: { id?: unknown; name?: unknown; latitude?: unknown; longitude?: unknown };
  rainWind?: Record<string, { rain?: unknown }>;
  accumulatedRainfall?: { to?: unknown; stations?: { id?: unknown; rainfall?: unknown }[] };
}

const STATION_ID = /^[a-z0-9-]{1,60}$/;
const mm = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1000 ? v : null);

/**
 * Rain measured by MMS's own weather stations. The dashboard, asked for a point, returns its nearest
 * station with that station's hourly rain (labelled in Maldives time; whether a label starts or ends
 * its hour is not stated, so it is stored as labelled) and every station's official 24-hour total
 * to 08:00. One request per atoll, at the centre of its islands.
 */
export async function syncMmsRain(db: DB, paceMs = 1000): Promise<number> {
  try {
    const atolls = db.prepare('SELECT atoll, AVG(lat) lat, AVG(lon) lon FROM islands GROUP BY atoll ORDER BY atoll').all() as { atoll: string; lat: number; lon: number }[];
    const now = nowS();
    let n = 0;
    for (const a of atolls) {
      const d = await fetchJson<RainDashboard>(`${URL_DASHBOARD}?latitude=${a.lat.toFixed(4)}&longitude=${a.lon.toFixed(4)}`, { maxBytes: 5 * 1024 * 1024 });
      const st = d.station;
      const id = typeof st?.id === 'string' && STATION_ID.test(st.id) ? st.id : null;
      const lat = typeof st?.latitude === 'number' && st.latitude > -2 && st.latitude < 9 ? st.latitude : null;
      const lon = typeof st?.longitude === 'number' && st.longitude > 71 && st.longitude < 75 ? st.longitude : null;
      const to = typeof d.accumulatedRainfall?.to === 'string' ? Date.parse(d.accumulatedRainfall.to) : NaN;
      tx(db, () => {
        // The latest hour is still filling, so a stored value is updated when MMS revises it.
        const obs = db.prepare(
          `INSERT INTO observations (source, station, obs_time, variable, value, fetched_at) VALUES ('mms', ?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET value = excluded.value, fetched_at = excluded.fetched_at WHERE value IS NOT excluded.value`,
        );
        if (id && lat !== null && lon !== null) {
          db.prepare(`INSERT INTO stations (source, station, name, lat, lon) VALUES ('mms', ?, ?, ?, ?) ON CONFLICT DO UPDATE SET name = excluded.name, lat = excluded.lat, lon = excluded.lon`).run(
            id,
            typeof st?.name === 'string' ? st.name.slice(0, 100) : null,
            lat,
            lon,
          );
          const hours = Object.entries(d.rainWind ?? {}).flatMap(([label, v]) => {
            const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):00:00$/.exec(label);
            const rain = mm(v?.rain);
            return m && rain !== null ? [{ t: Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4])) / 1000 - MVT_OFFSET_S, rain }] : [];
          });
          // The feed covers the last 24 h from now, so its oldest hour holds only the minutes still inside
          // that window. Stored, it overwrote the full hour a day later (Kadhdhoo, 10 Dec 18:00: 33 → 2.8 mm).
          const newest = Math.max(...hours.map((h) => h.t));
          for (const h of hours) if (h.t > newest - 24 * 3600) n += Number(obs.run(id, h.t, 'rain_1h', h.rain, now).changes);
        }
        if (!Number.isNaN(to))
          for (const s of d.accumulatedRainfall?.stations ?? []) {
            const total = mm(s.rainfall);
            if (typeof s.id === 'string' && STATION_ID.test(s.id) && total !== null) n += Number(obs.run(s.id, to / 1000, 'rain_24h', total, now).changes);
          }
      });
      if (paceMs) await sleep(paceMs);
    }
    markSource(db, 'mms-rain', true);
    return n;
  } catch (e) {
    markSource(db, 'mms-rain', false, { error: (e as Error).message });
    throw e;
  }
}

// ---------------------------------------------------------------- tide gauges, island and regional forecasts

const when = z.iso.datetime({ offset: true }).transform((s) => Math.floor(Date.parse(s) / 1000));
// Metres about mean sea level; a value outside ±5 m is not a reading of the sea here.
const metres = z.number().min(-5).max(5);

const TideStation = z.object({
  name: z.string().min(1).max(100),
  datum: z.literal('MSL'),
  latest: z.object({ time: when, level: metres.nullable(), predicted: metres.nullable(), residual: metres.nullable(), stale: z.boolean() }).nullable(),
  next_high: z.object({ time: when, level: metres }).nullable().optional(),
  observed: z.array(z.tuple([z.number().int().positive(), metres])).max(5000).default([]),
});
type TideStation = z.infer<typeof TideStation>;
const TIDE_ID = /^[a-z0-9-]{1,40}$/;

/** MMS's tide gauges in a dashboard response; a malformed station is left out. Pure, for testing. */
export function parseTides(v: unknown): Map<string, TideStation> {
  const out = new Map<string, TideStation>();
  if (!v || typeof v !== 'object') return out;
  for (const [id, s] of Object.entries(v).slice(0, 20)) {
    const r = TideStation.safeParse(s);
    if (TIDE_ID.test(id) && r.success) out.set(id, r.data);
  }
  return out;
}

/**
 * Measured sea level (m about MSL) and MMS's residual, the measured level minus its predicted tide,
 * which is the surge actually measured. The residual comes only with the latest reading, so it is
 * stored per fetch. The snapshot in kv keeps the next high tide and MMS's own stale flag for display.
 */
function storeTides(db: DB, tides: Map<string, TideStation>, now: number): number {
  if (!tides.size) {
    markSource(db, 'mms-tide', false, { error: 'no tide gauges in the dashboard' });
    return 0;
  }
  let n = 0;
  tx(db, () => {
    const ins = db.prepare(`INSERT OR IGNORE INTO observations (source, station, obs_time, variable, value, fetched_at) VALUES ('mms', ?, ?, ?, ?, ?)`);
    for (const [id, s] of tides) {
      for (const [t, v] of s.observed) ins.run(id, t, 'sea_level', v, now);
      const l = s.latest;
      if (!l) continue;
      if (l.level !== null) ins.run(id, l.time, 'sea_level', l.level, now);
      if (l.residual !== null) n += Number(ins.run(id, l.time, 'tide_residual', l.residual, now).changes);
    }
    kvSet(db, 'mms_tide', JSON.stringify({ at: now, stations: Object.fromEntries([...tides].map(([id, s]) => [id, { name: s.name, latest: s.latest, nextHigh: s.next_high ?? null }])) }));
  });
  markSource(db, 'mms-tide', true, { dataTime: Math.max(0, ...[...tides.values()].map((s) => s.latest?.time ?? 0)) || undefined });
  return n;
}

const ForecastSource = z.object({ source: z.string().regex(/^[a-z0-9-]{1,30}$/), label: z.string().max(100), run: when });

// MMS's own site labels the hourly wind "mph" (its JS bundle formats wind_speed with " mph").
const MPH_KMH = 1.609344;
const Step = z.object({
  source: z.string().max(30),
  timestamp: when,
  rain: z.number().min(0).max(1000).nullable(),
  rain_period_hours: z.number().int().min(1).max(24),
  rain_probability: z.number().min(0).max(100).nullable(),
  wind_speed: z.number().min(0).max(300).nullable(),
  wind_direction: z.number().min(0).max(360).nullable(),
});
const IslandForecast = z.object({
  forecastSource: ForecastSource,
  current: z.object({ location: z.object({ id: z.string().max(80), label: z.string().max(100) }) }),
  hourly: z.record(z.string(), Step),
});

export interface MmsIslandForecast {
  model: string;
  runTime: number;
  label: string;
  start: number;
  step: number;
  rain: (number | null)[];
  chance: (number | null)[];
  wind: (number | null)[];
  wdir: (number | null)[];
}

/**
 * One island's forecast from `/api/dashboard?island=`. Each step's rain is the total over the
 * rain_period_hours that start at its time (MMS's "current" block gives the first step as valid
 * from its time to 3 h later). Throws unless the steps are evenly spaced by that period.
 */
export function parseIslandForecast(v: unknown, mmsId: string): MmsIslandForecast {
  const d = IslandForecast.parse(v);
  if (d.current.location.id !== mmsId) throw new Error(`asked for ${mmsId}, answered for ${d.current.location.id}`);
  // Near a weather station the first entry is that station's last hour ('observation'), not forecast.
  const steps = Object.values(d.hourly)
    .filter((s) => s.source === 'forecast')
    .sort((a, b) => a.timestamp - b.timestamp);
  if (!steps.length || steps.length > 100) throw new Error(`${steps.length} forecast steps`);
  const step = steps[0].rain_period_hours * 3600;
  const start = steps[0].timestamp;
  if (steps.some((s, i) => s.timestamp !== start + i * step || s.rain_period_hours * 3600 !== step)) throw new Error('forecast steps are not evenly spaced');
  return {
    model: `mms-${d.forecastSource.source}`,
    runTime: d.forecastSource.run,
    label: d.current.location.label,
    start,
    step,
    rain: steps.map((s) => s.rain),
    chance: steps.map((s) => s.rain_probability),
    wind: steps.map((s) => (s.wind_speed === null ? null : s.wind_speed * MPH_KMH)),
    wdir: steps.map((s) => s.wind_direction),
  };
}

const VARIABLES = ['rain', 'rain_chance', 'wind', 'wdir'] as const;

/** Kept like the models' runs (source 'mms'), at location 'mms:<MMS island id>', so it never enters the blend. */
function storeIslandForecast(db: DB, mmsId: string, f: MmsIslandForecast, now: number): number {
  return tx(db, () => {
    db.prepare(`INSERT OR IGNORE INTO runs (source, model, run_time, fetched_at, complete) VALUES ('mms', ?, ?, ?, 1)`).run(f.model, f.runTime, now);
    const { id } = db.prepare(`SELECT id FROM runs WHERE source = 'mms' AND model = ? AND run_time = ?`).get(f.model, f.runTime) as { id: number };
    const ins = db.prepare('INSERT OR IGNORE INTO forecast_series (run_id, location_id, variable, start_time, step_s, data) VALUES (?, ?, ?, ?, ?, ?)');
    const cols = { rain: f.rain, rain_chance: f.chance, wind: f.wind, wdir: f.wdir };
    let n = 0;
    for (const v of VARIABLES) n += Number(ins.run(id, `mms:${mmsId}`, v, f.start, f.step, pack(Float32Array.from(cols[v], (x) => x ?? NaN))).changes);
    return n > 0 ? 1 : 0;
  });
}

const MmsIsland = z.object({
  id: z.string().regex(/^[A-Z]{1,3}\.[A-Za-z0-9'-]{1,60}$/),
  label: z.string().max(100),
  latitude: z.number().min(-2).max(9),
  longitude: z.number().min(71).max(75),
});
type MmsIsland = z.infer<typeof MmsIsland>;
type IslandMatch = { id: string; label: string; km: number } | null;

// Our (OpenStreetMap) and MMS's coordinates for the same island were all within 2.3 km on 9 Dec 2026;
// islands are spaced closely enough that past 3 km the nearest MMS island is a different one.
const MATCH_KM = 3;

function matchIsland(p: LatLon, list: MmsIsland[]): IslandMatch {
  let best: IslandMatch = null;
  for (const m of list) {
    const km = distanceKm(p, { lat: m.latitude, lon: m.longitude });
    if (km <= MATCH_KM && (!best || km < best.km)) best = { id: m.id, label: m.label, km: Math.round(km * 10) / 10 };
  }
  return best;
}

const islandMap = (db: DB): Record<string, IslandMatch> => JSON.parse(kvGet(db, 'mms_island_map') ?? '{}') as Record<string, IslandMatch>;

/**
 * MMS's own forecast for each of My places, at most once per MMS run: the run comes free with the
 * alert fetch, so a pass with nothing new makes no request. Two requests at a time.
 */
async function syncMmsIslands(db: DB, concurrency = 2): Promise<number> {
  const places = db.prepare('SELECT i.id, i.lat, i.lon FROM places p JOIN islands i ON i.id = p.island_id ORDER BY p.sort').all() as { id: string; lat: number; lon: number }[];
  let map = islandMap(db);
  if (places.some((p) => !(p.id in map))) {
    const raw = await fetchJson<unknown>(URL_ISLANDS, { maxBytes: 2 * 1024 * 1024 });
    const list = (Array.isArray(raw) ? raw.slice(0, 5000) : []).flatMap((x) => {
      const r = MmsIsland.safeParse(x);
      return r.success ? [r.data] : [];
    });
    if (!list.length) throw new Error('no islands in /api/islands');
    map = Object.fromEntries(places.map((p) => [p.id, p.id in map ? map[p.id] : matchIsland(p, list)]));
    kvSet(db, 'mms_island_map', JSON.stringify(map));
  }
  const ids = [...new Set(places.map((p) => map[p.id]?.id).filter((id): id is string => !!id))];
  const held = db.prepare(`SELECT 1 FROM forecast_series f JOIN runs r ON r.id = f.run_id WHERE r.source = 'mms' AND r.run_time = ? AND f.location_id = ? LIMIT 1`);
  let n = 0;
  const errors: string[] = [];
  const fetchOne = async (id: string) => {
    const v = await fetchJson<unknown>(`${URL_DASHBOARD}?island=${encodeURIComponent(id)}`, { maxBytes: 5 * 1024 * 1024 });
    const f = parseIslandForecast(v, id);
    n += storeIslandForecast(db, id, f, nowS());
    return f.runTime;
  };
  let run = Number(kvGet(db, 'mms_forecast_run') ?? NaN);
  // Without a run from the alert fetch, one island's answer tells it before the rest are asked.
  if (!run && ids.length) run = await fetchOne(ids[0]);
  const todo = ids.filter((id) => !held.get(run, `mms:${id}`));
  const worker = async () => {
    for (let id = todo.shift(); id; id = todo.shift()) {
      try {
        await fetchOne(id);
      } catch (e) {
        errors.push(`${id}: ${(e as Error).message.slice(0, 200)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
  if (errors.length) throw new Error(errors.join('; '));
  return n;
}

const Words = z.object({ weather: z.string().max(1000), wind: z.string().max(1000), sea: z.string().max(1000), wave_height: z.string().max(1000), advisory: z.string().max(2000) });
const Region = z.object({
  station: z.string().min(1).max(60),
  station_dv: z.string().max(100).optional(),
  latitude: z.number().min(-2).max(9),
  longitude: z.number().min(71).max(75),
  valid_from: when,
  valid_to: when,
  en: Words,
  dv: Words.partial().optional(),
});
type Region = z.infer<typeof Region>;

/** MMS's regional text forecasts, latest only (kv), as published: English and Dhivehi. */
async function syncMmsGeneral(db: DB): Promise<number> {
  const d = await fetchJson<{ forecasts?: unknown }>(URL_GENERAL, { maxBytes: 1024 * 1024 });
  const regions = (Array.isArray(d.forecasts) ? d.forecasts.slice(0, 50) : []).flatMap((x) => {
    const r = Region.safeParse(x);
    return r.success ? [r.data] : [];
  });
  if (!regions.length) throw new Error('no regional forecasts in /api/general');
  const prev = kvGet(db, 'mms_general');
  const changed = !prev || JSON.stringify((JSON.parse(prev) as { regions: Region[] }).regions) !== JSON.stringify(regions);
  kvSet(db, 'mms_general', JSON.stringify({ at: nowS(), regions }));
  return changed ? regions.length : 0;
}

/** The 'mms-forecast' job. Each part reports to its own source status, so one failing leaves the other. */
export async function syncMmsForecasts(db: DB): Promise<number> {
  let n = 0;
  for (const [name, f] of [['mms-general', syncMmsGeneral], ['mms-forecast', syncMmsIslands]] as const) {
    try {
      n += await f(db);
      markSource(db, name, true);
    } catch (e) {
      markSource(db, name, false, { error: (e as Error).message });
    }
  }
  return n;
}

// A gauge stands for the water around its own part of an atoll (Hulhulé's and Gan's sit inside the
// atoll rim). Past about 30 km the reading is other water: Fuvahmulah, ~50 km from Gan, faces open ocean.
export const TIDE_GAUGE_MAX_KM = 30;
// The gauges report every few minutes and are read every 5–10; a reading older than this is not current.
const TIDE_STALE_S = 30 * 60;
// MMS publishes no gauge positions; its three gauges are the ones IOC lists (TIDE_GAUGES).
const MMS_GAUGE_IOC: Record<string, string> = { hulhule: 'Male2', gan: 'ganm', hanimaadhoo: 'hani' };
// MMS's regional forecast places "Gan" at +0.696°, at sea; its own station list (/api/aws, 9 Dec 2026)
// has Gan International Airport at -0.6944°, 73.1553°. Without this Addu would read Kaadehdhoo's forecast.
const REGION_POSITION: Record<string, LatLon> = { Gan: { lat: -0.6944, lon: 73.1553 } };
const FORECAST_AHEAD_S = 24 * 3600;

type TideSnap = { at: number; stations: Record<string, { name: string; latest: TideStation['latest']; nextHigh: { time: number; level: number } | null }> };

/** What the island page shows from MMS: measured sea level nearby, MMS's island forecast, its regional text. */
export function mmsIslandView(db: DB, isl: { id: string; lat: number; lon: number }, now = nowS()) {
  const tide = JSON.parse(kvGet(db, 'mms_tide') ?? 'null') as TideSnap | null;
  const gauge = Object.entries(tide?.stations ?? {})
    .flatMap(([id, s]) => {
      const g = TIDE_GAUGES.find((x) => x.code === MMS_GAUGE_IOC[id]);
      return g ? [{ id, s, km: distanceKm(isl, g) }] : [];
    })
    .filter((g) => g.km <= TIDE_GAUGE_MAX_KM)
    .sort((a, b) => a.km - b.km)[0];
  const l = gauge?.s.latest ?? null;
  const stale = !l || l.stale || now - l.time > TIDE_STALE_S;
  const seaLevel = gauge
    ? {
        station: gauge.id,
        name: gauge.s.name,
        km: Math.round(gauge.km),
        t: l?.time ?? null,
        // A stale reading is reported by its time only, never as the present level or surge.
        level: stale ? null : l.level,
        residual: stale ? null : l.residual,
        stale,
        nextHigh: gauge.s.nextHigh && gauge.s.nextHigh.time > now ? { t: gauge.s.nextHigh.time, level: gauge.s.nextHigh.level } : null,
      }
    : null;

  const match = islandMap(db)[isl.id];
  const isPlace = !!db.prepare('SELECT 1 FROM places WHERE island_id = ?').get(isl.id);
  let forecast = null;
  if (match) {
    const rows = db
      .prepare(
        `SELECT r.model, r.run_time, r.fetched_at, f.variable, f.start_time, f.step_s, f.data FROM forecast_series f JOIN runs r ON r.id = f.run_id
         WHERE r.source = 'mms' AND f.location_id = ?1 AND r.run_time = (
           SELECT MAX(r2.run_time) FROM forecast_series f2 JOIN runs r2 ON r2.id = f2.run_id WHERE r2.source = 'mms' AND f2.location_id = ?1)`,
      )
      .all(`mms:${match.id}`) as { model: string; run_time: number; fetched_at: number; variable: string; start_time: number; step_s: number; data: Uint8Array }[];
    const col = (v: string) => rows.find((r) => r.variable === v);
    const rain = col('rain');
    if (rain) {
      const vals = (v: string) => (col(v) ? unpack(col(v)!.data) : new Float32Array(0));
      const [chance, wind, wdir] = [vals('rain_chance'), vals('wind'), vals('wdir')];
      const r = unpack(rain.data);
      const fin = (x: number | undefined, digits: number) => (x === undefined || Number.isNaN(x) ? null : Math.round(x * 10 ** digits) / 10 ** digits);
      const steps = Array.from(r, (mm, i) => ({ t: rain.start_time + i * rain.step_s, i, mm }))
        .filter((s) => s.t + rain.step_s > now && s.t < now + FORECAST_AHEAD_S)
        .map((s) => ({ t: s.t, hours: rain.step_s / 3600, rainMm: fin(s.mm, 1), chance: fin(chance[s.i], 0), windKmh: fin(wind[s.i], 0), dirDeg: fin(wdir[s.i], 0) }));
      forecast = { mmsId: match.id, label: match.label, model: rain.model, runTime: rain.run_time, fetchedAt: rain.fetched_at, steps };
    }
  }
  const forecastWhyNot = forecast
    ? null
    : !isPlace
      ? 'MMS island forecasts are collected for My places only.'
      : match === null
        ? `MMS lists no island within ${MATCH_KM} km of this one.`
        : 'Not collected yet; it arrives with the next MMS run.';

  const general = JSON.parse(kvGet(db, 'mms_general') ?? 'null') as { at: number; regions: Region[] } | null;
  const region = (general?.regions ?? [])
    .map((r) => ({ r, km: distanceKm(isl, REGION_POSITION[r.station] ?? { lat: r.latitude, lon: r.longitude }) }))
    .sort((a, b) => a.km - b.km)[0];
  const regional = region
    ? { region: region.r.station, km: Math.round(region.km), validFrom: region.r.valid_from, validTo: region.r.valid_to, fetchedAt: general!.at, en: region.r.en, dv: region.r.dv ?? null }
    : null;

  return { seaLevel, forecast, forecastWhyNot, regional };
}
