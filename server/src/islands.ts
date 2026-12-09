// Islands and forecast locations. Island coordinates come from OpenStreetMap (matched via the
// Wikipedia list of inhabited islands and Wikidata); see server/seed/islands.json.
// Islands within one grid cell share a forecast location, except pinned places, which get
// their own exact point. Resorts and airports (server/seed/resorts.ts) read the nearest of those.
import { readFileSync } from 'node:fs';
import type { DB } from './db.ts';
import { tx } from './db.ts';
import { config } from './config.ts';
import { distanceKm } from './geo.ts';
import { RESORTS, type SeedPlace } from '../seed/resorts.ts';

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

// A resort or airport reads the forecast of the nearest island location (shared cell or pinned point)
// within this distance. The models' grids are 9 to 28 km, so 15 km is within about half a grid box of the
// coarser ones, and no further than islands sharing a 0.25° cell already are from its centre.
export const REUSE_KM = 15;

export interface Place extends SeedPlace {
  location_id: string;
  /** From the place to the point its forecast is read at. */
  forecastKm: number;
}
type Loc = { id: string; lat: number; lon: number };

/**
 * Each place's forecast location: the nearest of `locs` within REUSE_KM; places further from all of
 * them share a new location per 0.25° cell, at the centre of those places. Pure, so every instance and
 * every request maps the same way from the same island locations.
 */
export function assignLocations(places: SeedPlace[], locs: Loc[]): { places: Place[]; added: Loc[] } {
  const nearest = (p: SeedPlace) => locs.reduce<{ l: Loc; km: number } | null>((m, l) => {
    const km = distanceKm(p, l);
    return !m || km < m.km ? { l, km } : m;
  }, null);
  const own = (p: SeedPlace) => `resort:${cellKey(p.lat, p.lon)}`;
  const near = places.map((p) => ({ p, n: nearest(p) }));
  const groups = new Map<string, SeedPlace[]>();
  for (const { p, n } of near) if (!n || n.km > REUSE_KM) groups.set(own(p), [...(groups.get(own(p)) ?? []), p]);
  const mean = (g: SeedPlace[], k: 'lat' | 'lon') => +(g.reduce((s, p) => s + p[k], 0) / g.length).toFixed(4);
  const added = [...groups].map(([id, g]) => ({ id, lat: mean(g, 'lat'), lon: mean(g, 'lon') }));
  const byId = new Map(added.map((l) => [l.id, l]));
  return {
    places: near.map(({ p, n }) => {
      const l = n && n.km <= REUSE_KM ? n.l : byId.get(own(p))!;
      return { ...p, location_id: l.id, forecastKm: Math.round(distanceKm(p, l) * 10) / 10 };
    }),
    added,
  };
}

/** Island locations a resort may share. Stations are left out: they appear only once a feed has reported. */
function islandLocations(db: DB): Loc[] {
  return db.prepare(`SELECT id, lat, lon FROM locations WHERE kind IN ('cell', 'point') AND id NOT LIKE 'resort:%'`).all() as Loc[];
}

export function resortPlaces(db: DB): Place[] {
  return assignLocations(RESORTS, islandLocations(db)).places;
}

/** Add the forecast locations of resorts far from every island. Kind 'point', so a run already held
 *  is fetched again for them rather than waiting for the next one. Run after loadIslands. */
export function loadResorts(db: DB): number {
  const { added } = assignLocations(RESORTS, islandLocations(db));
  const up = db.prepare(`INSERT INTO locations (id, lat, lon, kind) VALUES (?, ?, ?, 'point') ON CONFLICT(id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon`);
  tx(db, () => {
    for (const l of added) up.run(l.id, l.lat, l.lon);
  });
  return added.length;
}
