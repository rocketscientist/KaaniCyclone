// Shared helpers: DOM building (text only, never HTML strings), Maldives-time formatting,
// API access and the shapes the server returns.

export const H = 3600;
const MVT = 5 * H;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

type Child = Node | string | null | undefined | false;

/** Create an HTML element. Strings become text nodes, so data can never inject markup. */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string | number | boolean> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false) continue;
    e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c) e.append(c);
  return e;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
export function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, ...children: Child[]): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, typeof v === 'number' ? r1(v) : v);
  for (const c of children) if (c) e.append(c);
  return e;
}

export const r1 = (v: number) => (Math.round(v * 10) / 10).toString();

// ------------------------------------------------------------------ time (Maldives, UTC+5, no DST)
const parts = (t: number) => {
  const d = new Date((t + MVT) * 1000);
  return { day: d.getUTCDay(), date: d.getUTCDate(), month: d.getUTCMonth(), h: d.getUTCHours(), m: d.getUTCMinutes() };
};
const pad = (n: number) => String(n).padStart(2, '0');
export const hhmm = (t: number) => {
  const p = parts(t);
  return `${pad(p.h)}:${pad(p.m)}`;
};
export const hh = (t: number) => pad(parts(t).h);
export const dayShort = (t: number) => DAYS[parts(t).day] ?? '';
export const dayLong = (t: number) => DAYS_LONG[parts(t).day] ?? '';
export const dayDate = (t: number) => {
  const p = parts(t);
  return `${DAYS[p.day] ?? ''} ${p.date} ${MONTHS[p.month] ?? ''}`;
};
/** "Fri 08:00", or "08:00" when it is today. */
export function when(t: number, now = Date.now() / 1000): string {
  const same = Math.floor((t + MVT) / 86400) === Math.floor((now + MVT) / 86400);
  return same ? hhmm(t) : `${dayShort(t)} ${hhmm(t)}`;
}
export const hourOfDay = (t: number) => parts(t).h;
export const isMidnight = (t: number) => parts(t).h === 0 && parts(t).m === 0;

export function ago(t: number | null, now = Date.now() / 1000): string {
  if (!t) return 'never';
  const m = Math.max(0, Math.round((now - t) / 60));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60 ? `${m % 60} min ` : ''}ago`;
  return `${Math.floor(h / 24)} days ago`;
}

export function dayPart(t: number): string {
  const h = hourOfDay(t);
  const part = h < 5 ? 'night' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : h < 21 ? 'evening' : 'night';
  return `${dayLong(t)} ${part}`;
}

// ------------------------------------------------------------------ numbers
export const num = (v: number | null | undefined, digits = 0) => (v === null || v === undefined || Number.isNaN(v) ? '–' : v.toFixed(digits));
export const max = (a: (number | null)[]) => a.reduce<number | null>((m, v) => (v !== null && (m === null || v > m) ? v : m), null);
export function argmax(a: (number | null)[], from = 0): number {
  let best = -1;
  for (let i = from; i < a.length; i++) {
    const v = a[i];
    if (v !== null && v !== undefined && (best < 0 || v > (a[best] ?? -Infinity))) best = i;
  }
  return best;
}

// ------------------------------------------------------------------ API
export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...init, headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}) } });
  const body = (await res.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
  if (!res.ok) throw new ApiError(res.status, body?.error?.code ?? 'error', body?.error?.message ?? 'Something went wrong.');
  return body as T;
}

// ------------------------------------------------------------------ server shapes
export type Level = 'white' | 'yellow' | 'orange' | 'red';
export interface Category {
  code: string;
  name: string;
}
export interface Ages {
  mms: number | null;
  storms: number | null;
  models: number | null;
  waves: number | null;
  measured: number | null;
  seaLevel: number | null;
}
export interface Alert {
  level: Level;
  headline: string;
  event: string;
  sent: number;
  onset: number | null;
  expires: number | null;
  description: string;
  areaText?: string;
}
export interface Span {
  start: number;
  end: number;
  peak?: number;
  peakAt?: number;
}
export interface StormView {
  id: string;
  name: string | null;
  agency: 'JTWC' | 'IMD' | 'MFR';
  windAvgMin: number;
  /** Whose position, distance, closest approach and motion: the newest warning, which can be JTWC's. */
  track?: { agency: string; baseTime: number };
  advisory: { number: string; baseTime: number };
  formed: number;
  now: { lat: number; lon: number; windKmh: number | null; gustKmh: number | null; category: Category | null; distanceKm: number; bearingFromPlace: string };
  motion: { kmh: number; toward: string } | null;
  closest: { t: number; km: number; direction: string; category: Category | null; windKmh: number | null } | null;
  inside: Record<'34' | '50' | '64', Span[]>;
  scale: { code: string; name: string; minKmh: number }[];
  strength: { t: number; kmh: number; kind: 'observed' | 'forecast' }[];
  /** CIMSS satellite estimates (1-minute wind), unofficial. */
  satellite?: { t: number; kmh: number }[];
  categoryChanges: { t: number; from: string; to: string; toCode: string; kind: 'observed' | 'forecast' }[];
  rapid: { start: number; end: number; riseKmh: number }[];
  distance: { t: number; km: number }[];
  speed: { t: number; kmh: number }[];
  earlier: { baseTime: number; closestT: number | null; closestKm: number | null; speedKmh: number | null }[];
}
export type Tier = { tier: 'trusted' | 'unproven' | 'demoted'; reason: string };
export interface Issue {
  asOf: number;
  wind: (number | null)[];
  rain: (number | null)[];
  /** Wettest nearby 6-h total that 1 in 3 models reach (absent from a server not yet restarted). */
  rain6?: (number | null)[];
  sea: (number | null)[];
  peakWind: { v: number; t: number } | null;
  worstStart: number | null;
  maxLevel: number;
  rain24Peak: number | null;
}
export interface IslandData {
  ages: Ages;
  version: number;
  /** forecastKm, iata and icao are set for resorts and airports only (absent from a server not yet restarted). */
  island: { id: string; name: string; atoll: string; lat: number; lon: number; kind?: 'island' | 'resort' | 'airport'; forecastKm?: number | null; iata?: string | null; icao?: string | null };
  generatedAt: number;
  times: number[];
  latestRun: number;
  alerts: Alert[];
  topAlert: Alert | null;
  storms: StormView[];
  impact: { levels: number[]; prevLevels: number[]; maxLevel: number; worst: Span | null; range: Span | null; reason: LevelReason | null };
  prevAlert: Level | null;
  blend: {
    wind: { median: (number | null)[]; p10: (number | null)[]; p90: (number | null)[]; n: number[]; chance63: (number | null)[]; chanceBoats: (number | null)[] };
    gust: { median: (number | null)[]; p90: (number | null)[] };
    rain: { median: (number | null)[]; p90: (number | null)[]; chance10: (number | null)[]; rolling24: (number | null)[]; rolling48: (number | null)[]; rolling72: (number | null)[] };
    mslp: (number | null)[];
    waves: { hs: (number | null)[]; chanceBoats: (number | null)[]; swellH: (number | null)[]; swellT: (number | null)[]; swellDir: (number | null)[]; windSeaH: (number | null)[]; windSeaT: (number | null)[] };
    sea: { level: (number | null)[]; setup: (number | null)[]; highTide: boolean[] };
    boats: number[];
    swellFlood: number[];
  };
  /** Rain judged per model (server calc/levels.ts); absent from a server not yet restarted. */
  rain?: RainView;
  models: { model: string; label: string; tier: Tier; wind: (number | null)[]; rain: (number | null)[] }[];
  waveModels: string[];
  issues: Issue[];
  measured: { station: string; name: string | null; km: number; wind: { t: number; v: number }[]; gust: { t: number; v: number }[]; mslp: { t: number; v: number }[] } | null;
  /** An airport's own latest METAR and the rain at the MMS station on its airfield; null for islands and resorts. */
  here?: {
    metar: { station: string; name: string | null; t: number; wind: number | null; gust: number | null; wdir: number | null; mslp: number | null; temp: number | null; raw: string | null } | null;
    mmsRain: { station: string; name: string | null; t: number; mm: number } | null;
  } | null;
  pressureTrend: { now: number; change3h: number; at: number } | null;
  gauge: { station: string; km: number; points: { t: number; v: number }[]; note: string } | null;
  /** From MMS's open feed (server sources/mms.ts); absent from a server not yet restarted. */
  mms?: MmsView;
}
type MmsWords = { weather: string; wind: string; sea: string; wave_height: string; advisory: string };
export interface MmsView {
  seaLevel: { station: string; name: string; km: number; t: number | null; level: number | null; residual: number | null; stale: boolean; nextHigh: { t: number; level: number } | null } | null;
  forecast: { mmsId: string; label: string; model: string; runTime: number; fetchedAt: number; steps: { t: number; hours: number; rainMm: number | null; chance: number | null; windKmh: number | null; dirDeg: number | null }[] } | null;
  forecastWhyNot: string | null;
  regional: { region: string; km: number; validFrom: number; validTo: number; fetchedAt: number; en: MmsWords; dv: Partial<MmsWords> | null } | null;
}
export interface RainView {
  /** MMS rain level per hour: the highest that at least 1 in 3 models reach. */
  level: number[];
  reach: number[];
  of: number[];
  /** Wettest 1-h and 6-h totals within 3 h and one grid cell, as reached by 1 in 3 models. */
  wet1h: (number | null)[];
  wet6h: (number | null)[];
  /** Share of models crossing each MMS line, per hour. */
  chance: { hours: 1 | 6; mm: number; level: number; p: (number | null)[] }[];
  chanceAny: (number | null)[];
  cells: number;
  /** 1 where heavy rain coincides with high tide (a flag, not a level). */
  highTide: number[];
  outlook: { kind: 'burst' | 'steady'; highTide: boolean } | null;
  past: { mm24: number; mm72: number; measuredHours: number; since: number; gauge: { name: string; km: number } | null };
}
export type Hazard = 'storm' | 'wind' | 'gust' | 'rain' | 'sea';
/** What set an island's level at the first hour of its worst window. */
export interface LevelReason {
  t: number;
  level: number;
  by: Hazard[];
  levels: Record<Hazard, number>;
  wind3h: number | null;
  wind1h: number | null;
  gust: number | null;
  rain1h: number | null;
  rain6h: number | null;
  rainModels?: { n: number; of: number };
}
export interface IslandSummary {
  id: string;
  name: string;
  atoll: string;
  lat: number;
  lon: number;
  levels: number[];
  maxLevel: number;
  prevMaxLevel: number | null;
  prevAsOf: number | null;
  worst: { start: number; end: number } | null;
  prevWorstStart: number | null;
  prevWorstEnd: number | null;
  prevLevels: number[];
  asOf: number | null;
  range: { start: number; end: number } | null;
  hazards: Hazard[];
  mms: Level | null;
  closestKm: number | null;
  closestAt: number | null;
}
export interface ResortSummary extends IslandSummary {
  kind: 'resort' | 'airport';
  /** From the resort or airport to the point its forecast is read at. */
  forecastKm: number;
  iata: string | null;
  icao: string | null;
}
/** /api/overview, or with resorts and airports as the rows, /api/resorts. */
export interface OverviewData<Row extends IslandSummary = IslandSummary> {
  ages: Ages;
  version: number;
  mmsIssued: number | null;
  overview: { generatedAt: number; latestRun: number; times: number[]; islands: Row[] };
}
export interface MapStorm {
  id: string;
  name: string | null;
  basin: string;
  agency: string | null;
  advisory: { number: string; baseTime: number } | null;
  track: { t: number; tau: number; lat: number; lon: number; windKmh: number | null; category: string | null; galeKm: number | null; speedKmh: number | null; windRangeKmh?: [number, number] | null; gustKmh?: number | null }[];
  /** Earlier forecasts about 6, 12, 24 and 48 h older than the latest; an age the leading agency lacks comes from the other. */
  earlier: { agency?: string; baseTime: number; points: { t: number; lat: number; lon: number }[] }[];
  /** Observed track of the leading agency (IMD's or JTWC's best track); category on its scale. */
  best: { t: number; lat: number; lon: number; windKmh: number | null; category: string | null; speedKmh: number | null }[];
  /** Forward motion over at least 6 h of observed track. */
  motionNow?: { kmh: number; bearingDeg: number; from: number; to: number; source?: string } | null;
  /** Radius 80% of ensemble members fall within, per forecast point (null: too few members). */
  cone: { t: number; km: number | null }[];
  /** The agency's categories in km/h. */
  /** usEquivalent: the US (Saffir-Simpson) categories the row overlaps, approximate; null when JTWC leads. */
  scale: { code: string; name: string; minKmh: number; maxKmh: number | null; usEquivalent: string | null }[];
  /** Each change of stage on the leading agency's scale: observed, then forecast. */
  /** basis 'bulletin': seen in IMD's bulletin headline; `from` is when this app first saw it. */
  stages: { code: string; name: string; from: number; basis: 'observed' | 'bulletin' | 'forecast'; forecast: boolean }[];
  /** JTWC's view when another agency leads: its peak, confidence and the models' peaks from its forecaster discussion. */
  jtwc: {
    advisory: { number: string; baseTime: number };
    now?: { kmh: number | null; category: string } | null;
    peakKmh: number | null;
    category: string | null;
    confidence: { track: JtwcConf[]; intensity: JtwcConf[] } | null;
    modelPeaks: { model: string; kt: number; ktHigh: number | null; atLeast: boolean }[] | null;
  } | null;
  galeSource?: 'JTWC' | null;
  /** IMD's storm-surge warning from its latest bulletin, quoted. */
  surge?: { minM: number | null; maxM: number | null; where: string | null; sentence: string; issuedAt: number | null } | null;
  /** CIMSS satellite estimates (1-minute wind), unofficial: never the category. */
  satellite?: { source: 'CIMSS ADT'; windAvgMin: number; points: { t: number; windKmh: number | null; mslp: number | null; lat: number; lon: number }[] } | null;
  /** IMD's own stages and forecast peak, on its scale, when JTWC's newer warning leads the map. */
  imd?: {
    advisory: { number: string; baseTime: number };
    scale: MapStorm['scale'];
    stages: MapStorm['stages'];
    now: StormPoint | null;
    peak: StormPoint | null;
    /** The last time IMD's forecast covers. */
    until: number;
  } | null;
  /** IMD's current stage from its latest bulletin headline, newer than its track page can be. */
  stageNow?: { category: string; name: string; seenAt: number; source: 'IMD' } | null;
  /** IMD's likelihood wording as MMS's cyclone alert quotes it, with IMD's % band for each term. */
  outlook?: { source: 'MMS'; issuedAt: number; url: string; statements: { term: string; minPct: number; maxPct: number; category: string | null; sentence: string }[] } | null;
}
type StormPoint = { t: number; windKmh: number | null; windRangeKmh?: [number, number] | null; gustKmh?: number | null; category: string | null };
type JtwcConf = { fromH: number; toH: number; level: 'HIGH' | 'MEDIUM' | 'LOW' };
export interface Score {
  model: string;
  label: string;
  pairs: number;
  maeKmh: number | null;
  biasKmh: number | null;
  hits: number;
  misses: number;
  falseAlarms: number;
  hitRate: number | null;
  hitRateCi: [number, number] | null;
  falseAlarmRatio: number | null;
  tier: Tier;
  /** Absent in scores stored before rain was scored. */
  rain?: {
    pairs6h: number;
    mae6hMm: number | null;
    bias6hMm: number | null;
    hits: number;
    misses: number;
    hitRate: number | null;
    hitRateCi: [number, number] | null;
    falseAlarmRatio: number | null;
    tier: Tier;
  };
}

// ------------------------------------------------------------------ shared vocabulary
// Names and meanings from CAP severity; thresholds from the MMS alert criteria (server calc/levels.ts).
export const LEVEL_NAMES = ['No threshold exceeded', 'Minor', 'Moderate', 'Severe', 'Extreme'];
export const LEVEL_MEANING = [
  'Below every MMS alert level',
  'Minimal to no known threat to life or property',
  'Possible threat to life or property',
  'Significant threat to life or property',
  'Extraordinary threat to life or property',
];
export const LEVEL_MMS: (Level | null)[] = [null, 'white', 'yellow', 'orange', 'red'];
export const MMS_RANK: Record<Level, number> = { white: 1, yellow: 2, orange: 3, red: 4 };
export const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);

/** Freshness rule from the design: anything over an hour old is stale. */
export function staleSources(a: Ages, now = Date.now() / 1000): string[] {
  const out: string[] = [];
  const old = (t: number | null) => !t || now - t > 3600;
  if (old(a.mms)) out.push('MMS alerts');
  if (old(a.models)) out.push('forecast models');
  if (old(a.storms)) out.push('storm advisories');
  return out;
}

export function alertBadge(level: Level, word = `${cap(level)} alert`): HTMLElement {
  return el(
    'span',
    { class: `alert-badge alert-${level}` },
    s('svg', { width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true' }, s('path', { d: 'M6 1 L11 10.5 L1 10.5 Z', class: 'alert-tri' })),
    word,
  );
}

/** Storm categories are coloured on the IMD scale (the design's colours); other agencies map to the
 * IMD band covering the same winds, but always keep their own name. */
const CAT_COLOUR: Record<string, string> = {
  'IMD:LOW': 'd', 'IMD:D': 'd', 'IMD:DD': 'dd', 'IMD:CS': 'cs', 'IMD:SCS': 'scs', 'IMD:VSCS': 'vscs', 'IMD:ESCS': 'escs', 'IMD:SUCS': 'sucs',
  'MFR:DIST': 'd', 'MFR:TD': 'dd', 'MFR:MTS': 'cs', 'MFR:STS': 'scs', 'MFR:TC': 'vscs', 'MFR:ITC': 'escs', 'MFR:VITC': 'sucs',
  'JTWC:TD': 'dd', 'JTWC:TS': 'cs', 'JTWC:C1': 'vscs', 'JTWC:C2': 'vscs', 'JTWC:C3': 'escs', 'JTWC:C4': 'escs', 'JTWC:C5': 'sucs',
};
export const catClass = (agency: string | null, code: string | null | undefined) => `cat-${CAT_COLOUR[`${agency ?? ''}:${code ?? ''}`] ?? 'd'}`;
// Category names for the codes the storm map data carries (server calc/severity.ts holds the scales).
const CAT_NAME: Record<string, string> = {
  'IMD:LOW': 'Low pressure area', 'IMD:D': 'Depression', 'IMD:DD': 'Deep Depression', 'IMD:CS': 'Cyclonic Storm', 'IMD:SCS': 'Severe Cyclonic Storm',
  'IMD:VSCS': 'Very Severe Cyclonic Storm', 'IMD:ESCS': 'Extremely Severe Cyclonic Storm', 'IMD:SUCS': 'Super Cyclonic Storm',
  'MFR:DIST': 'Tropical Disturbance', 'MFR:TD': 'Tropical Depression', 'MFR:MTS': 'Moderate Tropical Storm', 'MFR:STS': 'Severe Tropical Storm',
  'MFR:TC': 'Tropical Cyclone', 'MFR:ITC': 'Intense Tropical Cyclone', 'MFR:VITC': 'Very Intense Tropical Cyclone',
  'JTWC:TD': 'Tropical Depression', 'JTWC:TS': 'Tropical Storm', 'JTWC:C1': 'Category 1', 'JTWC:C2': 'Category 2', 'JTWC:C3': 'Category 3', 'JTWC:C4': 'Category 4', 'JTWC:C5': 'Category 5',
};
export const catName = (agency: string | null, code: string | null | undefined) => CAT_NAME[`${agency ?? ''}:${code ?? ''}`] ?? code ?? '–';

export function impactChip(level: number): HTMLElement {
  return el('span', { class: `impact-chip lv${level}`, title: `Impact level ${level}: ${LEVEL_NAMES[level] ?? ''}` }, String(level));
}
