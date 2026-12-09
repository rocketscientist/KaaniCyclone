// Islands and forecast locations. Island coordinates come from OpenStreetMap (matched via the
// Wikipedia list of inhabited islands and Wikidata); see server/seed/islands.json.
// Islands within one grid cell share a forecast location, except pinned places, which get
// their own exact point.
import { readFileSync } from 'node:fs';
import type { DB } from './db.ts';
import { tx } from './db.ts';
import { config } from './config.ts';

interface SeedIsland {
  name: string;
  atoll: string;
  lat: number;
  lon: number;
  osm_id: string;
}

export const slug = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

export function cellKey(lat: number, lon: number, deg = config.cellDeg): string {
  const i = Math.floor(lat / deg);
  const j = Math.floor(lon / deg);
  return `cell:${i}:${j}`;
}

// Default watch list until the user sets their own (labels are island names only).
const DEFAULT_PLACES: [string, string][] = [
  ['Malé', 'Malé City'],
  ['Hulhumalé', 'Malé City'],
  ['Feydhoo', 'Addu'],
  ['Fuvahmulah', 'Fuvahmulah'],
  ['Villimalé (formerly known as Villingili)', 'Malé City'],
];

/**
 * Forecast points at observing stations, so models can be scored against measurements there.
 * Coordinates come from the stations table (as published by aviationweather.gov and IOC).
 */
export function syncStationLocations(db: DB): number {
  const rows = db
    .prepare(`SELECT source, station, lat, lon FROM stations WHERE lat IS NOT NULL AND lon IS NOT NULL`)
    .all() as { source: string; station: string; lat: number; lon: number }[];
  const up = db.prepare('INSERT INTO locations (id, lat, lon, kind) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon');
  for (const r of rows) up.run(`station:${r.source}:${r.station}`, r.lat, r.lon, 'station');
  return rows.length;
}

export function loadIslands(db: DB, seedPath = new URL('../seed/islands.json', import.meta.url)) {
  const seed = JSON.parse(readFileSync(seedPath, 'utf8')) as SeedIsland[];
  const used = new Set<string>();
  const rows = seed.map((s) => {
    let id = slug(s.name);
    if (used.has(id)) id = `${id}-${slug(s.atoll)}`;
    used.add(id);
    return { ...s, id };
  });
  tx(db, () => {
    const hasPlaces = (db.prepare('SELECT COUNT(*) n FROM places').get() as { n: number }).n > 0;
    if (!hasPlaces) {
      const ins = db.prepare('INSERT OR IGNORE INTO places (island_id, label, sort) VALUES (?, ?, ?)');
      DEFAULT_PLACES.forEach(([name, atoll], i) => {
        const r = rows.find((x) => x.name === name && x.atoll === atoll);
        if (r) {
          // islands row must exist first for the FK
          db.prepare('INSERT OR IGNORE INTO islands (id, name, atoll, lat, lon, source, location_id) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            r.id, r.name, r.atoll, r.lat, r.lon, `osm:${r.osm_id}`, `point:${r.id}`,
          );
          ins.run(r.id, r.name, i);
        }
      });
    }
    const pinned = new Set((db.prepare('SELECT island_id FROM places').all() as { island_id: string }[]).map((p) => p.island_id));
    // Cell centroids from member islands.
    const cells = new Map<string, { lat: number; lon: number; n: number }>();
    for (const r of rows) {
      if (pinned.has(r.id)) continue;
      const k = cellKey(r.lat, r.lon);
      const c = cells.get(k) ?? { lat: 0, lon: 0, n: 0 };
      c.lat += r.lat;
      c.lon += r.lon;
      c.n++;
      cells.set(k, c);
    }
    const upLoc = db.prepare('INSERT INTO locations (id, lat, lon, kind) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon');
    for (const [k, c] of cells) upLoc.run(k, +(c.lat / c.n).toFixed(4), +(c.lon / c.n).toFixed(4), 'cell');
    const upIsl = db.prepare(
      `INSERT INTO islands (id, name, atoll, lat, lon, source, location_id) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon, location_id = excluded.location_id`,
    );
    for (const r of rows) {
      const loc = pinned.has(r.id) ? `point:${r.id}` : cellKey(r.lat, r.lon);
      if (pinned.has(r.id)) upLoc.run(loc, r.lat, r.lon, 'point');
      upIsl.run(r.id, r.name, r.atoll, r.lat, r.lon, `osm:${r.osm_id}`, loc);
    }
  });
  return rows.length;
}
