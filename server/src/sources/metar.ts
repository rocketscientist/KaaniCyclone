// Airport observations (METAR) from aviationweather.gov's data API.
import type { DB } from '../db.ts';
import { tx, markSource } from '../db.ts';
import { METAR_STATIONS } from '../config.ts';
import { fetchJson } from '../net.ts';
import { nowS } from '../time.ts';

const KT_TO_KMH = 1.852;

interface MetarJson {
  icaoId?: string;
  obsTime?: number;
  wdir?: number | string;
  wspd?: number;
  wgst?: number;
  altim?: number;
  temp?: number;
  visib?: number | string;
  wxString?: string;
  rawOb?: string;
  lat?: number;
  lon?: number;
  name?: string;
}

/** Convert one METAR record into observation rows. Pure, for testing. */
export function metarRows(m: MetarJson): { station: string; t: number; variable: string; value: number }[] {
  if (typeof m.icaoId !== 'string' || !/^[A-Z]{4}$/.test(m.icaoId) || typeof m.obsTime !== 'number') return [];
  const st = m.icaoId;
  const t = m.obsTime;
  const out: { station: string; t: number; variable: string; value: number }[] = [];
  const add = (variable: string, v: unknown) => {
    if (typeof v === 'number' && Number.isFinite(v)) out.push({ station: st, t, variable, value: v });
  };
  add('wind', typeof m.wspd === 'number' ? m.wspd * KT_TO_KMH : undefined);
  // A METAR with no gust group means no significant gust was reported, not a gust of zero.
  add('gust', typeof m.wgst === 'number' ? m.wgst * KT_TO_KMH : undefined);
  add('wdir', typeof m.wdir === 'number' ? m.wdir : undefined); // "VRB" is skipped
  add('mslp', m.altim); // QNH in hPa; at these sea-level aerodromes it is within ~0.3 hPa of MSLP
  add('temp', m.temp);
  const wx = typeof m.wxString === 'string' ? m.wxString : '';
  out.push({ station: st, t, variable: 'thunder', value: /TS/.test(wx) ? 1 : 0 });
  out.push({ station: st, t, variable: 'rain_present', value: /(RA|SH|DZ)/.test(wx) ? 1 : 0 });
  return out;
}

export async function syncMetar(db: DB, hours = 3): Promise<number> {
  const url = `https://aviationweather.gov/api/data/metar?ids=${METAR_STATIONS.join(',')}&format=json&hours=${hours}`;
  try {
    const data = await fetchJson<MetarJson[]>(url, { maxBytes: 5 * 1024 * 1024 });
    if (!Array.isArray(data)) throw new Error('unexpected METAR payload');
    let n = 0;
    let newest = 0;
    const now = nowS();
    tx(db, () => {
      const ins = db.prepare('INSERT OR IGNORE INTO observations (source, station, obs_time, variable, value, fetched_at) VALUES (?, ?, ?, ?, ?, ?)');
      const raw = db.prepare('INSERT OR IGNORE INTO raw_reports (source, station, obs_time, raw) VALUES (?, ?, ?, ?)');
      const st = db.prepare('INSERT OR IGNORE INTO stations (source, station, name, lat, lon) VALUES (?, ?, ?, ?, ?)');
      for (const m of data) {
        const rows = metarRows(m);
        if (!rows.length) continue;
        st.run('metar', m.icaoId!, typeof m.name === 'string' ? m.name.slice(0, 80) : null, m.lat ?? null, m.lon ?? null);
        if (typeof m.rawOb === 'string') raw.run('metar', m.icaoId!, m.obsTime!, m.rawOb.slice(0, 1000));
        for (const r of rows) n += Number(ins.run('metar', r.station, r.t, r.variable, r.value, now).changes);
        newest = Math.max(newest, m.obsTime!);
      }
    });
    markSource(db, 'metar', true, { dataTime: newest || undefined });
    return n;
  } catch (e) {
    markSource(db, 'metar', false, { error: (e as Error).message });
    throw e;
  }
}
