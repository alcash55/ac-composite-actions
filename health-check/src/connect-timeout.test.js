import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { check } from './test-helpers.js';

// Its own file so the wait runs alongside the other tests. fetch gave up on a
// connection after 10 seconds, whatever TIMEOUT_SECONDS said.
test('a slow connection gets the whole TIMEOUT_SECONDS', async (t) => {
  const sockets = [];
  // Accepts and never answers, so the TLS handshake stalls.
  const server = createServer((socket) => sockets.push(socket));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });
  const url = `https://127.0.0.1:${server.address().port}/`;
  const result = await check({ URL: url, ATTEMPTS: '1', TIMEOUT_SECONDS: '12' }, 20_000);
  assert.match(result.log, /no complete response within 12 seconds/);
  assert.ok(Number(result.outputs.DURATION_MS) >= 11_900, result.log);
});
