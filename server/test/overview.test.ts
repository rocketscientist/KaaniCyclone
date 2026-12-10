import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDb } from '../src/db.ts';
import { loadIslands, loadResorts } from '../src/islands.ts';
import { computeOverview, storedOverview } from '../src/calc/overview.ts';

const t0 = Date.UTC(2026, 11, 10, 0) / 1000;

test('the overview rebuild lets the server answer between islands instead of freezing until it ends', async () => {
  const db = openMemoryDb();
  loadIslands(db);
  loadResorts(db);
  // Count the turns the event loop gets while the rebuild runs; a request would be answered in each.
  let turns = 0;
  let done = false;
  const spin = () => {
    if (done) return;
    turns++;
    setImmediate(spin);
  };
  setImmediate(spin);
  const n = await computeOverview(db, t0);
  done = true;
  assert.ok(n > 200, `built ${n} rows`);
  assert.ok(turns >= n / 2, `the event loop ran ${turns} times during a ${n}-row rebuild`);
});

test('a rebuild that started earlier never overwrites a newer stored overview', async () => {
  const db = openMemoryDb();
  loadIslands(db);
  loadResorts(db);
  await computeOverview(db, t0 + 600);
  await computeOverview(db, t0);
  for (const which of ['islands', 'resorts'] as const) assert.equal((JSON.parse(storedOverview(db, which) ?? '{}') as { generatedAt: number }).generatedAt, t0 + 600, which);
});
