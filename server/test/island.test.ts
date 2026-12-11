import { stormsForMap } from '../src/api.ts';
import { nowS } from '../src/time.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kvSet, openMemoryDb } from '../src/db.ts';
import { islandView, stormViews } from '../src/calc/island.ts';
import { loadIslands } from '../src/islands.ts';
import { pack } from '../src/series.ts';
import { bearingDeg, compass16, distanceKm } from '../src/geo.ts';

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

test('with IMD as the agency shown, gale windows still come from JTWC radii (IMD gives none)', () => {
  const db = openMemoryDb();
  const t0 = Date.UTC(2026, 11, 9, 12) / 1000;
  const male = { lat: 4.17, lon: 73.51 };
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(t0, t0);
  const adv = (agency: string, avg: number) =>
    Number(db.prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, fetched_at, wind_avg_min, raw) VALUES (?, 'IO062026', '6', ?, ?, ?, '')`).run(agency, t0, t0, avg).lastInsertRowid);
  const ins = db.prepare('INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt, radii) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const r = JSON.stringify({ '34': { NE: 120, SE: 120, SW: 120, NW: 120 } });
  // Passes right over Malé 24 h on; JTWC has a 120 nm gale radius, IMD has no radii.
  const j = adv('JTWC', 1);
  const i = adv('IMD', 3);
  for (const [a, radii] of [[j, r], [i, '{}']] as const) {
    ins.run(a, 0, t0, 4.17, 76.5, 55, radii);
    ins.run(a, 24, t0 + 24 * 3600, 4.17, 73.51, 60, radii);
    ins.run(a, 48, t0 + 48 * 3600, 4.17, 70.5, 55, radii);
  }
  const [v] = stormViews(db, male, t0);
  assert.equal(v?.agency, 'IMD');
  assert.ok((v?.inside['34'].length ?? 0) > 0, 'Malé is inside the gale radius around +24 h');
});

test('an IMD bulletin and the IMD track page for the same time: the bulletin is used and the time listed once', () => {
  const db = openMemoryDb();
  const t0 = Date.UTC(2026, 11, 9, 15) / 1000;
  const male = { lat: 4.17, lon: 73.51 };
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(t0 - 86400, t0);
  const adv = (number: string, base: number, issued: number | null) =>
    Number(
      db
        .prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, issued_at, fetched_at, wind_avg_min, raw) VALUES ('IMD', 'IO062026', ?, ?, ?, ?, 3, '')`)
        .run(number, base, issued, t0).lastInsertRowid,
    );
  const ins = db.prepare('INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt, radii) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const pts = (a: number, base: number, kt: number) => {
    ins.run(a, 0, base, 1.5, 77.8, kt, '{}');
    ins.run(a, 24, base + 24 * 3600, 2, 74, kt, '{}');
  };
  pts(adv('5', t0 - 6 * 3600, null), t0 - 6 * 3600, 45);
  // Bulletin inserted first, the track page's advisory for the same time after it (higher id).
  pts(adv('NB18', t0, t0 + 3600), t0, 52);
  pts(adv('6', t0, null), t0, 40);
  const [v] = stormViews(db, male, t0);
  assert.equal(v?.advisory.number, 'NB18');
  assert.deepEqual(
    v?.earlier.map((e) => e.baseTime),
    [t0 - 6 * 3600],
    'the track page’s copy of the bulletin time is not an “earlier forecast”',
  );
});

test('storm map: earlier forecasts are spread by age (6, 12, 24, 48 h before the latest) so a turn over days shows', () => {
  const db = openMemoryDb();
  const t0 = nowS() - 3600;
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(t0 - 3 * 86400, t0);
  const ins = db.prepare('INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt, radii) VALUES (?, ?, ?, ?, ?, ?, ?)');
  // A JTWC warning every 3 h for 60 h.
  for (let h = 60; h >= 0; h -= 3) {
    const base = t0 - h * 3600;
    const id = Number(
      db.prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, fetched_at, wind_avg_min, raw) VALUES ('JTWC', 'IO062026', ?, ?, ?, 1, '')`).run(String(100 - h), base, base).lastInsertRowid,
    );
    ins.run(id, 0, base, 2, 78, 50, '{}');
    ins.run(id, 24, base + 86400, 2, 75, 55, '{}');
  }
  const [s] = stormsForMap(db, t0);
  assert.deepEqual(
    s?.earlier.map((e) => (t0 - e.baseTime) / 3600),
    [6, 12, 24, 48],
  );
});

test('storm map: an age the leading agency has no forecast for is filled from the other agency, labelled', () => {
  const db = openMemoryDb();
  const t0 = nowS() - 3600;
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(t0 - 3 * 86400, t0);
  const ins = db.prepare('INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt, radii) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const adv = (agency: string, hAgo: number, avg: number) => {
    const base = t0 - hAgo * 3600;
    const id = Number(
      db.prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, fetched_at, wind_avg_min, raw) VALUES (?, 'IO062026', ?, ?, ?, ?, '')`).run(agency, `${agency}${hAgo}`, base, base, avg).lastInsertRowid,
    );
    ins.run(id, 0, base, 2, 78, 50, '{}');
    ins.run(id, 24, base + 86400, 2, 75, 55, '{}');
  };
  // IMD (leading, newest) has its latest and one 12 h old; JTWC has warnings every 6 h.
  adv('IMD', 0, 3);
  adv('IMD', 12, 3);
  for (const h of [3, 9, 15, 21, 27, 33, 39, 45, 51]) adv('JTWC', h, 1);
  const [s] = stormsForMap(db, t0);
  assert.equal(s?.agency, 'IMD');
  assert.deepEqual(
    s?.earlier.map((e) => [e.agency, (t0 - e.baseTime) / 3600]),
    [
      ['JTWC', 9],
      ['IMD', 12],
      ['JTWC', 27],
      ['JTWC', 51],
    ],
  );
});

test('storm map: when JTWC’s newer warning leads, IMD’s own stages and forecast peak still come, on IMD’s scale', () => {
  const db = openMemoryDb();
  const t0 = nowS() - 3600;
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(t0 - 3 * 86400, t0);
  const ins = db.prepare('INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt, radii) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const adv = (agency: string, hAgo: number, avg: number, kts: number[]) => {
    const base = t0 - hAgo * 3600;
    const id = Number(
      db.prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, fetched_at, wind_avg_min, raw) VALUES (?, 'IO062026', ?, ?, ?, ?, '')`).run(agency, `${agency}${hAgo}`, base, base, avg).lastInsertRowid,
    );
    kts.forEach((kt, i) => ins.run(id, i * 24, base + i * 86400, 2, 78 - i * 2, kt, '{}'));
  };
  adv('IMD', 3, 3, [52, 62, 40]); // SCS now (48–63 kt), still SCS at its peak, CS later
  adv('JTWC', 0, 1, [55, 70, 45]); // newer: JTWC leads
  const obs = db.prepare(`INSERT INTO model_tracks (storm_id, model, run_time, tau, lat, lon, vmax_kt, source, fetched_at) VALUES ('IO062026', 'IMD_OBS', ?, 0, 2, 80, ?, 'imd', ?)`);
  obs.run(t0 - 48 * 3600, 25, t0);
  obs.run(t0 - 24 * 3600, 40, t0);
  const [s] = stormsForMap(db, t0);
  assert.equal(s?.agency, 'JTWC');
  assert.equal(s?.imd?.advisory.number, 'IMD3');
  assert.equal(s?.imd?.scale[0]?.code, 'LOW');
  assert.deepEqual(
    s?.imd?.stages.map((g) => [g.code, g.forecast]),
    [
      ['D', false],
      ['CS', false],
      ['SCS', true],
      ['CS', true],
    ],
  );
  assert.equal(s?.imd?.peak?.category, 'SCS');
  // Where IMD's forecast ends: past it, the maps fall back to JTWC's own categories.
  assert.equal(s?.imd?.until, t0 - 3 * 3600 + 2 * 86400);
});

test('island storm view: when JTWC’s warning is newer, position comes from it but names and strengths stay IMD’s', () => {
  const db = openMemoryDb();
  const t0 = Date.UTC(2026, 11, 9, 18) / 1000;
  const male = { lat: 4.17, lon: 73.51 };
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(t0 - 86400, t0);
  const ins = db.prepare('INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt, radii) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const adv = (agency: string, base: number, avg: number) =>
    Number(db.prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, fetched_at, wind_avg_min, raw) VALUES (?, 'IO062026', ?, ?, ?, ?, '')`).run(agency, `${agency}1`, base, base, avg).lastInsertRowid);
  // IMD, 3 h older: a Severe Cyclonic Storm (52 kt, 3-minute) passing south of Malé.
  const imd = adv('IMD', t0 - 3 * 3600, 3);
  ins.run(imd, 0, t0 - 3 * 3600, 1.5, 78.5, 52, '{}');
  ins.run(imd, 36, t0 + 33 * 3600, 1.7, 73.6, 55, '{}');
  ins.run(imd, 72, t0 + 69 * 3600, 1.9, 69.0, 40, '{}');
  // JTWC, newer: 55 kt (1-minute) is a Tropical Storm on its scale.
  const jt = adv('JTWC', t0, 1);
  ins.run(jt, 0, t0, 1.4, 78.1, 55, '{}');
  ins.run(jt, 36, t0 + 36 * 3600, 1.6, 73.5, 60, '{}');
  ins.run(jt, 72, t0 + 72 * 3600, 1.8, 69.0, 50, '{}');

  const [v] = stormViews(db, male, t0);
  assert.ok(v);
  assert.equal(v.agency, 'IMD');
  assert.deepEqual(v.track, { agency: 'JTWC', baseTime: t0 });
  assert.equal(v.now.category?.code, 'SCS');
  assert.equal(v.now.distanceKm, Math.round(distanceKm(male, { lat: 1.4, lon: 78.1 })), 'distance from the newest position');
  assert.equal(v.closest?.category?.code, 'SCS', 'IMD’s category at the time of closest approach');
  assert.equal(v.scale[0]?.code, 'LOW');
  assert.ok(v.categoryChanges.every((c) => ['D', 'DD', 'CS', 'SCS', 'VSCS', 'ESCS', 'SUCS', 'LOW'].includes(c.toCode)));
});

test('IMD stages are the ones its bulletins state, not worked out from the midpoint of a stated range', () => {
  const db = openMemoryDb();
  const t0 = Date.UTC(2026, 11, 9, 12) / 1000;
  const male = { lat: 4.17, lon: 73.51 };
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(t0 - 86400, t0);
  const ins = db.prepare('INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt, radii) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const kt = (kmh: number) => kmh / 1.852;
  // IMD's bulletins: Cyclonic Storm at 85–95 km/h (the 90 km/h midpoint is over the 89 km/h line),
  // then 3 h later a Severe Cyclonic Storm at 90–100 km/h.
  const bulletin = (n: number, base: number, cat: string, lo: number, hi: number) => {
    const id = Number(
      db.prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, issued_at, fetched_at, wind_avg_min, raw) VALUES ('IMD', 'IO062026', ?, ?, ?, ?, 3, '')`).run(`NB${n}`, base, base + 7200, base).lastInsertRowid,
    );
    const fc = { t: base + 86400, lat: 1.7, lon: 74, minKmh: hi, maxKmh: hi + 10, gustKmh: hi + 20, category: 'SCS' };
    const points = [{ t: base, lat: 1.5, lon: 78, minKmh: lo, maxKmh: hi, gustKmh: hi + 10, category: cat }, fc];
    for (const [i, p] of points.entries()) ins.run(id, i * 24, p.t, p.lat, p.lon, kt((p.minKmh + p.maxKmh) / 2), '{}');
    const parsed = { number: String(n), issuedAt: base + 7200, name: 'KAANI', category: cat, baseTime: base, position: null, motion: null, points, surge: null };
    db.prepare(`INSERT INTO imd_bulletins (url, advisory_id, storm_id, number, issued_at, parsed, text, fetched_at) VALUES (?, ?, 'IO062026', ?, ?, ?, '', ?)`).run(`u${n}`, id, String(n), base + 7200, JSON.stringify(parsed), base);
    db.prepare(`INSERT INTO model_tracks (storm_id, model, run_time, tau, lat, lon, vmax_kt, source, fetched_at) VALUES ('IO062026', 'IMD_OBS', ?, 0, 1.5, 78, ?, 'imd', ?)`).run(base, kt((lo + hi) / 2), base);
  };
  bulletin(16, t0 - 3 * 3600, 'CS', 85, 95);
  bulletin(17, t0, 'SCS', 90, 100);

  const [v] = stormViews(db, male, t0);
  assert.ok(v);
  const became = v.categoryChanges.find((c) => c.toCode === 'SCS');
  assert.equal(became?.t, t0, 'Severe Cyclonic Storm from bulletin No. 17, not No. 16');
  const [m] = stormsForMap(db, t0);
  assert.equal(m?.stages.find((g) => g.code === 'SCS')?.from, t0);
});

test('rain level: a model counts on its rain record, and on its wind record until it has one', () => {
  const db = openMemoryDb();
  loadIslands(db);
  const t0 = Date.UTC(2026, 11, 10, 0) / 1000;
  const loc = islandView(db, 'male', t0)?.island.location_id;
  assert.ok(loc);
  const tier = (t: string) => ({ tier: t, reason: '' });
  const score = (model: string, wind: string, rain: string) => ({ model, tier: tier(wind), rain: { tier: tier(rain) } });
  kvSet(db, 'model_scores', JSON.stringify({ at: t0, scores: [
    score('icon_global', 'demoted', 'trusted'), // counts: good on rain
    score('ecmwf_ifs025', 'unproven', 'demoted'), // left out: bad on rain
    score('gfs_global', 'demoted', 'unproven'), // left out: no rain record, bad on wind
    score('jma_gsm', 'unproven', 'unproven'), // counts
  ] }));
  // ICON and GFS forecast 132 mm in 6 h (level 3), the others stay dry; wind is light throughout.
  // Counting by wind record alone would take ECMWF and JMA (both dry) and give no rain level.
  for (const [model, mm] of [['icon_global', 22], ['ecmwf_ifs025', 0], ['gfs_global', 22], ['jma_gsm', 0]] as const) {
    const run = Number(db.prepare(`INSERT INTO runs (source, model, run_time, fetched_at, complete) VALUES ('open-meteo', ?, ?, ?, 1)`).run(model, t0 - 6 * 3600, t0).lastInsertRowid);
    const ins = db.prepare(`INSERT INTO forecast_series (run_id, location_id, variable, start_time, step_s, data) VALUES (?, ?, ?, ?, 3600, ?)`);
    ins.run(run, loc, 'rain', t0 - 6 * 3600, pack(new Float32Array(48).fill(mm)));
    ins.run(run, loc, 'wind', t0 - 6 * 3600, pack(new Float32Array(48).fill(10)));
  }
  const v = islandView(db, 'male', t0);
  assert.ok(v);
  assert.equal(v.impact.maxLevel, 3);
  // ICON and JMA count; one of the two (ICON) reaches level 3, which is 1 in 3 or more.
  assert.deepEqual(v.impact.reason?.rainModels, { n: 1, of: 2 });
});
