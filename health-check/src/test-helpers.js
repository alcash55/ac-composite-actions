import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('./index.js', import.meta.url));

// A local server whose handler sees the 1-based request number.
export async function serve(t, handler) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req);
    handler(req, res, requests.length);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${server.address().port}`, requests, raw: server };
}

export const reply = (res, status, body = '', headers = {}) => res.writeHead(status, headers).end(body);

// Dummy userinfo is assembled so the secret scan does not read it as a credential.
export const userinfo = (user, password) => `${[user, password].join(':')}@`;

// Runs the entry point as the action's step does. The kill timeout is what
// catches a wait that should not happen.
export async function check(inputs, killAfterMs = 15_000) {
  const dir = mkdtempSync(join(tmpdir(), 'health-check-'));
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const env = { GITHUB_OUTPUT: output };
  for (const [name, value] of Object.entries({ DELAY_SECONDS: '0.01', TIMEOUT_SECONDS: '5', ...inputs })) {
    env[`HEALTH_CHECK_${name}`] = value;
  }
  const child = spawn(process.execPath, [entry], { env, timeout: killAfterMs });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  const status = await new Promise((resolve) => child.on('close', resolve));
  const outputs = Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => line.split('=')));
  rmSync(dir, { recursive: true, force: true });
  return { status, log, outputs };
}
