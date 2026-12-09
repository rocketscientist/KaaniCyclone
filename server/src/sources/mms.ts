// Maldives Meteorological Service official alerts, from the open JSON behind meteorology.gov.mv.
// Each alert lists the atolls it covers (by code) and a colour level.
import type { DB } from '../db.ts';
import { tx, markSource } from '../db.ts';
import { fetchJson } from '../net.ts';
import { nowS } from '../time.ts';

const URL_DASHBOARD = 'https://interlink.meteorology.gov.mv/api/dashboard';

const LEVELS = ['white', 'yellow', 'orange', 'red'] as const;
export type AlertLevel = (typeof LEVELS)[number];

// MMS atoll codes -> the atoll names used in our island list.
export const ATOLL_CODES: Record<string, string> = {
  HA: 'Haa Alifu',
  HDH: 'Haa Dhaalu',
  SH: 'Shaviyani',
  N: 'Noonu',
  R: 'Raa',
  B: 'Baa',
  LH: 'Lhaviyani',
  K: 'Kaafu',
  AA: 'Alifu Alifu',
  ADH: 'Alifu Dhaalu',
  V: 'Vaavu',
  M: 'Meemu',
  F: 'Faafu',
  DH: 'Dhaalu',
  TH: 'Thaa',
  L: 'Laamu',
  GA: 'Gaafu Alifu',
  GDH: 'Gaafu Dhaalu',
  GN: 'Fuvahmulah',
  S: 'Addu',
};
// Malé City falls within Kaafu for alerting purposes.
export const atollForAlerts = (atoll: string) => (atoll === 'Malé City' ? 'Kaafu' : atoll);

interface MmsAlert {
  id?: string;
  url?: string;
  event?: string;
  headline?: string;
  description?: string;
  sent?: string;
  onset?: string;
  expires?: string;
  area?: string;
  atolls?: string[];
  level_color?: string;
}

export interface ParsedAlert {
  capId: string;
  event: string;
  headline: string;
  description: string;
  level: AlertLevel;
  sent: number;
  onset: number | null;
  expires: number | null;
  areaText: string;
  atolls: string[]; // our atoll names
  url: string | null;
}

const ts = (s: unknown) => (typeof s === 'string' && !Number.isNaN(Date.parse(s)) ? Math.floor(Date.parse(s) / 1000) : null);
const str = (s: unknown, max = 2000) => (typeof s === 'string' ? s.slice(0, max) : '');

/** Validate and normalise one alert. Pure, for testing. */
export function parseAlert(a: MmsAlert): ParsedAlert | null {
  const level = LEVELS.find((l) => l === a.level_color);
  const sent = ts(a.sent);
  if (!level || sent === null || typeof a.id !== 'string') return null;
  const atolls = (Array.isArray(a.atolls) ? a.atolls : []).map((c) => ATOLL_CODES[c]).filter((x): x is string => !!x);
  const url = typeof a.url === 'string' && /^https:\/\/cap\.meteorology\.gov\.mv\//.test(a.url) ? a.url : null;
  return {
    capId: a.id.slice(0, 200),
    event: str(a.event, 200),
    headline: str(a.headline, 200),
    description: str(a.description),
    level,
    sent,
    onset: ts(a.onset),
    expires: ts(a.expires),
    areaText: str(a.area, 300),
    atolls,
    url,
  };
}

export async function syncMms(db: DB): Promise<number> {
  try {
    const d = await fetchJson<{ allAlerts?: MmsAlert[] }>(URL_DASHBOARD, { maxBytes: 5 * 1024 * 1024 });
    const alerts = (Array.isArray(d.allAlerts) ? d.allAlerts : []).map(parseAlert).filter((x): x is ParsedAlert => !!x);
    let n = 0;
    const now = nowS();
    tx(db, () => {
      const ins = db.prepare(
        `INSERT OR IGNORE INTO official_alerts (agency, area, level, issued_at, fetched_at, headline, raw) VALUES ('MMS', ?, ?, ?, ?, ?, ?)`,
      );
      for (const a of alerts) n += Number(ins.run(a.capId, a.level, a.sent, now, a.headline, JSON.stringify(a)).changes);
    });
    // An empty list is a valid answer (no alerts in force); record when we last confirmed it.
    db.prepare(`INSERT INTO kv (k, v) VALUES ('mms_last_list', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run(
      JSON.stringify({ at: now, ids: alerts.map((a) => a.capId) }),
    );
    markSource(db, 'mms', true, { dataTime: alerts.reduce((m, a) => Math.max(m, a.sent), 0) || undefined });
    return n;
  } catch (e) {
    markSource(db, 'mms', false, { error: (e as Error).message });
    throw e;
  }
}

/** Alerts in force at time t, as published in the most recent list we fetched. */
export function activeAlerts(db: DB, t = nowS()): ParsedAlert[] {
  const row = db.prepare(`SELECT v FROM kv WHERE k = 'mms_last_list'`).get() as { v: string } | undefined;
  if (!row) return [];
  const ids = (JSON.parse(row.v) as { ids: string[] }).ids;
  // Only the alerts in the latest list, never the whole archive.
  const rows = db
    .prepare(`SELECT raw FROM official_alerts WHERE agency = 'MMS' AND area IN (SELECT value FROM json_each(?)) ORDER BY issued_at DESC`)
    .all(JSON.stringify(ids)) as { raw: string }[];
  const out: ParsedAlert[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const a = JSON.parse(r.raw) as ParsedAlert;
    if (seen.has(a.capId)) continue;
    seen.add(a.capId);
    if (a.expires !== null && a.expires < t) continue;
    out.push(a);
  }
  return out;
}

/** Alerts that were in force at a past time t, from the stored archive (issued up to 3 days before t). */
export function alertsAt(db: DB, t: number): ParsedAlert[] {
  const rows = db
    .prepare(`SELECT raw FROM official_alerts WHERE agency = 'MMS' AND issued_at <= ? AND issued_at > ? ORDER BY issued_at DESC LIMIT 200`)
    .all(t, t - 3 * 86400) as { raw: string }[];
  const seen = new Set<string>();
  return rows
    .map((r) => JSON.parse(r.raw) as ParsedAlert)
    .filter((a) => {
      if (seen.has(a.capId)) return false;
      seen.add(a.capId);
      return a.expires === null || a.expires >= t;
    });
}

export const levelRank = (l: AlertLevel) => LEVELS.indexOf(l) + 1;
