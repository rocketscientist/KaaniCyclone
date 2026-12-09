// Model forecast tracks (a-decks) and best tracks (b-decks) in ATCF format, from UCAR RAL's
// open repository. The a-deck files are large and the server is slow, so only the tail is
// fetched with a Range request; files are regenerated hourly.
import type { DB } from '../db.ts';
import { tx, markSource } from '../db.ts';
import { fetchText } from '../net.ts';
import { nowS, parseYmdh } from '../time.ts';

const BASE = 'https://hurricanes.ral.ucar.edu/repository/data';

export interface DeckRow {
  runTime: number;
  tech: string;
  tau: number;
  lat: number;
  lon: number;
  vmaxKt: number | null;
  mslp: number | null;
}

function pos(s: string, neg: string): number | null {
  const m = /^(\d+)([NSEW])$/.exec(s.trim());
  if (!m) return null;
  const v = Number(m[1]) / 10;
  return m[2] === neg ? -v : v;
}

/** Parse ATCF deck text. Lines are comma-separated; unknown or partial lines are skipped. Pure. */
export function parseDeck(text: string): DeckRow[] {
  const out: DeckRow[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const f = line.split(',').map((x) => x.trim());
    if (f.length < 10 || !/^\d{10}$/.test(f[2])) continue;
    const tech = f[4];
    if (!/^[A-Z0-9]{2,8}$/.test(tech)) continue;
    const tau = Number(f[5]);
    const lat = pos(f[6], 'S');
    const lon = pos(f[7], 'W');
    if (!Number.isFinite(tau) || lat === null || lon === null) continue;
    const runTime = parseYmdh(f[2]);
    const key = `${tech}|${runTime}|${tau}`;
    if (seen.has(key)) continue; // repeated rows carry other wind radii for the same point
    seen.add(key);
    const vmax = Number(f[8]);
    const mslp = Number(f[9]);
    out.push({ runTime, tech, tau, lat, lon, vmaxKt: vmax > 0 ? vmax : null, mslp: mslp > 800 ? mslp : null });
  }
  return out;
}

/** a-deck file name for a storm key: IO062026 -> aio062026.dat, SH052027 -> ash052027.dat */
export const deckName = (kind: 'a' | 'b', stormId: string) => `${kind}${stormId.slice(0, 2).toLowerCase()}${stormId.slice(2)}.dat`;

export async function syncDecks(db: DB, stormIds: string[], tailBytes = 120_000): Promise<number> {
  let n = 0;
  for (const id of stormIds) {
    for (const kind of ['a', 'b'] as const) {
      const key = `atcf-${kind}:${id}`;
      try {
        // a-decks sit flat; b-decks sit in a folder per season year (the id's last four digits).
        const url = kind === 'a' ? `${BASE}/adecks_open/${deckName('a', id)}` : `${BASE}/bdecks_open/${id.slice(-4)}/${deckName('b', id)}`;
        const text = await fetchText(url, {
          timeoutMs: 120_000,
          maxBytes: 4 * 1024 * 1024,
          headers: kind === 'a' ? { range: `bytes=-${tailBytes}` } : {},
        });
        const rows = parseDeck(text);
        const now = nowS();
        tx(db, () => {
          const ins = db.prepare(
            `INSERT OR IGNORE INTO model_tracks (storm_id, model, run_time, tau, lat, lon, vmax_kt, mslp_hpa, source, fetched_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const r of rows) {
            // b-deck rows are the best track: store under model 'BEST' with tau 0 at each fix time.
            const model = kind === 'b' ? 'BEST' : r.tech;
            n += Number(ins.run(id, model, r.runTime, r.tau, r.lat, r.lon, r.vmaxKt, r.mslp, `atcf-${kind}`, now).changes);
          }
        });
        markSource(db, key, true, { dataTime: rows.reduce((m, r) => Math.max(m, r.runTime), 0) || undefined });
      } catch (e) {
        markSource(db, key, false, { error: (e as Error).message });
      }
    }
  }
  return n;
}
