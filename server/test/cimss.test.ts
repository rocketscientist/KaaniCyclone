import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDb } from '../src/db.ts';
import { parseAdtList, syncAdt } from '../src/sources/cimss.ts';
import { stormsForMap } from '../src/api.ts';
import { nowS } from '../src/time.ts';

// From tropic.ssec.wisc.edu/real-time/adt/06A-list.txt, 9 Dec 2026. ADT writes east longitudes as negative.
const LIST = `ADT91 LIST 06A.ODT CKZ=YES
=====    ADT-Version 9.1 =====
                  ----Intensity--- -Tno Values-- --------Tno/CI Rules-------- -Temperature-
           Time         MSLP/Vmax   Fnl Adj Ini   Cnstrnt Wkng Rpd   ET   ST   Cntr   Mean   Scene  EstRMW   MW   Storm Location  Fix
   Date    (UTC)   CI  (CKZ)/(kts)  Tno Raw Raw    Limit  Flag Wkng Flag Flag Region  Cloud  Type    (km)  Score   Lat     Lon    Mthd    Sat   VZA  Comments
2026DEC09 160000  3.2 1002.2  49.0  3.2 3.2 3.2  NO LIMIT  OFF  OFF  OFF  OFF -86.65 -84.80  UNIFRM   N/A   -0.0    1.27  -77.70  FCST      MSG2 37.4
2026DEC09 163000  3.3 1001.0  51.0  3.3 3.4 4.0  0.2T/hour OFF  OFF  OFF  OFF -82.54 -85.59  UNIFRM   N/A   -0.0    1.25  -77.65  FCST      MSG2 37.4
Utilizing history file /home/misc/ADTV9.1/scripts/history/06A.ODT
Successfully completed listing`;

const INDEX = `<a href="https://tropic.ssec.wisc.edu/real-time/adt/odt06A.html">06A</a> <a href="https://tropic.ssec.wisc.edu/real-time/adt/odt05S.html">05S</a>`;
const FAR = LIST.replaceAll('1.27  -77.70', '-14.0  -60.00').replaceAll('1.25  -77.65', '-14.1  -60.10');

test('ADT list: time, 1-minute wind, pressure and position, east longitudes positive', () => {
  assert.deepEqual(parseAdtList(LIST), [
    { t: Date.UTC(2026, 11, 9, 16) / 1000, kt: 49, mslp: 1002.2, lat: 1.27, lon: 77.7 },
    { t: Date.UTC(2026, 11, 9, 16, 30) / 1000, kt: 51, mslp: 1001, lat: 1.25, lon: 77.65 },
  ]);
  assert.deepEqual(parseAdtList('Successfully completed listing'), []);
});

test('ADT sync: each list goes to the tracked storm it is near, by position (ADT numbers storms its own way)', async () => {
  const db = openMemoryDb();
  const now = nowS();
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(now, now);
  const adv = db.prepare(`INSERT INTO advisories (agency, storm_id, number, base_time, fetched_at, wind_avg_min, raw) VALUES ('JTWC', 'IO062026', '006', ?, ?, 1, '')`).run(Date.UTC(2026, 11, 9, 12) / 1000, now);
  db.prepare('INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt) VALUES (?, 0, ?, 1.4, 78.1, 50)').run(Number(adv.lastInsertRowid), Date.UTC(2026, 11, 9, 12) / 1000);
  const fetchMock = mock.method(globalThis, 'fetch', (input: URL) => {
    const p = new URL(input).pathname;
    if (p.endsWith('adt.html')) return Promise.resolve(new Response(INDEX));
    if (p.endsWith('06A-list.txt')) return Promise.resolve(new Response(LIST));
    if (p.endsWith('05S-list.txt')) return Promise.resolve(new Response(FAR));
    return Promise.resolve(new Response('not found', { status: 404 }));
  });
  try {
    assert.equal(await syncAdt(db), 2);
    assert.equal(await syncAdt(db), 0);
  } finally {
    fetchMock.mock.restore();
  }
  const rows = db.prepare(`SELECT storm_id, run_time, vmax_kt FROM model_tracks WHERE model = 'ADT' ORDER BY run_time`).all();
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      { storm_id: 'IO062026', run_time: Date.UTC(2026, 11, 9, 16) / 1000, vmax_kt: 49 },
      { storm_id: 'IO062026', run_time: Date.UTC(2026, 11, 9, 16, 30) / 1000, vmax_kt: 51 },
    ],
  );
  const [s] = stormsForMap(db);
  assert.deepEqual(s.satellite, {
    source: 'CIMSS ADT',
    windAvgMin: 1,
    points: [
      // With the centre's position: the map's live tracker shows where the satellite put it.
      { t: Date.UTC(2026, 11, 9, 16) / 1000, windKmh: 91, mslp: 1002.2, lat: 1.27, lon: 77.7 },
      { t: Date.UTC(2026, 11, 9, 16, 30) / 1000, windKmh: 94, mslp: 1001, lat: 1.25, lon: 77.65 },
    ],
  });
});
