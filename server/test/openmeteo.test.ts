import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDb } from '../src/db.ts';
import { syncModel } from '../src/sources/openmeteo.ts';
import { isoUtc } from '../src/time.ts';

test('a stored run is fetched again for forecast points added after it was stored', async () => {
  const db = openMemoryDb();
  const rt = Date.UTC(2026, 11, 9, 0) / 1000;
  db.prepare(`INSERT INTO locations (id, lat, lon, kind) VALUES ('point:male', 4.18, 73.51, 'point'), ('point:hulhumale', 4.21, 73.54, 'point')`).run();
  // The run was stored when only Malé was a forecast point.
  const run = Number(db.prepare(`INSERT INTO runs (source, model, run_time, fetched_at, complete) VALUES ('open-meteo', 'gfs_global', ?, ?, 1)`).run(rt, rt).lastInsertRowid);
  db.prepare(`INSERT INTO forecast_series (run_id, location_id, variable, start_time, step_s, data) VALUES (?, 'point:male', 'wind', ?, 3600, ?)`).run(run, rt, new Uint8Array(8));

  const asked: number[] = [];
  const fetchMock = mock.method(globalThis, 'fetch', (input: URL) => {
    const u = new URL(input);
    if (u.pathname.endsWith('meta.json')) return Promise.resolve(Response.json({ last_run_initialisation_time: rt }));
    const n = (u.searchParams.get('latitude') ?? '').split(',').length;
    asked.push(n);
    const block = { hourly: { time: [isoUtc(rt).slice(0, 16), isoUtc(rt + 3600).slice(0, 16)], wind_speed_10m: [10, 12] } };
    return Promise.resolve(Response.json(n === 1 ? block : Array.from({ length: n }, () => block)));
  });
  try {
    await syncModel(db, 'atmos', { id: 'gfs_global', meta: 'ncep_gfs013' });
  } finally {
    fetchMock.mock.restore();
  }

  const got = db.prepare(`SELECT COUNT(*) n FROM forecast_series WHERE run_id = ? AND location_id = 'point:hulhumale'`).get(run) as { n: number };
  assert.equal(got.n, 1, 'Hulhumalé should get this run');
  assert.deepEqual(asked, [1], 'only the missing point is downloaded');
});
