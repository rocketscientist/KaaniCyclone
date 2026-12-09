// Measured sea level from the IOC Sea Level Station Monitoring Facility.
// Values are on each gauge's local datum (not MSL); the surge residual is computed later
// against a tide fitted to the gauge's own record.
import type { DB } from '../db.ts';
import { tx, markSource } from '../db.ts';
import { TIDE_GAUGES } from '../config.ts';
import { fetchJson } from '../net.ts';
import { isoUtc, nowS, parseUtc } from '../time.ts';

// Preferred sensor per gauge, in order (radar first; pressure as fallback).
const SENSOR_PREF = ['ra2', 'rad', 'prs', 'enc', 'flt', 'pwl'];

interface IocRow {
  slevel?: number;
  stime?: string;
  sensor?: string;
}

/** Pick one sensor's series (the most preferred present) and parse it. Pure, for testing. */
export function iocSeries(rows: IocRow[]): { sensor: string; points: { t: number; v: number }[] } | null {
  if (!Array.isArray(rows)) return null;
  const sensors = new Set(rows.map((r) => r.sensor).filter((s): s is string => typeof s === 'string'));
  const sensor = SENSOR_PREF.find((s) => sensors.has(s));
  if (!sensor) return null;
  const points: { t: number; v: number }[] = [];
  for (const r of rows) {
    if (r.sensor !== sensor || typeof r.slevel !== 'number' || !Number.isFinite(r.slevel) || typeof r.stime !== 'string') continue;
    if (r.slevel <= -99) continue; // missing-value sentinel
    points.push({ t: parseUtc(r.stime.replace(' ', 'T')), v: r.slevel });
  }
  return { sensor, points };
}

export async function syncTideGauges(db: DB, hoursBack = 3): Promise<number> {
  let total = 0;
  const end = nowS();
  const start = end - hoursBack * 3600;
  for (const g of TIDE_GAUGES) {
    const key = `ioc:${g.code}`;
    try {
      const url = `https://www.ioc-sealevelmonitoring.org/service.php?query=data&code=${encodeURIComponent(g.code)}&timestart=${isoUtc(start).slice(0, 16)}&timestop=${isoUtc(end).slice(0, 16)}&format=json`;
      const rows = await fetchJson<IocRow[]>(url, { maxBytes: 10 * 1024 * 1024, timeoutMs: 45_000 });
      const s = iocSeries(rows);
      if (!s || s.points.length === 0) throw new Error('no usable samples');
      const now = nowS();
      tx(db, () => {
        db.prepare('INSERT OR IGNORE INTO stations (source, station, name, lat, lon) VALUES (?, ?, ?, ?, ?)').run('ioc', g.code, g.name, g.lat, g.lon);
        const ins = db.prepare('INSERT OR IGNORE INTO observations (source, station, obs_time, variable, value, fetched_at) VALUES (?, ?, ?, ?, ?, ?)');
        for (const p of s.points) total += Number(ins.run('ioc', g.code, p.t, `sea_level_${s.sensor}`, p.v, now).changes);
      });
      markSource(db, key, true, { dataTime: s.points.reduce((m, p) => Math.max(m, p.t), 0) });
    } catch (e) {
      markSource(db, key, false, { error: (e as Error).message });
    }
  }
  return total;
}
