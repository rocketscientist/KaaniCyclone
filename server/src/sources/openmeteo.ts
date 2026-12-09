// Open-Meteo ingestion. For each model: read its metadata to learn the latest run time, and
// download that run only if we don't already have it. Downloads use the single-runs API with
// an explicit run time, so every stored value is tied to a known run; if a model isn't served
// there, fall back to the live API bracketed by two metadata reads (discarded if the run
// changed mid-download).
import type { DB } from '../db.ts';
import { tx, markSource } from '../db.ts';
import { ATMOS_VARS, MARINE_VARS, MODELS, WAVE_MODELS, config } from '../config.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { FetchError, fetchJson } from '../net.ts';
import { isoUtc, nowS, parseUtc } from '../time.ts';
import { pack, toSeries } from '../series.ts';

interface Meta {
  last_run_initialisation_time: number;
  last_run_availability_time: number;
  update_interval_seconds: number;
}

interface OmHourly {
  hourly?: Record<string, (number | null)[] | string[]>;
}

type Kind = 'atmos' | 'marine';

const HOSTS = {
  atmos: { meta: 'https://api.open-meteo.com/data', live: 'https://api.open-meteo.com/v1/forecast', single: 'https://single-runs-api.open-meteo.com/v1/forecast' },
  marine: { meta: 'https://marine-api.open-meteo.com/data', live: 'https://marine-api.open-meteo.com/v1/marine', single: 'https://single-runs-api.open-meteo.com/v1/marine' },
};

const BATCH = 40; // locations per request

export async function readMeta(kind: Kind, metaId: string): Promise<Meta> {
  const m = await fetchJson<Meta>(`${HOSTS[kind].meta}/${metaId}/static/meta.json`, { timeoutMs: 20_000, maxBytes: 64 * 1024 });
  if (typeof m.last_run_initialisation_time !== 'number') throw new Error(`no run time in ${metaId} metadata`);
  return m;
}

function locationsOf(db: DB) {
  return db.prepare('SELECT id, lat, lon FROM locations ORDER BY id').all() as { id: string; lat: number; lon: number }[];
}

function haveRun(db: DB, source: string, model: string, runTime: number): boolean {
  const r = db.prepare('SELECT complete FROM runs WHERE source = ? AND model = ? AND run_time = ?').get(source, model, runTime) as
    | { complete: number }
    | undefined;
  return !!r?.complete;
}

function buildUrl(base: string, kind: Kind, model: string, locs: { lat: number; lon: number }[], run?: number, pastDays?: number) {
  const vars = Object.keys(kind === 'atmos' ? ATMOS_VARS : MARINE_VARS).join(',');
  const p = new URLSearchParams({
    latitude: locs.map((l) => l.lat.toFixed(4)).join(','),
    longitude: locs.map((l) => l.lon.toFixed(4)).join(','),
    hourly: vars,
    models: model,
    timezone: 'GMT',
    wind_speed_unit: 'kmh',
  });
  if (run !== undefined) {
    p.set('run', isoUtc(run).slice(0, 16));
    p.set('forecast_hours', String(config.forecastHours));
  } else if (pastDays !== undefined) {
    p.set('past_days', String(pastDays));
    p.set('forecast_days', '1');
  } else {
    p.set('forecast_days', String(Math.ceil(config.forecastHours / 24) + 1));
  }
  return `${base}?${p.toString()}`;
}

/** Parse one location's hourly block into rows, keeping only valid times at or after the run time. */
export function parseHourly(
  block: OmHourly,
  varMap: Record<string, string>,
  model: string,
  runTime: number,
  horizonH: number,
): { t: number; variable: string; value: number }[] {
  const h = block.hourly;
  if (!h || !Array.isArray(h.time)) return [];
  const times = (h.time as string[]).map(parseUtc);
  const out: { t: number; variable: string; value: number }[] = [];
  for (const [omVar, code] of Object.entries(varMap)) {
    // Single-model requests name the series plainly; multi-model ones suffix the model id.
    const series = (h[omVar] ?? h[`${omVar}_${model}`]) as (number | null)[] | undefined;
    if (!series) continue;
    for (let i = 0; i < times.length; i++) {
      const v = series[i];
      const t = times[i];
      if (v === null || v === undefined || !Number.isFinite(v)) continue;
      if (t < runTime || t > runTime + horizonH * 3600) continue;
      out.push({ t, variable: code, value: v });
    }
  }
  return out;
}

async function downloadRun(
  db: DB,
  kind: Kind,
  model: string,
  runTime: number,
  metaId: string,
  useSingle: boolean,
  locFilter?: (id: string) => boolean,
  only?: Set<string>,
  paceMs = 0,
): Promise<number> {
  // A backfilled run covers only a subset of locations, so it is stored under its own
  // source name and never mistaken for a complete live run.
  const source = (kind === 'atmos' ? 'open-meteo' : 'open-meteo-marine') + (locFilter ? '-backfill' : '');
  const varMap = kind === 'atmos' ? ATMOS_VARS : MARINE_VARS;
  const locs = locationsOf(db).filter((l) => (!locFilter || locFilter(l.id)) && (!only || only.has(l.id)));
  if (locs.length === 0) throw new Error('no locations configured');
  const rows: { loc: string; t: number; variable: string; value: number }[] = [];
  for (let i = 0; i < locs.length; i += BATCH) {
    const batch = locs.slice(i, i + BATCH);
    const url = buildUrl(useSingle ? HOSTS[kind].single : HOSTS[kind].live, kind, model, batch, useSingle ? runTime : undefined);
    const res = await fetchJson<OmHourly | OmHourly[]>(url, { timeoutMs: 60_000 });
    const blocks = Array.isArray(res) ? res : [res];
    if (blocks.length !== batch.length) throw new Error(`expected ${batch.length} locations, got ${blocks.length}`);
    blocks.forEach((b, j) => {
      for (const r of parseHourly(b, varMap, model, runTime, config.forecastHours)) rows.push({ loc: batch[j].id, ...r });
    });
    if (paceMs) await sleep(batch.length * paceMs);
  }
  if (rows.length === 0) return 0;
  if (!useSingle) {
    // The live API serves "latest"; make sure the run didn't change while we downloaded.
    const after = await readMeta(kind, metaId);
    if (after.last_run_initialisation_time !== runTime) throw new Error('run changed during download; will retry');
  }
  storeRun(db, source, model, runTime, runTime, rows);
  return rows.length;
}

/** Store rows as one complete run: one hourly series per (location, variable) from `start`. */
function storeRun(db: DB, source: string, model: string, runTime: number, start: number, rows: { loc: string; t: number; variable: string; value: number }[]) {
  const groups = new Map<string, { loc: string; variable: string; points: { t: number; value: number }[] }>();
  for (const r of rows) {
    const k = `${r.loc}\u0000${r.variable}`;
    const g = groups.get(k) ?? { loc: r.loc, variable: r.variable, points: [] };
    g.points.push({ t: r.t, value: r.value });
    groups.set(k, g);
  }
  tx(db, () => {
    db.prepare('INSERT OR IGNORE INTO runs (source, model, run_time, fetched_at) VALUES (?, ?, ?, ?)').run(source, model, runTime, nowS());
    const { id } = db.prepare('SELECT id FROM runs WHERE source = ? AND model = ? AND run_time = ?').get(source, model, runTime) as { id: number };
    const ins = db.prepare('INSERT OR IGNORE INTO forecast_series (run_id, location_id, variable, start_time, step_s, data) VALUES (?, ?, ?, ?, 3600, ?)');
    for (const g of groups.values()) ins.run(id, g.loc, g.variable, start, pack(toSeries(g.points, start)));
    db.prepare('UPDATE runs SET complete = 1 WHERE id = ?').run(id);
  });
}

/** Fetch a model's run if new. Returns a short status line. */
export async function syncModel(
  db: DB,
  kind: Kind,
  model: { id: string; meta: string },
  runTime?: number,
  locFilter?: (id: string) => boolean,
  paceMs = 0,
): Promise<{ newRun: boolean; rows: number; runTime: number }> {
  const source = (kind === 'atmos' ? 'open-meteo' : 'open-meteo-marine') + (locFilter ? '-backfill' : '');
  const meta = runTime === undefined ? await readMeta(kind, model.meta) : undefined;
  const rt = runTime ?? meta!.last_run_initialisation_time;
  // A run we already hold completely (live) needs no backfill either.
  if (locFilter && haveRun(db, kind === 'atmos' ? 'open-meteo' : 'open-meteo-marine', model.id, rt)) return { newRun: false, rows: 0, runTime: rt };
  // A held run still lacks places pinned after it was stored; fetch it for those alone. Live
  // runs check pinned points only (cells and stations change only with the seed); a backfilled
  // run checks every location it covers, since a storm backfill widens a points-only one.
  let only: Set<string> | undefined;
  if (haveRun(db, source, model.id, rt)) {
    const missing = db
      .prepare(
        `SELECT l.id FROM locations l WHERE (? OR l.kind = 'point') AND NOT EXISTS (
           SELECT 1 FROM forecast_series f JOIN runs r ON r.id = f.run_id
           WHERE r.source = ? AND r.model = ? AND r.run_time = ? AND f.location_id = l.id)`,
      )
      .all(locFilter ? 1 : 0, source, model.id, rt) as { id: string }[];
    only = new Set(missing.map((m) => m.id).filter((id) => !locFilter || locFilter(id)));
    if (only.size === 0) return { newRun: false, rows: 0, runTime: rt };
  }
  // Wave models aren't served by the single-runs API, so they can only be fetched live.
  let rows = 0;
  if (kind === 'atmos') rows = await downloadRun(db, kind, model.id, rt, model.meta, true, locFilter, only, paceMs);
  if (rows === 0 && runTime === undefined) rows = await downloadRun(db, kind, model.id, rt, model.meta, false, locFilter, only);
  return { newRun: rows > 0, rows, runTime: rt };
}

export interface SyncResult {
  model: string;
  newRun: boolean;
  rows: number;
  runTime?: number;
  error?: string;
  /** The API refused for its per-minute limit: asking again in this pass only gets more refusals. */
  rateLimited?: boolean;
}

/** Check every model; download those with a new run. Failures are per-model and don't stop the rest. */
export async function syncAll(db: DB, kind: Kind): Promise<SyncResult[]> {
  const models = kind === 'atmos' ? MODELS : WAVE_MODELS;
  const out: SyncResult[] = [];
  for (const m of models) {
    const sourceKey = `${kind === 'atmos' ? 'model' : 'wave'}:${m.id}`;
    try {
      const r = await syncModel(db, kind, m);
      out.push({ model: m.id, ...r });
      markSource(db, sourceKey, true, { dataTime: r.runTime });
    } catch (e) {
      const msg = (e as Error).message;
      out.push({ model: m.id, newRun: false, rows: 0, error: msg });
      markSource(db, sourceKey, false, { error: msg });
    }
  }
  return out;
}

export interface BackfillOptions {
  /** Every location (a storm backfill); otherwise pinned places and stations only (enough to score models). */
  all?: boolean;
  /** Fetch runs at least this far apart, to spend fewer API calls on the past. */
  minStepS?: number;
  maxRunsPerModel?: number;
  /** Wait this long per location fetched, to stay under the API's per-minute limit. */
  paceMs?: number;
  /** Stop starting downloads after this time; the next pass carries on (held runs are skipped). */
  until?: number;
}

/** Backfill earlier atmosphere runs (newest first) back to `sinceS` from the single-runs API. */
export async function backfill(db: DB, kind: 'atmos', sinceS: number, o: BackfillOptions = {}): Promise<SyncResult[]> {
  const locFilter = o.all ? () => true : (id: string) => id.startsWith('point:') || id.startsWith('station:');
  const out: SyncResult[] = [];
  for (const m of MODELS) {
    try {
      const meta = await readMeta(kind, m.meta);
      const step = Math.max(meta.update_interval_seconds || 21600, o.minStepS ?? 0);
      let n = 0;
      for (let rt = meta.last_run_initialisation_time - step; rt >= sinceS && n < (o.maxRunsPerModel ?? 16); rt -= step, n++) {
        if (o.until && nowS() > o.until) return out;
        try {
          const r = await syncModel(db, kind, m, rt, locFilter, o.paceMs);
          out.push({ model: m.id, ...r });
        } catch (e) {
          if (e instanceof FetchError && e.status === 429) {
            out.push({ model: m.id, newRun: false, rows: 0, runTime: rt, error: e.message, rateLimited: true });
            return out;
          }
          // Some runs are missing from Open-Meteo's archive for good; asking again won't help.
          const gone = /model run is not available/.test((e as Error).message);
          out.push({ model: m.id, newRun: false, rows: 0, runTime: rt, ...(gone ? {} : { error: (e as Error).message }) });
        }
      }
    } catch (e) {
      const rateLimited = e instanceof FetchError && e.status === 429;
      out.push({ model: m.id, newRun: false, rows: 0, error: (e as Error).message, ...(rateLimited ? { rateLimited } : {}) });
      if (rateLimited) return out;
    }
  }
  return out;
}

/**
 * Wave and sea-level models are not in the single-runs API, so their past comes from the live
 * API's past days (Open-Meteo's record of each model's earlier runs). Stored as one run issued
 * now that holds only the hours from `sinceS` to now, so it never stands in for an earlier
 * forecast. Skipped for a model whose held series already reach back to `sinceS`.
 */
export async function backfillMarine(db: DB, sinceS: number, paceMs = 0): Promise<SyncResult[]> {
  const now = nowS();
  const runTime = now - (now % 3600);
  const start = sinceS - (sinceS % 3600);
  const locs = locationsOf(db);
  const out: SyncResult[] = [];
  for (const m of WAVE_MODELS) {
    const covered = db
      .prepare(
        `SELECT 1 FROM forecast_series f JOIN runs r ON r.id = f.run_id
         WHERE r.model = ? AND r.source IN ('open-meteo-marine', 'open-meteo-marine-backfill') AND f.start_time <= ? LIMIT 1`,
      )
      .get(m.id, start);
    if (covered || !locs.length) continue;
    try {
      const rows: { loc: string; t: number; variable: string; value: number }[] = [];
      for (let i = 0; i < locs.length; i += BATCH) {
        const batch = locs.slice(i, i + BATCH);
        const url = buildUrl(HOSTS.marine.live, 'marine', m.id, batch, undefined, Math.ceil((now - start) / 86400));
        const res = await fetchJson<OmHourly | OmHourly[]>(url, { timeoutMs: 60_000 });
        const blocks = Array.isArray(res) ? res : [res];
        if (blocks.length !== batch.length) throw new Error(`expected ${batch.length} locations, got ${blocks.length}`);
        blocks.forEach((b, j) => {
          for (const r of parseHourly(b, MARINE_VARS, m.id, start, (runTime - start) / 3600)) rows.push({ loc: batch[j].id, ...r });
        });
        if (paceMs) await sleep(batch.length * paceMs);
      }
      if (rows.length) storeRun(db, 'open-meteo-marine-backfill', m.id, runTime, start, rows);
      out.push({ model: m.id, newRun: rows.length > 0, rows: rows.length, runTime });
    } catch (e) {
      const rateLimited = e instanceof FetchError && e.status === 429;
      out.push({ model: m.id, newRun: false, rows: 0, error: (e as Error).message, ...(rateLimited ? { rateLimited } : {}) });
      if (rateLimited) return out;
    }
  }
  return out;
}
