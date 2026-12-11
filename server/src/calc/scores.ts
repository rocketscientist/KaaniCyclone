// Model verification against measurements, and the trust tiers derived from it.
// Wind: model 10-m mean wind vs METAR wind (a 10-minute mean, WMO standard), 1–3 days ahead.
// Events: wind ≥ 50 km/h; a forecast event "came true" if observed within ±3 h.
// Rain: model rain vs MMS gauges, 6–72 h ahead, on 6-h and 24-h totals (a point rain score hour by
// hour punishes a small timing error twice). Events: MMS rain level 1 or more (50 mm in 1 h or 80 mm
// in 6 h), with the same ±3 h. Rain gets its own tier because a model can be good at one and not the other.
// Until there are enough events, every model stays "unproven" and in the blend: the starting
// point is the multi-model consensus, which long-term records support over any single model.
import type { DB } from '../db.ts';
import { kvGet, kvSet } from '../db.ts';
import { MODELS } from '../config.ts';
import { loadSeries, type Series } from '../series.ts';
import { rollingSum } from './series.ts';
import { RAIN_LINES } from './levels.ts';
import { nowS } from '../time.ts';

export type TierName = 'trusted' | 'unproven' | 'demoted';
export interface Tier {
  tier: TierName;
  reason: string;
}

export interface ModelScore {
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
  rain: RainScore;
}

export interface RainScore {
  /** 6-h and 24-h totals compared, and the model's mean error and bias on them (mm). */
  pairs6h: number;
  mae6hMm: number | null;
  bias6hMm: number | null;
  pairs24h: number;
  mae24hMm: number | null;
  bias24hMm: number | null;
  hits: number;
  misses: number;
  falseAlarms: number;
  hitRate: number | null;
  hitRateCi: [number, number] | null;
  falseAlarmRatio: number | null;
  tier: Tier;
}

const EVENT = 50;
const TOL = 3;
const MIN_EVENTS = 8;

/** Wilson score interval for a proportion (95%). */
export function wilson(k: number, n: number, z = 1.96): [number, number] | null {
  if (n === 0) return null;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [(c - m) / d, (c + m) / d];
}

/** Count hits, misses and false alarms with ±tol hours tolerance. Pure. */
export function eventCounts(fc: boolean[], ob: boolean[], tol = TOL): { hits: number; misses: number; falseAlarms: number } {
  let hits = 0;
  let misses = 0;
  let falseAlarms = 0;
  const win = (a: boolean[], i: number) => a.slice(Math.max(0, i - tol), i + tol + 1).some(Boolean);
  for (let i = 0; i < fc.length; i++) {
    // Count each forecast event once, at its onset.
    if (fc[i] && !(i > 0 && fc[i - 1])) {
      if (win(ob, i)) hits++;
      else falseAlarms++;
    }
    if (ob[i] && !(i > 0 && ob[i - 1]) && !win(fc, i)) misses++;
  }
  return { hits, misses, falseAlarms };
}

/**
 * Events judged once per model, not once per run: each hour takes the newest run that forecast it
 * `minLead`–`maxLead` h ahead, and that stitched forecast is compared with what was measured. Scoring
 * every run separately counted one measured event once for each run that covered it (one 50 km/h
 * report at Malé became 9 "events" and demoted 5 models on 11 Dec 2026).
 */
export function eventsOnce(
  runs: Series[],
  minLead: number,
  maxLead: number,
  now: number,
  fcEvent: (r: Series, i: number) => boolean | null,
  obEvent: (t: number) => boolean | null,
): { hits: number; misses: number; falseAlarms: number } {
  const fc = new Map<number, boolean>();
  for (const r of [...runs].sort((a, b) => b.runTime - a.runTime))
    for (let i = 0; i < r.values.length; i++) {
      const t = r.start + i * r.step;
      const lead = (t - r.runTime) / 3600;
      if (lead < minLead || lead > maxLead || t > now || fc.has(t)) continue;
      const e = fcEvent(r, i);
      if (e !== null) fc.set(t, e);
    }
  if (!fc.size) return { hits: 0, misses: 0, falseAlarms: 0 };
  const ts = [...fc.keys()];
  const fcB: boolean[] = [];
  const obB: boolean[] = [];
  // A continuous hourly axis, so a gap never joins two events into one; an hour missing either side counts as no event.
  for (let t = Math.min(...ts); t <= Math.max(...ts); t += 3600) {
    const o = obEvent(t);
    const f = fc.get(t);
    const both = o !== null && f !== undefined;
    fcB.push(both && f);
    obB.push(both && o);
  }
  return eventCounts(fcB, obB);
}

export function tierFor(s: { hits: number; misses: number; falseAlarms: number; pairs: number }, kind: 'wind' | 'rain' = 'wind'): Tier {
  const events = s.hits + s.misses;
  const alarms = s.hits + s.falseAlarms;
  const what = kind === 'wind' ? 'wind' : 'heavy-rain';
  if (alarms >= MIN_EVENTS && s.falseAlarms / alarms >= 0.6)
    return { tier: 'demoted', reason: `${s.falseAlarms} of its ${alarms} ${what} alarms did not come true` };
  if (events >= MIN_EVENTS && s.misses / events >= 0.6) return { tier: 'demoted', reason: `missed ${s.misses} of ${events} observed ${what} events` };
  if (events >= MIN_EVENTS && alarms >= MIN_EVENTS) return { tier: 'trusted', reason: `${s.hits} of ${events} events forecast` };
  if (events > 0) return { tier: 'unproven', reason: `only ${events} events so far` };
  return {
    tier: 'unproven',
    reason: kind === 'wind' ? `no wind ≥ ${EVENT} km/h observed yet (${s.pairs} hours compared)` : `no heavy rain measured yet (${s.pairs} six-hour totals compared)`,
  };
}

const RAIN_1H = Math.min(...RAIN_LINES.filter((l) => l.hours === 1).map((l) => l.mm));
const RAIN_6H = Math.min(...RAIN_LINES.filter((l) => l.hours === 6).map((l) => l.mm));
const round1 = (v: number) => Math.round(v * 10) / 10;
type RainAcc = { n6: number; abs6: number; sum6: number; n24: number; abs24: number; sum24: number; hits: number; misses: number; falseAlarms: number };

/** Rain scores for every model at MMS gauges, keyed by model. */
function scoreRain(db: DB, now: number): Map<string, RainScore> {
  const gauges = db.prepare(`SELECT station FROM stations WHERE source = 'mms'`).all() as { station: string }[];
  const acc = new Map<string, RainAcc>(MODELS.map((m) => [m.id, { n6: 0, abs6: 0, sum6: 0, n24: 0, abs24: 0, sum24: 0, hits: 0, misses: 0, falseAlarms: 0 }]));
  const obsStmt = db.prepare(`SELECT obs_time t, value v FROM observations WHERE source = 'mms' AND station = ? AND variable = 'rain_1h'`);
  for (const { station } of gauges) {
    const obs = new Map((obsStmt.all(station) as { t: number; v: number }[]).map((o) => [o.t, o.v]));
    if (!obs.size) continue;
    // Measured total over the n hours ending at t; null unless every hour was measured.
    const total = (t: number, n: number) => {
      let s = 0;
      for (let k = 0; k < n; k++) {
        const v = obs.get(t - k * 3600);
        if (v === undefined) return null;
        s += v;
      }
      return s;
    };
    const series = loadSeries(db, `station:mms:${station}`, 'rain');
    const fc6 = new Map(series.map((r) => [r.runId, rollingSum(r.values, 6)]));
    for (const r of series) {
      const a = acc.get(r.model);
      if (!a) continue;
      const f6 = fc6.get(r.runId)!;
      const f24 = rollingSum(r.values, 24);
      for (let i = 0; i < r.values.length; i++) {
        const t = r.start + i * r.step;
        const lead = (t - r.runTime) / 3600;
        if (lead < 6 || lead > 72 || t > now || !obs.has(t) || Number.isNaN(r.values[i])) continue;
        const o6 = total(t, 6);
        const o24 = total(t, 24);
        if (o6 !== null && !Number.isNaN(f6[i])) {
          a.n6++;
          a.abs6 += Math.abs(f6[i] - o6);
          a.sum6 += f6[i] - o6;
        }
        if (o24 !== null && !Number.isNaN(f24[i])) {
          a.n24++;
          a.abs24 += Math.abs(f24[i] - o24);
          a.sum24 += f24[i] - o24;
        }
      }
    }
    for (const [model, a] of acc) {
      const c = eventsOnce(
        series.filter((r) => r.model === model),
        6,
        72,
        now,
        (r, i) => (Number.isNaN(r.values[i]) ? null : r.values[i] >= RAIN_1H || fc6.get(r.runId)![i] >= RAIN_6H),
        (t) => {
          const o1 = obs.get(t);
          return o1 === undefined ? null : o1 >= RAIN_1H || (total(t, 6) ?? 0) >= RAIN_6H;
        },
      );
      a.hits += c.hits;
      a.misses += c.misses;
      a.falseAlarms += c.falseAlarms;
    }
  }
  return new Map(
    [...acc].map(([model, a]) => {
      const events = a.hits + a.misses;
      const alarms = a.hits + a.falseAlarms;
      const score: RainScore = {
        pairs6h: a.n6,
        mae6hMm: a.n6 ? round1(a.abs6 / a.n6) : null,
        bias6hMm: a.n6 ? round1(a.sum6 / a.n6) : null,
        pairs24h: a.n24,
        mae24hMm: a.n24 ? round1(a.abs24 / a.n24) : null,
        bias24hMm: a.n24 ? round1(a.sum24 / a.n24) : null,
        hits: a.hits,
        misses: a.misses,
        falseAlarms: a.falseAlarms,
        hitRate: events ? a.hits / events : null,
        hitRateCi: wilson(a.hits, events),
        falseAlarmRatio: alarms ? a.falseAlarms / alarms : null,
        tier: tierFor({ hits: a.hits, misses: a.misses, falseAlarms: a.falseAlarms, pairs: a.n6 }, 'rain'),
      };
      return [model, score];
    }),
  );
}

/** Score every model and store the result for all instances to read. Returns the number scored. */
export function computeScores(db: DB, now = nowS()): number {
  const scores = scoreModels(db, now);
  kvSet(db, 'model_scores', JSON.stringify({ at: now, scores }));
  return scores.length;
}

/** Latest stored scores; empty until the first scoring job has run. */
export function modelScores(db: DB): ModelScore[] {
  const v = kvGet(db, 'model_scores');
  return v ? (JSON.parse(v) as { scores: ModelScore[] }).scores : [];
}

export function scoreModels(db: DB, now = nowS()): ModelScore[] {
  const stations = db.prepare(`SELECT station FROM stations WHERE source = 'metar'`).all() as { station: string }[];
  const scores: ModelScore[] = [];
  const rain = scoreRain(db, now);
  for (const m of MODELS) {
    let pairs = 0;
    let absSum = 0;
    let sum = 0;
    let hits = 0;
    let misses = 0;
    let falseAlarms = 0;
    for (const { station } of stations) {
      const obs = db.prepare(`SELECT obs_time t, value v FROM observations WHERE source = 'metar' AND station = ? AND variable = 'wind'`).all(station) as { t: number; v: number }[];
      if (!obs.length) continue;
      // Hourly observed wind (the report nearest each hour, within 30 min).
      const obsHour = new Map<number, number>();
      for (const o of obs) {
        const h = Math.round(o.t / 3600) * 3600;
        if (Math.abs(o.t - h) <= 1800 && !obsHour.has(h)) obsHour.set(h, o.v);
      }
      const runs = loadSeries(db, `station:metar:${station}`, 'wind').filter((s) => s.model === m.id);
      for (const r of runs)
        for (let i = 0; i < r.values.length; i++) {
          const t = r.start + i * r.step;
          const lead = (t - r.runTime) / 3600;
          if (lead < 24 || lead > 72 || t > now) continue;
          const o = obsHour.get(t);
          const f = r.values[i];
          if (o === undefined || Number.isNaN(f)) continue;
          pairs++;
          absSum += Math.abs(f - o);
          sum += f - o;
        }
      const c = eventsOnce(
        runs,
        24,
        72,
        now,
        (r, i) => (Number.isNaN(r.values[i]) ? null : r.values[i] >= EVENT),
        (t) => {
          const o = obsHour.get(t);
          return o === undefined ? null : o >= EVENT;
        },
      );
      hits += c.hits;
      misses += c.misses;
      falseAlarms += c.falseAlarms;
    }
    const events = hits + misses;
    const alarms = hits + falseAlarms;
    const base = { hits, misses, falseAlarms, pairs };
    scores.push({
      model: m.id,
      label: m.label,
      pairs,
      maeKmh: pairs ? Math.round((absSum / pairs) * 10) / 10 : null,
      biasKmh: pairs ? Math.round((sum / pairs) * 10) / 10 : null,
      hits,
      misses,
      falseAlarms,
      hitRate: events ? hits / events : null,
      hitRateCi: wilson(hits, events),
      falseAlarmRatio: alarms ? falseAlarms / alarms : null,
      tier: tierFor(base),
      rain: rain.get(m.id)!,
    });
  }
  return scores;
}

export function trustTiers(db: DB): Map<string, Tier> {
  return new Map(modelScores(db).map((s) => [s.model, s.tier]));
}

/** Rain tiers; absent for scores stored before rain was scored. */
export function rainTiers(db: DB): Map<string, Tier> {
  return new Map(modelScores(db).flatMap((s) => (s.rain ? [[s.model, s.rain.tier] as const] : [])));
}
