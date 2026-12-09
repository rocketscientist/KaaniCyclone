// CIMSS (University of Wisconsin) Advanced Dvorak Technique: an automated estimate of a storm's
// 1-minute wind from satellite imagery, every 30 minutes, between the agencies' 3–6 hourly updates.
// It is not an official intensity and is never used for a storm's category. Read as text only.
import type { DB } from '../db.ts';
import { tx, markSource } from '../db.ts';
import { fetchText } from '../net.ts';
import { distanceKm } from '../geo.ts';
import { nowS } from '../time.ts';

const BASE = 'https://tropic.ssec.wisc.edu/real-time/adt/';
const STORM_PAGE = /real-time\/adt\/odt(\d{2}[A-Z])\.html/g;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
// 2026DEC09 163000  3.3 1001.0  51.0 ... 1.25  -77.65  FCST      MSG2 37.4 [comments]
// The position is anchored on what follows it (fix method, satellite, viewing angle), not on the
// many numeric columns before it.
const ROW = /^(\d{4})([A-Z]{3})(\d{2}) (\d{2})(\d{2})(\d{2})\s+[\d.]+\s+([\d.]+)\s+([\d.]+)\s.*\s(-?\d+\.\d+)\s+(-?\d+\.\d+)\s+[A-Z]{2,}\s+\S+\s+\d+\.\d+/;
// ADT numbers storms its own way (Kaani is 06A there, 06B at JTWC), so a list is matched by position.
const MATCH_KM = 300;

export interface AdtPoint {
  t: number;
  kt: number;
  mslp: number;
  lat: number;
  lon: number;
}

/** Rows of an ADT history list. ADT writes east longitudes as negative. Pure, for testing. */
export function parseAdtList(text: string): AdtPoint[] {
  const out: AdtPoint[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = ROW.exec(line);
    const mon = m ? MONTHS.indexOf(m[2]) : -1;
    if (!m || mon < 0) continue;
    out.push({
      t: Date.UTC(Number(m[1]), mon, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) / 1000,
      kt: Number(m[8]),
      mslp: Number(m[7]),
      lat: Number(m[9]),
      lon: -Number(m[10]),
    });
  }
  return out;
}

/** Latest known position of each active storm: its newest advisory analysis or observed fix. */
function latestPositions(db: DB, now: number): { id: string; lat: number; lon: number }[] {
  return db
    .prepare(
      `SELECT s.id, p.lat, p.lon FROM storms s
       JOIN advisories a ON a.storm_id = s.id AND a.base_time = (SELECT MAX(base_time) FROM advisories WHERE storm_id = s.id)
       JOIN advisory_points p ON p.advisory_id = a.id AND p.tau = 0
       WHERE s.last_seen > ?`,
    )
    .all(now - 18 * 3600) as { id: string; lat: number; lon: number }[];
}

export async function syncAdt(db: DB): Promise<number> {
  try {
    const index = await fetchText(`${BASE}adt.html`, { maxBytes: 1024 * 1024 });
    const now = nowS();
    const storms = latestPositions(db, now);
    let n = 0;
    for (const code of new Set([...index.matchAll(STORM_PAGE)].map((m) => m[1]))) {
      const pts = parseAdtList(await fetchText(`${BASE}${code}-list.txt`, { maxBytes: 1024 * 1024 }));
      const last = pts[pts.length - 1];
      const storm = last
        ? storms.map((s) => ({ ...s, km: distanceKm(s, last) })).filter((s) => s.km <= MATCH_KM).sort((a, b) => a.km - b.km)[0]
        : undefined;
      if (!storm) continue;
      tx(db, () => {
        const ins = db.prepare(
          `INSERT OR IGNORE INTO model_tracks (storm_id, model, run_time, tau, lat, lon, vmax_kt, mslp_hpa, source, fetched_at) VALUES (?, 'ADT', ?, 0, ?, ?, ?, ?, 'cimss', ?)`,
        );
        for (const p of pts) n += Number(ins.run(storm.id, p.t, p.lat, p.lon, p.kt, p.mslp, now).changes);
      });
    }
    markSource(db, 'cimss-adt', true);
    return n;
  } catch (e) {
    markSource(db, 'cimss-adt', false, { error: (e as Error).message });
    throw e;
  }
}
