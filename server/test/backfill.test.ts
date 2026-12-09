import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDb } from '../src/db.ts';
import { backfill, backfillMarine } from '../src/sources/openmeteo.ts';
import { runBackfill, stormBackfillSince } from '../src/scheduler.ts';
import { isoUtc, nowS } from '../src/time.ts';

const H = 3600;
const hourOf = (t: number) => t - (t % H);

/** Answers Open-Meteo like the real API: one block per requested location, hourly from `from`. */
function omBlocks(u: URL, from: number, hours: number, vars: string[]) {
  const n = (u.searchParams.get('latitude') ?? '').split(',').length;
  const time = Array.from({ length: hours }, (_, i) => isoUtc(from + i * H).slice(0, 16));
  const hourly: Record<string, (string | number)[]> = { time };
  for (const v of vars) hourly[v] = time.map(() => 5);
  const block = { hourly };
  return n === 1 ? block : Array.from({ length: n }, () => block);
}

test('a failed backfill download is reported and fetched on the next pass', async () => {
  const db = openMemoryDb();
  db.prepare(`INSERT INTO locations (id, lat, lon, kind) VALUES ('point:male', 4.18, 73.51, 'point')`).run();
  const last = hourOf(nowS()) - (hourOf(nowS()) % (6 * H));
  let refused = 0;
  const fetchMock = mock.method(globalThis, 'fetch', (input: URL) => {
    const u = new URL(input);
    if (u.hostname === 'aviationweather.gov') return Promise.resolve(Response.json([]));
    if (u.hostname.includes('ioc-sealevel')) return Promise.resolve(Response.json([]));
    if (u.pathname.endsWith('meta.json')) return Promise.resolve(Response.json({ last_run_initialisation_time: last, update_interval_seconds: 6 * H }));
    // The API's per-minute limit refuses the first ICON request.
    if (u.searchParams.get('models') === 'icon_global' && refused++ === 0) return Promise.resolve(Response.json({ error: true, reason: 'Minutely API request limit exceeded' }, { status: 429 }));
    const run = Date.parse(`${u.searchParams.get('run')}Z`) / 1000;
    return Promise.resolve(Response.json(omBlocks(u, run, 6, ['wind_speed_10m'])));
  });
  try {
    await assert.rejects(runBackfill(db, 0), /icon_global/);
    // Newest first, so the refused request was the run before the latest.
    const held = () => !!db.prepare(`SELECT 1 FROM runs WHERE model = 'icon_global' AND run_time = ?`).get(last - 6 * H);
    assert.equal(held(), false);
    await runBackfill(db, 0);
    assert.equal(held(), true, 'the refused ICON run is fetched on the next pass');
  } finally {
    fetchMock.mock.restore();
  }
});

test('a storm backfill fills every location, including those a held run lacks', async () => {
  const db = openMemoryDb();
  const last = Date.UTC(2026, 11, 9, 6) / 1000;
  const rt = last - 12 * H;
  db.prepare(`INSERT INTO locations (id, lat, lon, kind) VALUES ('point:male', 4.18, 73.51, 'point'), ('cell:4:73', 4.0, 73.5, 'cell')`).run();
  // Held from the earlier points-only backfill.
  const run = Number(db.prepare(`INSERT INTO runs (source, model, run_time, fetched_at, complete) VALUES ('open-meteo-backfill', 'gfs_global', ?, ?, 1)`).run(rt, rt).lastInsertRowid);
  db.prepare(`INSERT INTO forecast_series (run_id, location_id, variable, start_time, step_s, data) VALUES (?, 'point:male', 'wind', ?, 3600, ?)`).run(run, rt, new Uint8Array(8));
  const fetchMock = mock.method(globalThis, 'fetch', (input: URL) => {
    const u = new URL(input);
    if (u.pathname.endsWith('meta.json')) return Promise.resolve(Response.json({ last_run_initialisation_time: last, update_interval_seconds: 6 * H }));
    const r = Date.parse(`${u.searchParams.get('run')}Z`) / 1000;
    return Promise.resolve(Response.json(omBlocks(u, r, 6, ['wind_speed_10m'])));
  });
  try {
    await backfill(db, 'atmos', rt, { all: true, minStepS: 12 * H });
  } finally {
    fetchMock.mock.restore();
  }
  const got = db.prepare(`SELECT COUNT(*) n FROM forecast_series f JOIN runs r ON r.id = f.run_id WHERE r.model = 'gfs_global' AND r.run_time = ? AND f.location_id = 'cell:4:73'`).get(rt) as { n: number };
  assert.equal(got.n, 1, 'the cell gets the held run');
});

test('wave models get their past from the live API once, as hours up to now only', async () => {
  const db = openMemoryDb();
  db.prepare(`INSERT INTO locations (id, lat, lon, kind) VALUES ('cell:4:73', 4.0, 73.5, 'cell')`).run();
  const since = hourOf(nowS()) - 30 * H;
  let calls = 0;
  const fetchMock = mock.method(globalThis, 'fetch', (input: URL) => {
    const u = new URL(input);
    calls++;
    assert.equal(u.searchParams.get('past_days'), '2');
    // Two past days plus one forecast day, from midnight UTC.
    const from = Math.floor((nowS() - 2 * 86400) / 86400) * 86400;
    return Promise.resolve(Response.json(omBlocks(u, from, 72, ['wave_height', 'sea_level_height_msl'])));
  });
  try {
    await backfillMarine(db, since);
    const first = calls;
    await backfillMarine(db, since);
    assert.equal(calls, first, 'a covered model is not fetched again');
  } finally {
    fetchMock.mock.restore();
  }
  const s = db
    .prepare(`SELECT f.start_time s, length(f.data) / 4 n, r.run_time rt FROM forecast_series f JOIN runs r ON r.id = f.run_id WHERE r.source = 'open-meteo-marine-backfill' AND r.model = 'ecmwf_wam025' AND f.variable = 'hs'`)
    .get() as { s: number; n: number; rt: number };
  assert.equal(s.s, since, 'starts at the backfill start');
  assert.ok(s.s + (s.n - 1) * H <= s.rt, 'holds no hour after it was fetched');
});

test('the storm backfill starts before the Maldives midnight of the formation of a storm coming near', () => {
  const db = openMemoryDb();
  const now = Date.UTC(2026, 11, 9, 15) / 1000;
  db.prepare(`INSERT INTO islands (id, name, atoll, lat, lon, source, location_id) VALUES ('male', 'Malé', 'Kaafu', 4.18, 73.51, 'test', 'point:male')`).run();
  const storm = (id: string, formed: number, lat: number, lon: number) => {
    db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES (?, ?, 'NIO', ?, ?)`).run(id, id, now - 3 * H, now);
    db.prepare(`INSERT INTO model_tracks (storm_id, model, run_time, tau, lat, lon, source, fetched_at) VALUES (?, 'BEST', ?, 0, ?, ?, 'atcf-b', ?)`).run(id, formed, lat + 1, lon + 4, now);
    const adv = Number(db.prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, fetched_at, wind_avg_min, raw) VALUES ('JTWC', ?, '6', ?, ?, 1, '')`).run(id, now - 3 * H, now).lastInsertRowid);
    db.prepare(`INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon) VALUES (?, 0, ?, ?, ?), (?, 48, ?, ?, ?)`).run(adv, now - 3 * H, lat + 1, lon + 4, adv, now + 45 * H, lat, lon);
  };
  storm('KAANI', Date.UTC(2026, 11, 8, 6) / 1000, 3.0, 73.5); // passes the Maldives
  storm('FAR', Date.UTC(2026, 11, 3, 6) / 1000, -12, 60); // never comes near
  // Maldives midnight of 8 Dec is 7 Dec 19:00 UTC; 12 h earlier so a run covers it.
  assert.equal(stormBackfillSince(db, now), Date.UTC(2026, 11, 7, 7) / 1000);
});

test('a run the API does not hold is skipped, not reported as a failure every pass', async () => {
  const db = openMemoryDb();
  db.prepare(`INSERT INTO locations (id, lat, lon, kind) VALUES ('point:male', 4.18, 73.51, 'point')`).run();
  const last = Date.UTC(2026, 11, 9, 6) / 1000;
  const fetchMock = mock.method(globalThis, 'fetch', (input: URL) => {
    const u = new URL(input);
    if (u.pathname.endsWith('meta.json')) return Promise.resolve(Response.json({ last_run_initialisation_time: last, update_interval_seconds: 6 * H }));
    if (u.searchParams.get('models') === 'jma_gsm')
      return Promise.resolve(Response.json({ error: true, reason: 'The requested model run is not available. Model: jma_gsm, run: 2026-12-09T00:00Z' }, { status: 400 }));
    const run = Date.parse(`${u.searchParams.get('run')}Z`) / 1000;
    return Promise.resolve(Response.json(omBlocks(u, run, 6, ['wind_speed_10m'])));
  });
  try {
    const r = await backfill(db, 'atmos', last - 6 * H);
    assert.deepEqual(r.filter((x) => x.error), []);
    assert.ok(r.some((x) => x.model === 'jma_gsm' && !x.newRun));
  } finally {
    fetchMock.mock.restore();
  }
});

test('the API’s rate limit ends the pass at once; the next pass carries on', async () => {
  const db = openMemoryDb();
  db.prepare(`INSERT INTO locations (id, lat, lon, kind) VALUES ('point:male', 4.18, 73.51, 'point')`).run();
  const last = hourOf(nowS()) - (hourOf(nowS()) % (6 * H));
  let runRequests = 0;
  const fetchMock = mock.method(globalThis, 'fetch', (input: URL) => {
    const u = new URL(input);
    if (u.hostname === 'aviationweather.gov') return Promise.resolve(Response.json([]));
    if (u.hostname.includes('ioc-sealevel')) return Promise.resolve(Response.json([]));
    if (u.pathname.endsWith('meta.json')) return Promise.resolve(Response.json({ last_run_initialisation_time: last, update_interval_seconds: 6 * H }));
    runRequests++;
    return Promise.resolve(Response.json({ error: true, reason: 'Minutely API request limit exceeded' }, { status: 429 }));
  });
  try {
    await assert.rejects(runBackfill(db, 0), /rate limit/);
    assert.equal(runRequests, 1, 'no more downloads once the API says to slow down');
  } finally {
    fetchMock.mock.restore();
  }
});
