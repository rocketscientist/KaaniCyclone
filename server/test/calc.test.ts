import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distanceKm, bearingDeg, quadrantOf, compass16 } from '../src/geo.ts';
import { leadHours, parseUtc, parseYmdh, mvtParts } from '../src/time.ts';
import { rollingSum, windows, blend } from '../src/calc/series.ts';
import { categorize, categoryChanges, rapidIntensification } from '../src/calc/severity.ts';
import { hourlyTrack, motion, closestApproach, windowsInsideRadius } from '../src/calc/storm.ts';
import { parseTcw, parseGusts, stormKey } from '../src/sources/jtwc.ts';
import { parseDeck, deckName } from '../src/sources/atcf.ts';
import { metarRows } from '../src/sources/metar.ts';
import { iocSeries } from '../src/sources/ioc.ts';
import { parseAlert } from '../src/sources/mms.ts';
import { parseHourly } from '../src/sources/openmeteo.ts';
import { pack, unpack, toSeries } from '../src/series.ts';
import { openMemoryDb } from '../src/db.ts';
import { scoreModels, tierFor } from '../src/calc/scores.ts';

const near = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol, `${a} not within ${tol} of ${b}`);

test('great-circle distance', () => {
  near(distanceKm({ lat: 0, lon: 73 }, { lat: 1, lon: 73 }), 111.19, 0.05);
  near(distanceKm({ lat: 0, lon: 73 }, { lat: 0, lon: 74 }), 111.19, 0.05);
  assert.equal(distanceKm({ lat: 4.17, lon: 73.5 }, { lat: 4.17, lon: 73.5 }), 0);
  // Malé (Velana) to Gan: about 543 km
  near(distanceKm({ lat: 4.192, lon: 73.529 }, { lat: -0.693, lon: 73.156 }), 544, 3);
});

test('bearing and quadrant', () => {
  near(bearingDeg({ lat: 0, lon: 73 }, { lat: 1, lon: 73 }), 0, 1e-9);
  near(bearingDeg({ lat: 0, lon: 73 }, { lat: 0, lon: 74 }), 90, 1e-9);
  near(bearingDeg({ lat: 0, lon: 73 }, { lat: -1, lon: 73 }), 180, 1e-9);
  assert.equal(quadrantOf({ lat: 2, lon: 75 }, { lat: 3, lon: 76 }), 'NE');
  assert.equal(quadrantOf({ lat: 2, lon: 75 }, { lat: 1, lon: 74 }), 'SW');
  assert.equal(quadrantOf({ lat: 2, lon: 75 }, { lat: 3, lon: 74 }), 'NW');
  assert.equal(compass16(202.5), 'SSW');
});

test('time handling: UTC parsing, lead time, Maldives time', () => {
  assert.equal(parseUtc('2026-12-09T12:00'), Date.UTC(2026, 11, 9, 12) / 1000);
  assert.equal(parseUtc('2026-12-09T17:00:14+05:00'), Date.UTC(2026, 11, 9, 12, 0, 14) / 1000);
  assert.equal(parseYmdh('2026120912'), Date.UTC(2026, 11, 9, 12) / 1000);
  assert.equal(leadHours(parseYmdh('2026120906'), parseYmdh('2026121100')), 42);
  const p = mvtParts(Date.UTC(2026, 11, 10, 19) / 1000); // 19:00 UTC = 00:00 MVT next day
  assert.deepEqual([p.d, p.h], [11, 0]);
});

test('rolling rain sums need a complete window', () => {
  assert.deepEqual(rollingSum([1, 2, 3, 4], 3).map((x) => (Number.isNaN(x) ? null : x)), [null, null, 6, 9]);
  assert.deepEqual(rollingSum([1, NaN, 3, 4, 5], 2).map((x) => (Number.isNaN(x) ? null : x)), [null, null, null, 7, 9]);
});

test('threshold windows and peaks', () => {
  const t = [0, 3600, 7200, 10800, 14400];
  const w = windows(t, [40, 55, 67, 48, 52], (v) => v >= 50);
  assert.equal(w.length, 2);
  assert.deepEqual(w[0], { start: 3600, end: 7200, peak: 67, peakAt: 7200 });
  assert.deepEqual(w[1], { start: 14400, end: 14400, peak: 52, peakAt: 14400 });
});

test('blend median, spread and model agreement', () => {
  const b = blend([
    [10, 60],
    [20, 40],
    [30, NaN],
  ]);
  assert.deepEqual(b.median, [20, 50]);
  assert.deepEqual(b.n, [3, 2]);
  near(b.p10[0], 12, 1e-9);
  assert.deepEqual(b.above(50), [0, 0.5]);
});

test('storm categories on each agency scale', () => {
  assert.equal(categorize('IMD', 45).code, 'CS');
  assert.equal(categorize('IMD', 47.4).code, 'CS');
  assert.equal(categorize('IMD', 48).code, 'SCS');
  assert.equal(categorize('IMD', 64).code, 'VSCS');
  assert.equal(categorize('IMD', 120).code, 'SUCS');
  assert.equal(categorize('MFR', 100).code, 'ITC');
  assert.equal(categorize('JTWC', 50).code, 'TS');
  assert.equal(categorize('JTWC', 120).code, 'C4');
  const ch = categoryChanges('IMD', [
    { t: 0, kt: 30 },
    { t: 1, kt: 40 },
    { t: 2, kt: 45 },
    { t: 3, kt: 50 },
  ]);
  assert.deepEqual(
    ch.map((c) => `${c.from.code}>${c.to.code}@${c.t}`),
    ['DD>CS@1', 'CS>SCS@3'],
  );
  assert.equal(rapidIntensification([{ t: 0, kt: 40 }, { t: 12 * 3600, kt: 55 }, { t: 24 * 3600, kt: 70 }]).length, 1);
  assert.equal(rapidIntensification([{ t: 0, kt: 40 }, { t: 30 * 3600, kt: 70 }]).length, 0);
});

const TCW = `WTIO51 PGTW 091500
WARNING    ATCG MIL 06B NIO 261209140933
2026120912 06B KAANI      006  01 245 07 SATL 060
T000 014N 0781E 050 R050 025 NE QD 025 SE QD 025 SW QD 030 NW QD R034 050 NE QD 045 SE QD 060 SW QD 075 NW QD
T012 011N 0768E 060 R050 030 NE QD 030 SE QD 030 SW QD 030 NW QD R034 050 NE QD 050 SE QD 060 SW QD 070 NW QD
T096 026N 0661E 030
AMP`;

test('JTWC .tcw parsing', () => {
  const p = parseTcw('io0626', TCW);
  assert.equal(p.name, 'KAANI');
  assert.equal(p.number, '006');
  assert.equal(p.baseTime, Date.UTC(2026, 11, 9, 12) / 1000);
  assert.equal(p.motionDeg, 245);
  assert.equal(p.points.length, 3);
  assert.deepEqual([p.points[0].lat, p.points[0].lon, p.points[0].vmaxKt], [1.4, 78.1, 50]);
  assert.deepEqual(p.points[0].radii['34'], { NE: 50, SE: 45, SW: 60, NW: 75 });
  assert.deepEqual(p.points[2].radii, {});
  assert.deepEqual(parseGusts('MAX SUSTAINED WINDS - 050 KT, GUSTS 065 KT\n...MAX SUSTAINED WINDS - 060 KT, GUSTS 075 KT'), [65, 75]);
  assert.equal(stormKey('io0626'), 'IO062026');
  assert.equal(stormKey('sh0527'), 'SH052027');
  const sh = parseTcw('sh0527', '2026120912 05S BERTRAND 015 01 225 02 SATL 020\nT000 075S 0796E 120');
  assert.deepEqual([sh.points[0].lat, sh.points[0].lon], [-7.5, 79.6]);
});

test('ATCF deck parsing', () => {
  const rows = parseDeck(
    [
      'IO, 06, 2026120906, 01, CARQ,   0, 014N, 0789E,  45,  996, XX,  34, NEQ,   30,   35,   65,   90, 1008',
      'IO, 06, 2026120906, 01, CARQ,   0, 014N, 0789E,  45,  996, XX,  50, NEQ,   10,   10,   10,   10, 1008',
      'IO, 06, 2026120906, 03, AEMN, 012,  17N,  783E,  56,  992, XX,  34, NEQ, 0000',
      'SH, 05, 2026120906, 03, AP27, 156, 172S,  663E,  66,  976, XX,  34, NEQ',
      'truncated line, 2026',
    ].join('\n'),
  );
  assert.equal(rows.length, 3);
  assert.deepEqual([rows[1].tech, rows[1].tau, rows[1].lat, rows[1].lon, rows[1].vmaxKt], ['AEMN', 12, 1.7, 78.3, 56]);
  assert.equal(rows[2].lat, -17.2);
  assert.equal(deckName('a', 'SH052027'), 'ash052027.dat');
});

test('hourly track, motion, closest approach and wind-radius windows', () => {
  const t0 = Date.UTC(2026, 11, 10, 0) / 1000;
  const r = { '34': { NE: 60, SE: 60, SW: 60, NW: 60 } }; // 60 nm = 111.12 km
  const tr = hourlyTrack([
    { tau: 0, validTime: t0, lat: 2, lon: 76, vmaxKt: 50, radii: r },
    { tau: 10, validTime: t0 + 10 * 3600, lat: 2, lon: 72, vmaxKt: 60, radii: r },
  ]);
  assert.equal(tr.length, 11);
  near(tr[5].lon, 74, 1e-9);
  near(tr[5].vmaxKt!, 55, 1e-9);
  const m = motion({ t: t0, lat: 2, lon: 76 }, { t: t0 + 10 * 3600, lat: 2, lon: 72 })!;
  near(m.kmh, 44.4, 0.2);
  near(m.bearing, 270, 0.2);
  const place = { lat: 2.5, lon: 74 };
  const ca = closestApproach(tr, place)!;
  assert.equal(ca.t, t0 + 5 * 3600);
  near(ca.km, 55.6, 0.3);
  const w = windowsInsideRadius(tr, place, '34');
  assert.equal(w.length, 1);
  // inside while distance <= 111.12 km: |dlon| <= ~0.866 deg, i.e. hours 4..6 at 0.4 deg/h
  assert.deepEqual([(w[0].start - t0) / 3600, (w[0].end - t0) / 3600], [3, 7]);
  assert.deepEqual(windowsInsideRadius(tr, place, '64'), []);
});

test('METAR conversion to km/h and present weather', () => {
  const rows = metarRows({ icaoId: 'VRMM', obsTime: 100, wspd: 10, wdir: 350, altim: 1008, wxString: '-TSRA' });
  const by = Object.fromEntries(rows.map((r) => [r.variable, r.value]));
  near(by.wind, 18.52, 1e-9);
  assert.equal(by.gust, undefined);
  assert.equal(by.thunder, 1);
  assert.equal(metarRows({ icaoId: 'bad', obsTime: 1 }).length, 0);
});

test('IOC gauge picks the preferred sensor and drops sentinels', () => {
  const s = iocSeries([
    { slevel: 0.13, stime: '2026-12-09 12:01:00', sensor: 'bat' },
    { slevel: 1.57, stime: '2026-12-09 12:00:00', sensor: 'ra2' },
    { slevel: -999, stime: '2026-12-09 12:01:00', sensor: 'ra2' },
  ])!;
  assert.equal(s.sensor, 'ra2');
  assert.equal(s.points.length, 1);
});

test('MMS alert validation', () => {
  const a = parseAlert({ id: 'x', level_color: 'orange', sent: '2026-12-09T15:17:20+05:00', atolls: ['K', 'S', 'ZZ'], url: 'https://evil.example/' })!;
  assert.equal(a.level, 'orange');
  assert.deepEqual(a.atolls, ['Kaafu', 'Addu']);
  assert.equal(a.url, null);
  assert.equal(parseAlert({ id: 'x', level_color: 'purple', sent: '2026-12-09T00:00:00Z' }), null);
});

test('Open-Meteo parsing keeps only hours from the run time', () => {
  const rt = Date.UTC(2026, 11, 9, 6) / 1000;
  const rows = parseHourly(
    { hourly: { time: ['2026-12-09T05:00', '2026-12-09T06:00', '2026-12-09T07:00'], wind_speed_10m: [5, 6, null] } },
    { wind_speed_10m: 'wind' },
    'm',
    rt,
    120,
  );
  assert.deepEqual(rows, [{ t: rt, variable: 'wind', value: 6 }]);
});

test('series packing round-trips', () => {
  const s = toSeries([{ t: 7200, value: 2.5 }, { t: 0, value: 1 }], 0);
  assert.equal(s.length, 3);
  assert.ok(Number.isNaN(s[1]));
  const back = unpack(pack(s));
  assert.deepEqual([back[0], back[2]], [1, 2.5]);
});

test('rain scores at MMS gauges: ±3 h counts as a hit, a dry model misses, a burst at the wrong time is both', () => {
  const db = openMemoryDb();
  const t0 = Date.UTC(2026, 11, 9, 0) / 1000;
  const H = 3600;
  db.prepare(`INSERT INTO stations (source, station, name, lat, lon) VALUES ('mms', 'g1', 'Gauge', 4.2, 73.5)`).run();
  // Measured: 20 mm an hour from +10 h to +15 h (120 mm in 6 h, MMS level 3), dry otherwise.
  const obs = db.prepare(`INSERT INTO observations (source, station, obs_time, variable, value, fetched_at) VALUES ('mms', 'g1', ?, 'rain_1h', ?, ?)`);
  for (let h = 0; h < 48; h++) obs.run(t0 + h * H, h >= 10 && h <= 15 ? 20 : 0, t0);
  const run = (model: string, burstFrom: number | null) => {
    const id = Number(db.prepare(`INSERT INTO runs (source, model, run_time, fetched_at, complete) VALUES ('open-meteo', ?, ?, ?, 1)`).run(model, t0 - 12 * H, t0).lastInsertRowid);
    const v = new Float32Array(60).fill(0);
    if (burstFrom !== null) for (let h = burstFrom; h < burstFrom + 6; h++) v[h + 12] = 20;
    db.prepare(`INSERT INTO forecast_series (run_id, location_id, variable, start_time, step_s, data) VALUES (?, 'station:mms:g1', 'rain', ?, 3600, ?)`).run(id, t0 - 12 * H, pack(v));
  };
  run('gfs_global', 12); // 2 h late: within ±3 h
  run('icon_global', null); // never wet
  run('ukmo_global_deterministic_10km', 30); // a day late
  const by = new Map(scoreModels(db, t0 + 48 * H).map((s) => [s.model, s.rain]));
  const counts = (m: string) => {
    const r = by.get(m);
    return r && { hits: r.hits, misses: r.misses, falseAlarms: r.falseAlarms };
  };
  assert.deepEqual(counts('gfs_global'), { hits: 1, misses: 0, falseAlarms: 0 });
  assert.deepEqual(counts('icon_global'), { hits: 0, misses: 1, falseAlarms: 0 });
  assert.deepEqual(counts('ukmo_global_deterministic_10km'), { hits: 0, misses: 1, falseAlarms: 1 });
  assert.equal(by.get('icon_global')?.mae6hMm !== null && (by.get('icon_global')?.pairs6h ?? 0) > 0, true);
  assert.equal(by.get('gfs_global')?.tier.tier, 'unproven', 'one event is too few to judge');
});

test('rain tiers: judged on misses as well as false alarms, worded as rain; wind wording unchanged', () => {
  assert.deepEqual(tierFor({ hits: 1, misses: 7, falseAlarms: 0, pairs: 50 }, 'rain'), { tier: 'demoted', reason: 'missed 7 of 8 observed heavy-rain events' });
  assert.deepEqual(tierFor({ hits: 2, misses: 0, falseAlarms: 8, pairs: 50 }, 'rain'), { tier: 'demoted', reason: '8 of its 10 heavy-rain alarms did not come true' });
  assert.equal(tierFor({ hits: 0, misses: 0, falseAlarms: 0, pairs: 50 }, 'rain').reason, 'no heavy rain measured yet (50 six-hour totals compared)');
  assert.equal(tierFor({ hits: 1, misses: 7, falseAlarms: 0, pairs: 50 }).reason, 'missed 7 of 8 observed wind events');
});

test('scores count each measured event once per model, however many runs covered it', () => {
  const db = openMemoryDb();
  const t0 = Date.UTC(2026, 11, 9, 0) / 1000;
  const H = 3600;
  db.prepare(`INSERT INTO stations (source, station, name, lat, lon) VALUES ('metar', 'VRMM', 'Velana', 4.19, 73.53), ('mms', 'g1', 'Gauge', 4.2, 73.5)`).run();
  const obs = db.prepare(`INSERT INTO observations (source, station, obs_time, variable, value, fetched_at) VALUES (?, ?, ?, ?, ?, ?)`);
  // One report of 50 km/h at +60 h (as at Malé on 11 Dec), and one 6-h downpour of 120 mm ending at +65 h.
  for (let h = 0; h < 96; h++) {
    obs.run('metar', 'VRMM', t0 + h * H, 'wind', h === 60 ? 50 : 20, t0);
    obs.run('mms', 'g1', t0 + h * H, 'rain_1h', h >= 60 && h <= 65 ? 20 : 0, t0);
  }
  // Nine 6-hourly ICON runs, each covering both at 24–72 h ahead, all calm and dry.
  const ins = db.prepare(`INSERT INTO forecast_series (run_id, location_id, variable, start_time, step_s, data) VALUES (?, ?, ?, ?, 3600, ?)`);
  for (let k = 0; k < 9; k++) {
    const rt = t0 + k * 6 * H - 12 * H;
    const id = Number(db.prepare(`INSERT INTO runs (source, model, run_time, fetched_at, complete) VALUES ('open-meteo', 'icon_global', ?, ?, 1)`).run(rt, rt).lastInsertRowid);
    ins.run(id, 'station:metar:VRMM', 'wind', rt, pack(new Float32Array(100).fill(20)));
    ins.run(id, 'station:mms:g1', 'rain', rt, pack(new Float32Array(100).fill(0)));
  }
  const icon = scoreModels(db, t0 + 96 * H).find((s) => s.model === 'icon_global');
  assert.ok(icon);
  assert.deepEqual({ hits: icon.hits, misses: icon.misses, falseAlarms: icon.falseAlarms }, { hits: 0, misses: 1, falseAlarms: 0 }, 'wind');
  assert.deepEqual({ hits: icon.rain.hits, misses: icon.rain.misses, falseAlarms: icon.rain.falseAlarms }, { hits: 0, misses: 1, falseAlarms: 0 }, 'rain');
  assert.equal(icon.tier.tier, 'unproven', 'one event is too few to judge');
});
