// Impact levels 0–4 from the MMS alert criteria for tropical disturbances (as published by MMS and
// NDMA), so the app and the official alert use the same numbers. Names and meanings follow CAP
// severity. Sea is the one hazard MMS does not set per island: until each island's flood line is
// agreed, long swell at high tide counts as "minor swell impact" (level 1) and sea goes no higher.
// Inside the storm's gale radius the level is at least 3, and inside its 50-knot radius 4: models
// at this resolution under-forecast winds near a cyclone's core, and those radii already mean
// winds in MMS's orange and red ranges.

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
// mm. 50 / 70 / 90 in 1 h, or 80 / 100 / 120 / 180 in 6 h.
const RAIN_1H = (v: number) => (Number.isNaN(v) ? 0 : v >= 90 ? 3 : v >= 70 ? 2 : v >= 50 ? 1 : 0);
const RAIN_6H: [number, number, number, number] = [80, 100, 120, 180];

export type Hazard = 'wind' | 'gust' | 'rain' | 'sea' | 'storm';

export function hazardLevels(h: { wind: Num; gust: Num; rain: Num; swellFlood: ArrayLike<number>; inside34: boolean[]; inside50: boolean[] }) {
  const n = h.wind.length;
  const wind3h = trailing(h.wind, 3, false);
  const rain6h = trailing(h.rain, 6, true);
  const wind: number[] = [];
  const gust: number[] = [];
  const rain: number[] = [];
  const sea: number[] = [];
  const storm: number[] = [];
  const levels: number[] = [];
  for (let i = 0; i < n; i++) {
    wind.push(Math.max(WIND_3H(wind3h[i]), WIND_1H(h.wind[i])));
    gust.push(atLeast(h.gust[i], GUST));
    rain.push(Math.max(RAIN_1H(h.rain[i]), atLeast(rain6h[i], RAIN_6H)));
    sea.push(h.swellFlood[i] === 1 ? 1 : 0);
    storm.push(h.inside50[i] ? 4 : h.inside34[i] ? 3 : 0);
    levels.push(Math.max(wind[i], gust[i], rain[i], sea[i], storm[i]));
  }
  return { levels, wind, gust, rain, sea, storm, wind3h, rain6h };
}

/** What set the level at hour i, for "Malé is Severe (3) because …". */
export function levelReason(r: ReturnType<typeof hazardLevels>, h: { wind: Num; gust: Num; rain: Num }, i: number, t: number) {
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
    rain1h: round(h.rain[i] ?? NaN),
    rain6h: round(r.rain6h[i] ?? NaN),
  };
}
