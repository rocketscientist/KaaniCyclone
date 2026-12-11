// Impact levels 0–4 from the MMS alert criteria for tropical disturbances (as published by MMS and
// NDMA), so the app and the official alert use the same numbers. Names and meanings follow CAP
// severity. Rain is judged per model, not on the blend: an hour-by-hour median across models
// averages a burst away when models put it in different hours or cells. Sea is the one hazard MMS
// does not set per island: until each island's flood line is
// agreed, long swell at high tide counts as "minor swell impact" (level 1) and sea goes no higher.
// Inside the storm's gale radius the level is at least 3, and inside its 50-knot radius 4: models
// at this resolution under-forecast winds near a cyclone's core, and those radii already mean
// winds in MMS's orange and red ranges.

import { rollingSum } from './series.ts';

type Num = ArrayLike<number>;

/** Trailing mean / sum over the last n hours, NaN until n valid hours exist. */
function trailing(a: Num, n: number, sum: boolean): Float64Array {
  const out = new Float64Array(a.length).fill(NaN);
  for (let i = n - 1; i < a.length; i++) {
    let s = 0;
    let ok = true;
    for (let k = i - n + 1; k <= i; k++) {
      if (Number.isNaN(a[k])) {
        ok = false;
        break;
      }
      s += a[k];
    }
    if (ok) out[i] = sum ? s : s / n;
  }
  return out;
}

const atLeast = (v: number, edges: [number, number, number, number]) =>
  Number.isNaN(v) ? 0 : v >= edges[3] ? 4 : v >= edges[2] ? 3 : v >= edges[1] ? 2 : v >= edges[0] ? 1 : 0;

// km/h. MMS's table: 3-h mean 19–24 / 25–30 / 34–40 / over 40 mph; 1-h mean 22–27 / 28–35 / 36–42 /
// over 42 mph; gusts 50 / 55 / 63 / 70 mph. Its gap at 31–33 mph (3-h) is treated as yellow.
const WIND_3H = (v: number) => (Number.isNaN(v) ? 0 : v > 64 ? 4 : v >= 55 ? 3 : v >= 40 ? 2 : v >= 31 ? 1 : 0);
const WIND_1H = (v: number) => (Number.isNaN(v) ? 0 : v > 67.6 ? 4 : v >= 58 ? 3 : v >= 45 ? 2 : v >= 35 ? 1 : 0);
const GUST: [number, number, number, number] = [80, 89, 101, 113];

export type Hazard = 'wind' | 'gust' | 'rain' | 'sea' | 'storm';

/** `rainLevel` comes from `rainLevels`, which needs each model's rain rather than the blend. */
export function hazardLevels(h: { wind: Num; gust: Num; rainLevel: ArrayLike<number>; swellFlood: ArrayLike<number>; inside34: boolean[]; inside50: boolean[] }) {
  const n = h.wind.length;
  const wind3h = trailing(h.wind, 3, false);
  const wind: number[] = [];
  const gust: number[] = [];
  const rain: number[] = [];
  const sea: number[] = [];
  const storm: number[] = [];
  const levels: number[] = [];
  for (let i = 0; i < n; i++) {
    wind.push(Math.max(WIND_3H(wind3h[i]), WIND_1H(h.wind[i])));
    gust.push(atLeast(h.gust[i], GUST));
    rain.push(h.rainLevel[i] ?? 0);
    sea.push(h.swellFlood[i] === 1 ? 1 : 0);
    storm.push(h.inside50[i] ? 4 : h.inside34[i] ? 3 : 0);
    levels.push(Math.max(wind[i], gust[i], rain[i], sea[i], storm[i]));
  }
  return { levels, wind, gust, rain, sea, storm, wind3h };
}

/** What set the level at hour i, for "Malé is Severe (3) because …". */
export function levelReason(r: ReturnType<typeof hazardLevels>, h: { wind: Num; gust: Num }, rain: RainLevels, i: number, t: number) {
  const level = r.levels[i] ?? 0;
  const by = (['storm', 'wind', 'gust', 'rain', 'sea'] as const).filter((k) => level > 0 && r[k][i] === level);
  const round = (v: number) => (Number.isNaN(v) ? null : Math.round(v));
  return {
    t,
    level,
    by,
    levels: { wind: r.wind[i] ?? 0, gust: r.gust[i] ?? 0, rain: r.rain[i] ?? 0, sea: r.sea[i] ?? 0, storm: r.storm[i] ?? 0 },
    wind3h: round(r.wind3h[i] ?? NaN),
    wind1h: round(h.wind[i] ?? NaN),
    gust: round(h.gust[i] ?? NaN),
    // The wettest 1 h and 6 h that 2 models reach, and how many reach the rain level.
    rain1h: round(rain.wet1h[i] ?? NaN),
    rain6h: round(rain.wet6h[i] ?? NaN),
    rainModels: { n: rain.reach[i] ?? 0, of: rain.of[i] ?? 0 },
  };
}

// ---- Rain

/** MMS rain lines: 50 / 70 / 90 mm in 1 h, or 80 / 100 / 120 / 180 mm in 6 h, with the level each sets. */
export const RAIN_LINES = [
  { hours: 1, mm: 50, level: 1 },
  { hours: 1, mm: 70, level: 2 },
  { hours: 1, mm: 90, level: 3 },
  { hours: 6, mm: 80, level: 1 },
  { hours: 6, mm: 100, level: 2 },
  { hours: 6, mm: 120, level: 3 },
  { hours: 6, mm: 180, level: 4 },
] as const;

const lineLevel = (hours: 1 | 6, v: number) => {
  let lv = 0;
  for (const l of RAIN_LINES) if (l.hours === hours && v >= l.mm) lv = Math.max(lv, l.level);
  return lv;
};

// A model rarely puts a burst in exactly the right hour or grid cell, so each hour takes the model's
// wettest total ending within 3 h of it (the timing tolerance the design asks rain scoring to use),
// in the island's own cell or a neighbouring one.
const TOLERANCE_H = 3;

/** Per hour, the wettest n-hour total ending within ±3 h, across one model's rows (one per cell). */
function wettest(rows: Num[], n: number, len: number): Float64Array {
  const more = (a: number, b: number) => !Number.isNaN(b) && (Number.isNaN(a) || b > a);
  const cells = new Float64Array(len).fill(NaN);
  for (const r of rows) {
    const s = n === 1 ? r : rollingSum(r, n);
    for (let k = 0; k < len; k++) if (more(cells[k], s[k] ?? NaN)) cells[k] = s[k]!;
  }
  const out = new Float64Array(len).fill(NaN);
  for (let i = 0; i < len; i++)
    for (let k = Math.max(0, i - TOLERANCE_H); k <= Math.min(len - 1, i + TOLERANCE_H); k++) if (more(out[i], cells[k])) out[i] = cells[k]!;
  return out;
}

export interface RainLevels {
  /** MMS rain level per hour: the highest one that at least `agree` models reach. */
  level: number[];
  /** Models at or above that level (at or above level 1 when the level is 0), and models with data. */
  reach: number[];
  of: number[];
  /** Wettest nearby 1-h and 6-h totals that `agree` models reach (the `agree`-th wettest model). */
  wet1h: number[];
  wet6h: number[];
  /** Share of models (0–1) crossing each MMS line, per hour; NaN where no model has data. */
  chance: { hours: 1 | 6; mm: number; level: number; p: number[] }[];
  /** Share of models reaching rain level 1 or more, per hour. */
  chanceAny: number[];
}

/**
 * `models`: per model in the blend, its hourly rain rows for the island's own location and its
 * neighbouring cells. Two models agreeing gives the level shown (the only model, when just one has
 * data); one gives the high side. In a replay of 9–10 Dec 2026 against MMS gauges, "2 agree" warned as
 * often as "1 in 3 of 7" and reached the measured level 5 times in 12, not 2, with one false warning
 * in 122 dry forecasts; one model alone gave 7 false level-3 warnings.
 */
export function rainLevels(models: Num[][], agree = 2): RainLevels {
  const len = Math.max(0, ...models.flatMap((rows) => rows.map((r) => r.length)));
  const w1 = models.map((rows) => wettest(rows, 1, len));
  const w6 = models.map((rows) => wettest(rows, 6, len));
  const out: RainLevels = { level: [], reach: [], of: [], wet1h: [], wet6h: [], chance: RAIN_LINES.map((l) => ({ ...l, p: [] })), chanceAny: [] };
  // The k-th largest of the values present, k at most how many there are.
  const kth = (vals: number[], k: number) => (vals.length ? vals.sort((a, b) => b - a)[Math.min(k, vals.length) - 1] : NaN);
  for (let i = 0; i < len; i++) {
    const lv: number[] = [];
    const v1: number[] = [];
    const v6: number[] = [];
    models.forEach((_, m) => {
      const a = w1[m][i];
      const b = w6[m][i];
      if (Number.isNaN(a) && Number.isNaN(b)) return;
      if (!Number.isNaN(a)) v1.push(a);
      if (!Number.isNaN(b)) v6.push(b);
      lv.push(Math.max(Number.isNaN(a) ? 0 : lineLevel(1, a), Number.isNaN(b) ? 0 : lineLevel(6, b)));
    });
    const of = lv.length;
    const need = Math.min(agree, of);
    let level = 0;
    for (let L = 4; L >= 1 && of; L--)
      if (lv.filter((x) => x >= L).length >= need) {
        level = L;
        break;
      }
    out.level.push(level);
    out.reach.push(lv.filter((x) => x >= Math.max(1, level)).length);
    out.of.push(of);
    out.wet1h.push(kth(v1, agree));
    out.wet6h.push(kth(v6, agree));
    for (const c of out.chance) {
      const vals = c.hours === 1 ? v1 : v6;
      c.p.push(vals.length ? vals.filter((v) => v >= c.mm).length / vals.length : NaN);
    }
    out.chanceAny.push(of ? lv.filter((x) => x >= 1).length / of : NaN);
  }
  return out;
}

// Placeholders, not official and not validated: MMS has no rain-at-high-tide rule, so these only
// mark the hours worth a look when drains may be backed up by the tide.
const TIDE_RAIN_1H = 10;
const TIDE_RAIN_3H = 30;

/** 1 where the blend has ≥ 10 mm in 1 h or ≥ 30 mm in the 3 h ending then, near a high tide. A flag, not a level. */
export function rainAtHighTide(rain: Num, nearHigh: boolean[]): number[] {
  const r3 = trailing(rain, 3, true);
  return Array.from({ length: rain.length }, (_, i) => (nearHigh[i] && ((rain[i] ?? 0) >= TIDE_RAIN_1H || (r3[i] ?? 0) >= TIDE_RAIN_3H) ? 1 : 0));
}

/**
 * From hour `from` on: is rain a factor, and is it bursts (the 1-h rule sets the level, or a 10 mm
 * hour at high tide) or long steady rain (only the 6-h rule)? Null when rain is not a factor.
 */
export function rainOutlook(r: RainLevels, tideFlag: ArrayLike<number>, median: Num, from: number): { kind: 'burst' | 'steady'; highTide: boolean } | null {
  let peak = -1;
  let highTide = false;
  for (let i = Math.max(0, from); i < r.level.length; i++) {
    if (r.level[i] > (peak >= 0 ? r.level[peak] : 0)) peak = i;
    if (tideFlag[i]) highTide = true;
  }
  if (peak >= 0) return { kind: lineLevel(1, r.wet1h[peak]) >= r.level[peak] ? 'burst' : 'steady', highTide };
  if (!highTide) return null;
  let burst = false;
  for (let i = Math.max(0, from); i < tideFlag.length; i++) if (tideFlag[i] && (median[i] ?? 0) >= TIDE_RAIN_1H) burst = true;
  return { kind: burst ? 'burst' : 'steady', highTide };
}

/**
 * Rain in the 24 h and 72 h up to `now` (an hour stamp): the measured hour where `measured` has
 * one, else the blend, so the total exists even where no gauge is near or its record is short.
 */
export function pastRain(now: number, measured: Map<number, number>, blendAt: (t: number) => number) {
  const H = 3600;
  let mm24 = 0;
  let mm72 = 0;
  let measuredHours = 0;
  for (let k = 0; k < 72; k++) {
    const t = now - k * H;
    const m = measured.get(t);
    const v = m ?? blendAt(t);
    if (m !== undefined) measuredHours++;
    if (Number.isNaN(v)) continue;
    mm72 += v;
    if (k < 24) mm24 += v;
  }
  return { mm24: Math.round(mm24 * 10) / 10, mm72: Math.round(mm72 * 10) / 10, measuredHours, since: now - 72 * H };
}
