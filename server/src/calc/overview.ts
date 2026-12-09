// All-islands summary for the islands × time chart, map and lists. Too slow to build per
// request (every island's view), so the scheduler stores it and requests read the stored copy.
import type { DB } from '../db.ts';
import { kvGet, kvSet } from '../db.ts';
import { nowS } from '../time.ts';
import { islandView } from './island.ts';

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

export interface Overview {
  generatedAt: number;
  latestRun: number;
  times: number[];
  islands: IslandSummary[];
}

export function buildOverview(db: DB, now = nowS()): Overview | null {
  const ids = (db.prepare('SELECT id FROM islands ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  const islands: IslandSummary[] = [];
  let times: number[] = [];
  let latestRun = 0;
  for (const id of ids) {
    const v = islandView(db, id, now);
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

export function computeOverview(db: DB, now = nowS()): number {
  const o = buildOverview(db, now);
  if (o) kvSet(db, 'overview', JSON.stringify(o));
  return o ? o.islands.length : 0;
}

export function storedOverview(db: DB): string | undefined {
  return kvGet(db, 'overview');
}
