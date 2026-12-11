// JTWC advisories for Indian Ocean storms. The RSS feed lists active warnings; each has a
// machine-readable .tcw file (analysis + forecast positions, 1-minute winds, quadrant radii)
// and a text warning (gusts, pressure). Both are parsed as text, never executed.
import type { DB } from '../db.ts';
import { tx, markSource } from '../db.ts';
import { fetchText, FetchError } from '../net.ts';
import { nowS, parseYmdh } from '../time.ts';

const RSS = 'https://www.metoc.navy.mil/jtwc/rss/jtwc.rss';
const PRODUCT = /https:\/\/www\.metoc\.navy\.mil\/jtwc\/products\/((io|sh)\d{4})\.tcw/g;

export type Radii = Partial<Record<'34' | '50' | '64', Partial<Record<'NE' | 'SE' | 'SW' | 'NW', number>>>>;

export interface TrackPoint {
  tau: number;
  lat: number;
  lon: number;
  vmaxKt: number | null;
  gustKt: number | null;
  radii: Radii;
}

export interface ParsedTcw {
  code: string; // e.g. io0626
  stormNum: string; // e.g. 06B
  name: string | null;
  number: string; // warning number
  baseTime: number;
  motionDeg: number | null;
  motionKt: number | null;
  points: TrackPoint[];
}

function latLon(lat: string, lon: string): { lat: number; lon: number } {
  const la = /^(\d{2,3})([NS])$/.exec(lat);
  const lo = /^(\d{3,4})([EW])$/.exec(lon);
  if (!la || !lo) throw new Error(`bad position ${lat} ${lon}`);
  return {
    lat: (Number(la[1]) / 10) * (la[2] === 'S' ? -1 : 1),
    lon: (Number(lo[1]) / 10) * (lo[2] === 'W' ? -1 : 1),
  };
}

/** Parse a JTWC .tcw file. Pure, for testing. */
export function parseTcw(code: string, text: string): ParsedTcw {
  const lines = text.split(/\r?\n/);
  const hdr = lines.find((l) => /^\d{10}\s+\d{2}[A-Z]\s/.test(l));
  if (!hdr) throw new Error('no header line in .tcw');
  const h = hdr.trim().split(/\s+/);
  // 2026120912 06B KAANI 006 01 245 07 SATL 060  (name may be absent for unnamed systems)
  const baseTime = parseYmdh(h[0]);
  const stormNum = h[1];
  const named = !/^\d+$/.test(h[2]);
  const name = named ? h[2] : null;
  const rest = named ? h.slice(3) : h.slice(2);
  const number = rest[0];
  const motionDeg = Number(rest[2]);
  const motionKt = Number(rest[3]);
  const points: TrackPoint[] = [];
  for (const l of lines) {
    const m = /^T(\d{3})\s+(\d{2,3}[NS])\s+(\d{3,4}[EW])\s+(\d{3})(.*)$/.exec(l.trim());
    if (!m) continue;
    const radii: Radii = {};
    for (const r of m[5].matchAll(/R(034|050|064)((?:\s+\d{3}\s+(?:NE|SE|SW|NW)\s+QD)+)/g)) {
      const k = String(Number(r[1])) as '34' | '50' | '64';
      radii[k] = {};
      for (const q of r[2].matchAll(/(\d{3})\s+(NE|SE|SW|NW)\s+QD/g)) radii[k][q[2] as 'NE'] = Number(q[1]);
    }
    points.push({ tau: Number(m[1]), ...latLon(m[2], m[3]), vmaxKt: Number(m[4]), gustKt: null, radii });
  }
  if (points.length === 0) throw new Error('no track points in .tcw');
  return {
    code,
    stormNum,
    name,
    number,
    baseTime,
    motionDeg: Number.isFinite(motionDeg) ? motionDeg : null,
    motionKt: Number.isFinite(motionKt) ? motionKt : null,
    points,
  };
}

/** The motion over the past 6 hours that a stored warning's .tcw header states, or null. */
export function statedMotion(raw: string): { deg: number; kt: number } | null {
  // 2026120912 06B KAANI 006 01 245 07 SATL 060  (the name is absent for unnamed systems)
  const m = /^\d{10}\s+\d{2}[A-Z]\s+(?:[A-Z][A-Z-]*\s+)?\d{3}\s+\d{2}\s+(\d{3})\s+(\d{2,3})\s/m.exec(raw);
  return m ? { deg: Number(m[1]), kt: Number(m[2]) } : null;
}

/** Gusts by forecast hour from the text warning, in order of appearance (analysis first). */
export function parseGusts(text: string): number[] {
  return [...text.matchAll(/MAX SUSTAINED WINDS - (\d{3}) KT, GUSTS (\d{3}) KT/g)].map((m) => Number(m[2]));
}

export function parsePressure(text: string): number | null {
  const m = /MINIMUM CENTRAL PRESSURE AT \d{6}Z IS (\d{3,4}) MB/.exec(text);
  return m ? Number(m[1]) : null;
}

export interface Confidence {
  fromH: number;
  toH: number;
  level: 'HIGH' | 'MEDIUM' | 'LOW';
}

export interface ModelPeak {
  model: string;
  kt: number;
  ktHigh: number | null; // top of a range such as "80-85 KNOTS"
  atLeast: boolean; // "OVER 115 KNOTS"
}

export interface Reasoning {
  number: string | null;
  confidence: { track: Confidence[]; intensity: Confidence[] } | null;
  modelPeaks: ModelPeak[] | null;
}

/** The forecaster's confidence and the model peak envelope from a prognostic reasoning text. Missing parts are null. */
export function parseProg(text: string): Reasoning {
  const flat = text.replace(/\s+/g, ' ');
  const conf: { track: Confidence[]; intensity: Confidence[] } = { track: [], intensity: [] };
  for (const m of flat.matchAll(/\b(TRACK|INTENSITY) (\d{2,3})-(\d{2,3}) HR: (HIGH|MEDIUM|LOW)\b/g))
    conf[m[1] === 'TRACK' ? 'track' : 'intensity'].push({ fromH: Number(m[2]), toH: Number(m[3]), level: m[4] as Confidence['level'] });
  // e.g. "THE ENVELOPE OF PEAK INTENSITIES SPANS FROM 55 KNOTS (GDMI), TO ... 80-85 KNOTS (HAFS-A AND HWRF), AND OVER 115 KNOTS AMONG THE ... AIDS (RIPA)."
  const env = /ENVELOPE OF PEAK INTENSIT\w* (.*?)\.(?:\s|\/|$)/.exec(flat)?.[1] ?? '';
  const peaks: ModelPeak[] = [];
  for (const m of env.matchAll(/(OVER |ABOVE |MORE THAN )?(\d{2,3})(?:\s*-\s*(\d{2,3}))?\s*(?:KNOTS|KTS)\b[^(\d]*?\(([^)]+)\)/g))
    for (const model of m[4].split(/\s*(?:,|\/|\bAND\b)\s*/).filter(Boolean))
      peaks.push({ model, kt: Number(m[2]), ktHigh: m[3] ? Number(m[3]) : null, atLeast: !!m[1] });
  return {
    number: /WARNING NR (\d+)/.exec(flat)?.[1] ?? null,
    confidence: conf.track.length || conf.intensity.length ? conf : null,
    modelPeaks: peaks.length ? peaks : null,
  };
}

/** Store a prognostic reasoning against the JTWC warning it was written for, once. Returns rows stored. */
export function storeReasoning(db: DB, stormId: string, text: string): number {
  const r = parseProg(text);
  const adv = db.prepare(`SELECT id FROM advisories WHERE agency = 'JTWC' AND storm_id = ? AND number = ?`).get(stormId, r.number) as { id: number } | undefined;
  if (!adv) return 0;
  return Number(
    db
      .prepare(`INSERT OR IGNORE INTO advisory_reasoning (advisory_id, confidence, model_peaks, fetched_at, raw) VALUES (?, ?, ?, ?, ?)`)
      .run(adv.id, r.confidence && JSON.stringify(r.confidence), r.modelPeaks && JSON.stringify(r.modelPeaks), nowS(), text.slice(0, 200_000)).changes,
  );
}

/** Storm key from the product code: io0626 -> IO062026, sh0527 -> SH052027 (season year). */
export function stormKey(code: string): string {
  const m = /^(io|sh)(\d{2})(\d{2})$/.exec(code);
  if (!m) throw new Error(`bad product code ${code}`);
  return `${m[1].toUpperCase()}${m[2]}20${m[3]}`;
}

export async function syncJtwc(db: DB): Promise<{ storms: string[]; newAdvisories: number }> {
  try {
    const rss = await fetchText(RSS, { maxBytes: 2 * 1024 * 1024 });
    // Numbers 90–99 are invest areas: JTWC posts a formation alert for them, in another layout, not a
    // warning. Parsing one (Invest 92P, 10 Dec 2026) used to fail the whole pass and stop every storm.
    const codes = [...new Set([...rss.matchAll(PRODUCT)].map((m) => m[1]))].filter((c) => Number(c.slice(2, 4)) < 90);
    let added = 0;
    const storms: string[] = [];
    // One storm's bad file no longer stops the others, but JTWC still shows as failing, naming it.
    const failed: string[] = [];
    for (const code of codes) {
      try {
        added += await syncWarning(db, code, rss, storms);
      } catch (e) {
        failed.push(`${code}: ${(e as Error).message}`);
      }
    }
    const dataTime = Number(db.prepare(`SELECT MAX(base_time) m FROM advisories WHERE agency='JTWC'`).get()!.m) || undefined;
    markSource(db, 'jtwc', failed.length === 0, { dataTime, error: failed.join('; ') });
    return { storms, newAdvisories: added };
  } catch (e) {
    markSource(db, 'jtwc', false, { error: (e as Error).message });
    throw e;
  }
}

/** Store one storm's latest warning (and its reasoning, when the feed lists it). Returns rows stored. */
async function syncWarning(db: DB, code: string, rss: string, storms: string[]): Promise<number> {
  let added = 0;
  const tcw = await fetchText(`https://www.metoc.navy.mil/jtwc/products/${code}.tcw`, { maxBytes: 512 * 1024 });
  const p = parseTcw(code, tcw);
  const t0 = p.points[0];
  // Indian Ocean only (the SH products also cover the South Pacific).
  if (t0.lon < 30 || t0.lon > 110) return 0;
  let warning = '';
  try {
    warning = await fetchText(`https://www.metoc.navy.mil/jtwc/products/${code}web.txt`, { maxBytes: 512 * 1024 });
  } catch {
    /* gusts and pressure are optional */
  }
  const gusts = parseGusts(warning);
  p.points.forEach((pt, i) => (pt.gustKt = gusts[i] ?? null));
  const mslp = parsePressure(warning);
  const id = stormKey(code);
  storms.push(id);
  const now = nowS();
  tx(db, () => {
    db.prepare(
      `INSERT INTO storms (id, name, basin, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, name = COALESCE(excluded.name, storms.name)`,
    ).run(id, p.name, code.startsWith('io') ? 'NIO' : 'SH', now, now);
    const r = db
      .prepare(
        `INSERT OR IGNORE INTO advisories (agency, storm_id, number, base_time, issued_at, fetched_at, wind_avg_min, raw)
         VALUES ('JTWC', ?, ?, ?, NULL, ?, 1, ?)`,
      )
      .run(id, p.number, p.baseTime, now, `${tcw}\n\n----- warning text -----\n${warning}`.slice(0, 200_000));
    if (Number(r.changes) === 0) return;
    added++;
    const advId = Number(r.lastInsertRowid);
    const ins = db.prepare(
      `INSERT INTO advisory_points (advisory_id, tau, valid_time, lat, lon, vmax_kt, gust_kt, mslp_hpa, radii) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const pt of p.points)
      ins.run(advId, pt.tau, p.baseTime + pt.tau * 3600, pt.lat, pt.lon, pt.vmaxKt, pt.gustKt, pt.tau === 0 ? mslp : null, JSON.stringify(pt.radii));
  });
  const reasoned = db
    .prepare(`SELECT 1 FROM advisories a JOIN advisory_reasoning r ON r.advisory_id = a.id WHERE a.agency = 'JTWC' AND a.storm_id = ? AND a.number = ?`)
    .get(id, p.number);
  // The reasoning can be posted after the warning; until the feed lists it, the next pass looks again.
  // None comes with a final warning, and JTWC's server answers 403 for a file that isn't there.
  if (!reasoned && rss.includes(`/products/${code}prog.txt`)) {
    // Its failures don't stop the warning, but show as their own source status.
    try {
      const stored = storeReasoning(db, id, await fetchText(`https://www.metoc.navy.mil/jtwc/products/${code}prog.txt`, { maxBytes: 512 * 1024 }));
      added += stored;
      markSource(db, 'jtwc-prog', stored > 0, { error: `${code}prog.txt is not for warning ${p.number} yet` });
    } catch (e) {
      if (!(e instanceof FetchError)) throw e;
      markSource(db, 'jtwc-prog', false, { error: `${code}prog.txt: ${e.message}` });
    }
  }
  return added;
}
