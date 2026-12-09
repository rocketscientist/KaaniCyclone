// Shared counters and job leases against a real SQLite file, from parallel connections.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openMemoryDb } from '../src/db.ts';

const WORKERS = 8;

function freshDb(): { path: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'mss-'));
  const path = join(dir, 'test.db');
  // Build the schema in the file, then hand it to the workers.
  const mem = openMemoryDb();
  const schema = (mem.prepare(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL`).all() as { sql: string }[]).map((r) => `${r.sql};`).join('\n');
  mem.close();
  const d = new DatabaseSync(path);
  d.exec('PRAGMA journal_mode = WAL;');
  d.exec(schema);
  d.close();
  return { path, done: () => rmSync(dir, { recursive: true, force: true }) };
}

async function runWorkers(data: (i: number) => object): Promise<number[]> {
  const start = new Int32Array(new SharedArrayBuffer(4));
  const workers = Array.from({ length: WORKERS }, (_, i) => new Worker(new URL('./concurrency-worker.ts', import.meta.url), { workerData: { ...data(i), start } }));
  const results = workers.map(
    (w) =>
      new Promise<number>((resolve, reject) => {
        w.once('message', resolve);
        w.once('error', reject);
      }),
  );
  // Give every worker time to reach the start line, then release them together.
  await new Promise((r) => setTimeout(r, 300));
  Atomics.store(start, 0, 1);
  Atomics.notify(start, 0);
  const out = await Promise.all(results);
  await Promise.all(workers.map((w) => w.terminate()));
  return out;
}

test('a due job is claimed by exactly one of many instances', async () => {
  const { path, done } = freshDb();
  try {
    const won = await runWorkers((i) => ({ path, task: 'claim', owner: `w${i}`, n: 0 }));
    assert.equal(won.reduce((a, b) => a + b, 0), 1);
    const d = new DatabaseSync(path);
    const row = d.prepare(`SELECT lease_owner FROM jobs WHERE name = 'models'`).get() as { lease_owner: string };
    d.close();
    assert.match(row.lease_owner, /^w\d$/);
  } finally {
    done();
  }
});

test('rate-limit hits from many instances are all counted', async () => {
  const { path, done } = freshDb();
  try {
    const perWorker = 50;
    await runWorkers(() => ({ path, task: 'hits', owner: '', n: perWorker }));
    const d = new DatabaseSync(path);
    const row = d.prepare(`SELECT hits FROM rate_limits WHERE key = 't:ip'`).get() as { hits: number };
    d.close();
    assert.equal(row.hits, WORKERS * perWorker);
  } finally {
    done();
  }
});
