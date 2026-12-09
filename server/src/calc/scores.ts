// Model verification against airport observations, and the trust tiers derived from it.
// Wind: model 10-m mean wind vs METAR wind (a 10-minute mean, WMO standard), 1–3 days ahead.
// Events: wind ≥ 50 km/h; a forecast event "came true" if observed within ±3 h.
// Until there are enough events, every model stays "unproven" and in the blend: the starting
// point is the multi-model consensus, which long-term records support over any single model.
import type { DB } from '../db.ts';
import { kvGet, kvSet } from '../db.ts';
import { MODELS } from '../config.ts';
import { loadSeries } from '../series.ts';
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

export function tierFor(s: { hits: number; misses: number; falseAlarms: number; pairs: number }): Tier {
  const events = s.hits + s.misses;
  const alarms = s.hits + s.falseAlarms;
  if (alarms >= MIN_EVENTS && s.falseAlarms / alarms >= 0.6)
    return { tier: 'demoted', reason: `${s.falseAlarms} of its ${alarms} wind alarms did not come true` };
  if (events >= MIN_EVENTS && s.misses / events >= 0.6) return { tier: 'demoted', reason: `missed ${s.misses} of ${events} observed wind events` };
  if (events >= MIN_EVENTS && alarms >= MIN_EVENTS) return { tier: 'trusted', reason: `${s.hits} of ${events} events forecast` };
  return { tier: 'unproven', reason: events === 0 ? `no wind ≥ ${EVENT} km/h observed yet (${s.pairs} hours compared)` : `only ${events} events so far` };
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
      for (const r of runs) {
        const fcB: boolean[] = [];
        const obB: boolean[] = [];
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
          fcB.push(f >= EVENT);
          obB.push(o >= EVENT);
        }
        const c = eventCounts(fcB, obB);
        hits += c.hits;
        misses += c.misses;
        falseAlarms += c.falseAlarms;
      }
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
    });
  }
  return scores;
}

export function trustTiers(db: DB): Map<string, Tier> {
  return new Map(modelScores(db).map((s) => [s.model, s.tier]));
}
