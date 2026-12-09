import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openMemoryDb } from '../src/db.ts';
import { bulletinText, parseBulletin, syncImd } from '../src/sources/imd.ts';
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

test('IMD bulletin: a PDF without text (a scan) is refused', () => {
  assert.throws(() => parseBulletin(''), /not a national bulletin/);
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
