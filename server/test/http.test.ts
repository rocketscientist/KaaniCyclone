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

test('the site is open: data loads without signing in, and there is no sign-in to find', async () => {
  const { server, close } = startServer(openMemoryDb());
  try {
    if (!server.listening) await once(server, 'listening');
    for (const path of ['/api/islands', '/api/storms', '/api/scores']) {
      const res = await fetch(`http://127.0.0.1:${freePort}${path}`);
      await res.text();
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('set-cookie'), null, path);
    }
    // Static files may be cached for 10 minutes (the built JS is served by the same rule, but isn't built in a test run).
    const css = await fetch(`http://127.0.0.1:${freePort}/assets/app.css`);
    await css.text();
    assert.equal(css.headers.get('cache-control'), 'public, max-age=600');
    for (const path of ['/api/login', '/api/logout']) {
      const res = await fetch(`http://127.0.0.1:${freePort}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"passphrase":"x"}' });
      await res.text();
      assert.equal(res.status, 404, path);
    }
  } finally {
    close();
  }
});
