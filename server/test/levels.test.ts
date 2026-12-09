import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hazardLevels } from '../src/calc/levels.ts';

const N = 8;
const flat = (v: number) => Float64Array.from({ length: N }, () => v);
const base = () => ({ wind: flat(0), gust: flat(0), rain: flat(0), swellFlood: new Array<number>(N).fill(0), inside34: new Array<boolean>(N).fill(false), inside50: new Array<boolean>(N).fill(false) });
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

test('gusts and rain thresholds', () => {
  assert.equal(last(hazardLevels({ ...base(), gust: flat(79) }).levels), 0);
  assert.equal(last(hazardLevels({ ...base(), gust: flat(101) }).levels), 3);
  assert.equal(last(hazardLevels({ ...base(), gust: flat(113) }).levels), 4);
  // 14 mm/h for 6 h = 84 mm in 6 h → white; 50 mm in one hour → white too
  assert.equal(last(hazardLevels({ ...base(), rain: flat(14) }).rain), 1);
  assert.equal(last(hazardLevels({ ...base(), rain: flat(30) }).rain), 4); // 180 mm in 6 h
  const burst = flat(0);
  burst[N - 1] = 90;
  assert.equal(last(hazardLevels({ ...base(), rain: burst }).rain), 3);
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
  assert.deepEqual(hazardLevels({ ...base(), wind: flat(NaN), gust: flat(NaN), rain: flat(NaN) }).levels, new Array<number>(N).fill(0));
});
