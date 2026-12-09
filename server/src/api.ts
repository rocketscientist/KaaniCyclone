// Web server. Owner screens need a session; a friend link opens only its own island.
// Everything is read-only except sign-in and sign-out.
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { z, ZodError } from 'zod';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { DB } from './db.ts';
import { dataVersion } from './db.ts';
import { config } from './config.ts';
import { nowS } from './time.ts';
import { islandView } from './calc/island.ts';
import { storedOverview } from './calc/overview.ts';
import { modelScores } from './calc/scores.ts';
import { categorize, scale, ktToKmh, type Agency } from './calc/severity.ts';
import { distanceKm } from './geo.ts';
import { activeAlerts } from './sources/mms.ts';
import { createSession, endSession, friendIsland, passphraseOk, sessionValid, SqliteRateStore, FRIEND_TOKEN, SESSION_DAYS } from './auth.ts';

const WEB = fileURLToPath(new URL('../../web/', import.meta.url));
const COOKIE = config.secureCookies ? '__Host-sid' : 'sid';
const MAX_STREAMS = 100;

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const IslandParams = z.object({ id: z.string().regex(/^[a-z0-9-]{1,64}$/) }).strict();
const FriendParams = z.object({ token: z.string().regex(FRIEND_TOKEN) }).strict();
const LoginBody = z.object({ passphrase: z.string().min(1).max(200) }).strict();
const NoQuery = z.object({}).strict();
const IslandQuery = z.object({ span: z.enum(['storm', 'today']).optional() }).strict();
// Ensemble members (GEFS, ECMWF, MOGREPS, Canadian): their spread gives the cone.
const ENSEMBLE_MEMBER = /^(AP|EE|EN|UE|CP)\d\d$/;
const CONE_MIN_MEMBERS = 5;

function cookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** Newest successful fetch per source group, for "Updated … ago" and the stale banner. */
function sourceAges(db: DB) {
  const rows = db.prepare('SELECT source, last_ok_at FROM source_status').all() as { source: string; last_ok_at: number | null }[];
  const newest = (pred: (s: string) => boolean) => rows.filter((r) => pred(r.source)).reduce<number | null>((m, r) => (r.last_ok_at && (!m || r.last_ok_at > m) ? r.last_ok_at : m), null);
  return {
    mms: newest((s) => s === 'mms'),
    storms: newest((s) => s === 'jtwc' || s === 'imd'),
    models: newest((s) => s.startsWith('model:')),
    waves: newest((s) => s.startsWith('wave:')),
    measured: newest((s) => s === 'metar'),
    seaLevel: newest((s) => s.startsWith('ioc:')),
  };
}

/** Tracks for the map: latest advisory with categories, three earlier ones, best track, model tracks. */
function stormsForMap(db: DB, now = nowS()) {
  const storms = db.prepare('SELECT id, name, basin FROM storms WHERE last_seen > ? ORDER BY id').all(now - 18 * 3600) as { id: string; name: string | null; basin: string }[];
  return storms.map((s) => {
    const advs = db.prepare('SELECT id, agency, number, base_time FROM advisories WHERE storm_id = ? ORDER BY base_time DESC LIMIT 8').all(s.id) as {
      id: number;
      agency: Agency;
      number: string;
      base_time: number;
    }[];
    const points = (id: number) =>
      db.prepare('SELECT tau, valid_time, lat, lon, vmax_kt, radii FROM advisory_points WHERE advisory_id = ? ORDER BY tau').all(id) as {
        tau: number;
        valid_time: number;
        lat: number;
        lon: number;
        vmax_kt: number | null;
        radii: string | null;
      }[];
    // Mean 34-knot (gale) radius over the quadrants given, in km.
    const galeKm = (radii: string | null) => {
      const q = radii ? (JSON.parse(radii) as Record<string, Record<string, number>>)['34'] : undefined;
      const v = q ? Object.values(q).filter((x) => x > 0) : [];
      return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 1.852) : null;
    };
    const latest = advs[0];
    const track = latest
      ? points(latest.id).map((p) => ({
          t: p.valid_time,
          tau: p.tau,
          lat: p.lat,
          lon: p.lon,
          windKmh: p.vmax_kt === null ? null : Math.round(ktToKmh(p.vmax_kt)),
          category: p.vmax_kt === null ? null : categorize(latest.agency, p.vmax_kt).code,
          galeKm: galeKm(p.radii),
        }))
      : [];
    const cone = coneFor(db, s.id, track, now);
    const earlier = advs
      .filter((a) => latest && a.agency === latest.agency && a.id !== latest.id)
      .slice(0, 3)
      .map((a) => ({ baseTime: a.base_time, points: points(a.id).map((p) => ({ t: p.valid_time, lat: p.lat, lon: p.lon })) }));
    // Best track winds are JTWC's 1-minute means, so they take JTWC's categories.
    const best = (db.prepare(`SELECT run_time t, lat, lon, vmax_kt kt FROM model_tracks WHERE storm_id = ? AND model = 'BEST' AND tau = 0 ORDER BY run_time`).all(s.id) as {
      t: number;
      lat: number;
      lon: number;
      kt: number | null;
    }[]).map((b) => ({ t: b.t, lat: b.lat, lon: b.lon, windKmh: b.kt === null ? null : Math.round(ktToKmh(b.kt)), category: b.kt === null ? null : categorize('JTWC', b.kt).code }));
    return {
      id: s.id,
      name: s.name,
      basin: s.basin,
      agency: latest?.agency ?? null,
      advisory: latest ? { number: latest.number, baseTime: latest.base_time } : null,
      track,
      earlier,
      best,
      cone,
      scale: latest ? categoryScale(latest.agency) : [],
    };
  });
}

/** The agency's category scale in km/h, for the category ladder. */
function categoryScale(agency: Agency) {
  return scale(agency).map((c) => ({ code: c.code, name: c.name, minKmh: Math.round(ktToKmh(c.minKt)), maxKmh: c.maxKt === null ? null : Math.round(ktToKmh(c.maxKt)) }));
}

/** Cone radius at each forecast point: the distance 80% of ensemble members fall within. */
function coneFor(db: DB, stormId: string, track: { t: number; tau: number; lat: number; lon: number }[], now: number) {
  const rows = db
    .prepare(
      `SELECT m.model, m.run_time + m.tau * 3600 t, m.lat, m.lon FROM model_tracks m
       JOIN (SELECT model, MAX(run_time) rt FROM model_tracks WHERE storm_id = ? AND run_time > ? GROUP BY model) l
         ON l.model = m.model AND l.rt = m.run_time
       WHERE m.storm_id = ? ORDER BY m.model, m.tau`,
    )
    .all(stormId, now - 86400, stormId) as { model: string; t: number; lat: number; lon: number }[];
  const members = new Map<string, { t: number; lat: number; lon: number }[]>();
  for (const r of rows) if (ENSEMBLE_MEMBER.test(r.model)) members.set(r.model, [...(members.get(r.model) ?? []), r]);
  const at = (pts: { t: number; lat: number; lon: number }[], t: number) => {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      if (a.t <= t && t <= b.t) {
        const f = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
        return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
      }
    }
    return null;
  };
  return track
    .filter((p) => p.tau > 0)
    .map((p) => {
      const d = [...members.values()].map((m) => at(m, p.t)).filter((x) => x !== null).map((x) => distanceKm(p, x)).sort((a, b) => a - b);
      return { t: p.t, km: d.length >= CONE_MIN_MEMBERS ? Math.round(d[Math.floor(0.8 * (d.length - 1))]) : null };
    });
}

/** What a friend sees: their island's alert, impact, timing and storm summary. No other islands. */
function friendView(v: NonNullable<ReturnType<typeof islandView>>) {
  return {
    island: { name: v.island.name, atoll: v.island.atoll },
    generatedAt: v.generatedAt,
    latestRun: v.latestRun,
    times: v.times,
    alerts: v.alerts.map((a) => ({ level: a.level, headline: a.headline, event: a.event, sent: a.sent, onset: a.onset, expires: a.expires, description: a.description })),
    impact: v.impact,
    storms: v.storms.map((s) => ({
      name: s.name,
      agency: s.agency,
      now: { category: s.now.category, windKmh: s.now.windKmh, distanceKm: s.now.distanceKm, bearingFromPlace: s.now.bearingFromPlace },
      closest: s.closest,
      motion: s.motion,
    })),
    wind: { median: v.blend.wind.median, p90: v.blend.wind.p90 },
    gust: { p90: v.blend.gust.p90 },
    rain: { median: v.blend.rain.median, rolling24: v.blend.rain.rolling24 },
    waves: { hs: v.blend.waves.hs },
    boats: v.blend.boats,
  };
}

export function startServer(db: DB): { server: Server; close: () => void } {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          fontSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          ...(config.secureCookies ? { upgradeInsecureRequests: [] } : {}),
        },
      },
      // Friend links carry their token in the URL; never leak it to another site.
      referrerPolicy: { policy: 'no-referrer' },
      strictTransportSecurity: config.secureCookies,
    }),
  );

  // Same-origin by default; listed origins may read public GET responses only.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && config.corsOrigins.includes(origin) && req.method === 'GET') {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    next();
  });

  const limiter = (prefix: string, windowMs: number, limit: number, failedOnly = false) =>
    rateLimit({
      windowMs,
      limit,
      skipSuccessfulRequests: failedOnly,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      store: new SqliteRateStore(db, prefix),
      message: { error: { code: 'rate_limited', message: 'Too many requests. Try again shortly.' } },
    });

  app.use('/api', limiter('api:', 60_000, 300));
  app.use(express.json({ limit: '2kb' }));

  const isOwner = (req: Request) => sessionValid(db, cookie(req, COOKIE));
  const requireOwner = (req: Request, _res: Response, next: NextFunction) => {
    if (!isOwner(req)) throw new HttpError(401, 'unauthorized', 'Sign in to see this.');
    next();
  };

  app.get('/healthz', (_req, res) => {
    db.prepare('SELECT 1').get();
    res.json({ ok: true });
  });

  // Only wrong passphrases count toward the limit.
  app.post('/api/login', limiter('login:', 15 * 60_000, 5, true), (req, res) => {
    const { passphrase } = LoginBody.parse(req.body);
    if (!config.ownerPassphrase) throw new HttpError(503, 'not_configured', 'Owner sign-in is not set up on this server.');
    if (!passphraseOk(passphrase)) throw new HttpError(401, 'wrong_passphrase', 'That passphrase is not right.');
    res.cookie(COOKIE, createSession(db), { httpOnly: true, secure: config.secureCookies, sameSite: 'strict', path: '/', maxAge: SESSION_DAYS * 86400_000 });
    res.json({ ok: true });
  });

  app.post('/api/logout', (req, res) => {
    endSession(db, cookie(req, COOKIE));
    res.clearCookie(COOKIE, { httpOnly: true, secure: config.secureCookies, sameSite: 'strict', path: '/' });
    res.json({ ok: true });
  });

  app.get('/api/me', (req, res) => {
    NoQuery.parse(req.query);
    res.json({ owner: isOwner(req) });
  });

  app.get('/api/overview', requireOwner, (req, res) => {
    NoQuery.parse(req.query);
    const o = storedOverview(db);
    if (!o) throw new HttpError(503, 'warming_up', 'The first forecasts are still being collected.');
    const issued = Math.max(0, ...activeAlerts(db).map((a) => a.sent)) || null;
    res.type('application/json').send(`{"ages":${JSON.stringify(sourceAges(db))},"version":${dataVersion(db)},"mmsIssued":${issued},"overview":${o}}`);
  });

  app.get('/api/islands', requireOwner, (req, res) => {
    NoQuery.parse(req.query);
    const islands = db.prepare('SELECT id, name, atoll, lat, lon FROM islands ORDER BY atoll, name').all();
    const places = db.prepare('SELECT island_id, label FROM places ORDER BY sort').all() as { island_id: string; label: string }[];
    res.json({ islands, places: places.map((p) => ({ id: p.island_id, label: p.label })) });
  });

  app.get('/api/island/:id', requireOwner, (req, res) => {
    const { id } = IslandParams.parse(req.params);
    const { span } = IslandQuery.parse(req.query);
    const v = islandView(db, id, undefined, span);
    if (!v) throw new HttpError(404, 'not_found', 'No island with that name.');
    const { island, ...rest } = v;
    res.json({ ages: sourceAges(db), version: dataVersion(db), island: { id: island.id, name: island.name, atoll: island.atoll, lat: island.lat, lon: island.lon }, ...rest });
  });

  app.get('/api/storms', requireOwner, (req, res) => {
    NoQuery.parse(req.query);
    res.json({ ages: sourceAges(db), storms: stormsForMap(db) });
  });

  app.get('/api/scores', requireOwner, (req, res) => {
    NoQuery.parse(req.query);
    res.json({ scores: modelScores(db) });
  });

  app.get('/api/status', requireOwner, (req, res) => {
    NoQuery.parse(req.query);
    const sources = db.prepare('SELECT source, last_attempt_at, last_ok_at, last_data_time, last_error FROM source_status ORDER BY source').all();
    const jobs = db.prepare('SELECT name, next_at, lease_until FROM jobs ORDER BY name').all();
    res.json({ now: nowS(), version: dataVersion(db), sources, jobs });
  });

  // Live updates: one poll of the shared data version per process, fanned out to open pages.
  const streams = new Set<Response>();
  app.get('/api/events', requireOwner, (req, res) => {
    NoQuery.parse(req.query);
    if (streams.size >= MAX_STREAMS) throw new HttpError(503, 'busy', 'Too many open pages.');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`retry: 10000\nevent: version\ndata: ${dataVersion(db)}\n\n`);
    streams.add(res);
    req.on('close', () => streams.delete(res));
  });
  let lastVersion = dataVersion(db);
  let ticks = 0;
  const poll = setInterval(() => {
    const v = dataVersion(db);
    const msg = v !== lastVersion ? `event: version\ndata: ${v}\n\n` : ++ticks % 5 === 0 ? ': ping\n\n' : '';
    lastVersion = v;
    if (msg) for (const s of streams) s.write(msg);
  }, 5000);

  app.get('/api/f/:token', limiter('friend:', 60_000, 60), (req, res) => {
    const { token } = FriendParams.parse(req.params);
    NoQuery.parse(req.query);
    const islandId = friendIsland(db, token);
    if (!islandId) throw new HttpError(404, 'not_found', 'This link is not active.');
    const v = islandView(db, islandId);
    if (!v) throw new HttpError(404, 'not_found', 'This link is not active.');
    res.json({ ages: sourceAges(db), ...friendView(v) });
  });

  app.use('/api', () => {
    throw new HttpError(404, 'not_found', 'Unknown address.');
  });

  // Static files: fixed folders only, never a path built from the request beyond express.static's own checks.
  const staticOpts = { index: false, dotfiles: 'deny' as const, fallthrough: true, maxAge: 0 };
  app.use('/assets', express.static(`${WEB}public`, staticOpts));
  app.use('/assets', express.static(`${WEB}dist`, staticOpts));
  app.get('/f/:token', (req, res) => {
    FriendParams.parse(req.params);
    res.sendFile(`${WEB}public/friend.html`);
  });
  app.get(['/', '/all', '/island/:id', '/analysis/:id'], (_req, res) => res.sendFile(`${WEB}public/index.html`));

  app.use(() => {
    throw new HttpError(404, 'not_found', 'Unknown address.');
  });

  // The one error handler: one shape, no stack traces to clients.
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    let status = 500;
    let code = 'internal';
    let message = 'Something went wrong.';
    if (err instanceof HttpError) ({ status, code, message } = err);
    else if (err instanceof ZodError) [status, code, message] = [400, 'invalid_request', 'The request is not valid.'];
    // Body-parser errors (bad JSON, too large) carry their own 4xx status.
    else if (err instanceof Error && 'status' in err && typeof err.status === 'number' && err.status >= 400 && err.status < 500)
      [status, code, message] = [err.status, 'invalid_request', 'The request is not valid.'];
    else console.error(`${req.method} ${req.path}`, err);
    if (res.headersSent) return res.end();
    res.status(status).json({ error: { code, message } });
  });

  const server = app.listen(config.port, config.host);
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return {
    server,
    close: () => {
      clearInterval(poll);
      for (const s of streams) s.end();
      streams.clear();
      server.close();
      server.closeIdleConnections();
    },
  };
}
