// Friend links and the shared rate-limit store. Link tokens are stored only as SHA-256 hashes.
import { createHash, randomBytes } from 'node:crypto';
import type { Store, IncrementResponse, Options } from 'express-rate-limit';
import type { DB } from './db.ts';
import { nowS } from './time.ts';

export const FRIEND_TOKEN = /^[A-Za-z0-9_-]{32}$/;

const hashHex = (s: string) => createHash('sha256').update(s).digest('hex');

/** Island a friend token opens, or undefined if unknown or revoked. */
export function friendIsland(db: DB, token: string): string | undefined {
  const row = db.prepare('SELECT island_id FROM friend_links WHERE token_hash = ? AND revoked_at IS NULL').get(hashHex(token)) as
    | { island_id: string }
    | undefined;
  return row?.island_id;
}

/** Create a link for one island; returns the token (shown once, never stored). */
export function addFriendLink(db: DB, islandId: string): string | undefined {
  if (!db.prepare('SELECT 1 FROM islands WHERE id = ?').get(islandId)) return undefined;
  const token = randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO friend_links (token_hash, island_id, created_at) VALUES (?, ?, ?)').run(hashHex(token), islandId, nowS());
  return token;
}

/** `ref` is the first 10 hex characters of the hash: enough to name a link, useless to open it. */
export function listFriendLinks(db: DB) {
  const rows = db.prepare('SELECT token_hash, island_id, created_at, revoked_at FROM friend_links ORDER BY created_at').all() as {
    token_hash: string;
    island_id: string;
    created_at: number;
    revoked_at: number | null;
  }[];
  return rows.map((r) => ({
    ref: r.token_hash.slice(0, 10),
    island: r.island_id,
    created: new Date(r.created_at * 1000).toISOString(),
    revoked: r.revoked_at !== null,
  }));
}

export function revokeFriendLink(db: DB, ref: string): boolean {
  if (!/^[0-9a-f]{10}$/.test(ref)) return false;
  const r = db.prepare('UPDATE friend_links SET revoked_at = ? WHERE substr(token_hash, 1, 10) = ? AND revoked_at IS NULL').run(nowS(), ref);
  return Number(r.changes) > 0;
}

/** express-rate-limit store backed by SQLite, so the limit holds across instances. */
export class SqliteRateStore implements Store {
  db: DB;
  prefix: string;
  windowS = 60;
  localKeys = false;

  constructor(db: DB, prefix: string) {
    this.db = db;
    this.prefix = prefix;
  }

  init(options: Options) {
    this.windowS = Math.ceil(options.windowMs / 1000);
  }

  increment(key: string): Promise<IncrementResponse> {
    const t = nowS();
    // One statement: start a new window if the old one ended, else count the hit.
    const row = this.db
      .prepare(
        `INSERT INTO rate_limits (key, hits, reset_at) VALUES (?, 1, ?)
         ON CONFLICT(key) DO UPDATE SET
           hits = CASE WHEN reset_at <= ? THEN 1 ELSE hits + 1 END,
           reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END
         RETURNING hits, reset_at`,
      )
      .get(this.prefix + key, t + this.windowS, t, t) as { hits: number; reset_at: number };
    return Promise.resolve({ totalHits: row.hits, resetTime: new Date(row.reset_at * 1000) });
  }

  decrement(key: string): Promise<void> {
    this.db.prepare('UPDATE rate_limits SET hits = MAX(hits - 1, 0) WHERE key = ?').run(this.prefix + key);
    return Promise.resolve();
  }

  resetKey(key: string): Promise<void> {
    this.db.prepare('DELETE FROM rate_limits WHERE key = ?').run(this.prefix + key);
    return Promise.resolve();
  }
}
