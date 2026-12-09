// Runs in a worker thread with its own SQLite connection to the shared test database.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { claim } from '../src/scheduler.ts';
import { SqliteRateStore } from '../src/auth.ts';

const { path, task, owner, n, start } = workerData as { path: string; task: 'claim' | 'hits'; owner: string; n: number; start: Int32Array };
const db = new DatabaseSync(path);
db.exec('PRAGMA busy_timeout = 5000');
// Start together so the attempts really overlap.
Atomics.wait(start, 0, 0);
let won = 0;
if (task === 'claim') {
  if (claim(db, 'models', owner, 1_000_000)) won = 1;
} else {
  const store = new SqliteRateStore(db, 't:');
  for (let i = 0; i < n; i++) await store.increment('ip');
}
db.close();
parentPort?.postMessage(won);
