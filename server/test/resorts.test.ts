import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDb } from '../src/db.ts';
import { distanceKm } from '../src/geo.ts';
import { pack } from '../src/series.ts';
import { RESORTS } from '../seed/resorts.ts';
import { assignLocations, loadIslands, loadResorts, slug, REUSE_KM } from '../src/islands.ts';
import { islandView } from '../src/calc/island.ts';
import { buildResortOverview } from '../src/calc/overview.ts';

test('resort and airport list: named, deduped, in the Maldives, ids unique and never an island’s', () => {
  const db = openMemoryDb();
  loadIslands(db);
  const islandIds = new Set((db.prepare('SELECT id FROM islands').all() as { id: string }[]).map((r) => r.id));
  assert.ok(RESORTS.some((r) => r.kind === 'resort') && RESORTS.some((r) => r.kind === 'airport'));
  const ids = new Set<string>();
  for (const r of RESORTS) {
    assert.ok(r.name.trim().length > 0, `${r.id} has a name`);
    assert.match(r.id, /^[a-z0-9-]{1,64}$/);
    assert.ok(!ids.has(r.id), `${r.id} is unique`);
    assert.ok(!islandIds.has(r.id), `${r.id} is not an island id (both open at /island/:id)`);
    ids.add(r.id);
    assert.ok(r.lat > -1 && r.lat < 7.3 && r.lon > 72.4 && r.lon < 74, `${r.name} lies in the Maldives`);
    assert.ok(r.atoll.length > 0);
  }
  for (const [i, a] of RESORTS.entries())
    for (const b of RESORTS.slice(i + 1)) {
      if (a.kind !== b.kind) continue;
      assert.ok(!(slug(a.name) === slug(b.name) && distanceKm(a, b) < 3), `${a.name} listed twice`);
      if (a.icao) assert.notEqual(a.icao, b.icao, `${a.icao} listed twice`);
    }
});

test('forecast location: nearest within the reuse distance; far places share one new location per grid cell', () => {
  const locs = [
    { id: 'cell:16:294', lat: 4.17, lon: 73.51 },
    { id: 'point:male', lat: 4.175, lon: 73.509 },
  ];
  const place = (id: string, lat: number, lon: number) => ({ id, name: id, kind: 'resort' as const, atoll: 'Kaafu', lat, lon, iata: null, icao: null, osm: '' });
  const { places, added } = assignLocations(
    [
      place('near', 4.18, 73.51), // about 1 km from point:male
      place('far-a', 4.45, 73.36), // about 35 km away, both in one 0.25° cell
      place('far-b', 4.47, 73.40),
      place('far-c', 4.80, 73.40), // another cell
    ],
    locs,
  );
  const by = new Map(places.map((p) => [p.id, p]));
  assert.equal(by.get('near')?.location_id, 'point:male');
  assert.ok((by.get('near')?.forecastKm ?? 99) < 1.5);
  assert.equal(by.get('far-a')?.location_id, by.get('far-b')?.location_id);
  assert.notEqual(by.get('far-a')?.location_id, by.get('far-c')?.location_id);
  assert.equal(added.length, 2);
  // A new location sits among its places, so none of them is further than the reuse distance from it here.
  for (const id of ['far-a', 'far-b', 'far-c']) assert.ok((by.get(id)?.forecastKm ?? 99) <= REUSE_KM, id);
  const a = added.find((l) => l.id === by.get('far-a')?.location_id);
  assert.ok(a && Math.abs(a.lat - 4.46) < 1e-9 && Math.abs(a.lon - 73.38) < 1e-9, 'new location at the centre of its places');
  assert.ok(added.every((l) => l.id.startsWith('resort:')), 'new locations are told apart from island cells');
});

test('a resort’s level comes from its forecast location, and storm distances from its own position', () => {
  const db = openMemoryDb();
  loadIslands(db);
  loadResorts(db);
  const kurumba = RESORTS.find((r) => r.id === 'kurumba-maldives');
  assert.ok(kurumba, 'fixture resort exists');
  const t0 = Date.UTC(2026, 11, 10, 0) / 1000;
  const v0 = islandView(db, kurumba.id, t0);
  assert.ok(v0, 'a resort opens like an island');
  assert.equal(v0.island.lat, kurumba.lat);
  assert.notEqual(v0.island.location_id, '');
  // A gale at the resort's forecast location.
  const run = Number(db.prepare(`INSERT INTO runs (source, model, run_time, fetched_at, complete) VALUES ('open-meteo', 'gfs_global', ?, ?, 1)`).run(t0 - 6 * 3600, t0).lastInsertRowid);
  const wind = new Float32Array(48).fill(75);
  db.prepare(`INSERT INTO forecast_series (run_id, location_id, variable, start_time, step_s, data) VALUES (?, ?, 'wind', ?, 3600, ?)`).run(run, v0.island.location_id, t0 - 6 * 3600, pack(wind));
  // A storm 200 km due east of the resort.
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(t0, t0);
  const adv = Number(db.prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, fetched_at, wind_avg_min, raw) VALUES ('JTWC', 'IO062026', '6', ?, ?, 1, '')`).run(t0, t0).lastInsertRowid);
  const east = { lat: kurumba.lat, lon: kurumba.lon + 200 / (111.2 * Math.cos((kurumba.lat * Math.PI) / 180)) };
  db.prepare('INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt, radii) VALUES (?, 0, ?, ?, ?, 50, ?)').run(adv, t0, east.lat, east.lon, '{}');
  const v = islandView(db, kurumba.id, t0);
  assert.ok(v);
  assert.ok(v.impact.maxLevel >= 1, 'the location’s gale sets the resort’s level');
  assert.equal(v.storms[0]?.now.distanceKm, Math.round(distanceKm(kurumba, east)));
  assert.equal(v.storms[0]?.now.bearingFromPlace, 'E');
});

test('resorts overview: one row per resort and airport, with kind, codes and forecast distance', async () => {
  const db = openMemoryDb();
  loadIslands(db);
  loadResorts(db);
  const t0 = Date.UTC(2026, 11, 10, 0) / 1000;
  const o = await buildResortOverview(db, t0);
  assert.ok(o);
  assert.equal(o.islands.length, RESORTS.length);
  const vrmm = o.islands.find((r) => r.icao === 'VRMM');
  assert.ok(vrmm);
  assert.equal(vrmm.kind, 'airport');
  assert.equal(vrmm.iata, 'MLE');
  assert.ok(vrmm.forecastKm >= 0 && vrmm.forecastKm <= REUSE_KM);
  for (const k of ['id', 'name', 'atoll', 'lat', 'lon', 'levels', 'prevLevels', 'maxLevel', 'worst', 'range', 'hazards', 'mms', 'kind', 'forecastKm', 'iata', 'icao'])
    assert.ok(k in vrmm, `row has ${k}`);
});

test('the island chart’s day view starts at midnight the day before, Maldives time', () => {
  const db = openMemoryDb();
  loadIslands(db);
  // Thu 10 Dec 02:30 in the Maldives (UTC+5).
  const now = Date.UTC(2026, 11, 9, 21, 30) / 1000;
  const v = islandView(db, 'male', now, 'today');
  assert.ok(v);
  assert.equal(v.times[0], Date.UTC(2026, 11, 8, 19) / 1000, 'Wed 9 Dec 00:00 MVT');
});

test('measured rain comes only from an MMS gauge within 15 km; a farther one is not this island’s rain', () => {
  const db = openMemoryDb();
  loadIslands(db);
  const now = Date.UTC(2026, 11, 9, 21, 30) / 1000;
  const hour = Math.floor(now / 3600) * 3600;
  const gauge = (id: string, name: string, lat: number, lon: number, mm: number) => {
    db.prepare(`INSERT INTO stations (source, station, name, lat, lon) VALUES ('mms', ?, ?, ?, ?)`).run(id, name, lat, lon);
    db.prepare(`INSERT INTO observations (source, station, obs_time, variable, value, fetched_at) VALUES ('mms', ?, ?, 'rain_1h', ?, ?)`).run(id, hour, mm, now);
  };
  // K. Dhiffushi, about 35 km from Malé: showers there say little about Malé.
  gauge('k-dhiffushi', 'K. Dhiffushi', 4.4419, 73.7136, 0.6);
  const far = islandView(db, 'male', now);
  assert.ok(far);
  assert.equal(far.rain.past.gauge, null);
  assert.equal(far.rain.past.measuredHours, 0);
  gauge('hulhumale', 'Hulhumalé', 4.215, 73.54, 9);
  const near = islandView(db, 'male', now);
  assert.ok(near);
  assert.equal(near.rain.past.gauge?.name, 'Hulhumalé');
  assert.ok((near.rain.past.gauge?.km ?? 99) <= 15);
  assert.equal(near.rain.past.measuredHours, 1);
});
