import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';

// Config is read once at import, so the environment is set before the app module loads. PORT must
// be 1 or more, so borrow a free one from the OS first.
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const freePort = (probe.address() as { port: number }).port;
probe.close();
process.env.PORT = String(freePort);
process.env.HOST = '127.0.0.1';
process.env.SECURE_COOKIES = '1';
const { openMemoryDb } = await import('../src/db.ts');
const { startServer } = await import('../src/api.ts');

test('with secure cookies on, the page still loads over plain http (no forced https upgrade of its script)', async () => {
  const { server, close } = startServer(openMemoryDb());
  try {
    if (!server.listening) await once(server, 'listening');
    const res = await fetch(`http://127.0.0.1:${freePort}/`);
    await res.text();
    const csp = res.headers.get('content-security-policy') ?? '';
    assert.match(csp, /script-src 'self'/);
    // upgrade-insecure-requests turned the script's URL into an https one the host doesn't serve,
    // leaving "Loading…" whenever the site was opened by its IP address over http.
    assert.doesNotMatch(csp, /upgrade-insecure-requests/);
  } finally {
    close();
  }
});
