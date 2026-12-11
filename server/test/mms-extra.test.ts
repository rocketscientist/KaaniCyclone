import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDb } from '../src/db.ts';
import { likelihoods, syncMms, syncMmsRain } from '../src/sources/mms.ts';
import { stormsForMap } from '../src/api.ts';
import { nowS } from '../src/time.ts';

// MMS cyclone alert 3484, 9 Dec 2026.
const CYCLONE_TEXT =
  'The Cyclonic Storm named “Kaani”, now lies 600 km southeast of Male\' (Maldives). Sustained winds around Cyclonic Storm area is expected to be 50 – 60 mph, gusting to 65 mph. It is very likely to move west-southwestwards and intensify further into a Severe Cyclonic Storm by the evening of 9th December, 2026. ';

test('likelihood wording: IMD terms with their chance bands, the storm type named, and the sentence they came from', () => {
  assert.deepEqual(likelihoods(CYCLONE_TEXT), [
    {
      term: 'very likely',
      minPct: 50,
      maxPct: 75,
      category: 'SCS',
      sentence: 'It is very likely to move west-southwestwards and intensify further into a Severe Cyclonic Storm by the evening of 9th December, 2026.',
    },
  ]);
  assert.deepEqual(
    likelihoods('It is likely to move west-southwestwards till 10th Dec morning. Landfall is unlikely before Friday. It is most likely to weaken into a Deep Depression.').map((l) => [
      l.term,
      l.minPct,
      l.maxPct,
      l.category,
    ]),
    [
      ['likely', 25, 50, null],
      ['unlikely', 0, 25, null],
      ['most likely', 75, 100, 'DD'],
    ],
  );
  assert.deepEqual(likelihoods('Heavy rain expected.'), []);
});

function dashboard(alerts: object[]) {
  return { allAlerts: alerts };
}

test('/api/storms: the latest MMS cyclone alert naming the storm gives its official outlook', async () => {
  const db = openMemoryDb();
  const now = nowS();
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(now, now);
  const sent = new Date((now - 3600) * 1000).toISOString();
  const alert = {
    id: 'urn:oid:2.49.0.1.462.0.2026.12.9.15.0.15',
    url: 'https://cap.meteorology.gov.mv/rss/alerts/3484',
    event: 'Tropical Cyclone',
    headline: 'Cyclone White',
    description: CYCLONE_TEXT,
    sent,
    expires: new Date((now + 3600) * 1000).toISOString(),
    atolls: ['L'],
    level_color: 'white',
  };
  const other = { ...alert, id: 'urn:rain', event: 'Heavy rain', description: 'Heavy rain is very likely in the south.' };
  const fetchMock = mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json(dashboard([other, alert]))));
  try {
    await syncMms(db);
  } finally {
    fetchMock.mock.restore();
  }
  const [s] = stormsForMap(db);
  assert.equal(s.outlook?.source, 'MMS');
  assert.equal(s.outlook?.url, 'https://cap.meteorology.gov.mv/rss/alerts/3484');
  assert.equal(s.outlook?.issuedAt, Math.floor(Date.parse(sent) / 1000));
  assert.deepEqual(
    s.outlook?.statements.map((l) => [l.term, l.category]),
    [['very likely', 'SCS']],
  );
});

test('/api/storms: no alert about the storm means no outlook', () => {
  const db = openMemoryDb();
  const now = nowS();
  db.prepare(`INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES ('IO062026', 'KAANI', 'NIO', ?, ?)`).run(now, now);
  assert.equal(stormsForMap(db)[0].outlook, null);
});

/** The dashboard for a point: its nearest station, that station's hourly rain, and the daily totals. */
function rainDashboard(u: URL) {
  const south = Number(u.searchParams.get('latitude')) < 3;
  return {
    station: south
      ? { id: 'kadhdhoo-airport', name: 'Kadhdhoo Airport', latitude: 1.8592, longitude: 73.5219, measured_at: '2026-12-09T16:30:00+05:00', rain: null }
      : { id: 'k-dhiffushi', name: 'K. Dhiffushi', latitude: 4.4419, longitude: 73.7136, measured_at: '2026-12-09T22:10:00+05:00', rain: 0 },
    rainWind: south ? { '2026-12-09 15:00:00': { wind: 7, rain: 0 }, '2026-12-09 16:00:00': { wind: 7.4, rain: 12.5 } } : { '2026-12-09 22:00:00': { wind: 6.4, rain: 0 } },
    accumulatedRainfall: {
      from: '2026-12-08T08:00:00+05:00',
      to: '2026-12-09T08:00:00+05:00',
      stations: [
        { id: 'kadhdhoo-airport', rainfall: 3.2 },
        { id: 'fuvahmulah-airport', rainfall: 19.4 },
        { id: '../etc', rainfall: 1 },
        { id: 'bad-value', rainfall: 'x' },
      ],
    },
  };
}

test('MMS rain: each atoll asks for its nearest station; hourly rain and official daily totals are stored once', async () => {
  const db = openMemoryDb();
  const isl = db.prepare(`INSERT INTO islands (id, name, atoll, lat, lon, source, location_id) VALUES (?, ?, ?, ?, ?, 'test', 'cell:test')`);
  isl.run('gan', 'Gan', 'Laamu', 1.9068, 73.5366);
  isl.run('fonadhoo', 'Fonadhoo', 'Laamu', 1.8333, 73.5026);
  isl.run('dhiffushi', 'Dhiffushi', 'Kaafu', 4.4419, 73.7136);
  const asked: string[] = [];
  const fetchMock = mock.method(globalThis, 'fetch', (input: URL) => {
    const u = new URL(input);
    asked.push(`${u.searchParams.get('latitude')},${u.searchParams.get('longitude')}`);
    return Promise.resolve(Response.json(rainDashboard(u)));
  });
  try {
    assert.ok((await syncMmsRain(db, 0)) > 0);
    assert.equal(await syncMmsRain(db, 0), 0);
  } finally {
    fetchMock.mock.restore();
  }
  assert.equal(asked.length, 4, 'one request per atoll per pass');
  const st = db.prepare(`SELECT station, name, lat, lon FROM stations WHERE source = 'mms' ORDER BY station`).all();
  assert.deepEqual(
    st.map((r) => ({ ...r })),
    [
      { station: 'k-dhiffushi', name: 'K. Dhiffushi', lat: 4.4419, lon: 73.7136 },
      { station: 'kadhdhoo-airport', name: 'Kadhdhoo Airport', lat: 1.8592, lon: 73.5219 },
    ],
  );
  const hourly = db.prepare(`SELECT obs_time t, value v FROM observations WHERE source = 'mms' AND station = 'kadhdhoo-airport' AND variable = 'rain_1h' ORDER BY obs_time`).all();
  // Hours are as MMS labels them, in Maldives time (UTC+5).
  assert.deepEqual(
    hourly.map((r) => ({ ...r })),
    [
      { t: Date.UTC(2026, 11, 9, 10) / 1000, v: 0 },
      { t: Date.UTC(2026, 11, 9, 11) / 1000, v: 12.5 },
    ],
  );
  const daily = db.prepare(`SELECT station, obs_time t, value v FROM observations WHERE source = 'mms' AND variable = 'rain_24h' ORDER BY station`).all();
  assert.deepEqual(
    daily.map((r) => ({ ...r })),
    [
      { station: 'fuvahmulah-airport', t: Date.UTC(2026, 11, 9, 3) / 1000, v: 19.4 },
      { station: 'kadhdhoo-airport', t: Date.UTC(2026, 11, 9, 3) / 1000, v: 3.2 },
    ],
  );
});

test('MMS rain: the oldest hour in the 24-h feed is only partly inside it and never overwrites the full hour', async () => {
  const db = openMemoryDb();
  db.prepare(`INSERT INTO islands (id, name, atoll, lat, lon, source, location_id) VALUES ('fonadhoo', 'Fonadhoo', 'Laamu', 1.8333, 73.5026, 'test', 'cell:test')`).run();
  const feed = (from: number, last: number) => {
    const rainWind: Record<string, { wind: number; rain: number }> = {};
    for (let t = from; t <= last; t += 3600_000) {
      const d = new Date(t + 5 * 3600_000).toISOString();
      rainWind[`${d.slice(0, 10)} ${d.slice(11, 13)}:00:00`] = { wind: 10, rain: t === Date.UTC(2026, 11, 10, 13) ? (last === t ? 33 : 1) : 0 };
    }
    return { station: { id: 'kadhdhoo-airport', name: 'Kadhdhoo Airport', latitude: 1.8592, longitude: 73.5219 }, rainWind };
  };
  // 10 Dec 18:00 MVT (13:00 UTC): 33 mm while it is the newest hour; a day later MMS lists it again as the
  // oldest of 25 hours, holding only the rain from the last minutes of that hour (as on 11 Dec 2026).
  const passes = [feed(Date.UTC(2026, 11, 9, 14), Date.UTC(2026, 11, 10, 13)), feed(Date.UTC(2026, 11, 10, 13), Date.UTC(2026, 11, 11, 13))];
  const fetchMock = mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json(passes.shift())));
  try {
    await syncMmsRain(db, 0);
    await syncMmsRain(db, 0);
  } finally {
    fetchMock.mock.restore();
  }
  const v = db.prepare(`SELECT value FROM observations WHERE source = 'mms' AND station = 'kadhdhoo-airport' AND variable = 'rain_1h' AND obs_time = ?`).get(Date.UTC(2026, 11, 10, 13) / 1000) as { value: number };
  assert.equal(v.value, 33);
});
