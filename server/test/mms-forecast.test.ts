import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openMemoryDb, type DB } from '../src/db.ts';
import { syncMms, syncMmsForecasts, parseTides, parseIslandForecast, mmsIslandView, TIDE_GAUGE_MAX_KM } from '../src/sources/mms.ts';

// Saved from interlink.meteorology.gov.mv on 9 Dec 2026, trimmed.
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const DASHBOARD = fixture('mms-dashboard.json');
const ISLAND = fixture('mms-dashboard-island-L.Gan.json') as { current: { location: { id: string; label: string } } };
const GENERAL = fixture('mms-general.json');
const ISLANDS = fixture('mms-islands.json');

// Readings in the fixture were taken at 23:07:30 Maldives time.
const READ_AT = Date.parse('2026-12-09T23:07:30+05:00') / 1000;
const MALE = { id: 'male', name: 'Malé', atoll: 'Malé City', lat: 4.177988, lon: 73.510739 };
const FEYDHOO = { id: 'feydhoo', name: 'Feydhoo', atoll: 'Addu', lat: -0.680917, lon: 73.136209 };
const FUVAHMULAH = { id: 'fuvahmulah', name: 'Fuvahmulah', atoll: 'Fuvahmulah', lat: -0.300525, lon: 73.425499 };

function withIslands(db: DB, places: { id: string; name: string; atoll: string; lat: number; lon: number }[], others: typeof places = []) {
  const ins = db.prepare(`INSERT INTO islands (id, name, atoll, lat, lon, source, location_id) VALUES (?, ?, ?, ?, ?, 'test', ?)`);
  for (const i of [...places, ...others]) ins.run(i.id, i.name, i.atoll, i.lat, i.lon, `point:${i.id}`);
  places.forEach((p, k) => db.prepare('INSERT INTO places (island_id, label, sort) VALUES (?, ?, ?)').run(p.id, p.name, k));
}

/** Answer each MMS address from the fixtures, recording what was asked. */
function mockMms(calls: string[]) {
  return mock.method(globalThis, 'fetch', (input: URL | string) => {
    const u = new URL(String(input));
    calls.push(`${u.pathname}${u.search}`);
    if (u.pathname === '/api/dashboard' && !u.search) return Promise.resolve(Response.json(DASHBOARD));
    if (u.pathname === '/api/dashboard') {
      const id = u.searchParams.get('island') ?? '';
      return Promise.resolve(Response.json({ ...ISLAND, current: { ...ISLAND.current, location: { ...ISLAND.current.location, id, label: id.replace('.', '. ') } } }));
    }
    if (u.pathname === '/api/general') return Promise.resolve(Response.json(GENERAL));
    if (u.pathname === '/api/islands') return Promise.resolve(Response.json(ISLANDS));
    return Promise.resolve(new Response('not found', { status: 404 }));
  });
}

test('tide gauges: each station as MMS gives it, and a malformed one is left out', () => {
  const t = parseTides((DASHBOARD as { tideSeries: Record<string, unknown> }).tideSeries);
  assert.deepEqual([...t.keys()], ['hanimaadhoo', 'hulhule', 'gan']);
  const h = t.get('hulhule')!;
  assert.equal(h.name, 'Malé (Hulhulé)');
  assert.deepEqual(h.latest, { time: READ_AT, level: 0.065, predicted: 0.112, residual: -0.047, stale: false });
  assert.deepEqual(h.next_high, { time: Date.parse('2026-12-10T01:46:00+05:00') / 1000, level: 0.397 });
  assert.equal(parseTides({ x: { name: 'X', datum: 'chart datum', latest: null, observed: [] } }).size, 0, 'only levels about MSL are taken');
  assert.equal(parseTides({ 'bad id!': (DASHBOARD as { tideSeries: Record<string, unknown> }).tideSeries.gan }).size, 0);
});

test('tide gauges: the alert fetch stores measured level and surge (measured minus predicted tide) with no extra request', async () => {
  const db = openMemoryDb();
  const calls: string[] = [];
  const f = mockMms(calls);
  try {
    await syncMms(db);
  } finally {
    f.mock.restore();
  }
  assert.deepEqual(calls, ['/api/dashboard']);
  const surge = db.prepare(`SELECT station, obs_time t, value v FROM observations WHERE source = 'mms' AND variable = 'tide_residual' ORDER BY station`).all();
  assert.deepEqual(surge.map((r) => ({ ...r })), [
    { station: 'gan', t: READ_AT, v: -0.001 },
    { station: 'hanimaadhoo', t: READ_AT, v: -0.006 },
    { station: 'hulhule', t: READ_AT, v: -0.047 },
  ]);
  const levels = db.prepare(`SELECT COUNT(*) n FROM observations WHERE source = 'mms' AND station = 'hulhule' AND variable = 'sea_level'`).get() as { n: number };
  assert.equal(levels.n, 5, 'four 20-minute observations and the latest reading');
  // Fetching the same response again adds nothing.
  const again = mockMms([]);
  try {
    await syncMms(db);
  } finally {
    again.mock.restore();
  }
  assert.equal((db.prepare(`SELECT COUNT(*) n FROM observations WHERE source = 'mms'`).get() as { n: number }).n, 18);
});

test('island view: sea level from the gauge within reach, stale readings flagged, none invented', async () => {
  const db = openMemoryDb();
  const f = mockMms([]);
  try {
    await syncMms(db);
  } finally {
    f.mock.restore();
  }
  const male = mmsIslandView(db, MALE, READ_AT + 300).seaLevel;
  assert.deepEqual(male, {
    station: 'hulhule',
    name: 'Malé (Hulhulé)',
    km: 2,
    t: READ_AT,
    level: 0.065,
    residual: -0.047,
    stale: false,
    nextHigh: { t: Date.parse('2026-12-10T01:46:00+05:00') / 1000, level: 0.397 },
  });
  assert.equal(mmsIslandView(db, FEYDHOO, READ_AT + 300).seaLevel?.station, 'gan');
  // Fuvahmulah faces the open ocean about 50 km from the Gan gauge, beyond the cut-off.
  assert.ok(TIDE_GAUGE_MAX_KM < 50);
  assert.equal(mmsIslandView(db, FUVAHMULAH, READ_AT + 300).seaLevel, null);
  // An hour on with no new reading: the last one is reported as stale, with no surge value.
  const late = mmsIslandView(db, MALE, READ_AT + 3600).seaLevel!;
  assert.equal(late.stale, true);
  assert.equal(late.t, READ_AT);
  assert.equal(late.residual, null);
  assert.equal(late.level, null);
  // After the high tide has passed it is no longer "next".
  assert.equal(mmsIslandView(db, MALE, Date.parse('2026-12-10T02:00:00+05:00') / 1000).seaLevel?.nextHigh, null);
});

test('island forecast: 3-hour steps, wind converted from mph, rain chance kept, run and model recorded', () => {
  const f = parseIslandForecast(ISLAND, 'L.Gan');
  assert.equal(f.model, 'mms-corrected');
  assert.equal(f.runTime, Date.parse('2026-12-09T00:00:00Z') / 1000);
  assert.equal(f.label, 'L. Gan');
  assert.equal(f.start, Date.parse('2026-12-09T23:00:00+05:00') / 1000);
  assert.equal(f.step, 3 * 3600);
  assert.deepEqual(f.rain, [0, 0, 0.4, 0, 0, 2.1, 11.6, 54.6]);
  assert.deepEqual(f.chance, [53, 46, 40, 37, 34, 49, 47, 41]);
  assert.equal(f.wind[0], 5.6 * 1.609344);
  assert.equal(f.wdir[0], 322);
  assert.throws(() => parseIslandForecast(ISLAND, 'K.Male'), /answered for L.Gan/);
  // Near a weather station MMS puts the station's last hour first (source 'observation'): not forecast, left out.
  const near = parseIslandForecast(fixture('mms-dashboard-island-S.Feydhoo.json'), 'S.Feydhoo');
  assert.equal(near.start, Date.parse('2026-12-10T02:00:00+05:00') / 1000);
  assert.equal(near.rain.length, 7);
  assert.deepEqual(near.chance.slice(0, 2), [49, 45]);
});

test('island forecast job: My places matched to MMS islands, fetched once per run, never twice', async () => {
  const db = openMemoryDb();
  withIslands(db, [MALE, FEYDHOO], [FUVAHMULAH]);
  const calls: string[] = [];
  const f = mockMms(calls);
  try {
    await syncMms(db); // learns the current run
    await syncMmsForecasts(db);
    assert.deepEqual(calls.slice(1).sort(), ['/api/dashboard?island=K.Male', '/api/dashboard?island=S.Feydhoo', '/api/general', '/api/islands']);
    calls.length = 0;
    await syncMmsForecasts(db);
    assert.deepEqual(calls, ['/api/general'], 'same run: no island requests, no island list');
  } finally {
    f.mock.restore();
  }
  const now = Date.parse('2026-12-09T23:30:00+05:00') / 1000;
  const fc = mmsIslandView(db, MALE, now).forecast!;
  assert.equal(fc.mmsId, 'K.Male');
  assert.equal(fc.model, 'mms-corrected');
  assert.equal(fc.steps.length, 8, 'the 3 hours under way and the next 21');
  assert.deepEqual(fc.steps[6], { t: Date.parse('2026-12-10T17:00:00+05:00') / 1000, hours: 3, rainMm: 11.6, chance: 47, windKmh: 16, dirDeg: 291 });
  // Not a place: no request is made for it and the view says why.
  const other = mmsIslandView(db, FUVAHMULAH, now);
  assert.equal(other.forecast, null);
  assert.match(other.forecastWhyNot ?? '', /My places/);
});

test('regional text: nearest MMS region, quoted as published, Dhivehi kept; Gan placed where MMS’s station list has it', async () => {
  const db = openMemoryDb();
  withIslands(db, [MALE, FEYDHOO]);
  const calls: string[] = [];
  const f = mockMms(calls);
  try {
    await syncMmsForecasts(db);
  } finally {
    f.mock.restore();
  }
  // No run known from the alert fetch yet: one island is asked first, then the rest.
  assert.deepEqual(calls, ['/api/general', '/api/islands', '/api/dashboard?island=K.Male', '/api/dashboard?island=S.Feydhoo']);
  const r = mmsIslandView(db, MALE, READ_AT).regional!;
  assert.equal(r.region, 'Hulhule');
  assert.equal(r.validTo, Date.parse('2026-12-10T10:00:00+05:00') / 1000);
  assert.equal(r.en.wind, 'Northwest / northerly at 8 – 18 miles per hour. Winds may gust 35 miles per hour during showers');
  assert.ok(r.dv?.weather?.length);
  // MMS gives the Gan region +0.696°, at sea; Addu must still read Gan's forecast, not Kaadehdhoo's.
  assert.equal(mmsIslandView(db, FEYDHOO, READ_AT).regional?.region, 'Gan');
});
