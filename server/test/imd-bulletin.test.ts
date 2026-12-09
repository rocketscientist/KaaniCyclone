import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openMemoryDb } from '../src/db.ts';
import { bulletinText, NotABulletinError, parseBulletin, syncImd } from '../src/sources/imd.ts';
import { stormsForMap } from '../src/api.ts';
import { nowS } from '../src/time.ts';

// IMD National Bulletin No. 18 on Kaani, issued 22:30 IST 9 Dec 2026, as published (PDF).
const PDF = new Uint8Array(readFileSync(new URL('./fixtures/imd-national-bulletin-18.pdf', import.meta.url)));
const PDF_PATH = 'uploads/archive/1/1_c7d9fb9a56ffd5705862.pdf';
// The home page's menu link to the latest national bulletin, as published.
const HOME = `<li><a href="uploads/archive/2/2_a6a2cb7b88574146f59e.pdf" target="_blank" rel="noopener">Tropical Weather Outlook</a></li> <li><a href="${PDF_PATH}" target="_blank" rel="noopener">National Bulletin</a></li>`;
const utc = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h, m) / 1000;

test('IMD bulletin: number, issue time, stage, position, motion, forecast table in km/h ranges, storm surge', async () => {
  const b = parseBulletin(await bulletinText(PDF));
  assert.equal(b.number, '18');
  assert.equal(b.issuedAt, utc(9, 17)); // 22:30 IST
  assert.equal(b.name, 'KAANI');
  assert.equal(b.category, 'SCS');
  assert.equal(b.baseTime, utc(9, 15)); // 20:30 IST
  assert.deepEqual(b.motion, { bearingDeg: 225, kmh: 19, hours: 6 });
  assert.equal(b.points.length, 12);
  assert.deepEqual(b.points[0], { t: utc(9, 15), lat: 1.5, lon: 77.8, minKmh: 90, maxKmh: 100, gustKmh: 110, category: 'SCS' });
  assert.deepEqual(b.points[5], { t: utc(11, 0), lat: 1.9, lon: 73.8, minKmh: 110, maxKmh: 120, gustKmh: 130, category: 'SCS' });
  assert.deepEqual(b.points[11], { t: utc(14, 0), lat: 3.4, lon: 64.8, minKmh: 25, maxKmh: 35, gustKmh: 45, category: 'LOW' });
  assert.deepEqual(b.surge, {
    minM: 1.5,
    maxM: 2.5,
    where: 'Maldives',
    sentence: 'The storm surge of height 1.5 to 2.5 m above astronomical tide is likely to inundate low lying areas of Maldives at the time of landfall.',
  });
});

test('IMD bulletin: parts it does not state stay empty', () => {
  const b = parseBulletin('NATIONAL BULLETIN NO. 19 (BOB/11/2026)\nSubject: Depression over the Arabian Sea\nNo forecast table.');
  assert.equal(b.number, '19');
  assert.equal(b.issuedAt, null);
  assert.equal(b.name, null);
  assert.equal(b.category, 'D');
  assert.equal(b.baseTime, null);
  assert.deepEqual(b.points, []);
  assert.equal(b.motion, null);
  assert.equal(b.surge, null);
});

// Text of other real bulletins (PDF text layer, as bulletinText reads it): each stage words things differently.
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const utcNov = (d: number, h: number, m = 0) => Date.UTC(2026, 10, d, h, m) / 1000;

test('IMD bulletin, depression stage: position wrapped over lines, no stated speed, no table, no surge', () => {
  assert.deepEqual(parseBulletin(fixture('imd-national-bulletin-01.txt')), {
    number: '1',
    issuedAt: utc(7, 4, 10), // 09:40 IST
    name: null,
    category: 'D',
    baseTime: utc(7, 0), // 05:30 IST
    position: { lat: 4.4, lon: 83.2 },
    motion: null, // "moved nearly westwards, intensified into a Depression"
    points: [],
    surge: null,
  });
});

test('IMD bulletin, deep depression stage: "with the speed of", position wrapped over lines', () => {
  const b = parseBulletin(fixture('imd-national-bulletin-08.txt'));
  assert.equal(b.category, 'DD');
  assert.equal(b.name, null);
  assert.equal(b.baseTime, utc(8, 6)); // 11:30 IST
  assert.deepEqual(b.position, { lat: 3.3, lon: 81.5 });
  assert.deepEqual(b.motion, { bearingDeg: 247.5, kmh: 13, hours: 6 });
  assert.equal(b.points.length, 11);
  assert.deepEqual(b.points[0], { t: utc(8, 6), lat: 3.3, lon: 81.5, minKmh: 50, maxKmh: 60, gustKmh: 70, category: 'DD' });
  assert.deepEqual(b.points[10], { t: utc(12, 6), lat: 3.9, lon: 73.1, minKmh: 70, maxKmh: 80, gustKmh: 90, category: 'CS' });
  assert.equal(b.surge, null);
});

test('IMD bulletin, cyclonic storm stage: "3.2°Nand Longitude"', () => {
  const b = parseBulletin(fixture('imd-national-bulletin-12.txt'));
  assert.equal(b.name, 'KAANI');
  assert.equal(b.category, 'CS');
  assert.equal(b.baseTime, utc(8, 21)); // 02:30 IST on the 9th
  assert.deepEqual(b.position, { lat: 3.2, lon: 79.4 });
  assert.deepEqual(b.motion, { bearingDeg: 270, kmh: 13, hours: 6 });
  assert.equal(b.points.length, 13);
  assert.deepEqual(b.points[12], { t: utc(13, 18), lat: 3.0, lon: 67.3, minKmh: 20, maxKmh: 30, gustKmh: 40, category: 'LOW' });
});

test('IMD bulletin, another storm: "Sub:", quoted name, "Storm surge of 0.5 to 1.0 m height"', () => {
  const b = parseBulletin(fixture('imd-national-bulletin-akvan-36.txt'));
  assert.equal(b.number, '36');
  assert.equal(b.issuedAt, utcNov(20, 0));
  assert.equal(b.name, 'AKVAN');
  assert.equal(b.category, 'CS');
  assert.equal(b.baseTime, utcNov(19, 21));
  assert.deepEqual(b.position, { lat: 17.7, lon: 84.9 });
  assert.deepEqual(b.motion, { bearingDeg: 337.5, kmh: 21, hours: 6 });
  assert.equal(b.points.length, 5);
  assert.deepEqual(b.points[4], { t: utcNov(21, 0), lat: 22.2, lon: 85.2, minKmh: 25, maxKmh: 35, gustKmh: 45, category: 'LOW' });
  assert.deepEqual(b.surge, {
    minM: 0.5,
    maxM: 1,
    where: 'Andhra Pradesh (Kakinada, Vizianagaram, Srikakulam and Visakhapatnam districts) and south coastal Odisha (Ganjam and Puri districts)',
    sentence:
      'Storm surge of 0.5 to 1.0 m height above astronomical tide is very likely to inundate low lying areas of Andhra Pradesh (Kakinada, Vizianagaram, Srikakulam and Visakhapatnam districts) and south coastal Odisha (Ganjam and Puri districts) during the time of landfall.',
  });
});

test('IMD bulletin, last one: "weakened into a Well Marked Low Pressure Area", no position, table or surge', () => {
  assert.deepEqual(parseBulletin(fixture('imd-national-bulletin-akvan-42.txt')), {
    number: '42',
    issuedAt: utcNov(20, 19, 45),
    name: 'AKVAN',
    category: 'LOW',
    baseTime: null,
    position: null,
    motion: null,
    points: [],
    surge: null,
  });
});

test('IMD bulletin, after landfall: "crossed … lay centred over <place> near <position>, at <time>", "gusting to75"', () => {
  const b = parseBulletin(fixture('imd-national-bulletin-akvan-38.txt'));
  assert.equal(b.number, '38');
  assert.equal(b.name, 'AKVAN');
  assert.equal(b.category, 'CS');
  assert.equal(b.baseTime, utcNov(20, 3)); // 08:30 IST
  assert.deepEqual(b.position, { lat: 19.2, lon: 84.8 });
  assert.deepEqual(b.motion, { bearingDeg: 337.5, kmh: 26, hours: 6 });
  assert.equal(b.points.length, 4);
  assert.deepEqual(b.points[1], { t: utcNov(20, 6), lat: 19.9, lon: 84.8, minKmh: 55, maxKmh: 65, gustKmh: 75, category: 'DD' });
});

test('IMD bulletin, other position wordings: "(Latitude …)" without "near"; "weakened into a Deep Depression … at <time>, near …"', () => {
  const b37 = parseBulletin(fixture('imd-national-bulletin-akvan-37.txt'));
  assert.equal(b37.baseTime, utcNov(20, 0)); // 05:30 IST
  assert.deepEqual(b37.position, { lat: 18.3, lon: 84.8 });
  const b39 = parseBulletin(fixture('imd-national-bulletin-akvan-39.txt'));
  assert.equal(b39.category, 'DD');
  assert.equal(b39.baseTime, utcNov(20, 6)); // 11:30 IST
  assert.deepEqual(b39.position, { lat: 19.6, lon: 84.9 });
  assert.deepEqual(b39.motion, { bearingDeg: 22.5, kmh: 24, hours: 6 });
});

test('IMD bulletin: a table row wrapped over two lines is still read; a row missing a part is not', () => {
  const text = fixture('imd-national-bulletin-12.txt');
  const wrapped = parseBulletin(text.replace('Well Marked Low Pressure Area', 'Well Marked Low Pressure\nArea'));
  assert.equal(wrapped.points.length, 13);
  assert.equal(wrapped.points[12].category, 'LOW');
  assert.throws(() => parseBulletin(text.replace('70-80 gusting to 90 Cyclonic Storm', '70-80 Cyclonic Storm')), /read 12 of 13 forecast rows/);
});

test('IMD bulletin: a table in UTC (as in the RSMC advisory for Panel countries) is refused, not read as IST', () => {
  assert.throws(() => parseBulletin(fixture('imd-rsmc-advisory-10.txt')), /not a national bulletin/);
  assert.throws(() => parseBulletin(fixture('imd-national-bulletin-12.txt').replace('(IST)', '(UTC)')), /not in IST/);
});

// Published as a national bulletin on 23 Nov 2026: an image reading "NO WARNINGS", with no text.
const NO_WARNINGS = new Uint8Array(readFileSync(new URL('./fixtures/imd-national-bulletin-no-warnings.pdf', import.meta.url)));

test('IMD bulletin: a PDF that is not a bulletin (IMD\'s "no warnings" image) is refused', async () => {
  assert.throws(() => parseBulletin(''), NotABulletinError);
  assert.throws(() => parseBulletin(fixture('imd-rsmc-advisory-10.txt')), NotABulletinError);
  const text = await bulletinText(NO_WARNINGS);
  assert.throws(() => parseBulletin(text), NotABulletinError);
});

function withKaani() {
  const db = openMemoryDb();
  const now = nowS();
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(now, now);
  return db;
}

/** IMD's track page (no system on it here), its home page linking the bulletin, and the bulletin. */
function imdSite(counts: Record<string, number>) {
  return (input: URL) => {
    const u = new URL(input);
    counts[u.pathname] = (counts[u.pathname] ?? 0) + 1;
    if (u.hostname === 'rsmcnewdelhi.imd.gov.in' && u.pathname === `/${PDF_PATH}`) return Promise.resolve(new Response(PDF));
    if (u.hostname === 'rsmcnewdelhi.imd.gov.in') return Promise.resolve(new Response(HOME));
    return Promise.resolve(new Response('<html></html>'));
  };
}

test('IMD sync: the latest bulletin becomes an IMD advisory and observed fix, downloaded once', async () => {
  const db = withKaani();
  const counts: Record<string, number> = {};
  const fetchMock = mock.method(globalThis, 'fetch', imdSite(counts));
  try {
    assert.ok((await syncImd(db)) > 0);
    await syncImd(db);
  } finally {
    fetchMock.mock.restore();
  }
  assert.equal(counts[`/${PDF_PATH}`], 1, 'a bulletin already stored is not downloaded again');
  const adv = db.prepare(`SELECT id, number, base_time, issued_at, wind_avg_min FROM advisories WHERE agency = 'IMD'`).all() as {
    id: number;
    number: string;
    base_time: number;
    issued_at: number;
    wind_avg_min: number;
  }[];
  assert.deepEqual(
    adv.map((a) => [a.number, a.base_time, a.issued_at, a.wind_avg_min]),
    [['NB18', utc(9, 15), utc(9, 17), 3]],
  );
  // Sustained wind as the middle of IMD's range (90–100 km/h), gusts as stated.
  const p0 = db.prepare('SELECT tau, lat, lon, vmax_kt, gust_kt FROM advisory_points WHERE advisory_id = ? AND tau = 0').get(adv[0].id) as Record<string, number>;
  assert.deepEqual({ ...p0 }, { tau: 0, lat: 1.5, lon: 77.8, vmax_kt: 95 / 1.852, gust_kt: 110 / 1.852 });
  const obs = db.prepare(`SELECT run_time, lat, lon FROM model_tracks WHERE storm_id = 'IO062026' AND model = 'IMD_OBS'`).all();
  assert.deepEqual(
    obs.map((r) => ({ ...r })),
    [{ run_time: utc(9, 15), lat: 1.5, lon: 77.8 }],
  );
});

test('/api/storms: the newest IMD bulletin leads, with its wind ranges, stated motion and storm surge', async () => {
  const db = withKaani();
  // JTWC's 12Z warning is older than IMD's 15Z bulletin position.
  const j = Number(
    db.prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, fetched_at, wind_avg_min, raw) VALUES ('JTWC', 'IO062026', '006', ?, ?, 1, '')`).run(utc(9, 12), nowS()).lastInsertRowid,
  );
  db.prepare('INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt) VALUES (?, 0, ?, 1.4, 78.1, 50)').run(j, utc(9, 12));
  const fetchMock = mock.method(globalThis, 'fetch', imdSite({}));
  try {
    await syncImd(db);
  } finally {
    fetchMock.mock.restore();
  }
  const [s] = stormsForMap(db);
  assert.equal(s.agency, 'IMD');
  assert.equal(s.advisory?.number, 'NB18');
  assert.deepEqual(
    [s.track[0].lat, s.track[0].lon, s.track[0].windKmh, s.track[0].category, s.track[0].windRangeKmh, s.track[0].gustKmh],
    [1.5, 77.8, 95, 'SCS', [90, 100], 110],
  );
  assert.deepEqual(s.motionNow, { kmh: 19, bearingDeg: 225, from: utc(9, 9), to: utc(9, 15), source: 'IMD' });
  assert.deepEqual(s.surge, {
    minM: 1.5,
    maxM: 2.5,
    where: 'Maldives',
    sentence: 'The storm surge of height 1.5 to 2.5 m above astronomical tide is likely to inundate low lying areas of Maldives at the time of landfall.',
    issuedAt: utc(9, 17),
  });
});

// RSMC New Delhi's national bulletin archive, first page (30 newest), as published on 9 Dec 2026 (table only).
const ARCHIVE = fixture('imd-national-bulletin-archive.html');
const pdf = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
// Real bulletins from that page, cut to their first two pages (header, position and table) to stay small.
const ARCHIVED: Record<string, Uint8Array> = {
  '/uploads/archive/1/1_df49370e81a32aa8d538.pdf': pdf('imd-national-bulletin-12-pages-1-2.pdf'),
  '/uploads/archive/1/1_d7c24bcd18d8a5c8574e.pdf': pdf('imd-national-bulletin-08-pages-1-2.pdf'),
  '/uploads/archive/1/1_b1768ffdd62f8934fcf7.pdf': NO_WARNINGS,
};

/** IMD's site with the archive page; `pdfs` overrides what a bulletin path serves. Counts each PDF download. */
function imdSiteWithArchive(counts: Record<string, number>, pdfs: Record<string, Uint8Array>) {
  return (input: URL) => {
    const u = new URL(input);
    if (u.hostname !== 'rsmcnewdelhi.imd.gov.in') return Promise.resolve(new Response('<html></html>'));
    if (u.pathname.endsWith('.pdf')) {
      counts[u.pathname] = (counts[u.pathname] ?? 0) + 1;
      // Archived bulletins without a fixture stand in as the "no warnings" image: only how often they are fetched matters.
      return Promise.resolve(new Response(u.pathname === `/${PDF_PATH}` ? PDF : (pdfs[u.pathname] ?? NO_WARNINGS)));
    }
    return Promise.resolve(new Response(u.pathname === '/archive-information.php' ? ARCHIVE : HOME));
  };
}

test('IMD sync: archived national bulletins are imported a few per run, newest first, each downloaded once', async () => {
  const db = withKaani();
  const counts: Record<string, number> = {};
  const total = () => Object.values(counts).reduce((a, b) => a + b, 0);
  const perRun: number[] = [];
  const fetchMock = mock.method(globalThis, 'fetch', imdSiteWithArchive(counts, ARCHIVED));
  try {
    for (let run = 0; run < 7; run++) {
      const before = total();
      await syncImd(db, 0);
      perRun.push(total() - before);
    }
  } finally {
    fetchMock.mock.restore();
  }
  // The current bulletin and the archive's 30, at most 6 a run.
  assert.deepEqual(perRun, [6, 6, 6, 6, 6, 1, 0]);
  assert.ok(Object.values(counts).every((n) => n === 1), 'no bulletin downloaded twice');
  assert.equal(counts[`/${PDF_PATH}`], 1);
  const adv = db.prepare(`SELECT number, base_time FROM advisories WHERE agency = 'IMD' ORDER BY base_time`).all() as { number: string; base_time: number }[];
  assert.deepEqual(
    adv.map((a) => [a.number, a.base_time]),
    [
      ['NB12', utc(8, 21)],
      ['NB18', utc(9, 15)],
    ],
  );
  const fixes = db.prepare(`SELECT run_time FROM model_tracks WHERE storm_id = 'IO062026' AND model = 'IMD_OBS' ORDER BY run_time`).all() as { run_time: number }[];
  assert.deepEqual(
    fixes.map((r) => r.run_time),
    [utc(8, 21), utc(9, 15)],
  );
  const row = (path: string) =>
    ({ ...(db.prepare('SELECT storm_id, advisory_id, number FROM imd_bulletins WHERE url = ?').get(`https://rsmcnewdelhi.imd.gov.in${path}`) as object) });
  // A depression's bulletin names no storm, so it stays unlinked; the "no warnings" image is recorded, not retried.
  assert.deepEqual(row('/uploads/archive/1/1_d7c24bcd18d8a5c8574e.pdf'), { storm_id: null, advisory_id: null, number: '8' });
  assert.deepEqual(row('/uploads/archive/1/1_b1768ffdd62f8934fcf7.pdf'), { storm_id: null, advisory_id: null, number: null });
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM imd_bulletins').get() as { n: number }).n, 31);
});

test('IMD sync: a bulletin whose table cannot be read is recorded and reported once, not fetched every run', async () => {
  const db = withKaani();
  const counts: Record<string, number> = {};
  // Made with Ghostscript: a bulletin number and a table row missing its gust.
  const bad = { '/uploads/archive/1/1_556c7d8feff240ab7974.pdf': pdf('imd-national-bulletin-malformed.pdf') };
  const fetchMock = mock.method(globalThis, 'fetch', imdSiteWithArchive(counts, bad));
  try {
    await assert.rejects(syncImd(db, 0), /1_556c7d8feff240ab7974\.pdf: IMD bulletin 99: read 0 of 1 forecast rows/);
    await syncImd(db, 0);
  } finally {
    fetchMock.mock.restore();
  }
  assert.equal(counts['/uploads/archive/1/1_556c7d8feff240ab7974.pdf'], 1);
  assert.deepEqual(
    { ...(db.prepare('SELECT advisory_id, storm_id FROM imd_bulletins WHERE url LIKE ?').get('%1_556c7d8feff240ab7974.pdf') as object) },
    { advisory_id: null, storm_id: null },
  );
  // The rest of that run's bulletins were still read.
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM advisories WHERE agency = 'IMD'`).get() as { n: number }).n, 1);
});

// NB 8 names no storm (Deep Depression at 3.3°N 81.5°E, 11:30 IST = 06Z on 8 Dec).
const NB8_PATH = 'uploads/archive/1/1_d7c24bcd18d8a5c8574e.pdf';
const NB8 = pdf('imd-national-bulletin-08-pages-1-2.pdf');

function depressionSite(counts: Record<string, number>) {
  const home = `<li><a href="${NB8_PATH}" target="_blank" rel="noopener">National Bulletin</a></li>`;
  return (input: URL) => {
    const u = new URL(input);
    if (u.hostname !== 'rsmcnewdelhi.imd.gov.in') return Promise.resolve(new Response('<html></html>'));
    if (u.pathname === `/${NB8_PATH}`) {
      counts[u.pathname] = (counts[u.pathname] ?? 0) + 1;
      return Promise.resolve(new Response(NB8));
    }
    return Promise.resolve(new Response(home)); // the archive page too: no rows
  };
}

function storm(db: ReturnType<typeof openMemoryDb>, id: string, name: string | null, fixes: [number, number, number][]) {
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES (?, ?, 'NIO', ?, ?)`).run(id, name, nowS(), nowS());
  for (const [t, lat, lon] of fixes)
    db.prepare(`INSERT INTO model_tracks (storm_id, model, run_time, tau, lat, lon, source, fetched_at) VALUES (?, 'BEST', ?, 0, ?, ?, 'jtwc', ?)`).run(id, t, lat, lon, nowS());
}

async function syncDepression(db: ReturnType<typeof openMemoryDb>, counts: Record<string, number> = {}) {
  const fetchMock = mock.method(globalThis, 'fetch', depressionSite(counts));
  try {
    await syncImd(db, 0);
  } finally {
    fetchMock.mock.restore();
  }
  return db.prepare(`SELECT storm_id, advisory_id FROM imd_bulletins WHERE url = ?`).get(`https://rsmcnewdelhi.imd.gov.in/${NB8_PATH}`) as { storm_id: string | null; advisory_id: number | null };
}

test('IMD sync: a depression bulletin is linked to the tracked storm whose track passes its position at its time', async () => {
  const db = openMemoryDb();
  // JTWC's fixes either side of 06Z put Kaani about 10 km from IMD's position then.
  storm(db, 'IO062026', 'KAANI', [
    [utc(8, 0), 3.4, 82.0],
    [utc(8, 12), 3.2, 81.1],
  ]);
  const r = await syncDepression(db);
  assert.equal(r.storm_id, 'IO062026');
  const adv = db.prepare(`SELECT id, number, base_time FROM advisories WHERE agency = 'IMD'`).all() as { id: number; number: string; base_time: number }[];
  assert.deepEqual(
    adv.map((a) => [a.number, a.base_time]),
    [['NB8', utc(8, 6)]],
  );
  assert.equal(r.advisory_id, adv[0].id);
  assert.deepEqual(
    db.prepare(`SELECT run_time, lat, lon FROM model_tracks WHERE model = 'IMD_OBS'`).all().map((x) => ({ ...x })),
    [{ run_time: utc(8, 6), lat: 3.3, lon: 81.5 }],
  );
});

test('IMD sync: a depression bulletin far from every tracked storm, or near two, stays unlinked', async () => {
  const far = openMemoryDb();
  // About 600 km west of IMD's position at 06Z.
  storm(far, 'IO062026', 'KAANI', [[utc(8, 6), 3.3, 76.1]]);
  assert.deepEqual({ ...(await syncDepression(far)) }, { storm_id: null, advisory_id: null });

  const stale = openMemoryDb();
  // Right place, but its only fix is 18 h away from the bulletin's time.
  storm(stale, 'IO062026', 'KAANI', [[utc(9, 0), 3.3, 81.5]]);
  assert.deepEqual({ ...(await syncDepression(stale)) }, { storm_id: null, advisory_id: null });

  const two = openMemoryDb();
  storm(two, 'IO062026', 'KAANI', [[utc(8, 6), 3.4, 81.6]]);
  storm(two, 'IO072026', null, [[utc(8, 6), 3.0, 80.5]]);
  assert.deepEqual({ ...(await syncDepression(two)) }, { storm_id: null, advisory_id: null });
  assert.equal((two.prepare(`SELECT COUNT(*) AS n FROM advisories`).get() as { n: number }).n, 0);
});

test('IMD sync: a bulletin read before its storm was tracked is linked on a later run, without downloading it again', async () => {
  const db = openMemoryDb();
  const counts: Record<string, number> = {};
  assert.equal((await syncDepression(db, counts)).storm_id, null);
  storm(db, 'IO062026', null, [
    [utc(8, 0), 3.4, 82.0],
    [utc(8, 12), 3.2, 81.1],
  ]);
  const r = await syncDepression(db, counts);
  assert.equal(r.storm_id, 'IO062026');
  assert.ok(r.advisory_id);
  assert.equal(counts[`/${NB8_PATH}`], 1);
});

test('IMD sync: a bulletin recorded as unreadable is read again from its stored text, not downloaded', async () => {
  const db = openMemoryDb();
  storm(db, 'IO052026', 'AKVAN', []);
  const url = 'https://rsmcnewdelhi.imd.gov.in/uploads/archive/1/1_c0dfa9a6dff46705f793.pdf';
  // As an earlier parser left it: "read 3 of 4 forecast rows".
  db.prepare(`INSERT INTO imd_bulletins (url, advisory_id, storm_id, number, issued_at, parsed, text, fetched_at) VALUES (?, NULL, NULL, NULL, NULL, '{"error":"read 3 of 4"}', ?, ?)`).run(
    url,
    fixture('imd-national-bulletin-akvan-38.txt'),
    nowS(),
  );
  await syncDepression(db);
  const row = db.prepare('SELECT storm_id, number, advisory_id FROM imd_bulletins WHERE url = ?').get(url) as { storm_id: string; number: string; advisory_id: number };
  assert.deepEqual([row.storm_id, row.number], ['IO052026', '38']);
  assert.deepEqual({ ...(db.prepare('SELECT number, base_time FROM advisories WHERE id = ?').get(row.advisory_id) as object) }, { number: 'NB38', base_time: utcNov(20, 3) });
});
