// Ingestion schedule. The schedule lives in the `jobs` table, so with several instances each
// job still runs once per interval: an instance runs a job only after claiming its lease in
// one atomic UPDATE. A failing job never stops the others.
import type { DB } from './db.ts';
import { bumpDataVersion, kvGet, kvSet } from './db.ts';
import { config } from './config.ts';
import { distanceKm } from './geo.ts';
import { nowS, MVT_OFFSET_S } from './time.ts';
import { syncAll, backfill, backfillMarine, type SyncResult } from './sources/openmeteo.ts';
import { syncMetar } from './sources/metar.ts';
import { syncTideGauges } from './sources/ioc.ts';
import { syncJtwc } from './sources/jtwc.ts';
import { syncImd } from './sources/imd.ts';
import { syncAdt } from './sources/cimss.ts';
import { syncMms, syncMmsRain, syncMmsForecasts } from './sources/mms.ts';
import { syncDecks } from './sources/atcf.ts';
import { syncStationLocations } from './islands.ts';
import { computeScores } from './calc/scores.ts';
import { computeOverview } from './calc/overview.ts';

// Pinned places and stations are backfilled from here, for model scores.
const BACKFILL_SINCE = Date.UTC(2026, 11, 5, 0) / 1000;
// Per location fetched: about 400 Open-Meteo calls a minute, under its 600-a-minute limit
// (a location with more than 10 variables counts as more than one call).
const BACKFILL_PACE_MS = 250;
// Longer than any job takes; a crashed instance's lease expires and another picks the job up.
const LEASE_S = 20 * 60;
const TICK_MS = 30_000;

interface Job {
  name: string;
  everyMin: number;
  stormEveryMin?: number;
  run: (db: DB) => Promise<number>; // number of new items stored
}

export function activeStormIds(db: DB, withinH = 18): string[] {
  return (db.prepare('SELECT id FROM storms WHERE last_seen > ?').all(nowS() - withinH * 3600) as { id: string }[]).map((r) => r.id);
}

/** Distance (km) from the nearest island to the nearest active storm's latest analysis position. */
export function nearestStormKm(db: DB): number | null {
  const pts = db
    .prepare(
      `SELECT p.lat, p.lon FROM advisory_points p JOIN advisories a ON a.id = p.advisory_id
       WHERE p.tau = 0 AND a.base_time = (SELECT MAX(base_time) FROM advisories a2 WHERE a2.storm_id = a.storm_id AND a2.agency = a.agency)
       AND a.storm_id IN (SELECT id FROM storms WHERE last_seen > ?)`,
    )
    .all(nowS() - 18 * 3600) as { lat: number; lon: number }[];
  if (!pts.length) return null;
  const isl = db.prepare('SELECT lat, lon FROM islands').all() as { lat: number; lon: number }[];
  let best = Infinity;
  for (const p of pts) for (const i of isl) best = Math.min(best, distanceKm(p, i));
  return best;
}

/**
 * How far back the island charts reach: the Maldives midnight of the day the first storm whose
 * forecast track comes within storm-mode range of an island formed, 12 h earlier so a model run
 * covers that midnight; at most a week back. Null when no storm comes near.
 */
export function stormBackfillSince(db: DB, now = nowS()): number | null {
  const isl = db.prepare('SELECT lat, lon FROM islands').all() as { lat: number; lon: number }[];
  const storms = db
    .prepare(
      `SELECT s.id, MIN(s.first_seen, COALESCE((SELECT MIN(run_time) FROM model_tracks WHERE storm_id = s.id AND model = 'BEST'), s.first_seen)) formed
       FROM storms s WHERE s.last_seen > ?`,
    )
    .all(now - 18 * 3600) as { id: string; formed: number }[];
  let first = Infinity;
  for (const st of storms) {
    const pts = db
      .prepare(
        `SELECT p.lat, p.lon FROM advisory_points p JOIN advisories a ON a.id = p.advisory_id
         WHERE a.storm_id = ? AND a.base_time = (SELECT MAX(base_time) FROM advisories WHERE storm_id = ?)`,
      )
      .all(st.id, st.id) as { lat: number; lon: number }[];
    if (pts.some((p) => isl.some((i) => distanceKm(p, i) <= config.stormModeKm))) first = Math.min(first, st.formed);
  }
  if (first === Infinity) return null;
  const midnight = Math.floor((first + MVT_OFFSET_S) / 86400) * 86400 - MVT_OFFSET_S;
  return Math.max(midnight - 12 * 3600, now - 7 * 86400);
}

export function stormMode(db: DB): boolean {
  const d = nearestStormKm(db);
  return d !== null && d <= config.stormModeKm;
}

const withStations = (f: (db: DB) => Promise<number>) => async (db: DB) => {
  const n = await f(db);
  syncStationLocations(db);
  return n;
};

/**
 * Fill the past the charts show. Idempotent: held runs are skipped, so each pass fetches only
 * what is missing, and a pass that runs out of time or hits an error is completed by the next.
 */
export async function runBackfill(db: DB, paceMs = BACKFILL_PACE_MS): Promise<number> {
  const now = nowS();
  const until = now + 15 * 60; // inside the job lease
  const storm = stormBackfillSince(db, now);
  const since = Math.min(BACKFILL_SINCE, storm ?? Infinity);
  let n = 0;
  // Measurements: fetched again only when the window reaches further back than before.
  if (since < Number(kvGet(db, 'backfilled_since') ?? Infinity)) {
    // The METAR service keeps about a week.
    n += await syncMetar(db, Math.min(168, Math.ceil((now - since) / 3600)));
    syncStationLocations(db);
    n += await syncTideGauges(db, Math.ceil((now - since) / 3600));
    kvSet(db, 'backfilled_since', String(since));
  }
  // Charts first: every location since the storm formed, one run per 12 h. Once the API's
  // per-minute limit refuses, the pass ends: the next one carries on from what is held.
  const steps = [
    () => (storm !== null ? backfill(db, 'atmos', storm, { all: true, minStepS: 12 * 3600, paceMs, until }) : Promise.resolve([])),
    () => (storm !== null ? backfillMarine(db, storm, paceMs) : Promise.resolve([])),
    () => backfill(db, 'atmos', since, { paceMs, until }),
  ];
  const results: SyncResult[] = [];
  for (const step of steps) {
    results.push(...(await step()));
    if (results.some((r) => r.rateLimited)) break;
  }
  n += results.filter((r) => r.newRun).length;
  const limited = results.find((r) => r.rateLimited);
  if (limited) throw new Error(`Open-Meteo rate limit reached at ${limited.model} after ${n} downloads; the next pass carries on`);
  const failed = results.filter((r) => r.error);
  if (failed.length) throw new Error(`${failed.length} backfill downloads failed (retried next pass): ${failed.slice(0, 3).map((f) => `${f.model}: ${f.error}`).join('; ')}`);
  return n;
}

export const JOBS: Job[] = [
  { name: 'mms', everyMin: 10, stormEveryMin: 5, run: (db) => syncMms(db) },
  { name: 'mms-rain', everyMin: 30, run: (db) => syncMmsRain(db) },
  // Regional text each pass; island forecasts only when the 'mms' job has seen a run not yet held.
  { name: 'mms-forecast', everyMin: 30, run: (db) => syncMmsForecasts(db) },
  { name: 'jtwc', everyMin: 10, stormEveryMin: 5, run: async (db) => (await syncJtwc(db)).newAdvisories },
  // IMD issues a bulletin every 3 hours in a storm; checked every 5 minutes then, so the newest one is
  // shown within minutes of being posted (only new PDFs are downloaded).
  { name: 'imd', everyMin: 30, stormEveryMin: 5, run: (db) => syncImd(db) },
  // Satellite estimates every 30 minutes, between the agencies' 3–6 hourly updates: the map's live
  // tracker, so checked every 5 minutes in a storm.
  { name: 'cimss-adt', everyMin: 30, stormEveryMin: 5, run: (db) => syncAdt(db) },
  { name: 'metar', everyMin: 10, stormEveryMin: 5, run: withStations((db) => syncMetar(db)) },
  { name: 'tide-gauges', everyMin: 10, stormEveryMin: 5, run: withStations((db) => syncTideGauges(db)) },
  { name: 'models', everyMin: 30, run: async (db) => (await syncAll(db, 'atmos')).filter((r) => r.newRun).length },
  { name: 'waves', everyMin: 30, run: async (db) => (await syncAll(db, 'marine')).filter((r) => r.newRun).length },
  { name: 'model-tracks', everyMin: 60, run: (db) => syncDecks(db, activeStormIds(db)) },
  { name: 'scores', everyMin: 30, run: (db) => Promise.resolve(computeScores(db)) },
  // Also rebuilt after any job that stores data; this keeps "now" moving when nothing arrives.
  { name: 'overview', everyMin: 10, run: (db) => refreshOverview(db) },
  { name: 'backfill', everyMin: 60, run: (db) => runBackfill(db) },
  {
    name: 'cleanup',
    everyMin: 60,
    run: (db) => {
      const t = nowS();
      db.prepare('DELETE FROM rate_limits WHERE reset_at <= ?').run(t);
      return Promise.resolve(0);
    },
  },
];

/** Atomically take a due job. True only for the one instance whose UPDATE changed the row. */
export function claim(db: DB, name: string, owner: string, now = nowS()): boolean {
  db.prepare('INSERT OR IGNORE INTO jobs (name, next_at) VALUES (?, 0)').run(name);
  const r = db
    .prepare(
      `UPDATE jobs SET lease_owner = ?, lease_until = ?
       WHERE name = ? AND next_at <= ? AND (lease_until IS NULL OR lease_until < ?)`,
    )
    .run(owner, now + LEASE_S, name, now, now);
  return Number(r.changes) === 1;
}

/** Release a job and set its next run; ignored if the lease was lost to another instance. */
export function release(db: DB, name: string, owner: string, nextAt: number) {
  db.prepare('UPDATE jobs SET next_at = ?, lease_owner = NULL, lease_until = NULL WHERE name = ? AND lease_owner = ?').run(nextAt, name, owner);
}

// One overview rebuild at a time in this process. Jobs that store data while one runs share a
// single rebuild after it, rather than each starting their own. Only saves work: the store itself
// keeps the newest overview when instances overlap.
let rebuilding: Promise<number> | null = null;
let again = false;
function refreshOverview(db: DB): Promise<number> {
  if (rebuilding) {
    again = true;
    return rebuilding;
  }
  rebuilding = (async () => {
    let n = 0;
    do {
      again = false;
      n = await computeOverview(db);
    } while (again);
    return n;
  })().finally(() => {
    rebuilding = null;
  });
  return rebuilding;
}

async function runJob(db: DB, job: Job): Promise<void> {
  const owner = config.instanceId;
  if (!claim(db, job.name, owner)) return;
  const started = nowS();
  const logId = Number(db.prepare('INSERT INTO ingest_log (job, started_at) VALUES (?, ?)').run(job.name, started).lastInsertRowid);
  try {
    const items = await job.run(db);
    db.prepare('UPDATE ingest_log SET finished_at = ?, ok = 1, items = ? WHERE id = ?').run(nowS(), items, logId);
    if (items > 0) {
      if (job.name !== 'overview') await refreshOverview(db);
      bumpDataVersion(db);
    }
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    db.prepare('UPDATE ingest_log SET finished_at = ?, ok = 0, message = ? WHERE id = ?').run(nowS(), msg, logId);
    console.error(`[${job.name}] ${msg}`);
  } finally {
    const every = stormMode(db) && job.stormEveryMin ? job.stormEveryMin : job.everyMin;
    release(db, job.name, owner, started + every * 60);
  }
}

/** Check for due jobs every 30 s. Returns a stop function that waits for running jobs. */
export function startScheduler(db: DB): () => Promise<void> {
  const running = new Set<Promise<void>>();
  let stopped = false;
  const tick = () => {
    for (const job of JOBS) {
      if (stopped) return;
      const p = runJob(db, job).finally(() => running.delete(p));
      running.add(p);
    }
  };
  tick();
  const timer = setInterval(tick, TICK_MS);
  return async () => {
    stopped = true;
    clearInterval(timer);
    // Hand our jobs back now so another instance can take them without waiting for the lease.
    db.prepare('UPDATE jobs SET lease_owner = NULL, lease_until = NULL WHERE lease_owner = ?').run(config.instanceId);
    await Promise.allSettled(running);
  };
}
