// SQLite storage. Scientific tables are append-only: a forecast value is keyed by
// (run, location, valid time, variable), and a run by (source, model, run time), so a newer
// run never overwrites an older one and lead time is always recoverable.
// All times are UTC epoch seconds.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from './config.ts';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS islands (
  id TEXT PRIMARY KEY,            -- stable slug
  name TEXT NOT NULL,
  atoll TEXT NOT NULL,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  source TEXT NOT NULL,           -- where the coordinate came from (osm:<id>, geonames:<id>)
  location_id TEXT NOT NULL       -- forecast location this island reads from
);

-- A forecast location: either a shared grid cell or a pinned island's exact point.
CREATE TABLE IF NOT EXISTS locations (
  id TEXT PRIMARY KEY,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  kind TEXT NOT NULL              -- 'cell' | 'point'
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,           -- 'open-meteo' | 'open-meteo-marine', each with a '-backfill' twin for past runs
  model TEXT NOT NULL,
  run_time INTEGER NOT NULL,      -- model initialisation time
  fetched_at INTEGER NOT NULL,
  complete INTEGER NOT NULL DEFAULT 0,
  UNIQUE (source, model, run_time)
);

-- One row per forecast series: hourly values from start_time, packed as little-endian
-- float32 (NaN = missing). Value i is valid at start_time + i * step_s, so the lead time of
-- every value is (valid time - run_time) and is always recoverable.
CREATE TABLE IF NOT EXISTS forecast_series (
  run_id INTEGER NOT NULL REFERENCES runs(id),
  location_id TEXT NOT NULL,
  variable TEXT NOT NULL,
  start_time INTEGER NOT NULL,
  step_s INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (run_id, location_id, variable)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS fs_loc ON forecast_series (location_id, variable);

CREATE TABLE IF NOT EXISTS observations (
  source TEXT NOT NULL,           -- 'metar' | 'ioc' | 'mms' (rain_1h, rain_24h to 08:00 MVT)
  station TEXT NOT NULL,
  obs_time INTEGER NOT NULL,
  variable TEXT NOT NULL,
  value REAL NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (source, station, variable, obs_time)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS raw_reports (
  source TEXT NOT NULL,
  station TEXT NOT NULL,
  obs_time INTEGER NOT NULL,
  raw TEXT NOT NULL,
  PRIMARY KEY (source, station, obs_time)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS stations (
  source TEXT NOT NULL,
  station TEXT NOT NULL,
  name TEXT,
  lat REAL,
  lon REAL,
  PRIMARY KEY (source, station)
);

CREATE TABLE IF NOT EXISTS storms (
  id TEXT PRIMARY KEY,            -- e.g. 'IO062026' (basin + number + year)
  name TEXT,
  basin TEXT NOT NULL,            -- 'NIO' | 'SWIO' | ...
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);

-- One row per advisory issued by an agency.
CREATE TABLE IF NOT EXISTS advisories (
  id INTEGER PRIMARY KEY,
  agency TEXT NOT NULL,           -- 'JTWC' | 'IMD' | 'MFR'
  storm_id TEXT NOT NULL REFERENCES storms(id),
  number TEXT NOT NULL,
  base_time INTEGER NOT NULL,     -- synoptic time of the analysis position
  issued_at INTEGER,
  fetched_at INTEGER NOT NULL,
  wind_avg_min INTEGER NOT NULL,  -- averaging period of the agency's sustained wind (1, 3 or 10)
  raw TEXT NOT NULL,
  UNIQUE (agency, storm_id, number, base_time)
);

-- Analysis (tau 0) and forecast points of each advisory.
CREATE TABLE IF NOT EXISTS advisory_points (
  advisory_id INTEGER NOT NULL REFERENCES advisories(id),
  tau INTEGER NOT NULL,           -- hours after base_time
  valid_time INTEGER NOT NULL,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  vmax_kt REAL,
  gust_kt REAL,
  mslp_hpa REAL,
  radii TEXT,                     -- JSON {"34":{"NE":nm,...},"50":{...},"64":{...}}
  PRIMARY KEY (advisory_id, tau)
) WITHOUT ROWID;

-- IMD's national bulletins (PDF), as read. A bulletin stored here is not downloaded again.
CREATE TABLE IF NOT EXISTS imd_bulletins (
  url TEXT PRIMARY KEY,
  advisory_id INTEGER REFERENCES advisories(id), -- NULL when it had no forecast table
  storm_id TEXT REFERENCES storms(id),
  number TEXT,
  issued_at INTEGER,
  parsed TEXT NOT NULL,           -- JSON: forecast points with IMD's km/h ranges and stated stages, motion, surge
  text TEXT NOT NULL,             -- the text read from the PDF
  fetched_at INTEGER NOT NULL
);

-- IMD's bulletin headline stage of a storm: a row each time it changes, so a rise and fall both show.
CREATE TABLE IF NOT EXISTS imd_stages (
  id INTEGER PRIMARY KEY,
  storm_id TEXT NOT NULL REFERENCES storms(id),
  seen_at INTEGER NOT NULL,       -- when we first saw this stage in the headline (it carries no time)
  category TEXT NOT NULL          -- IMD code
);
CREATE INDEX IF NOT EXISTS imd_stages_storm ON imd_stages (storm_id, seen_at);

-- JTWC's prognostic reasoning for one of its warnings: forecaster confidence and the model peak envelope.
CREATE TABLE IF NOT EXISTS advisory_reasoning (
  advisory_id INTEGER PRIMARY KEY REFERENCES advisories(id),
  confidence TEXT,                -- JSON {"track":[{"fromH":0,"toH":72,"level":"MEDIUM"}],"intensity":[...]}, NULL if not given
  model_peaks TEXT,               -- JSON [{"model":"GFS","kt":65,"ktHigh":null,"atLeast":false}], NULL if not given
  fetched_at INTEGER NOT NULL,
  raw TEXT NOT NULL
);

-- Model forecast tracks from ATCF; also, at tau 0, the observed tracks 'BEST' (JTWC) and 'IMD_OBS' (IMD)
-- and CIMSS satellite estimates 'ADT'.
CREATE TABLE IF NOT EXISTS model_tracks (
  storm_id TEXT NOT NULL,
  model TEXT NOT NULL,
  run_time INTEGER NOT NULL,
  tau INTEGER NOT NULL,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  vmax_kt REAL,
  mslp_hpa REAL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (storm_id, model, run_time, tau)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS official_alerts (
  id INTEGER PRIMARY KEY,
  agency TEXT NOT NULL,           -- 'MMS'
  area TEXT NOT NULL,             -- atoll or region as published
  level TEXT NOT NULL,            -- 'white' | 'yellow' | 'orange' | 'red'
  issued_at INTEGER,
  fetched_at INTEGER NOT NULL,
  headline TEXT,
  raw TEXT NOT NULL,
  UNIQUE (agency, area, issued_at, level)
);

CREATE TABLE IF NOT EXISTS satellite_frames (
  layer TEXT NOT NULL,
  frame_time INTEGER NOT NULL,
  path TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (layer, frame_time)
);

CREATE TABLE IF NOT EXISTS ingest_log (
  id INTEGER PRIMARY KEY,
  job TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  ok INTEGER,
  items INTEGER,
  message TEXT
);
CREATE INDEX IF NOT EXISTS ingest_log_job ON ingest_log (job, started_at);

CREATE TABLE IF NOT EXISTS source_status (
  source TEXT PRIMARY KEY,
  last_attempt_at INTEGER,
  last_ok_at INTEGER,
  last_data_time INTEGER,         -- newest valid/observation/issue time the source has given us
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- Places I watch.
CREATE TABLE IF NOT EXISTS places (
  island_id TEXT PRIMARY KEY REFERENCES islands(id),
  label TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0
);

-- Private friend links. Only a SHA-256 of the token is stored, so a copy of the database
-- does not hand out working links. Each link opens exactly one island.
CREATE TABLE IF NOT EXISTS friend_links (
  token_hash TEXT PRIMARY KEY,
  island_id TEXT NOT NULL REFERENCES islands(id),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

-- Unused since the site dropped its sign-in; kept so existing databases need no migration.
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Ingestion schedule shared by every instance: a job runs where it is claimed, once.
CREATE TABLE IF NOT EXISTS jobs (
  name TEXT PRIMARY KEY,
  next_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER
);

-- Rate-limit windows shared by every instance.
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  hits INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
`;

export type DB = DatabaseSync;

let db: DatabaseSync | undefined;

export function openDb(path = join(config.dataDir, 'weather.db')): DatabaseSync {
  if (db) return db;
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  db.exec(SCHEMA);
  return db;
}

export function closeDb() {
  db?.close();
  db = undefined;
}

export function openMemoryDb(): DatabaseSync {
  const d = new DatabaseSync(':memory:');
  d.exec(SCHEMA);
  return d;
}

/** Run fn inside a transaction; rolls back on throw. */
export function tx<T>(d: DatabaseSync, fn: () => T): T {
  d.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    d.exec('COMMIT');
    return out;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

export function kvGet(d: DatabaseSync, k: string): string | undefined {
  return (d.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined)?.v;
}

export function kvSet(d: DatabaseSync, k: string, v: string) {
  d.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
}

/** Bumped after any ingestion stores new data; every instance watches it to refresh open pages. */
export function bumpDataVersion(d: DatabaseSync) {
  d.prepare(`INSERT INTO kv (k, v) VALUES ('data_version', '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1`).run();
}

export function dataVersion(d: DatabaseSync): number {
  return Number(kvGet(d, 'data_version') ?? 0);
}

export function markSource(d: DatabaseSync, source: string, ok: boolean, info: { dataTime?: number; error?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  d.prepare(
    `INSERT INTO source_status (source, last_attempt_at, last_ok_at, last_data_time, last_error)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(source) DO UPDATE SET
       last_attempt_at = excluded.last_attempt_at,
       last_ok_at = COALESCE(excluded.last_ok_at, source_status.last_ok_at),
       last_data_time = MAX(COALESCE(excluded.last_data_time, 0), COALESCE(source_status.last_data_time, 0)),
       last_error = excluded.last_error`,
  ).run(source, now, ok ? now : null, info.dataTime ?? null, ok ? null : (info.error ?? 'failed').slice(0, 500));
}
