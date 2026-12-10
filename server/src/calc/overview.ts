// All-islands summary for the islands × time chart, map and lists. Too slow to build per
// request (every island's view), so the scheduler stores it and requests read the stored copy.
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import type { DB } from '../db.ts';
import { kvGet } from '../db.ts';
import { nowS } from '../time.ts';
import { resortPlaces } from '../islands.ts';
import { islandView, type Island } from './island.ts';

export interface IslandSummary {
  id: string;
  name: string;
  atoll: string;
  lat: number;
  lon: number;
  levels: number[];
  /** Levels in the forecast 6 h before the latest, hour by hour (empty if none). */
  prevLevels: number[];
  maxLevel: number;
  /** When the latest forecast was issued. */
  asOf: number | null;
  prevMaxLevel: number | null;
  prevAsOf: number | null;
  worst: { start: number; end: number } | null;
  /** Earliest start and latest end of the worst window on the 1-in-10 high values. */
  range: { start: number; end: number } | null;
  prevWorstStart: number | null;
  prevWorstEnd: number | null;
  hazards: ('storm' | 'wind' | 'rain' | 'sea')[];
  mms: string | null;
  closestKm: number | null;
  closestAt: number | null;
}

export interface ResortSummary extends IslandSummary {
  kind: 'resort' | 'airport';
  forecastKm: number;
  iata: string | null;
  icao: string | null;
}

/** `islands` holds the rows: inhabited islands, or in the resorts overview resorts and airports. */
export interface Overview<Row extends IslandSummary = IslandSummary> {
  generatedAt: number;
  latestRun: number;
  times: number[];
  islands: Row[];
}

export function buildOverview(db: DB, now = nowS()): Promise<Overview | null> {
  const ids = (db.prepare('SELECT id FROM islands ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  return summarize(db, ids, now);
}

/** The same summary for resorts and airports, each read at its own position and forecast location. */
export async function buildResortOverview(db: DB, now = nowS()): Promise<Overview<ResortSummary> | null> {
  const places = resortPlaces(db);
  const o = await summarize(db, places, now);
  if (!o) return null;
  const byId = new Map(places.map((p) => [p.id, p]));
  return {
    ...o,
    islands: o.islands.map((r) => {
      const p = byId.get(r.id)!;
      return { ...r, kind: p.kind, forecastKm: p.forecastKm, iata: p.iata, icao: p.icao };
    }),
  };
}

/**
 * Every place's view, one at a time. Requests are answered between places: built in one go it
 * froze the site for 16 s on the server (3.7 s on a fast laptop), several times an hour in storm mode.
 */
async function summarize(db: DB, places: (string | Island)[], now: number): Promise<Overview | null> {
  const islands: IslandSummary[] = [];
  let times: number[] = [];
  let latestRun = 0;
  for (const place of places) {
    await yieldToRequests();
    const v = islandView(db, place, now);
    if (!v) continue;
    times = v.times;
    latestRun = v.latestRun;
    const worst = v.impact.worst;
    // Every hazard that reached the island's level, strongest cause first.
    const by = v.impact.reason?.by ?? [];
    const hazards = [...new Set(by.map((k) => (k === 'gust' ? 'wind' : k)))];
    const closest = v.storms
      .map((s) => s.closest)
      .filter((c): c is NonNullable<typeof c> => c !== null)
      .sort((a, b) => a.km - b.km)[0];
    const prev = v.issues[1];
    islands.push({
      id: v.island.id,
      name: v.island.name,
      atoll: v.island.atoll,
      lat: v.island.lat,
      lon: v.island.lon,
      levels: v.impact.levels,
      prevLevels: v.impact.prevLevels,
      maxLevel: v.impact.maxLevel,
      asOf: v.issues[0]?.asOf ?? null,
      prevMaxLevel: prev ? prev.maxLevel : null,
      prevAsOf: prev ? prev.asOf : null,
      worst: worst ? { start: worst.start, end: worst.end } : null,
      range: v.impact.range,
      prevWorstStart: prev?.worstStart ?? null,
      prevWorstEnd: prev?.worstEnd ?? null,
      hazards,
      mms: v.topAlert?.level ?? null,
      closestKm: closest ? Math.round(closest.km) : null,
      closestAt: closest?.t ?? null,
    });
  }
  if (!islands.length) return null;
  // Order they are hit: earliest worst window first, then the most severe.
  islands.sort((a, b) => (a.worst?.start ?? Infinity) - (b.worst?.start ?? Infinity) || b.maxLevel - a.maxLevel || a.name.localeCompare(b.name));
  return { generatedAt: now, latestRun, times, islands };
}

/** Stores it unless a rebuild that started later has already stored its own: rebuilds now overlap. */
function storeIfNewer(db: DB, key: string, o: Overview) {
  db.prepare(
    `INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v
     WHERE json_extract(kv.v, '$.generatedAt') IS NULL OR json_extract(kv.v, '$.generatedAt') <= json_extract(excluded.v, '$.generatedAt')`,
  ).run(key, JSON.stringify(o));
}

export async function computeOverview(db: DB, now = nowS()): Promise<number> {
  const o = await buildOverview(db, now);
  if (o) storeIfNewer(db, 'overview', o);
  const r = await buildResortOverview(db, now);
  if (r) storeIfNewer(db, 'overview-resorts', r);
  return (o ? o.islands.length : 0) + (r ? r.islands.length : 0);
}

export function storedOverview(db: DB, which: 'islands' | 'resorts' = 'islands'): string | undefined {
  return kvGet(db, which === 'islands' ? 'overview' : 'overview-resorts');
}
