import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hazardLevels, levelReason, rainLevels, rainAtHighTide, rainOutlook, pastRain } from '../src/calc/levels.ts';

const N = 8;
const flat = (v: number) => Float64Array.from({ length: N }, () => v);
const base = () => ({ wind: flat(0), gust: flat(0), rainLevel: new Array<number>(N).fill(0), swellFlood: new Array<number>(N).fill(0), inside34: new Array<boolean>(N).fill(false), inside50: new Array<boolean>(N).fill(false) });
const last = (a: number[]) => a[a.length - 1];

test('wind over 3 hours: MMS white, yellow, orange, red, with the 50–54 km/h gap as yellow', () => {
  // A steady wind, so the 3-h and 1-h means are equal; the 3-h rule decides at these values.
  for (const [v, lv] of [[30, 0], [31, 1], [39, 1], [40, 2], [52, 2], [55, 3], [64, 3], [65, 4]] as const) {
    assert.equal(last(hazardLevels({ ...base(), wind: flat(v) }).levels), lv, `wind ${v} km/h`);
  }
});

test('a one-hour burst sets the level by the 1-hour rule even when the 3-hour mean is lower', () => {
  const wind = flat(20);
  wind[N - 1] = 58; // 3-h mean (20+20+58)/3 = 32.7 → white; 1-h 58 → orange
  const r = hazardLevels({ ...base(), wind });
  assert.equal(last(r.wind), 3);
  assert.equal(r.wind3h[N - 1].toFixed(1), '32.7');
});

test('gust thresholds; the rain level is taken as given', () => {
  assert.equal(last(hazardLevels({ ...base(), gust: flat(79) }).levels), 0);
  assert.equal(last(hazardLevels({ ...base(), gust: flat(101) }).levels), 3);
  assert.equal(last(hazardLevels({ ...base(), gust: flat(113) }).levels), 4);
  assert.equal(last(hazardLevels({ ...base(), rainLevel: new Array<number>(N).fill(2) }).levels), 2);
});

test('sea sets level 1 only; inside the gale radius is at least 3, inside 50 kt is 4', () => {
  const sw = base();
  sw.swellFlood[N - 1] = 1;
  assert.equal(last(hazardLevels(sw).levels), 1);
  const g = base();
  g.inside34[N - 1] = true;
  assert.equal(last(hazardLevels(g).levels), 3);
  const s = base();
  s.inside50[N - 1] = true;
  assert.equal(last(hazardLevels(s).levels), 4);
});

test('missing values never raise a level', () => {
  assert.deepEqual(hazardLevels({ ...base(), wind: flat(NaN), gust: flat(NaN) }).levels, new Array<number>(N).fill(0));
});

// ---- rain: each model's wettest nearby 1 h and 6 h, and the share of models crossing each MMS line
const L = 24;
const dry = () => Float64Array.from({ length: L }, () => 0);
const one = (row: Float64Array) => [row]; // a model with only the island's own cell
const chanceOf = (r: ReturnType<typeof rainLevels>, hours: number, mm: number) => r.chance.find((c) => c.hours === hours && c.mm === mm)!.p;

test('a burst counts for every hour within 3 h of it, not beyond', () => {
  const b = dry();
  b[10] = 60;
  const r = rainLevels([one(b)]);
  assert.equal(r.wet1h[7], 60);
  assert.equal(r.wet1h[13], 60);
  assert.equal(r.wet1h[6], 0);
  assert.equal(r.wet1h[14], 0);
  assert.equal(r.level[13], 1); // 50 mm in 1 h
  assert.equal(r.level[14], 0);
});

test('a burst in a neighbouring cell counts for the island', () => {
  const r = rainLevels([[dry(), (() => { const b = dry(); b[12] = 72; return b; })()]]);
  assert.equal(r.wet1h[12], 72);
  assert.equal(r.level[12], 2);
});

test('the level is the highest one at least 2 models reach, with the share per line', () => {
  const burst = () => { const b = dry(); b[12] = 55; return b; };
  // 7 models, 1 with a 55 mm hour: one model alone sets no level, but the chance is shown.
  const one7 = rainLevels([one(burst()), ...Array.from({ length: 6 }, () => one(dry()))]);
  assert.equal(one7.level[12], 0);
  assert.equal(chanceOf(one7, 1, 50)[12].toFixed(3), (1 / 7).toFixed(3));
  assert.equal(one7.of[12], 7);
  // A second model tips it, however many models there are.
  const two = rainLevels([one(burst()), one(burst()), ...Array.from({ length: 5 }, () => one(dry()))]);
  assert.equal(two.level[12], 1);
  assert.equal(two.reach[12], 2);
  assert.equal(two.wet1h[12], 55, 'the 1-h line shows the value 2 models reach');
  // With one model the only one with data, it alone decides.
  assert.equal(rainLevels([one(burst())]).level[12], 1);
});

test('each model counts at the worse of its 1-h and 6-h levels, so models can reach a level by different rules', () => {
  const burst = dry();
  burst[12] = 52; // level 1 by 1 h
  const steady = dry();
  for (let k = 8; k <= 13; k++) steady[k] = 14; // 84 mm in 6 h: level 1 by 6 h
  const r = rainLevels([one(burst), one(steady), one(dry()), one(dry()), one(dry()), one(dry())]);
  assert.equal(r.level[12], 1); // 2 of 6 reach level 1
  assert.equal(chanceOf(r, 1, 50)[12].toFixed(3), (1 / 6).toFixed(3));
  assert.equal(chanceOf(r, 6, 80)[12].toFixed(3), (1 / 6).toFixed(3));
});

test('MMS amounts: 70 and 90 mm in 1 h, 100, 120 and 180 mm in 6 h', () => {
  for (const [mm, lv] of [[49, 0], [50, 1], [70, 2], [90, 3]] as const) {
    const b = dry();
    b[12] = mm;
    assert.equal(rainLevels([one(b)]).level[12], lv, `${mm} mm in 1 h`);
  }
  for (const [perH, lv] of [[13, 0], [14, 1], [17, 2], [20, 3], [30, 4]] as const) {
    const b = dry();
    for (let k = 7; k <= 12; k++) b[k] = perH;
    assert.equal(rainLevels([one(b)]).level[12], lv, `${perH * 6} mm in 6 h`);
  }
});

test('models without data at an hour are left out of the count; no data, no level', () => {
  const gap = Float64Array.from({ length: L }, () => NaN);
  const b = dry();
  b[12] = 60;
  const r = rainLevels([one(b), one(gap)]);
  assert.equal(r.of[12], 1);
  assert.equal(r.level[12], 1);
  const none = rainLevels([one(gap)]);
  assert.equal(none.level[12], 0);
  assert.ok(Number.isNaN(none.wet1h[12]));
});

test('one model alone gives the high-side level used for the earliest plausible start', () => {
  const b = dry();
  b[12] = 60;
  const models = [one(b), ...Array.from({ length: 6 }, () => one(dry()))];
  assert.equal(rainLevels(models).level[12], 0);
  assert.equal(rainLevels(models, 1).level[12], 1);
});

test('levelReason cites how many models reach the rain level', () => {
  const b = () => { const x = dry(); x[12] = 75; return x; };
  const rain = rainLevels([one(b()), one(b()), one(dry()), one(dry()), one(dry())]);
  const n = L;
  const zeros = Float64Array.from({ length: n }, () => 0);
  const hz = hazardLevels({ wind: zeros, gust: zeros, rainLevel: rain.level, swellFlood: new Array<number>(n).fill(0), inside34: new Array<boolean>(n).fill(false), inside50: new Array<boolean>(n).fill(false) });
  const why = levelReason(hz, { wind: zeros, gust: zeros }, rain, 12, 0);
  assert.equal(why.level, 2);
  assert.deepEqual(why.by, ['rain']);
  assert.deepEqual(why.rainModels, { n: 2, of: 5 });
  assert.equal(why.rain1h, 75);
});

test('rain at high tide: 10 mm in 1 h or 30 mm in 3 h, only near a high tide', () => {
  const rain = dry();
  rain[5] = 12; // burst, at high tide
  rain[11] = 12; // burst, not at high tide
  [rain[17], rain[18], rain[19]] = [12, 9, 9]; // the burst is before high tide, but 30 mm in 3 h ends at it
  const near = new Array<boolean>(L).fill(false);
  for (const k of [4, 5, 6, 19, 20]) near[k] = true;
  const f = rainAtHighTide(rain, near);
  assert.deepEqual([f[4], f[5], f[11], f[17], f[19], f[20]], [0, 1, 0, 0, 1, 0]);
});

test('outlook: burst when the 1-h rule sets the rain level, steady when only the 6-h rule does', () => {
  const burst = dry();
  burst[12] = 60;
  const r1 = rainLevels([one(burst)]);
  assert.deepEqual(rainOutlook(r1, new Array<number>(L).fill(0), dry(), 0), { kind: 'burst', highTide: false });
  const steady = dry();
  for (let k = 7; k <= 12; k++) steady[k] = 15;
  const r2 = rainLevels([one(steady)]);
  assert.deepEqual(rainOutlook(r2, new Array<number>(L).fill(0), dry(), 0), { kind: 'steady', highTide: false });
  // Hours before `from` are the past and do not count.
  assert.equal(rainOutlook(r2, new Array<number>(L).fill(0), dry(), 20), null);
});

test('outlook: rain at high tide alone makes rain a factor even below the MMS lines', () => {
  const median = dry();
  median[5] = 12;
  const flag = new Array<number>(L).fill(0);
  flag[5] = 1;
  const r = rainLevels([one(median)]);
  assert.deepEqual(rainOutlook(r, flag, median, 0), { kind: 'burst', highTide: true });
  assert.equal(rainOutlook(r, new Array<number>(L).fill(0), median, 0), null);
});

test('past rain uses the measured hour where there is one, the blend otherwise', () => {
  const H = 3600;
  const now = 100 * H;
  const blendAt = (t: number) => (t > now - 24 * H ? 1 : 2); // 1 mm/h in the last day, 2 before
  const measured = new Map<number, number>([[now, 10], [now - H, 0]]);
  const p = pastRain(now, measured, blendAt);
  // last 24 h: 22 blended hours at 1 mm + measured 10 + 0
  assert.equal(p.mm24, 32);
  assert.equal(p.mm72, 32 + 48 * 2);
  assert.equal(p.measuredHours, 2);
  assert.equal(p.since, now - 72 * H);
});
