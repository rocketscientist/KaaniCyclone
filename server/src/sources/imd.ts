// IMD (RSMC New Delhi) is the WMO centre for the North Indian Ocean, so its stages are the official
// ones there. Its interactive track page carries the observed track and latest forecast as map marker
// tooltips; they are read as text, never executed. Winds are 3-minute means in knots. The page's km/h
// do not match its knots, so only the knots are used.
import type { DB } from '../db.ts';
import { tx, markSource } from '../db.ts';
import { extractText, getDocumentProxy } from 'unpdf';
import { fetchBytes, fetchText } from '../net.ts';
import { nowS } from '../time.ts';
import { scale } from '../calc/severity.ts';

const TRACK_PAGE = 'https://dss.imd.gov.in/dwr_img/GIS/cyclone.html';
// RSMC home page: its headline names each system's stage as of IMD's latest bulletin, which the track
// page can lag by a cycle or more. It carries no time, so the time a stage was first seen is kept.
const HOME_PAGE = 'https://rsmcnewdelhi.imd.gov.in/';
const HEADLINE = /(Super Cyclonic Storm|Extremely Severe Cyclonic Storm|Very Severe Cyclonic Storm|Severe Cyclonic Storm|Cyclonic Storm)\s+["“]?([A-Z][a-zA-Z]+)["”]?\s*\(Pronounced/g;
const MARKER =
  /L\.marker\(\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\][^)]*\)\.bindTooltip\('<strong>\s*([A-Z][A-Z-]*) AT ([^<]+?)\s*<\/strong><br>Date\/Time:\s*([\d./]+)\s+MSW:\s*(\d+)\s*knots/g;
// Before a system is named, and on forecast points, the label is a stage, not a name.
const STAGE_LABEL = /^(LPA|WML|D|DD|CS|SCS|VSCS|ESCS|SUCS)$/;

export interface ImdPoint {
  t: number;
  lat: number;
  lon: number;
  kt: number;
}

export interface ImdTrack {
  name: string | null;
  baseTime: number;
  observed: ImdPoint[];
  forecast: (ImdPoint & { tau: number })[];
  raw: string;
}

/** Parse IMD's track page. Null when it shows no system. Pure, for testing. */
export function parseImdTrack(html: string): ImdTrack | null {
  const observed: ImdPoint[] = [];
  const fc: { tau: number; day: number; hour: number; lat: number; lon: number; kt: number }[] = [];
  const names = new Set<string>();
  const raw: string[] = [];
  for (const m of html.matchAll(MARKER)) {
    const [all, la, lo, label, at, dt, kt] = m;
    raw.push(all);
    if (!STAGE_LABEL.test(label)) names.add(label);
    const p = { lat: Number(la), lon: Number(lo), kt: Number(kt) };
    const obs = /^(\d\d)\.(\d\d)\.(\d\d)\/(\d\d)(\d\d) UTC$/.exec(at);
    const tau = /^(\d+) hrs$/.exec(at);
    if (obs) {
      observed.push({ t: Date.UTC(2000 + Number(obs[3]), Number(obs[2]) - 1, Number(obs[1]), Number(obs[4]), Number(obs[5])) / 1000, ...p });
    } else if (tau) {
      const d = /^(\d\d)\/(\d\d)/.exec(dt);
      if (!d) throw new Error(`IMD forecast point without a day and hour: ${dt}`);
      fc.push({ tau: Number(tau[1]), day: Number(d[1]), hour: Number(d[2]), ...p });
    } else {
      throw new Error(`IMD track point with an unknown time: ${at}`);
    }
  }
  if (!observed.length) return null;
  if (names.size > 1) throw new Error(`IMD track page shows ${names.size} systems (${[...names].join(', ')}); not guessing which point is whose`);
  observed.sort((a, b) => a.t - b.t);
  const baseTime = observed[observed.length - 1].t;
  // The forecast starts from the newest observed point; a mismatch means the page is half-updated.
  const forecast = fc
    .sort((a, b) => a.tau - b.tau)
    .map(({ tau, day, hour, ...p }) => {
      const t = baseTime + tau * 3600;
      const v = new Date(t * 1000);
      if (v.getUTCDate() !== day || v.getUTCHours() !== hour) throw new Error(`IMD forecast +${tau} h is dated ${day}/${hour}Z, not ${v.getUTCDate()}/${v.getUTCHours()}Z`);
      return { tau, t, ...p };
    });
  return { name: names.size ? [...names][0] : null, baseTime, observed, forecast, raw: raw.join('\n') };
}

/** Stage of each named system in IMD's latest bulletin headline. Pure, for testing. */
export function parseImdHeadline(html: string): { name: string; category: string }[] {
  const out = new Map<string, string>();
  for (const m of html.matchAll(HEADLINE)) {
    const c = scale('IMD').find((x) => x.name.toLowerCase() === m[1].toLowerCase());
    if (c && !out.has(m[2].toUpperCase())) out.set(m[2].toUpperCase(), c.code);
  }
  return [...out].map(([name, category]) => ({ name, category }));
}

// National bulletin (PDF), every 3 hours in a cyclone: newer than the track page, and the only place IMD
// states its sustained wind as a range, gusts and storm surge. Each upload gets a new file name.
const NATIONAL_BULLETIN = /href="(uploads\/archive\/\d+\/\w+\.pdf)"[^>]*>\s*National Bulletin\s*</;
const IST_S = 5.5 * 3600;
// A PDF's text breaks lines wherever the page did, even inside a stage name.
const STAGE_NAMES = 'Super Cyclonic Storm|Extremely Severe Cyclonic Storm|Very Severe Cyclonic Storm|Severe Cyclonic Storm|Cyclonic Storm|Deep Depression|Depression|Well Marked Low Pressure Area|Low Pressure Area'.replace(/ /g, String.raw`\s+`);
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
// 16-point compass, as IMD writes directions ("west-southwestwards" is WSW).
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const DIRECTION_WORD: Record<string, string> = { north: 'N', south: 'S', east: 'E', west: 'W', northeast: 'NE', northwest: 'NW', southeast: 'SE', southwest: 'SW' };

export interface BulletinPoint {
  t: number;
  lat: number;
  lon: number;
  minKmh: number;
  maxKmh: number;
  gustKmh: number;
  category: string;
}

export interface Surge {
  minM: number | null;
  maxM: number | null;
  where: string | null;
  sentence: string;
}

export interface Bulletin {
  number: string | null;
  issuedAt: number | null;
  name: string | null;
  category: string | null;
  baseTime: number | null;
  position: { lat: number; lon: number } | null;
  motion: { bearingDeg: number; kmh: number; hours: number } | null;
  points: BulletinPoint[];
  surge: Surge | null;
}

const stageCode = (name: string) => {
  const n = name.replace(/\s+/g, ' ').toLowerCase();
  return n.endsWith('low pressure area') ? 'LOW' : (scale('IMD').find((c) => c.name.toLowerCase() === n)?.code ?? null);
};
const istToUtc = (y: number, mo: number, d: number, hhmm: string) => Date.UTC(y, mo, d, Number(hhmm.slice(0, 2)), Number(hhmm.slice(2))) / 1000 - IST_S;

/** The text of a bulletin PDF, pages in order. */
export async function bulletinText(pdf: Uint8Array): Promise<string> {
  // pdf.js takes over (detaches) the buffer it is given, so it gets a copy. verbosity 0: it otherwise
  // logs harmless font warnings for IMD's PDFs.
  const doc = await getDocumentProxy(pdf.slice(), { verbosity: 0 });
  try {
    return (await extractText(doc, { mergePages: true })).text;
  } finally {
    await doc.loadingTask.destroy();
  }
}

/** Read IMD's national bulletin. A part it does not state is null (or empty), never guessed. Pure. */
export function parseBulletin(text: string): Bulletin {
  const number = /NATIONAL\s+BULLETIN\s+NO\.\s*(\d+)/i.exec(text)?.[1];
  // A scanned bulletin has no text to read; recording it as read would hide that.
  if (!number) throw new Error('IMD bulletin: not a national bulletin, or a scan without text');
  const issue = /TIME\s+OF\s+ISSUE:\s*(\d{4})\s*HOURS\s+IST\s*DATED:\s*(\d\d)\.(\d\d)\.(\d{4})/i.exec(text);
  // "Subject:" or "Sub:", up to the first sentence of the text proper. The stage is the one it names
  // first, unless it says the system weakened or intensified into another (the last bulletin does).
  const subject = /Sub(?:ject)?:\s*([\s\S]*?)(?:\.|\n(?:The|Yesterday)\b)/i.exec(text)?.[1] ?? '';
  const stage =
    new RegExp(`(?:weakened|intensified)\\s+into\\s+an?\\s+(${STAGE_NAMES})`, 'i').exec(subject)?.[1] ?? new RegExp(`^(?:The\\s+)?(${STAGE_NAMES})`, 'i').exec(subject)?.[1];
  // Kaani (Pronounced as Kaani), “Akvan” [Pronunciation: Akvan], or “Akvan” alone in a remnant's bulletin.
  const named = /[“"]([A-Z][a-zA-Z]+)[”"]|\b([A-Z][a-zA-Z]+)\s*[([]\s*Pronounc/.exec(subject);
  const pos = new RegExp(
    String.raw`lay\s+cent(?:er|r)ed\s+at\s+(\d{4})\s*hours\s+IST\s+of\s+(?:\w+,?\s+the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s*(\d{4}),?[\s\S]{0,200}?near\s+Latitude\s+(\d+(?:\.\d+)?)\s*°\s*([NS])\s*and\s+Longitude\s+(\d+(?:\.\d+)?)\s*°\s*([EW])`,
    'i',
  ).exec(text);
  const month = pos ? MONTHS.indexOf(pos[3].toLowerCase()) : -1;
  const baseTime = pos && month >= 0 ? istToUtc(Number(pos[4]), month, Number(pos[2]), pos[1]) : null;

  // "west-\nsouthwestwards" (wrapped) is WSW, "south-westwards" is SW.
  const mv = /moved\s+(?:nearly\s+|slowly\s+)*([a-z]+(?:-\s*[a-z]+)*?)wards?\s+with\s+(?:a|the)\s+speed\s+of\s+(\d+)\s*kmph\s+during\s+(?:the\s+)?past\s+(\d+)\s+hours/i.exec(text);
  const point = mv ? COMPASS.indexOf(mv[1].toLowerCase().replace(/\s+/g, '').split('-').map((w) => DIRECTION_WORD[w] ?? '?').join('')) : -1;
  const motion = mv && point >= 0 ? { bearingDeg: point * 22.5, kmh: Number(mv[2]), hours: Number(mv[3]) } : null;

  // Forecast table rows: "09.12.26/2030 1.5/77.8 90-100 gusting to 110 Severe Cyclonic Storm" (IST, °N/°E).
  const ROW = new RegExp(String.raw`^(\d\d)\.(\d\d)\.(\d\d)\/(\d{4})\s+(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\s+(\d+)\s*-\s*(\d+)\s+gusting\s+to\s+(\d+)\s+(${STAGE_NAMES})\s*$`, 'gim');
  const rowStarts = text.match(/^\d\d\.\d\d\.\d\d\/\d{4}\s/gm)?.length ?? 0;
  const points: BulletinPoint[] = [...text.matchAll(ROW)].map((r) => ({
    t: istToUtc(2000 + Number(r[3]), Number(r[2]) - 1, Number(r[1]), r[4]),
    lat: Number(r[5]),
    lon: Number(r[6]),
    minKmh: Number(r[7]),
    maxKmh: Number(r[8]),
    gustKmh: Number(r[9]),
    category: stageCode(r[10]) ?? r[10],
  }));
  if (points.length !== rowStarts) throw new Error(`IMD bulletin ${number}: read ${points.length} of ${rowStarts} forecast rows`);
  if (points.length && !/Lat\.\s*0\s*N\s*\/\s*long\.\s*0\s*E/i.test(text)) throw new Error(`IMD bulletin ${number}: forecast table not in °N/°E`);
  // IMD's RSMC advisory has the same table in UTC.
  if (points.length && !/Date\/Time\s*\(IST\)/i.test(text)) throw new Error(`IMD bulletin ${number}: forecast table not in IST`);

  const surgeText = /Storm\s+Surge\s+Warning:\s*([\s\S]*?\.)(?=\s|$)/i.exec(text)?.[1].replace(/\s+/g, ' ').trim();
  // "surge of height 1.5 to 2.5 m" or "surge of 0.5 to 1.0 m height".
  const height = surgeText ? /(?:height|surge of)\s+(?:of\s+)?(?:about\s+)?(\d+(?:\.\d+)?)\s*(?:(?:to|-|–)\s*(\d+(?:\.\d+)?)\s*)?m\b/i.exec(surgeText) : null;
  const surge: Surge | null = surgeText
    ? {
        minM: height ? Number(height[1]) : null,
        maxM: height ? Number(height[2] ?? height[1]) : null,
        where: /low[- ]lying areas of (.+?)(?:\s+(?:at|during|around|by|from)\s|\.$)/i.exec(surgeText)?.[1] ?? null,
        sentence: surgeText,
      }
    : null;

  return {
    number,
    issuedAt: issue ? istToUtc(Number(issue[4]), Number(issue[3]) - 1, Number(issue[2]), issue[1]) : null,
    name: named ? (named[1] ?? named[2]).toUpperCase() : null,
    category: stage ? stageCode(stage) : null,
    baseTime,
    position: pos ? { lat: Number(pos[5]) * (pos[6].toUpperCase() === 'S' ? -1 : 1), lon: Number(pos[7]) * (pos[8].toUpperCase() === 'W' ? -1 : 1) } : null,
    motion,
    points,
    surge,
  };
}

/** Read IMD's latest national bulletin, unless already read, and store it as an IMD advisory (its
 * table, sustained wind as the middle of IMD's range) and its position as an observed fix. */
async function syncBulletin(db: DB, home: string): Promise<number> {
  const path = NATIONAL_BULLETIN.exec(home)?.[1];
  if (!path) return 0;
  const url = new URL(path, HOME_PAGE).href;
  // Only an optimisation: two instances may both read it, and every insert below is idempotent.
  if (db.prepare('SELECT 1 FROM imd_bulletins WHERE url = ?').get(url)) return 0;
  const text = await bulletinText(await fetchBytes(url, { maxBytes: 10 * 1024 * 1024, timeoutMs: 60_000 }));
  const b = parseBulletin(text);
  const now = nowS();
  const storm = b.name
    ? (db.prepare(`SELECT id FROM storms WHERE basin = 'NIO' AND UPPER(name) = ? AND last_seen > ?`).get(b.name, now - 18 * 3600) as { id: string } | undefined)
    : undefined;
  // A recent bulletin on a storm not tracked yet is read again next time rather than lost; an old one
  // (the last bulletin stays linked after a storm ends) is recorded so it is not downloaded again.
  if (b.name && !storm && b.issuedAt !== null && b.issuedAt > now - 18 * 3600) return 0;
  let added = 0;
  tx(db, () => {
    let advisoryId: number | null = null;
    if (storm && b.number && b.baseTime !== null && b.points.length) {
      const r = db
        .prepare(
          `INSERT OR IGNORE INTO advisories (agency, storm_id, number, base_time, issued_at, fetched_at, wind_avg_min, raw)
           VALUES ('IMD', ?, ?, ?, ?, ?, 3, ?)`,
        )
        .run(storm.id, `NB${b.number}`, b.baseTime, b.issuedAt, now, text.slice(0, 200_000));
      if (Number(r.changes) > 0) {
        advisoryId = Number(r.lastInsertRowid);
        added++;
        const ins = db.prepare(`INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt, gust_kt) VALUES (?, ?, ?, ?, ?, ?, ?)`);
        for (const p of b.points) ins.run(advisoryId, (p.t - b.baseTime) / 3600, p.t, p.lat, p.lon, (p.minKmh + p.maxKmh) / 2 / 1.852, p.gustKmh / 1.852);
      } else {
        advisoryId = (db.prepare(`SELECT id FROM advisories WHERE agency = 'IMD' AND storm_id = ? AND number = ? AND base_time = ?`).get(storm.id, `NB${b.number}`, b.baseTime) as { id: number }).id;
      }
      // The track page's knots, when it has this fix, are IMD's own figure, so they are kept.
      const at = b.points.find((p) => p.t === b.baseTime);
      if (b.position)
        added += Number(
        db
          .prepare(
            `INSERT INTO model_tracks (storm_id, model, run_time, tau, lat, lon, vmax_kt, mslp_hpa, source, fetched_at)
             VALUES (?, 'IMD_OBS', ?, 0, ?, ?, ?, NULL, 'imd', ?) ON CONFLICT DO NOTHING`,
          )
          .run(storm.id, b.baseTime, b.position.lat, b.position.lon, at ? (at.minKmh + at.maxKmh) / 2 / 1.852 : null, now).changes,
      );
    }
    db.prepare(
      `INSERT OR IGNORE INTO imd_bulletins (url, advisory_id, storm_id, number, issued_at, parsed, text, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(url, advisoryId, storm?.id ?? null, b.number, b.issuedAt, JSON.stringify(b), text.slice(0, 200_000), now);
  });
  return added;
}

/** Store IMD's observed track (as model 'IMD_OBS', like JTWC's best track) and its forecast as an advisory. */
export async function syncImd(db: DB): Promise<number> {
  try {
    const track = parseImdTrack(await fetchText(TRACK_PAGE, { maxBytes: 2 * 1024 * 1024 }));
    const now = nowS();
    // IMD's page has no storm number, so it is matched to a tracked storm by name.
    const storm = track?.name
      ? (db.prepare(`SELECT id FROM storms WHERE basin = 'NIO' AND UPPER(name) = ? AND last_seen > ?`).get(track.name, now - 18 * 3600) as { id: string } | undefined)
      : undefined;
    let added = 0;
    if (track && storm) {
      tx(db, () => {
        // IMD revises past positions and winds, so observed points are updated in place.
        const obs = db.prepare(
          `INSERT INTO model_tracks (storm_id, model, run_time, tau, lat, lon, vmax_kt, mslp_hpa, source, fetched_at)
           VALUES (?, 'IMD_OBS', ?, 0, ?, ?, ?, NULL, 'imd', ?)
           ON CONFLICT DO UPDATE SET lat = excluded.lat, lon = excluded.lon, vmax_kt = excluded.vmax_kt, fetched_at = excluded.fetched_at
           WHERE lat IS NOT excluded.lat OR lon IS NOT excluded.lon OR vmax_kt IS NOT excluded.vmax_kt`,
        );
        for (const p of track.observed) added += Number(obs.run(storm.id, p.t, p.lat, p.lon, p.kt, now).changes);
        if (!track.forecast.length) return;
        const b = new Date(track.baseTime * 1000);
        const number = `${String(b.getUTCDate()).padStart(2, '0')}${String(b.getUTCHours()).padStart(2, '0')}Z`;
        const r = db
          .prepare(
            `INSERT OR IGNORE INTO advisories (agency, storm_id, number, base_time, issued_at, fetched_at, wind_avg_min, raw)
             VALUES ('IMD', ?, ?, ?, NULL, ?, 3, ?)`,
          )
          .run(storm.id, number, track.baseTime, now, track.raw.slice(0, 200_000));
        if (Number(r.changes) === 0) return;
        added++;
        const ins = db.prepare(`INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt) VALUES (?, ?, ?, ?, ?, ?)`);
        for (const p of track.forecast) ins.run(Number(r.lastInsertRowid), p.tau, p.t, p.lat, p.lon, p.kt);
      });
    }
    const home = await fetchText(HOME_PAGE, { maxBytes: 2 * 1024 * 1024 });
    for (const h of parseImdHeadline(home)) {
      const id = (db.prepare(`SELECT id FROM storms WHERE basin = 'NIO' AND UPPER(name) = ? AND last_seen > ?`).get(h.name, now - 18 * 3600) as { id: string } | undefined)?.id;
      if (!id) continue;
      // One statement, so two instances reading the same headline add one row between them.
      added += Number(
        db
          .prepare(
            `INSERT INTO imd_stages (storm_id, seen_at, category)
             SELECT ?, ?, ? WHERE (SELECT category FROM imd_stages WHERE storm_id = ? ORDER BY seen_at DESC, id DESC LIMIT 1) IS NOT ?`,
          )
          .run(id, now, h.category, id, h.category).changes,
      );
    }
    added += await syncBulletin(db, home);
    markSource(db, 'imd', true, { dataTime: track?.baseTime });
    return added;
  } catch (e) {
    markSource(db, 'imd', false, { error: (e as Error).message });
    throw e;
  }
}

/** Each stage IMD's bulletin headline has given a storm, oldest first, with when we first saw it. */
export function imdStages(db: DB, stormId: string): { category: string; name: string; seenAt: number; source: 'IMD' }[] {
  return (db.prepare('SELECT category, seen_at FROM imd_stages WHERE storm_id = ? ORDER BY seen_at, id').all(stormId) as { category: string; seen_at: number }[]).map((r) => ({
    category: r.category,
    name: scale('IMD').find((c) => c.code === r.category)?.name ?? r.category,
    seenAt: r.seen_at,
    source: 'IMD',
  }));
}

/** A storm's stage in IMD's latest bulletin headline, and when we first saw it there; null if none. */
export function imdStageNow(db: DB, stormId: string, now = nowS()) {
  const all = imdStages(db, stormId).filter((h) => h.seenAt <= now);
  return all.length ? all[all.length - 1] : null;
}
