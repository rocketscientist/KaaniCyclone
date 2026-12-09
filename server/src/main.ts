// Entry point. `node server/src/main.ts` runs the service (ingestion + web server).
// `once <job>` runs one ingestion job and exits; `friend add|list|revoke` manages friend links.
import { config } from './config.ts';
import { openDb, closeDb } from './db.ts';
import { loadIslands, loadResorts } from './islands.ts';
import { JOBS, startScheduler } from './scheduler.ts';
import { addFriendLink, listFriendLinks, revokeFriendLink } from './auth.ts';
import { startServer } from './api.ts';

process.on('unhandledRejection', (e) => {
  console.error('unhandledRejection', e);
  process.exit(1);
});
process.on('uncaughtException', (e) => {
  console.error('uncaughtException', e);
  process.exit(1);
});

const db = openDb();
loadIslands(db);
loadResorts(db);

const [cmd, a1, a2] = process.argv.slice(2);

if (cmd === 'once') {
  const job = JOBS.find((j) => j.name === a1);
  if (!job) {
    console.error(`unknown job; one of: ${JOBS.map((j) => j.name).join(', ')}`);
    process.exitCode = 2;
  } else {
    console.log(`${job.name}: ${await job.run(db)} new items`);
  }
  closeDb();
} else if (cmd === 'friend') {
  if (a1 === 'add' && a2) {
    const token = addFriendLink(db, a2);
    console.log(token ? `/f/${token}` : `no island with id ${a2}`);
  } else if (a1 === 'list') {
    for (const l of listFriendLinks(db)) console.log(`${l.ref}  ${l.island}  created ${l.created}${l.revoked ? '  revoked' : ''}`);
  } else if (a1 === 'revoke' && a2) {
    console.log(revokeFriendLink(db, a2) ? 'revoked' : 'no active link with that reference');
  } else {
    console.error('usage: friend add <island-id> | friend list | friend revoke <ref>');
    process.exitCode = 2;
  }
  closeDb();
} else {
  const web = startServer(db);
  const stopScheduler = startScheduler(db);
  const shutdown = () => {
    console.log('shutting down');
    // In-flight downloads may run for minutes; their work is idempotent and is redone elsewhere.
    setTimeout(() => process.exit(1), 10_000).unref();
    web.close();
    void stopScheduler().then(() => {
      closeDb();
      process.exitCode = 0;
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  console.log(`listening on http://${config.host}:${config.port}`);
}
