// Pure arithmetic on hourly series: rolling sums, threshold windows, multi-model blend.

/** Rolling sum over the previous `hours` values (inclusive of i). NaN where the window is incomplete. */
export function rollingSum(values: ArrayLike<number>, hours: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  let sum = 0;
  let missing = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (Number.isNaN(v)) missing++;
    else sum += v;
    if (i >= hours) {
      const old = values[i - hours];
      if (Number.isNaN(old)) missing--;
      else sum -= old;
    }
    if (i >= hours - 1 && missing === 0) out[i] = sum;
  }
  return out;
}

/** Contiguous windows where pred(value) holds; times are the hour stamps of first and last hour. */
export function windows(times: number[], values: ArrayLike<number>, pred: (v: number) => boolean): { start: number; end: number; peak: number; peakAt: number }[] {
  const out: { start: number; end: number; peak: number; peakAt: number }[] = [];
  let cur: { start: number; end: number; peak: number; peakAt: number } | null = null;
  for (let i = 0; i < times.length; i++) {
    const v = values[i];
    if (!Number.isNaN(v) && pred(v)) {
      if (!cur) cur = { start: times[i], end: times[i], peak: v, peakAt: times[i] };
      cur.end = times[i];
      if (v > cur.peak) {
        cur.peak = v;
        cur.peakAt = times[i];
      }
    } else if (cur) {
      out.push(cur);
      cur = null;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Linear-interpolated quantile of a sorted array. */
export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export interface Blend {
  median: number[];
  p10: number[];
  p90: number[];
  n: number[]; // models contributing each hour
  above: (threshold: number) => number[]; // fraction of models at or above a threshold, per hour
}

/** Blend model values per hour: weighted median when weights given, plus 10th/90th percentiles across models. */
export function blend(rows: ArrayLike<number>[], weights?: number[]): Blend {
  const len = Math.max(0, ...rows.map((r) => r.length));
  const median: number[] = [];
  const p10: number[] = [];
  const p90: number[] = [];
  const n: number[] = [];
  for (let i = 0; i < len; i++) {
    const vals: { v: number; w: number }[] = [];
    rows.forEach((r, k) => {
      const v = r[i];
      if (v !== undefined && !Number.isNaN(v)) vals.push({ v, w: weights?.[k] ?? 1 });
    });
    n.push(vals.length);
    if (!vals.length) {
      median.push(NaN);
      p10.push(NaN);
      p90.push(NaN);
      continue;
    }
    vals.sort((a, b) => a.v - b.v);
    const total = vals.reduce((s, x) => s + x.w, 0);
    let acc = 0;
    let med = vals[vals.length - 1].v;
    for (const x of vals) {
      acc += x.w;
      if (acc >= total / 2) {
        med = x.v;
        break;
      }
    }
    if (!weights) med = quantile(vals.map((x) => x.v), 0.5);
    median.push(med);
    const sorted = vals.map((x) => x.v);
    p10.push(quantile(sorted, 0.1));
    p90.push(quantile(sorted, 0.9));
  }
  return {
    median,
    p10,
    p90,
    n,
    above: (thr) =>
      Array.from({ length: len }, (_, i) => {
        let c = 0;
        let t = 0;
        for (const r of rows) {
          const v = r[i];
          if (v === undefined || Number.isNaN(v)) continue;
          t++;
          if (v >= thr) c++;
        }
        return t ? c / t : NaN;
      }),
  };
}
