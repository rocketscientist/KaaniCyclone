// IMD (RSMC New Delhi) is the WMO centre for the North Indian Ocean, so its stages are the official
// ones there. Its interactive track page carries the observed track and latest forecast as map marker
// tooltips; they are read as text, never executed. Winds are 3-minute means in knots. The page's km/h
// do not match its knots, so only the knots are used.
import type { DB } from '../db.ts';
import { tx, markSource } from '../db.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { extractText, getDocumentProxy } from 'unpdf';
import { fetchBytes, fetchText } from '../net.ts';
import { nowS } from '../time.ts';
import { scale } from '../calc/severity.ts';
import { distanceKm, lerpPos } from '../geo.ts';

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
// The archive's first page lists the 30 newest national bulletins, newest first: the earlier forecasts.
const BULLETIN_ARCHIVE = 'https://rsmcnewdelhi.imd.gov.in/archive-information.php?internal_menu=MQ%3D%3D&menu_id=NA%3D%3D';
const ARCHIVE_ROW = /National Bulletin based on[^<]*<\/td>(?:(?!<\/tr>)[\s\S])*?href="(uploads\/archive\/\d+\/\w+\.pdf)"/g;
// A fresh install catches up over a few runs instead of fetching 30 PDFs (up to 4 MB each) at once.
const MAX_NEW_BULLETINS = 6;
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

/** A PDF with no bulletin number in its text: IMD has published a "NO WARNINGS" image as a national bulletin. */
export class NotABulletinError extends Error {}

/** Read IMD's national bulletin. A part it does not state is null (or empty), never guessed. Pure. */
export function parseBulletin(text: string): Bulletin {
  const number = /NATIONAL\s+BULLETIN\s+NO\.\s*(\d+)/i.exec(text)?.[1];
  if (!number) throw new NotABulletinError('IMD bulletin: not a national bulletin (no bulletin number in its text)');
  const issue = /TIME\s+OF\s+ISSUE:\s*(\d{4})\s*HOURS\s+IST\s*DATED:\s*(\d\d)\.(\d\d)\.(\d{4})/i.exec(text);
  // "Subject:" or "Sub:", up to the first sentence of the text proper. The stage is the one it names
  // first, unless it says the system weakened or intensified into another (the last bulletin does).
  const subject = /Sub(?:ject)?:\s*([\s\S]*?)(?:\.|\n(?:The|Yesterday)\b)/i.exec(text)?.[1] ?? '';
  const stage =
    new RegExp(`(?:weakened|intensified)\\s+into\\s+an?\\s+(${STAGE_NAMES})`, 'i').exec(subject)?.[1] ?? new RegExp(`^(?:The\\s+)?(${STAGE_NAMES})`, 'i').exec(subject)?.[1];
  // Kaani (Pronounced as Kaani), “Akvan” [Pronunciation: Akvan], or “Akvan” alone in a remnant's bulletin.
  const named = /[“"]([A-Z][a-zA-Z]+)[”"]|\b([A-Z][a-zA-Z]+)\s*[([]\s*Pronounc/.exec(subject);
  const when = String.raw`(\d{4})\s*hours\s+IST\s+of\s+(?:\w+,?\s+the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s*(\d{4})`;
  const where = String.raw`(?:near\s+|\()Latitude\s+(\d+(?:\.\d+)?)\s*°\s*([NS])\s*and\s+Longitude\s+(\d+(?:\.\d+)?)\s*°\s*([EW])`;
  // The first time stated with a position: "lay centered at <time> … near <position>", "weakened into a Deep
  // Depression over <place> at <time>, near <position>", or after landfall "lay centred over <place> near
  // <position>, at <time>". Positions are "near Latitude …" or "(Latitude …".
  const timeFirst = new RegExp(String.raw`\bat\s+${when},?[\s\S]{0,200}?${where}`, 'i').exec(text);
  const placeFirst = timeFirst ? null : new RegExp(String.raw`${where},?\s+at\s+${when}`, 'i').exec(text);
  // Groups as [hhmm, day, month, year, lat, N/S, lon, E/W].
  const pos = timeFirst ? timeFirst.slice(0, 9) : placeFirst ? [placeFirst[0], ...placeFirst.slice(5, 9), ...placeFirst.slice(1, 5)] : null;
  const month = pos ? MONTHS.indexOf(pos[3].toLowerCase()) : -1;
  const baseTime = pos && month >= 0 ? istToUtc(Number(pos[4]), month, Number(pos[2]), pos[1]) : null;

  // "west-\nsouthwestwards" (wrapped) is WSW, "south-westwards" is SW.
  const mv = /moved\s+(?:nearly\s+|slowly\s+)*([a-z]+(?:-\s*[a-z]+)*?)wards?\s+with\s+(?:a|the)\s+speed\s+of\s+(\d+)\s*kmph\s+during\s+(?:the\s+)?past\s+(\d+)\s+hours/i.exec(text);
  const point = mv ? COMPASS.indexOf(mv[1].toLowerCase().replace(/\s+/g, '').split('-').map((w) => DIRECTION_WORD[w] ?? '?').join('')) : -1;
  const motion = mv && point >= 0 ? { bearingDeg: point * 22.5, kmh: Number(mv[2]), hours: Number(mv[3]) } : null;

  // Forecast table rows: "09.12.26/2030 1.5/77.8 90-100 gusting to 110 Severe Cyclonic Storm" (IST, °N/°E).
  const ROW = new RegExp(String.raw`^(\d\d)\.(\d\d)\.(\d\d)\/(\d{4})\s+(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\s+(\d+)\s*-\s*(\d+)\s+gusting\s+to\s*(\d+)\s+(${STAGE_NAMES})\s*$`, 'gim');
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

// A depression's bulletin names no storm, so it is matched by position. IMD's and JTWC's centres of a
// depression often differ by 50–150 km; two systems within 250 km of each other are rare in the North
// Indian Ocean (they would interact). The storm needs a fix within 12 h of the bulletin's time.
const MATCH_KM = 250;
const MATCH_S = 12 * 3600;
// How long a stored bulletin waits for its storm to be tracked: JTWC follows IMD within days.
const LINK_WAIT_S = 7 * 86400;

/** The one NIO storm whose observed track (JTWC best track and analyses, IMD's fixes), interpolated to `t`,
 * lies within MATCH_KM of `pos`. Undefined when none does, or more than one. */
function stormNear(db: DB, t: number, pos: { lat: number; lon: number }): string | undefined {
  const fixes = db
    .prepare(
      `SELECT f.storm_id, f.t, f.lat, f.lon FROM (
         SELECT storm_id, run_time AS t, lat, lon FROM model_tracks WHERE model IN ('BEST', 'IMD_OBS') AND tau = 0 AND run_time BETWEEN ? AND ?
         UNION ALL
         SELECT a.storm_id, p.valid_time, p.lat, p.lon FROM advisories a JOIN advisory_points p ON p.advisory_id = a.id
           WHERE a.agency = 'JTWC' AND p.tau = 0 AND p.valid_time BETWEEN ? AND ?
       ) f JOIN storms s ON s.id = f.storm_id WHERE s.basin = 'NIO' ORDER BY f.t`,
    )
    .all(t - MATCH_S, t + MATCH_S, t - MATCH_S, t + MATCH_S) as { storm_id: string; t: number; lat: number; lon: number }[];
  const near = new Set<string>();
  for (const id of new Set(fixes.map((f) => f.storm_id))) {
    const own = fixes.filter((f) => f.storm_id === id);
    const before = own.findLast((f) => f.t <= t);
    const after = own.find((f) => f.t >= t);
    const at = before && after ? (after.t > before.t ? lerpPos(before, after, (t - before.t) / (after.t - before.t)) : before) : (before ?? after);
    if (at && distanceKm(at, pos) <= MATCH_KM) near.add(id);
  }
  return near.size === 1 ? [...near][0] : undefined;
}

/** The tracked storm a bulletin is about: by name, or by position when it names none. */
function stormFor(db: DB, b: Bulletin, now: number): string | undefined {
  if (b.name)
    return (db.prepare(`SELECT id FROM storms WHERE basin = 'NIO' AND UPPER(name) = ? AND last_seen > ?`).get(b.name, now - 18 * 3600) as { id: string } | undefined)?.id;
  return b.position && b.baseTime !== null ? stormNear(db, b.baseTime, b.position) : undefined;
}

/** Store a read bulletin: with its storm, as an IMD advisory (its table, sustained wind as the middle of IMD's
 * range) and its position as an observed fix; without one, unlinked, to be linked once its storm is tracked. */
function storeBulletin(db: DB, url: string, text: string, b: Bulletin, stormId: string | undefined, now: number): number {
  let added = 0;
  tx(db, () => {
    let advisoryId: number | null = null;
    if (stormId && b.number && b.baseTime !== null && b.points.length) {
      const r = db
        .prepare(
          `INSERT OR IGNORE INTO advisories (agency, storm_id, number, base_time, issued_at, fetched_at, wind_avg_min, raw)
           VALUES ('IMD', ?, ?, ?, ?, ?, 3, ?)`,
        )
        .run(stormId, `NB${b.number}`, b.baseTime, b.issuedAt, now, text.slice(0, 200_000));
      if (Number(r.changes) > 0) {
        advisoryId = Number(r.lastInsertRowid);
        added++;
        const ins = db.prepare(`INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt, gust_kt) VALUES (?, ?, ?, ?, ?, ?, ?)`);
        for (const p of b.points) ins.run(advisoryId, (p.t - b.baseTime) / 3600, p.t, p.lat, p.lon, (p.minKmh + p.maxKmh) / 2 / 1.852, p.gustKmh / 1.852);
      } else {
        advisoryId = (db.prepare(`SELECT id FROM advisories WHERE agency = 'IMD' AND storm_id = ? AND number = ? AND base_time = ?`).get(stormId, `NB${b.number}`, b.baseTime) as { id: number }).id;
      }
    }
    // A bulletin without a table still states where the system was. The track page's knots, when it has
    // this fix, are IMD's own figure, so they are kept.
    if (stormId && b.baseTime !== null && b.position) {
      const at = b.points.find((p) => p.t === b.baseTime);
      added += Number(
        db
          .prepare(
            `INSERT INTO model_tracks (storm_id, model, run_time, tau, lat, lon, vmax_kt, mslp_hpa, source, fetched_at)
             VALUES (?, 'IMD_OBS', ?, 0, ?, ?, ?, NULL, 'imd', ?) ON CONFLICT DO NOTHING`,
          )
          .run(stormId, b.baseTime, b.position.lat, b.position.lon, at ? (at.minKmh + at.maxKmh) / 2 / 1.852 : null, now).changes,
      );
    }
    db.prepare(
      `INSERT INTO imd_bulletins (url, advisory_id, storm_id, number, issued_at, parsed, text, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (url) DO UPDATE SET advisory_id = excluded.advisory_id, storm_id = excluded.storm_id, number = excluded.number,
         issued_at = excluded.issued_at, parsed = excluded.parsed WHERE imd_bulletins.storm_id IS NULL`,
    ).run(url, advisoryId, stormId ?? null, b.number, b.issuedAt, JSON.stringify(b), text.slice(0, 200_000), now);
  });
  return added;
}

/** Download, read and store one national bulletin. One that cannot be read is recorded too, so it is not
 * fetched every run; `error` says why, unless it is not a bulletin at all. */
async function importBulletin(db: DB, url: string): Promise<{ added: number; error: string | null }> {
  const text = await bulletinText(await fetchBytes(url, { maxBytes: 10 * 1024 * 1024, timeoutMs: 60_000 }));
  const now = nowS();
  let b: Bulletin;
  try {
    b = parseBulletin(text);
  } catch (e) {
    db.prepare(`INSERT OR IGNORE INTO imd_bulletins (url, advisory_id, storm_id, number, issued_at, parsed, text, fetched_at) VALUES (?, NULL, NULL, NULL, NULL, ?, ?, ?)`).run(
      url,
      JSON.stringify({ error: (e as Error).message }),
      text.slice(0, 200_000),
      now,
    );
    return { added: 0, error: e instanceof NotABulletinError ? null : (e as Error).message };
  }
  return { added: storeBulletin(db, url, text, b, stormFor(db, b, now), now), error: null };
}

/** Read again, from their stored text (no download), recent bulletins not linked to a storm: their storm may
 * be tracked now, and one this parser could not read before may be readable now. */
function linkWaitingBulletins(db: DB, now: number): number {
  const waiting = db
    .prepare(`SELECT url, number, text FROM imd_bulletins WHERE storm_id IS NULL AND fetched_at > ?`)
    .all(now - LINK_WAIT_S) as { url: string; number: string | null; text: string }[];
  let added = 0;
  for (const w of waiting) {
    let b: Bulletin;
    try {
      b = parseBulletin(w.text);
    } catch {
      continue; // reported when it was downloaded
    }
    const stormId = stormFor(db, b, now);
    if (stormId || w.number === null) added += storeBulletin(db, w.url, w.text, b, stormId, now);
  }
  return added;
}

/** Read the national bulletins not read yet: the home page's current one and the archive's, newest first, a
 * few per run, one at a time. */
async function syncBulletins(db: DB, home: string, pauseMs: number): Promise<number> {
  let added = linkWaitingBulletins(db, nowS());
  const archive = await fetchText(BULLETIN_ARCHIVE, { maxBytes: 2 * 1024 * 1024 });
  const paths = [NATIONAL_BULLETIN.exec(home)?.[1], ...[...archive.matchAll(ARCHIVE_ROW)].map((m) => m[1])].filter((p) => p !== undefined);
  // Only an optimisation: two instances may both read one, and every insert is idempotent.
  const seen = db.prepare('SELECT 1 FROM imd_bulletins WHERE url = ?');
  const urls = [...new Set(paths.map((p) => new URL(p, HOME_PAGE).href))].filter((u) => !seen.get(u)).slice(0, MAX_NEW_BULLETINS);
  const unreadable: string[] = [];
  for (const [i, url] of urls.entries()) {
    if (i) await sleep(pauseMs);
    const r = await importBulletin(db, url);
    added += r.added;
    if (r.error) unreadable.push(`${url}: ${r.error}`);
  }
  // Already recorded, so this is reported once rather than every run.
  if (unreadable.length) throw new Error(`IMD bulletins not readable: ${unreadable.join('; ')}`);
  return added;
}

/** Store IMD's observed track (as model 'IMD_OBS', like JTWC's best track) and its forecast as an advisory. */
export async function syncImd(db: DB, pauseMs = 3000): Promise<number> {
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
    added += await syncBulletins(db, home, pauseMs);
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

/**
 * The stage IMD's bulletins state for each time they cover: every bulletin's own analysis (its first
 * point), then the latest bulletin's forecast points. IMD gives winds as ranges; a stage worked out from
 * a range's midpoint can cross a line IMD did not (85–95 km/h is a Cyclonic Storm, not a Severe one).
 */
export function imdStatedStages(db: DB, stormId: string): Map<number, string> {
  const rows = db.prepare('SELECT parsed FROM imd_bulletins WHERE storm_id = ? ORDER BY issued_at IS NULL, issued_at').all(stormId) as { parsed: string }[];
  const out = new Map<number, string>();
  for (const r of rows) {
    const first = (JSON.parse(r.parsed) as Bulletin).points[0];
    if (first?.category) out.set(first.t, first.category);
  }
  const latest = rows.length ? (JSON.parse(rows[rows.length - 1].parsed) as Bulletin) : null;
  for (const p of latest?.points ?? []) if (p.category) out.set(p.t, p.category);
  return out;
}

/** A storm's stage in IMD's latest bulletin headline, and when we first saw it there; null if none. */
export function imdStageNow(db: DB, stormId: string, now = nowS()) {
  const all = imdStages(db, stormId).filter((h) => h.seenAt <= now);
  return all.length ? all[all.length - 1] : null;
}
