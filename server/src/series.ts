// Packing and reading forecast series (hourly float32 blobs).
import type { DB } from './db.ts';

export function pack(values: Float32Array): Uint8Array {
  // Float32Array is platform-endian; all supported targets (x86-64, arm64) are little-endian.
  return new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
}

export function unpack(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob); // align
  return new Float32Array(copy.buffer, 0, copy.byteLength / 4);
}

/** Build an hourly series from (t, v) points starting at start. Missing hours are NaN. */
export function toSeries(points: { t: number; value: number }[], start: number, step = 3600): Float32Array {
  let maxI = -1;
  for (const p of points) maxI = Math.max(maxI, Math.round((p.t - start) / step));
  const out = new Float32Array(maxI + 1).fill(NaN);
  for (const p of points) {
    const i = Math.round((p.t - start) / step);
    if (i >= 0) out[i] = p.value;
  }
  return out;
}

export interface Series {
  runId: number;
  model: string;
  source: string;
  runTime: number;
  start: number;
  step: number;
  values: Float32Array;
}

/** Value at time t, or NaN. */
export function at(s: Series, t: number): number {
  const i = (t - s.start) / s.step;
  if (!Number.isInteger(i) || i < 0 || i >= s.values.length) return NaN;
  return s.values[i];
}

/** Series of one variable at one location, newest run first, optionally limited per model. */
export function loadSeries(
  db: DB,
  locationId: string,
  variable: string,
  opts: { sources?: string[]; sinceRun?: number; perModel?: number } = {},
): Series[] {
  const sources = opts.sources ?? ['open-meteo', 'open-meteo-marine', 'open-meteo-backfill', 'open-meteo-marine-backfill'];
  const rows = db
    .prepare(
      `SELECT r.id, r.model, r.source, r.run_time, s.start_time, s.step_s, s.data
       FROM forecast_series s JOIN runs r ON r.id = s.run_id
       WHERE s.location_id = ? AND s.variable = ? AND r.complete = 1 AND r.run_time >= ?
         AND r.source IN (${sources.map(() => '?').join(',')})
       ORDER BY r.run_time DESC`,
    )
    .all(locationId, variable, opts.sinceRun ?? 0, ...sources) as {
    id: number;
    model: string;
    source: string;
    run_time: number;
    start_time: number;
    step_s: number;
    data: Uint8Array;
  }[];
  const count = new Map<string, number>();
  const out: Series[] = [];
  for (const r of rows) {
    const c = count.get(r.model) ?? 0;
    if (opts.perModel !== undefined && c >= opts.perModel) continue;
    // Prefer the live (all-location) copy of a run if both exist.
    if (out.some((s) => s.model === r.model && s.runTime === r.run_time)) continue;
    count.set(r.model, c + 1);
    out.push({ runId: r.id, model: r.model, source: r.source, runTime: r.run_time, start: r.start_time, step: r.step_s, values: unpack(r.data) });
  }
  return out;
}
