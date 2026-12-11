import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDb } from '../src/db.ts';
import { parseImdHeadline, parseImdTrack, syncImd } from '../src/sources/imd.ts';
import { parseProg, storeReasoning, syncJtwc } from '../src/sources/jtwc.ts';
import { readFileSync } from 'node:fs';
import { stormsForMap } from '../src/api.ts';
import { nowS } from '../src/time.ts';
import { motion } from '../src/calc/storm.ts';

const utc = (d: number, h: number) => Date.UTC(2026, 11, d, h) / 1000;
const tip = (v: string, lat: number, lon: number, label: string, at: string, dt: string, kt: number, kmh: number, cat: string) =>
  `${v} =  L.marker([${lat},${lon}], {icon: cyIcon}).bindTooltip('<strong>${label} AT ${at}</strong><br>Date/Time: ${dt} MSW: ${kt} knots/${kmh}Kmph<br>Category: ${cat}',{permanent: false, direction: 'auto'}),`;

// Cut down from dss.imd.gov.in/dwr_img/GIS/cyclone.html on 9 Dec 2026. The km/h figures are IMD's own
// and don't match their knots (60 kt is 111 km/h, not 93), which is why only the knots are read.
const PAGE = [
  `layer.bindPopup(' Lightning detected on ' + ' <br> ' + feature.properties.time);`,
  tip('var cy0', 2.5, 78.6, 'KAANI', '0 hrs', '09/06/06', 45, 65, 'CS'),
  tip('cy1', 2.3, 78.3, 'KAANI', '6 hrs', '09/12', 50, 74, 'SCS'),
  tip('cy4', 2.4, 75.9, 'KAANI', '24 hrs', '10/06', 60, 93, 'SCS'),
  tip('cy9', 3.7, 68.3, 'DD', '84 hrs', '12/18', 40, 74, 'CS'),
  tip('cy11', 4.1, 65.3, 'WML', '108 hrs', '13/18', 20, 37, 'D'),
  `tcy4 =  L.marker([2.4,75.9], {icon: L.divIcon({html:'10/06,60KT,SCS',className: 'text-below-marker',}),}),`,
  tip('var ay0', 4.4, 83.2, 'D', '07.12.26/0000 UTC', '07.12.26/0000', 25, 45, 'D'),
  tip('ay5', 3.5, 82.2, 'D', '08.12.26/0000 UTC', '08.12.26/0000', 30, 45, 'DD'),
  tip('ay8', 3.3, 80.5, 'KAANI', '08.12.26/1200 UTC', '08.12.26/1200', 35, 65, 'CS'),
  tip('ay12', 2.5, 78.6, 'KAANI', '09.12.26/0600 UTC', '09.12.26/0600', 45, 83, 'CS'),
].join('\n');

test('IMD track page: observed stages and forecast, in knots', () => {
  const t = parseImdTrack(PAGE);
  assert.ok(t);
  assert.equal(t.name, 'KAANI');
  assert.equal(t.baseTime, utc(9, 6));
  assert.deepEqual(
    t.observed.map((p) => [p.t, p.kt]),
    [
      [utc(7, 0), 25],
      [utc(8, 0), 30],
      [utc(8, 12), 35],
      [utc(9, 6), 45],
    ],
  );
  assert.deepEqual(t.observed[0], { t: utc(7, 0), lat: 4.4, lon: 83.2, kt: 25 });
  assert.deepEqual(
    t.forecast.map((p) => [p.tau, p.t, p.kt]),
    [
      [0, utc(9, 6), 45],
      [6, utc(9, 12), 50],
      [24, utc(10, 6), 60],
      [84, utc(12, 18), 40],
      [108, utc(13, 18), 20],
    ],
  );
});

test('IMD track page: refuses to guess between two named systems or a forecast that does not fit its base time', () => {
  assert.throws(() => parseImdTrack(PAGE + '\n' + tip('by0', -12, 60, 'BERTRAND', '09.12.26/0600 UTC', '09.12.26/0600', 70, 130, 'VSCS')), /2 systems/);
  assert.throws(() => parseImdTrack(PAGE.replace('10/06 MSW', '10/12 MSW')), /\+24 h/);
  assert.equal(parseImdTrack('<html>no system</html>'), null);
});

function withKaani() {
  const db = openMemoryDb();
  const now = nowS();
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(now, now);
  return db;
}

test('IMD sync stores the observed track and one advisory per forecast, and repeats safely', async () => {
  const db = withKaani();
  const fetchMock = mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(PAGE)));
  try {
    assert.ok((await syncImd(db)) > 0);
    assert.equal(await syncImd(db), 0);
  } finally {
    fetchMock.mock.restore();
  }
  const obs = db.prepare(`SELECT run_time t, vmax_kt kt FROM model_tracks WHERE storm_id = 'IO062026' AND model = 'IMD_OBS' ORDER BY run_time`).all();
  assert.equal(obs.length, 4);
  const advs = db.prepare(`SELECT id, base_time, wind_avg_min FROM advisories WHERE agency = 'IMD'`).all() as { id: number; base_time: number; wind_avg_min: number }[];
  assert.equal(advs.length, 1);
  assert.equal(advs[0].base_time, utc(9, 6));
  assert.equal(advs[0].wind_avg_min, 3);
  const pts = db.prepare('SELECT tau, vmax_kt FROM advisory_points WHERE advisory_id = ? ORDER BY tau').all(advs[0].id) as { tau: number; vmax_kt: number }[];
  assert.deepEqual(
    pts.map((p) => [p.tau, p.vmax_kt]),
    [
      [0, 45],
      [6, 50],
      [24, 60],
      [84, 40],
      [108, 20],
    ],
  );
});

test('IMD sync ignores a page about a storm we are not tracking', async () => {
  const db = openMemoryDb();
  const fetchMock = mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(PAGE)));
  try {
    assert.equal(await syncImd(db), 0);
  } finally {
    fetchMock.mock.restore();
  }
  assert.equal((db.prepare('SELECT COUNT(*) n FROM advisories').get() as { n: number }).n, 0);
});

// Cut down from JTWC's io0626prog.txt, warning 006.
const PROG = `WDIO31 PGTW 091500
SUBJ/PROGNOSTIC REASONING FOR TROPICAL CYCLONE 06B (KAANI) WARNING NR
006//
MODEL DISCUSSION: THE ECMWF AND NAVGEM ADVECT THE TRACK SOUTHWARD TO APPROXIMATELY 0.8N BY
TAU 12. INTENSITY GUIDANCE IS BIFURCATED. THE ENVELOPE OF PEAK INTENSITIES SPANS FROM 55 KNOTS (GDMI), TO 65 KNOTS (GFS), 70
KNOTS (ECMWF), 80-85 KNOTS (HAFS-A AND HWRF), AND OVER 115 KNOTS
AMONG THE STATISTICAL-DYNAMICAL RI AIDS (RIPA). THE JTWC INTENSITY
FORECAST IS POSITIONED NEAR THE MULTI-MODEL CONSENSUS MEAN (ICNW).

FORECAST CONFIDENCE:
   TRACK 00-72 HR: MEDIUM
   TRACK 72-120 HR: MEDIUM
   INTENSITY 00-72 HR: LOW
   INTENSITY 72-120 HR: LOW//
NNNN`;

test('JTWC prognostic reasoning: forecaster confidence and the model peak envelope', () => {
  const r = parseProg(PROG);
  assert.equal(r.number, '006');
  assert.deepEqual(r.confidence, {
    track: [
      { fromH: 0, toH: 72, level: 'MEDIUM' },
      { fromH: 72, toH: 120, level: 'MEDIUM' },
    ],
    intensity: [
      { fromH: 0, toH: 72, level: 'LOW' },
      { fromH: 72, toH: 120, level: 'LOW' },
    ],
  });
  assert.deepEqual(r.modelPeaks, [
    { model: 'GDMI', kt: 55, ktHigh: null, atLeast: false },
    { model: 'GFS', kt: 65, ktHigh: null, atLeast: false },
    { model: 'ECMWF', kt: 70, ktHigh: null, atLeast: false },
    { model: 'HAFS-A', kt: 80, ktHigh: 85, atLeast: false },
    { model: 'HWRF', kt: 80, ktHigh: 85, atLeast: false },
    { model: 'RIPA', kt: 115, ktHigh: null, atLeast: true },
  ]);
  const bare = parseProg('PROGNOSTIC REASONING FOR TROPICAL CYCLONE 06B WARNING NR 007// NO GUIDANCE DISCUSSION.');
  assert.equal(bare.number, '007');
  assert.equal(bare.confidence, null);
  assert.equal(bare.modelPeaks, null);
});

function jtwcAdvisory(db: ReturnType<typeof openMemoryDb>, number: string, base: number, peaks: number[], raw = '') {
  const id = Number(
    db.prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, fetched_at, wind_avg_min, raw) VALUES ('JTWC', 'IO062026', ?, ?, ?, 1, ?)`).run(number, base, nowS(), raw).lastInsertRowid,
  );
  peaks.forEach((kt, i) => db.prepare('INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt) VALUES (?, ?, ?, 2, 77, ?)').run(id, i * 12, base + i * 12 * 3600, kt));
  return id;
}

test('reasoning is stored once, only against the warning it was written for', () => {
  const db = withKaani();
  const id = jtwcAdvisory(db, '006', utc(9, 12), [50, 70]);
  assert.equal(storeReasoning(db, 'IO062026', PROG.replace(/NR\s+006/, 'NR 005')), 0);
  assert.equal(storeReasoning(db, 'IO062026', PROG), 1);
  assert.equal(storeReasoning(db, 'IO062026', PROG), 0);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM advisory_reasoning WHERE advisory_id = ?').get(id) as { n: number }).n, 1);
});

test('/api/storms: IMD leads in the North Indian Ocean, with JTWC alongside', async () => {
  const db = withKaani();
  jtwcAdvisory(db, '006', utc(9, 6), [50, 70, 65]);
  storeReasoning(db, 'IO062026', PROG);
  const fetchMock = mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(PAGE)));
  try {
    await syncImd(db);
  } finally {
    fetchMock.mock.restore();
  }
  const [s] = stormsForMap(db);
  assert.equal(s.agency, 'IMD');
  assert.equal(s.scale[0]?.code, 'LOW');
  assert.deepEqual(
    s.track.map((p) => [p.tau, p.category]),
    [
      [0, 'CS'],
      [6, 'SCS'],
      [24, 'SCS'],
      [84, 'CS'],
      [108, 'D'],
    ],
  );
  assert.deepEqual(
    s.best.map((p) => p.category),
    ['D', 'DD', 'CS', 'CS'],
  );
  assert.deepEqual(s.stages, [
    { code: 'D', name: 'Depression', from: utc(7, 0), basis: 'observed', forecast: false },
    { code: 'DD', name: 'Deep Depression', from: utc(8, 0), basis: 'observed', forecast: false },
    { code: 'CS', name: 'Cyclonic Storm', from: utc(8, 12), basis: 'observed', forecast: false },
    { code: 'SCS', name: 'Severe Cyclonic Storm', from: utc(9, 12), basis: 'forecast', forecast: true },
    { code: 'CS', name: 'Cyclonic Storm', from: utc(12, 18), basis: 'forecast', forecast: true },
    { code: 'D', name: 'Depression', from: utc(13, 18), basis: 'forecast', forecast: true },
  ]);
  assert.equal(s.jtwc?.peakKmh, 130);
  assert.equal(s.jtwc?.category, 'C1');
  assert.deepEqual(s.jtwc?.confidence?.intensity[0], { fromH: 0, toH: 72, level: 'LOW' });
  assert.equal(s.jtwc?.modelPeaks?.length, 6);
});

test('/api/storms: when IMD leads, its track carries the gale radius from JTWC, interpolated in time', async () => {
  const db = withKaani();
  const id = jtwcAdvisory(db, '006', utc(9, 6), [50, 60, 70]);
  // 34-kt radii of 60, 80 and 100 nm in every quadrant at 09/06Z, 09/18Z and 10/06Z.
  [60, 80, 100].forEach((nm, i) =>
    db.prepare('UPDATE advisory_points SET radii = ? WHERE advisory_id = ? AND tau = ?').run(JSON.stringify({ '34': { NE: nm, SE: nm, SW: nm, NW: nm } }), id, i * 12),
  );
  const fetchMock = mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(PAGE)));
  try {
    await syncImd(db);
  } finally {
    fetchMock.mock.restore();
  }
  const [s] = stormsForMap(db);
  assert.equal(s.agency, 'IMD');
  assert.equal(s.galeSource, 'JTWC');
  // 12/18Z and later are beyond JTWC's forecast: no radius rather than a guess.
  assert.deepEqual(
    s.track.map((p) => [p.t, p.galeKm]),
    [
      [utc(9, 6), 111],
      [utc(9, 12), 130],
      [utc(10, 6), 185],
      [utc(12, 18), null],
      [utc(13, 18), null],
    ],
  );
});

test('/api/storms: each IMD category carries its US (Saffir-Simpson) equivalent by wind range', async () => {
  const db = withKaani();
  const fetchMock = mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(PAGE)));
  try {
    await syncImd(db);
  } finally {
    fetchMock.mock.restore();
  }
  const [s] = stormsForMap(db);
  assert.deepEqual(
    s.scale.map((c) => [c.code, c.usEquivalent]),
    [
      ['LOW', null],
      ['D', 'Tropical Depression'],
      ['DD', 'Tropical Depression'],
      ['CS', 'Tropical Storm'],
      ['SCS', 'Tropical Storm'],
      ['VSCS', 'Category 1–2'],
      ['ESCS', 'Category 2–4'],
      ['SUCS', 'Category 4–5'],
    ],
  );
  const db2 = withKaani();
  jtwcAdvisory(db2, '006', utc(9, 12), [50, 70]);
  assert.ok(stormsForMap(db2)[0].scale.every((c) => c.usEquivalent === null));
});

test('/api/storms: no gale radius anywhere means no gale source', () => {
  const db = withKaani();
  jtwcAdvisory(db, '006', utc(9, 12), [50, 70]);
  const [s] = stormsForMap(db);
  assert.equal(s.agency, 'JTWC');
  assert.equal(s.galeSource, null);
});

test('/api/storms: a stale IMD forecast does not lead over a newer JTWC warning', async () => {
  const db = withKaani();
  const fetchMock = mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(PAGE)));
  try {
    await syncImd(db);
  } finally {
    fetchMock.mock.restore();
  }
  jtwcAdvisory(db, '009', utc(10, 6), [60, 65]);
  const [s] = stormsForMap(db);
  assert.equal(s.agency, 'JTWC');
  assert.equal(s.best.length, 0);
  assert.equal(s.jtwc?.confidence, null);
  assert.equal(s.jtwc?.modelPeaks, null);
});

// From rsmcnewdelhi.imd.gov.in on 9 Dec 2026, 20:30 IST bulletin: the headline is updated with each bulletin.
const HOME = `<li><a href="uploads/archive/47/47_23c75baf2ff6aa3809d7.pdf" target="_blank" rel="noopener">Severe Cyclonic Storm Kaani (Pronounced as Kaani) over West Equatorial Indian Ocean &amp; adjoining Southeast Arabian Sea</a></li>
<li><a href="#">Severe Cyclonic Storm Kaani (Pronounced as Kaani) over West Equatorial Indian Ocean</a></li><li>NCAER Reports 2010</li>`;

/** IMD answers: the track page, or the RSMC home page with its bulletin headline. */
function imdFetch(home = HOME) {
  return (input: URL) => Promise.resolve(new Response(new URL(input).hostname === 'rsmcnewdelhi.imd.gov.in' ? home : PAGE));
}

test('IMD headline: the stage of each named system in its latest bulletin', () => {
  assert.deepEqual(parseImdHeadline(HOME), [{ name: 'KAANI', category: 'SCS' }]);
  assert.deepEqual(parseImdHeadline('<a>Very Severe Cyclonic Storm “Montha” (Pronounced as Mon-tha) over the Bay</a>'), [{ name: 'MONTHA', category: 'VSCS' }]);
  assert.deepEqual(parseImdHeadline('<a>Depression over the Southeast Arabian Sea</a>'), []);
});

test('IMD headline: one history row each time the stage changes, up or down, however often it is read', async () => {
  const db = withKaani();
  const pass = async (home: string) => {
    const fetchMock = mock.method(globalThis, 'fetch', imdFetch(home));
    try {
      await syncImd(db);
    } finally {
      fetchMock.mock.restore();
    }
  };
  const down = HOME.replaceAll('Severe Cyclonic Storm Kaani', 'Cyclonic Storm Kaani');
  await pass(HOME);
  await pass(HOME);
  await pass(down);
  await pass(down);
  await pass(HOME);
  assert.deepEqual(
    (db.prepare(`SELECT category FROM imd_stages WHERE storm_id = 'IO062026' ORDER BY seen_at, id`).all() as { category: string }[]).map((r) => r.category),
    ['SCS', 'CS', 'SCS'],
  );
});

/** Kaani with IMD's track page synced, and headline stages seen at the given times. */
async function withStages(seen: [number, string][]) {
  const db = withKaani();
  const fetchMock = mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(PAGE)));
  try {
    await syncImd(db);
  } finally {
    fetchMock.mock.restore();
  }
  for (const [t, c] of seen) db.prepare(`INSERT INTO imd_stages (storm_id, seen_at, category) VALUES ('IO062026', ?, ?)`).run(t, c);
  return db;
}

test('/api/storms: the current stage follows the latest IMD bulletin when its track page lags', async () => {
  const db = await withStages([[utc(9, 13), 'SCS']]);
  const [s] = stormsForMap(db, utc(9, 14));
  assert.deepEqual(s.stageNow, { category: 'SCS', name: 'Severe Cyclonic Storm', seenAt: utc(9, 13), source: 'IMD' });
  // The track page ends at 06Z as a Cyclonic Storm; the bulletin step comes next, then only the forecast beyond it.
  assert.deepEqual(
    s.stages.map((x) => [x.code, x.from, x.basis]),
    [
      ['D', utc(7, 0), 'observed'],
      ['DD', utc(8, 0), 'observed'],
      ['CS', utc(8, 12), 'observed'],
      ['SCS', utc(9, 13), 'bulletin'],
      ['CS', utc(12, 18), 'forecast'],
      ['D', utc(13, 18), 'forecast'],
    ],
  );
});

test('/api/storms: a storm that strengthened and then weakened shows both steps', async () => {
  const db = await withStages([
    [utc(9, 13), 'SCS'],
    [utc(10, 2), 'CS'],
  ]);
  const [s] = stormsForMap(db, utc(10, 3));
  assert.equal(s.stageNow?.category, 'CS');
  assert.deepEqual(
    s.stages.map((x) => [x.code, x.basis, x.forecast]),
    [
      ['D', 'observed', false],
      ['DD', 'observed', false],
      ['CS', 'observed', false],
      ['SCS', 'bulletin', false],
      ['CS', 'bulletin', false],
      ['SCS', 'forecast', true],
      ['CS', 'forecast', true],
      ['D', 'forecast', true],
    ],
  );
});

test('/api/storms: once the track page has caught up, earlier bulletin steps are not repeated', async () => {
  const db = await withStages([[utc(9, 5), 'CS']]);
  const [s] = stormsForMap(db, utc(9, 7));
  assert.deepEqual(
    s.stages.map((x) => x.basis),
    ['observed', 'observed', 'observed', 'forecast', 'forecast', 'forecast'],
  );
});

test('/api/storms: forward speed on every path point, and the current movement over at least 6 hours', async () => {
  const db = withKaani();
  const fetchMock = mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(PAGE)));
  try {
    await syncImd(db);
  } finally {
    fetchMock.mock.restore();
  }
  const [s] = stormsForMap(db);
  const kmh = (a: { t: number; lat: number; lon: number }, b: { t: number; lat: number; lon: number }) => Math.round(motion(a, b)!.kmh);
  // Observed: the first point has nothing before it; each later one is the speed since the one before.
  assert.equal(s.best[0].speedKmh, null);
  for (let i = 1; i < s.best.length; i++) assert.equal(s.best[i].speedKmh, kmh(s.best[i - 1], s.best[i]));
  // Forecast: the first point beyond the observed track continues from the last observed fix.
  const fc = s.track.filter((p) => p.t > s.best[s.best.length - 1].t);
  assert.equal(fc[0].speedKmh, kmh(s.best[s.best.length - 1], fc[0]));
  assert.equal(fc[1].speedKmh, kmh(fc[0], fc[1]));
  // Positions are given to 0.1°, so "now" spans at least 6 hours of observed track: here 08/12Z to 09/06Z.
  assert.deepEqual(s.motionNow, { kmh: kmh(s.best[2], s.best[3]), bearingDeg: Math.round(motion(s.best[2], s.best[3])!.bearing), from: utc(8, 12), to: utc(9, 6), source: 'IMD track' });
});

test('/api/storms: an IMD track page older than JTWC\'s latest warning does not lead, but its bulletin still names the stage', async () => {
  const db = withKaani();
  const fetchMock = mock.method(globalThis, 'fetch', imdFetch());
  try {
    await syncImd(db);
  } finally {
    fetchMock.mock.restore();
  }
  // IMD's page ends at 06Z; JTWC's 12Z warning is newer, so its position and forecast are the latest.
  // The .tcw header states the motion: 245° at 7 kt.
  jtwcAdvisory(db, '006', utc(9, 12), [50, 70], '2026120912 06B KAANI 006 01 245 07 SATL 060\nT000 014N 0781E 050\n');
  const [s] = stormsForMap(db);
  assert.equal(s.agency, 'JTWC');
  assert.equal(s.advisory?.baseTime, utc(9, 12));
  // Motion as JTWC states it, not derived from fixes that a re-analysis can move by 100 km.
  assert.deepEqual(s.motionNow, { kmh: 13, bearingDeg: 245, from: utc(9, 6), to: utc(9, 12), source: 'JTWC' });
  assert.equal(s.stageNow?.category, 'SCS');
  assert.equal(s.stageNow?.name, 'Severe Cyclonic Storm');
});

const jtwcFixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

test('JTWC sync, feed of 11 Dec 2026: a formation alert is skipped, not fatal, and a reasoning the feed does not list is not asked for', async () => {
  const db = openMemoryDb();
  const files: Record<string, string> = {
    'jtwc.rss': jtwcFixture('jtwc-rss-2026-12-11.xml'),
    'io0626.tcw': jtwcFixture('jtwc-io0626-final.tcw'),
    'io0626web.txt': jtwcFixture('jtwc-io0626web-final.txt'),
    'sh0527.tcw': jtwcFixture('jtwc-sh0527.tcw'),
    'sh0527web.txt': jtwcFixture('jtwc-sh0527web.txt'),
    'sh0527prog.txt': jtwcFixture('jtwc-sh0527prog.txt'),
    // Invest 92P, South Pacific: a Tropical Cyclone Formation Alert, not a warning, in its own layout.
    'sh9227.tcw': jtwcFixture('jtwc-sh9227-formation-alert.tcw'),
  };
  const asked: string[] = [];
  const fetchMock = mock.method(globalThis, 'fetch', (input: URL) => {
    const file = new URL(input).pathname.split('/').pop()!;
    asked.push(file);
    // JTWC's server answers 403 for a file that does not exist, as for io0626prog.txt after the final warning.
    return Promise.resolve(file in files ? new Response(files[file]) : new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 }));
  });
  try {
    const r = await syncJtwc(db);
    assert.deepEqual(r.storms.sort(), ['IO062026', 'SH052027']);
  } finally {
    fetchMock.mock.restore();
  }
  const adv = db.prepare(`SELECT storm_id, number FROM advisories WHERE agency = 'JTWC' ORDER BY storm_id`).all().map((x) => ({ ...x }));
  assert.deepEqual(adv, [
    { storm_id: 'IO062026', number: '013' },
    { storm_id: 'SH052027', number: '023' },
  ]);
  assert.ok(!asked.includes('io0626prog.txt'), 'no reasoning is posted for a final warning, and the feed does not list one');
  const status = new Map((db.prepare(`SELECT source, last_error FROM source_status`).all() as { source: string; last_error: string | null }[]).map((s) => [s.source, s.last_error]));
  assert.equal(status.get('jtwc'), null);
  assert.ok(!(status.get('jtwc-prog') ?? '').includes('403'), 'a missing reasoning is not a failure');
});

test('JTWC sync: one storm whose file fails is reported, and the other storms are still stored', async () => {
  const db = openMemoryDb();
  const files: Record<string, string> = {
    'jtwc.rss': jtwcFixture('jtwc-rss-2026-12-11.xml'),
    'io0626.tcw': 'not a warning',
    'sh0527.tcw': jtwcFixture('jtwc-sh0527.tcw'),
  };
  const fetchMock = mock.method(globalThis, 'fetch', (input: URL) => {
    const file = new URL(input).pathname.split('/').pop()!;
    return Promise.resolve(file in files ? new Response(files[file]) : new Response('', { status: 403 }));
  });
  try {
    assert.deepEqual((await syncJtwc(db)).storms, ['SH052027']);
  } finally {
    fetchMock.mock.restore();
  }
  const s = db.prepare(`SELECT last_ok_at, last_error FROM source_status WHERE source = 'jtwc'`).get() as { last_ok_at: number | null; last_error: string };
  assert.equal(s.last_ok_at, null, 'not shown as fresh while a storm fails');
  assert.match(s.last_error, /^io0626: no header line/);
});
