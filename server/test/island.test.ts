import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDb } from '../src/db.ts';
import { stormViews } from '../src/calc/island.ts';
import { bearingDeg, compass16 } from '../src/geo.ts';

test('storm "now" direction is the bearing to the current centre, not to closest approach', () => {
  const db = openMemoryDb();
  const t0 = Date.UTC(2026, 11, 9, 12) / 1000;
  const male = { lat: 4.17, lon: 73.51 };
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(t0, t0);
  const adv = Number(
    db
      .prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, fetched_at, wind_avg_min, raw) VALUES ('JTWC', 'IO062026', '6', ?, ?, 1, '')`)
      .run(t0, t0).lastInsertRowid,
  );
  const ins = db.prepare('INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt, radii) VALUES (?, ?, ?, ?, ?, ?, ?)');
  // South-east of Malé now, passing due south of it 36 h later.
  ins.run(adv, 0, t0, 1.4, 78.1, 50, '{}');
  ins.run(adv, 36, t0 + 36 * 3600, 1.6, 73.5, 55, '{}');
  ins.run(adv, 72, t0 + 72 * 3600, 1.8, 69.0, 50, '{}');

  const [v] = stormViews(db, male, t0);
  assert.ok(v);
  assert.equal(v.now.bearingFromPlace, compass16(bearingDeg(male, { lat: 1.4, lon: 78.1 })));
  assert.equal(v.closest?.direction, 'S');
});
