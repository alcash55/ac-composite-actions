import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { check, reply, serve, userinfo } from './test-helpers.js';

test('recovers on a later try and reports the outputs', async (t) => {
  const server = await serve(t, (req, res, n) => reply(res, n < 3 ? 503 : 200, 'starting'));
  const result = await check({ URL: server.url });
  assert.equal(result.status, 0, result.log);
  assert.equal(server.requests.length, 3);
  assert.equal(result.outputs.STATUS, '200');
  assert.equal(result.outputs.ATTEMPTS_USED, '3');
  assert.match(result.outputs.DURATION_MS, /^\d+$/);
  assert.match(result.log, /Attempt 1 of 3 failed: expected status 200, got status 503/);
  assert.match(result.log, /Attempt 2 of 3 failed/);
});

test('passes on the first healthy response without waiting', async (t) => {
  const server = await serve(t, (req, res) => reply(res, 200));
  const result = await check({ URL: server.url, DELAY_SECONDS: '60' }, 5000);
  assert.equal(result.status, 0, result.log);
  assert.equal(server.requests.length, 1);
  assert.equal(result.outputs.ATTEMPTS_USED, '1');
});

test('does not wait after the last failed try', async (t) => {
  const server = await serve(t, (req, res) => reply(res, 500));
  const result = await check({ URL: server.url, ATTEMPTS: '1', DELAY_SECONDS: '60' }, 5000);
  assert.equal(result.status, 1, result.log);
});

test('the final error gives the expected and actual status', async (t) => {
  const server = await serve(t, (req, res) => reply(res, 500));
  const result = await check({ URL: server.url, ATTEMPTS: '2', EXPECTED_STATUS: '204' });
  assert.equal(result.status, 1, result.log);
  assert.equal(server.requests.length, 2);
  assert.equal(result.outputs.STATUS, '500');
  assert.match(result.log, /^::error::Health check failed after 2 attempts\. Expected status 204, got status 500\./m);
});

test('retries a refused connection and names the cause', async (t) => {
  const server = await serve(t, () => {});
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  const result = await check({ URL: `http://127.0.0.1:${port}`, ATTEMPTS: '2' });
  assert.equal(result.status, 1, result.log);
  assert.equal(result.outputs.ATTEMPTS_USED, '2');
  assert.equal(result.outputs.STATUS, '');
  assert.match(result.log, /Attempt 2 of 2 failed: .*ECONNREFUSED/);
});

test('times out a response that never starts, then retries', async (t) => {
  const server = await serve(t, (req, res, n) => n > 1 && reply(res, 200));
  const result = await check({ URL: server.url, TIMEOUT_SECONDS: '0.2' }, 5000);
  assert.equal(result.status, 0, result.log);
  assert.match(result.log, /Attempt 1 of 3 failed: no complete response within 0\.2 seconds/);
});

for (const [label, inputs] of [['with', { JSON_FIELD: 'status', JSON_VALUE: 'ok' }], ['without', {}]]) {
  test(`the timeout covers a body that hangs ${label} a JSON check`, async (t) => {
    const server = await serve(t, (req, res) => {
      res.writeHead(200);
      res.write('{"status":"ok"');
    });
    const result = await check({ URL: server.url, ATTEMPTS: '2', TIMEOUT_SECONDS: '0.2', ...inputs }, 5000);
    assert.equal(result.status, 1, result.log);
    assert.equal(server.requests.length, 2);
    assert.match(result.log, /no complete response within 0\.2 seconds/);
  });
}

// Without a length or chunks, closing the socket is what ends the body, so the
// timeout's own close looks like a complete response.
for (const [label, inputs] of [['without', {}], ['with', { JSON_FIELD: 'a', JSON_VALUE: 'ok' }]]) {
  test(`the timeout covers an unframed body that hangs, ${label} a JSON check`, async (t) => {
    const server = await serve(t, (req) => req.socket.write('HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{"a":"ok"}'));
    const result = await check({ URL: server.url, ATTEMPTS: '2', TIMEOUT_SECONDS: '1', ...inputs });
    assert.equal(result.status, 1, result.log);
    assert.match(result.log, /Attempt 2 of 2 failed: no complete response within 1 seconds/);
  });
}

test('does not log a response cut off by the timeout, which could hold half a secret', async (t) => {
  const server = await serve(t, (req) => req.socket.write(`HTTP/1.1 500 Oops\r\nConnection: close\r\n\r\nno route ${req.url.slice(0, -6)}`));
  const result = await check({ URL: `${server.url}/hooks/PATHTOKEN0001`, ATTEMPTS: '1', TIMEOUT_SECONDS: '1' });
  assert.equal(result.status, 1, result.log);
  assert.match(result.log, /got status 500/);
  assert.ok(!result.log.includes('PATHTOK'), result.log);
});

test('a wrong status is reported even if its body hangs', async (t) => {
  const server = await serve(t, (req, res) => {
    res.writeHead(503);
    res.write('partial');
  });
  const result = await check({ URL: server.url, ATTEMPTS: '1', TIMEOUT_SECONDS: '0.2' }, 5000);
  assert.match(result.log, /got status 503/);
});

test('checks a nested JSON field, retrying until it matches', async (t) => {
  const bodies = ['<html>', '{"db":{}}', '{"db":{"state":"starting"}}', '{"db":{"state":"up"}}'];
  const server = await serve(t, (req, res, n) => reply(res, 200, bodies[n - 1]));
  const result = await check({ URL: server.url, ATTEMPTS: '4', JSON_FIELD: 'db.state', JSON_VALUE: 'up' });
  assert.equal(result.status, 0, result.log);
  assert.match(result.log, /Attempt 1 of 4 failed: .*not valid JSON/);
  assert.match(result.log, /Attempt 2 of 4 failed: .*db\.state is missing/);
  assert.match(result.log, /Attempt 3 of 4 failed: .*got db\.state = "starting"/);
});

for (const [body, expected] of [['{"v":1}', '1'], ['{"v":false}', 'false'], ['{"v":null}', 'null'], ['{"v":[1,2]}', '[1,2]']]) {
  test(`compares ${body} to "${expected}" as a string`, async (t) => {
    const server = await serve(t, (req, res) => reply(res, 200, body));
    const result = await check({ URL: server.url, ATTEMPTS: '1', JSON_FIELD: 'v', JSON_VALUE: expected });
    assert.equal(result.status, 0, result.log);
  });
}

test('the final error gives the expected and actual field value', async (t) => {
  const server = await serve(t, (req, res) => reply(res, 200, '{"status":"degraded"}'));
  const result = await check({ URL: server.url, ATTEMPTS: '1', JSON_FIELD: 'status', JSON_VALUE: 'ok' });
  assert.match(result.log, /^::error::.*Expected status 200 and status = "ok", got status = "degraded"/m);
});

for (const field of ['constructor.name', '__proto__', 'toString', 'a.length']) {
  test(`treats inherited path ${field} as missing`, async (t) => {
    const server = await serve(t, (req, res) => reply(res, 200, '{"a":"xy"}'));
    const result = await check({ URL: server.url, ATTEMPTS: '1', JSON_FIELD: field, JSON_VALUE: 'x' });
    assert.equal(result.status, 1, result.log);
    assert.match(result.log, /is missing/);
  });
}

test('fails a JSON check on a body over 1 MiB without reading it all', async (t) => {
  const server = await serve(t, (req, res) => {
    res.writeHead(200);
    // Endless body: only a size cap ends this before the timeout.
    const chunk = 'x'.repeat(64 * 1024);
    const pump = () => { while (!res.destroyed && res.write(chunk)); };
    res.on('drain', pump);
    pump();
  });
  const result = await check({ URL: server.url, ATTEMPTS: '1', TIMEOUT_SECONDS: '60', JSON_FIELD: 'a', JSON_VALUE: 'b' }, 10_000);
  assert.equal(result.status, 1, result.log);
  assert.match(result.log, /larger than 1 MiB/);
});

test('does not follow redirects', async (t) => {
  const server = await serve(t, (req, res) => (req.url === '/' ? reply(res, 302, '', { location: '/next' }) : reply(res, 200)));
  const failed = await check({ URL: server.url, ATTEMPTS: '1' });
  assert.equal(failed.status, 1, failed.log);
  assert.match(failed.log, /got status 302 \(redirects are not followed\)/);
  const expected = await check({ URL: server.url, EXPECTED_STATUS: '302' });
  assert.equal(expected.status, 0, expected.log);
  assert.deepEqual(server.requests.map((req) => req.url), ['/', '/']);
});

test('sends URL credentials and query but never logs them', async (t) => {
  const server = await serve(t, (req, res) =>
    // An error page that echoes the request, as many frameworks do.
    reply(res, 500, `Cannot GET ${req.url} auth=${req.headers.authorization} http://${userinfo('us3r', 'p%40ss-w0rd')}x.test/p?k=tok-123456`));
  const url = `${server.url.replace('//', '//us3r:p%40ss-w0rd@')}/health?key=q-secret-9&t=a%2Fb-secret`;
  const result = await check({ URL: url, ATTEMPTS: '2' });
  assert.equal(result.status, 1, result.log);
  assert.equal(server.requests[0].headers.authorization, `Basic ${Buffer.from('us3r:p@ss-w0rd').toString('base64')}`);
  assert.equal(server.requests[0].url, '/health?key=q-secret-9&t=a%2Fb-secret');
  for (const leak of ['us3r', 'w0rd', 'q-secret', 'b-secret', 'tok-123456', server.requests[0].headers.authorization.slice(6)]) {
    assert.ok(!result.log.includes(leak), `log contains ${leak}:\n${result.log}`);
  }
  assert.match(result.log, /^::error::Health check failed after 2 attempts\./m);
});

test('shortens response text and stops it from issuing workflow commands', async (t) => {
  const body = `bad\r\n::set-output name=x::y\n##[error]boom %0A::warning::z ${'A'.repeat(5000)}`;
  const server = await serve(t, (req, res) => reply(res, 500, body));
  const result = await check({ URL: server.url, ATTEMPTS: '1' });
  const lines = result.log.split(/[\r\n]+/).filter(Boolean);
  assert.deepEqual(lines.filter((line) => line.trimStart().startsWith('::')).map((line) => line.slice(0, 9)), ['::error::'], result.log);
  assert.ok(!result.log.includes('##['), result.log);
  assert.match(result.log, /bad%0D%0A::set-output/);
  assert.match(result.log, /%250A::warning/);
  assert.ok(lines.every((line) => line.length < 600), result.log);
});

test('escapes a JSON value from the response', async (t) => {
  const server = await serve(t, (req, res) => reply(res, 200, JSON.stringify({ s: 'a\n::error::forged' })));
  const result = await check({ URL: server.url, ATTEMPTS: '1', JSON_FIELD: 's', JSON_VALUE: 'ok' });
  assert.ok(!/^::error::forged/m.test(result.log), result.log);
});

for (const [label, inputs, message] of [
  ['a missing URL', { URL: '' }, /URL must be an http or https address/],
  ['another scheme', { URL: `ftp://${userinfo('user', 'pw-secret')}host/` }, /URL must be an http or https address/],
  ['an unparsable URL', { URL: 'http://pw-secret@' }, /URL must be an http or https address/],
  ['zero attempts', { ATTEMPTS: '0' }, /ATTEMPTS must be a whole number from 1 to 100/],
  ['fractional attempts', { ATTEMPTS: '1.5' }, /ATTEMPTS must be/],
  ['a zero timeout', { TIMEOUT_SECONDS: '0' }, /TIMEOUT_SECONDS must be a number of seconds/],
  ['a huge timeout', { TIMEOUT_SECONDS: '1e9' }, /TIMEOUT_SECONDS must be/],
  ['a negative delay', { DELAY_SECONDS: '-1' }, /DELAY_SECONDS must be/],
  ['a bad status', { EXPECTED_STATUS: 'OK' }, /EXPECTED_STATUS must be a status code/],
  ['JSON_FIELD without JSON_VALUE', { JSON_FIELD: 'status' }, /JSON_VALUE is required with JSON_FIELD/],
  ['JSON_VALUE without JSON_FIELD', { JSON_VALUE: 'ok' }, /JSON_FIELD is required with JSON_VALUE/],
  ['an empty path segment', { JSON_FIELD: 'a..b', JSON_VALUE: 'ok' }, /JSON_FIELD must be a dot path/],
]) {
  test(`rejects ${label} before sending a request`, async (t) => {
    const server = await serve(t, (req, res) => reply(res, 200));
    const result = await check({ URL: server.url, ...inputs });
    assert.equal(result.status, 1, result.log);
    assert.match(result.log, message);
    assert.ok(!result.log.includes('pw-secret'), result.log);
    assert.equal(server.requests.length, 0);
  });
}

test('empty optional inputs take the defaults', async (t) => {
  const server = await serve(t, (req, res) => reply(res, 200));
  const result = await check({ URL: server.url, ATTEMPTS: '', TIMEOUT_SECONDS: '', DELAY_SECONDS: '', EXPECTED_STATUS: '' });
  assert.equal(result.status, 0, result.log);
});

// Runs the command from action.yml so a renamed variable or script path fails here.
test('action.yml passes every input under the name the script reads', async (t) => {
  const server = await serve(t, (req, res) => reply(res, 201, '{"s":"ok"}'));
  const action = readFileSync(new URL('../action.yml', import.meta.url), 'utf8');
  const mapped = Object.fromEntries([...action.matchAll(/^ +(HEALTH_CHECK_\w+): \$\{\{ inputs\.(\w+) \}\}$/gm)].map((m) => [m[2], m[1]]));
  const values = { URL: server.url, ATTEMPTS: '1', TIMEOUT_SECONDS: '5', DELAY_SECONDS: '0', EXPECTED_STATUS: '201', JSON_FIELD: 's', JSON_VALUE: 'ok' };
  assert.deepEqual(Object.keys(mapped).sort(), Object.keys(values).sort());
  const dir = mkdtempSync(join(tmpdir(), 'health-check-'));
  const child = spawn('bash', ['-c', action.match(/^ +run: (.+)$/m)[1]], {
    timeout: 10_000,
    env: {
      PATH: process.env.PATH,
      GITHUB_ACTION_PATH: fileURLToPath(new URL('..', import.meta.url)),
      GITHUB_OUTPUT: join(dir, 'output'),
      ...Object.fromEntries(Object.entries(values).map(([name, value]) => [mapped[name], value])),
    },
  });
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 0);
  assert.match(readFileSync(join(dir, 'output'), 'utf8'), /^STATUS=201$/m);
  rmSync(dir, { recursive: true, force: true });
});

// The response is not under the caller's control, and cleaning it runs outside
// the per-try timeout. A pattern that rescans the text takes minutes at 1 MiB,
// so the kill timer only has to tell that apart from a fraction of a second.
for (const unit of ['http://', 'https://a@', 'http://a?', '//', '@', '##[']) {
  test(`cleans 1 MiB of repeated ${unit} quickly`, async (t) => {
    const body = unit.repeat(Math.ceil((1024 * 1024) / unit.length)).slice(0, 1024 * 1024);
    const server = await serve(t, (req, res) => reply(res, 500, body));
    const result = await check({ URL: server.url, ATTEMPTS: '1' }, 10_000);
    assert.match(result.log, /^::error::.*got status 500/m, `killed after 10 s, exit ${result.status}`);
  });
}

test('drops credentials and queries from every URL in response text', async (t) => {
  const body = `a http://${userinfo('u1', 'pw1')}h.test/x?k=v1#f, HTTPS://u2@h.test b http://h.test/r/http://${userinfo('u3', 'pw3')}i.test/y?z=v3 c http://h.test/#frag4`;
  const server = await serve(t, (req, res) => reply(res, 500, body));
  const result = await check({ URL: server.url, ATTEMPTS: '1' });
  assert.match(result.log, /Response: a http:\/\/h\.test\/x HTTPS:\/\/h\.test b http:\/\/h\.test\/r\/http:\/\/i\.test\/y c http:\/\/h\.test\/$/m);
});

test('never puts the URL, its host or its path in its own lines', async (t) => {
  const server = await serve(t, (req, res, n) => reply(res, n === 1 ? 500 : 200));
  const result = await check({ URL: `${server.url}/hooks/PATHTOKEN123` });
  assert.equal(result.status, 0, result.log);
  assert.match(result.log, /^Healthy after 2 attempts: status 200\.$/m);
  assert.ok(!/127\.0\.0\.1|hooks|PATHTOKEN/.test(result.log), result.log);
});

test('redacts the path and its long segments from response text, raw and decoded', async (t) => {
  const server = await serve(t, (req, res) => reply(res, 500,
    `Cannot GET ${req.url} | ${decodeURIComponent(req.url)} | token PATHTOKEN123 | key sp%20ced-key-9 / sp ced-key-9 | health ok | host ${req.headers.host}`));
  const result = await check({ URL: `${server.url}/hooks/PATHTOKEN123/sp%20ced-key-9/health`, ATTEMPTS: '1' });
  assert.ok(!/PATHTOKEN|ced-key|127\.0\.0\.1|\/hooks/.test(result.log), result.log);
  assert.match(result.log, /health ok/);
});

test('names only the error code when the request fails, not the host', async () => {
  // .invalid never resolves, so no request leaves the machine.
  const result = await check({ URL: 'http://private-host.invalid/', ATTEMPTS: '1' });
  assert.match(result.log, /no response \((ENOTFOUND|EAI_AGAIN)\)/);
  assert.ok(!result.log.includes('private-host'), result.log);
});

test('redacts a query value echoed with + read as a space', async (t) => {
  const server = await serve(t, (req, res) =>
    reply(res, 500, `bad token ${new URL(req.url, 'http://x').searchParams.get('token')}`));
  const result = await check({ URL: `${server.url}/?token=abc+def/SECRET==`, ATTEMPTS: '1' });
  assert.match(result.log, /bad token \*\*\*/);
  assert.ok(!result.log.includes('SECRET'), result.log);
});

test('accepts JSON that starts with a byte order mark', async (t) => {
  const server = await serve(t, (req, res) => reply(res, 200, '\ufeff{"status":"ok"}'));
  const result = await check({ URL: server.url, ATTEMPTS: '1', JSON_FIELD: 'status', JSON_VALUE: 'ok' });
  assert.equal(result.status, 0, result.log);
});

// The guards below hold what fetch did for free.
test('fails a try whose JSON is nested too deeply, then retries', async (t) => {
  const depth = 500_000;
  const server = await serve(t, (req, res, n) => reply(res, 200, n === 1 ? `{"a":${'['.repeat(depth)}${']'.repeat(depth)}}` : '{"a":"ok"}'));
  const result = await check({ URL: server.url, JSON_FIELD: 'a', JSON_VALUE: 'ok', ATTEMPTS: '2' });
  assert.equal(result.status, 0, result.log);
  // Node 26 compares it without overflowing, so the reason differs there.
  assert.match(result.log, /Attempt 1 of 2 failed: /);
  assert.equal(result.outputs.ATTEMPTS_USED, '2');
});

test('asks for an uncompressed body and identifies itself', async (t) => {
  const server = await serve(t, (req, res) => {
    const zip = /gzip|br/.test(req.headers['accept-encoding'] ?? '');
    const body = '{"status":"ok"}';
    reply(res, 200, zip ? gzipSync(body) : body, zip ? { 'content-encoding': 'gzip' } : {});
  });
  const result = await check({ URL: server.url, ATTEMPTS: '1', JSON_FIELD: 'status', JSON_VALUE: 'ok' });
  assert.equal(result.status, 0, result.log);
  assert.equal(server.requests[0].headers['accept-encoding'], 'identity');
  assert.equal(server.requests[0].headers['user-agent'], 'health-check');
});

test('opens a new connection for each try', async (t) => {
  const server = await serve(t, (req, res, n) => reply(res, n < 3 ? 503 : 200));
  const result = await check({ URL: server.url });
  assert.equal(result.status, 0, result.log);
  assert.equal(new Set(server.requests.map((req) => req.socket)).size, 3);
});

test('requests an IPv6 address', async (t) => {
  const server = createServer((req, res) => reply(res, 200));
  await new Promise((resolve) => server.listen(0, '::1', resolve));
  t.after(() => server.close());
  const result = await check({ URL: `http://[::1]:${server.address().port}/`, ATTEMPTS: '1' });
  assert.equal(result.status, 0, result.log);
});

test('fails a try that switches protocols', async (t) => {
  const server = await serve(t, () => {});
  server.raw.on('request', (req) => req.socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n'));
  const result = await check({ URL: server.url, ATTEMPTS: '1' });
  assert.equal(result.status, 1, result.log);
  assert.match(result.log, /^::error::Health check failed/m);
});
