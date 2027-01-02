import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chunk, parseTargets, run } from './index.js';

const NOW = Date.parse('2027-01-10T12:00:00Z');
const TOKEN = 'ghp_SECRETTOKEN123';
const WEBHOOK = 'https://discord.example/api/webhooks/1/SECRETHOOK';
const ago = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });

const healthy = (name) => ({ name, last: ago(1) });
const line = (t) => `secretorg/${t.name} ${t.name}-job.yml ${t.max ?? 24}`;
const runUrl = (name, id) => `https://github.com/secretorg/${name}/actions/runs/${id}`;

/** Fake GitHub and Discord. `repos` maps a repo name to how its API behaves. */
function world(repos, { discord } = {}) {
  const calls = [];
  const sent = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, init });
    if (url.host === 'discord.example') {
      const payload = JSON.parse(init.body);
      const response = discord ? await discord(sent.length, url) : json(200, { id: '1' });
      sent.push(payload);
      return response;
    }
    const [, , , name, ...rest] = url.pathname.split('/');
    const repo = repos[name];
    const path = rest.join('/');
    if (!repo) return json(404, { message: 'Not Found' });
    const fail = repo.fail?.(path, url);
    if (fail) return fail;
    if (!path) return json(200, { default_branch: repo.branch ?? 'trunk' });
    if (!path.endsWith('/runs')) return json(200, { state: repo.state ?? 'active' });
    const successOnly = url.searchParams.get('status') === 'success';
    const when = successOnly ? repo.last : repo.latestAt ?? repo.last;
    return json(200, {
      workflow_runs: when ? [{
        created_at: when,
        status: 'completed',
        conclusion: successOnly ? 'success' : repo.conclusion ?? 'success',
        html_url: runUrl(name, successOnly ? 1 : 2),
      }] : [],
    });
  };
  return { fetch, calls, sent };
}

async function watch(repos, { targets, env = {}, ...options } = {}) {
  const fake = world(Object.fromEntries(repos.map((r) => [r.name, r])), options);
  const logs = [];
  const masks = [];
  const result = await run({
    env: {
      TARGETS: targets ?? repos.map(line).join('\n'),
      GH_TOKEN: TOKEN,
      DISCORD_WEBHOOK_URL: WEBHOOK,
      ...env,
    },
    fetch: options.fetch ?? fake.fetch,
    sleep: async () => {},
    now: () => NOW,
    log: (text) => logs.push(text),
    mask: (value) => masks.push(value),
  });
  const text = fake.sent.map((m) => m.content).join('\n');
  return { ...result, ...fake, text, logs: [...logs, ...result.errors].join('\n'), masks };
}

test('only scheduled successes on the default branch are queried', async () => {
  const r = await watch([{ name: 'a', last: ago(48), branch: 'release' }]);
  const runs = r.calls.filter((c) => c.url.pathname.endsWith('/runs'));
  assert.equal(runs.length, 2);
  for (const { url } of runs) {
    assert.equal(url.pathname, '/repos/secretorg/a/actions/workflows/a-job.yml/runs');
    assert.equal(url.searchParams.get('event'), 'schedule');
    assert.equal(url.searchParams.get('branch'), 'release');
  }
  assert.equal(runs[0].url.searchParams.get('status'), 'success');
  assert.equal(runs[1].url.searchParams.get('status'), null);
});

test('overdue means older than the limit or never succeeded', async () => {
  const r = await watch([
    { name: 'fresh', last: ago(24) },
    { name: 'stale', last: ago(25), latestAt: ago(1), conclusion: 'failure' },
    { name: 'never', last: null },
  ]);
  assert.equal(r.overdue, 2);
  assert.equal(r.unknown, 0);
  assert.deepEqual(r.errors, [], 'reported overdue targets do not fail the step');
  assert.ok(!r.text.includes('secretorg/fresh'));
  assert.ok(r.text.includes(`secretorg/stale`) && r.text.includes(`last success: ${ago(25)}`));
  assert.ok(r.text.includes(`latest run: failure <${runUrl('stale', 2)}>`));
  assert.match(r.text, /secretorg\/never[\s\S]*last success: never[\s\S]*latest run: none/);
});

test('a disabled workflow is called out', async () => {
  const r = await watch([{ name: 'a', last: ago(99), state: 'disabled_inactivity' }]);
  assert.match(r.text, /workflow is disabled \(disabled_inactivity\)/);
});

test('nothing is sent when every target is healthy', async () => {
  const r = await watch([healthy('a'), healthy('b')]);
  assert.equal(r.sent.length, 0);
  assert.deepEqual([r.overdue, r.unknown, r.errors], [0, 0, []]);
});

test('unreadable targets are unknown, never healthy, and the rest are still checked', async () => {
  const broken = {
    forbidden: () => json(403, {}),
    nofile: (path) => (path ? json(404, {}) : null),
    offline: () => { throw new TypeError(`fetch failed https://api.github.com/repos/secretorg/offline ${TOKEN}`); },
    garbage: (path) => (path.endsWith('/runs') ? json(200, { message: 'huh' }) : null),
    baddate: (path) => (path.endsWith('/runs') ? json(200, { workflow_runs: [{ created_at: 'soon' }] }) : null),
    nobranch: (path) => (path ? null : json(200, {})),
    html: () => new Response('<html>', { status: 200 }),
  };
  const names = [...Object.keys(broken), 'missing', 'good'];
  const repos = names.slice(0, -2).map((name) => ({ name, last: ago(1), fail: broken[name] }));
  const r = await watch([...repos, healthy('good')], {
    targets: names.map((name) => line({ name })).join('\n'),
  });
  assert.equal(r.unknown, names.length - 1);
  assert.equal(r.overdue, 0);
  for (const name of names.slice(0, -1)) assert.ok(r.text.includes(`secretorg/${name}`), `alert should list ${name}`);
  assert.ok(!r.text.includes('secretorg/good'));
  assert.ok(r.errors.length > 0, 'unknown targets fail the step');
  assert.ok(r.logs.includes('target 9: healthy'));
});

test('an overdue target stays overdue when only the latest-run lookup fails', async () => {
  const r = await watch([{ name: 'a', last: ago(48), fail: (p, url) => (p.endsWith('/runs') && !url.searchParams.has('status') ? json(404, {}) : null) }]);
  assert.deepEqual([r.overdue, r.unknown], [1, 0]);
  assert.match(r.text, /latest run: could not be read/);
});

for (const [label, failure] of [
  ['500', () => json(500, {})],
  ['429', () => json(429, {}, { 'retry-after': '1' })],
  ['network', () => { throw new TypeError('reset'); }],
]) {
  test(`a transient ${label} is retried, a lasting one gives up after 3 tries`, async () => {
    let left = 2;
    const once = await watch([{ name: 'a', last: ago(1), fail: (p) => (!p && left-- > 0 ? failure() : null) }]);
    assert.deepEqual([once.unknown, once.errors], [0, []]);
    const always = await watch([{ name: 'a', last: ago(1), fail: failure }]);
    assert.equal(always.unknown, 1);
    assert.equal(always.calls.filter((c) => c.url.host === 'api.github.com').length, 3);
  });
}

test('a 404 is not retried', async () => {
  const r = await watch([], { targets: 'secretorg/gone x.yml 1' });
  assert.equal(r.calls.filter((c) => c.url.host === 'api.github.com').length, 1);
});

test('delivery waits for confirmation, disables mentions and does not follow redirects', async () => {
  const r = await watch([{ name: 'a', last: null }], { env: { DISCORD_WEBHOOK_URL: `${WEBHOOK}?thread_id=7` } });
  const post = r.calls.find((c) => c.url.host === 'discord.example');
  assert.equal(post.url.searchParams.get('wait'), 'true');
  assert.equal(post.url.searchParams.get('thread_id'), '7');
  assert.equal(post.init.redirect, 'error');
  assert.ok(post.init.signal instanceof AbortSignal);
  assert.deepEqual(r.sent[0].allowed_mentions, { parse: [] });
});

test('long alerts are split under 2000 characters and keep every target', async () => {
  const repos = Array.from({ length: 40 }, (_, i) => ({ name: `repo-${i}-end`, last: null }));
  const r = await watch(repos);
  assert.ok(r.sent.length > 1);
  for (const m of r.sent) assert.ok(m.content.length <= 2000, `${m.content.length} > 2000`);
  for (const { name } of repos) assert.ok(r.text.includes(`secretorg/${name}\``), `${name} was dropped`);
});

test('chunk fills a message to exactly the limit and no further', () => {
  assert.deepEqual(chunk(['aaaa', 'bbbb'], 9), ['aaaa\nbbbb']);
  assert.deepEqual(chunk(['aaaa', 'bbbbb'], 9), ['aaaa', 'bbbbb']);
});

for (const [label, discord] of [
  ['rejected', () => json(400, {})],
  ['unconfirmed (204)', () => new Response(null, { status: 204 })],
  ['redirected', () => { throw new TypeError(`redirect ${WEBHOOK}`); }],
]) {
  test(`${label} delivery fails the step and still tries every message`, async () => {
    const repos = Array.from({ length: 40 }, (_, i) => ({ name: `r${i}`, last: null }));
    let posts = 0;
    const r = await watch(repos, { discord: (...a) => { posts++; return discord(...a); } });
    assert.ok(r.errors.some((e) => /Discord delivery failed/.test(e)), r.logs);
    assert.ok(posts >= 2);
    assert.ok(!r.logs.includes('SECRETHOOK'));
  });
}

test('a rate-limited delivery is retried and succeeds', async () => {
  let first = true;
  const r = await watch([{ name: 'a', last: null }], {
    discord: () => { if (!first) return json(200, { id: '1' }); first = false; return json(429, {}, { 'retry-after': '1' }); },
  });
  assert.deepEqual(r.errors, []);
});

test('empty TARGETS fails without sending', async () => {
  for (const targets of ['', '\n# only a comment\n']) {
    const r = await watch([], { targets });
    assert.ok(r.errors.length, `expected failure for ${JSON.stringify(targets)}`);
    assert.equal(r.calls.length, 0);
  }
});

test('a malformed line fails the step, is alerted as unknown, and the others are checked', async () => {
  const r = await watch([{ name: 'a', last: null }], { targets: `secretorg/typo file.yml soon\n${line({ name: 'a' })}` });
  assert.deepEqual([r.overdue, r.unknown], [1, 1]);
  assert.match(r.text, /TARGETS line 1 is malformed/);
  assert.ok(r.text.includes('secretorg/a`'));
  assert.ok(r.errors.length);
  assert.ok(!r.logs.includes('typo'));
});

test('parseTargets accepts comments and rejects bad fields', () => {
  assert.deepEqual(parseTargets('# c\n\n o/r  w.yaml  1.5 # note\r\n'), [{ position: 1, line: 3, repo: 'o/r', file: 'w.yaml', maxHours: 1.5 }]);
  for (const bad of ['o/r w.yml', 'o/r w.yml 0', 'o/r w.yml -1', 'o/r w.yml 1e3', 'o/.. w.yml 1', 'o/r ../w.yml 1', 'o/r w.sh 1', 'o w.yml 1', 'o/r w.yml 1 extra']) {
    assert.equal(parseTargets(bad)[0].malformed, true, bad);
  }
});

test('missing or invalid credentials fail without leaking', async () => {
  for (const env of [{ GH_TOKEN: '' }, { DISCORD_WEBHOOK_URL: '' }, { DISCORD_WEBHOOK_URL: 'SECRETHOOK not a url' }, { DISCORD_WEBHOOK_URL: 'http://discord.example/SECRETHOOK' }]) {
    const r = await watch([healthy('a')], { env });
    assert.ok(r.errors.length, JSON.stringify(Object.keys(env)));
    assert.equal(r.calls.length, 0);
    assert.ok(!r.logs.includes('SECRETHOOK'));
  }
});

test('token, webhook and targets are masked and never logged', async () => {
  const r = await watch([
    { name: 'private-a', last: null },
    { name: 'private-b', fail: () => { throw new Error(`boom ${TOKEN} ${WEBHOOK} secretorg/private-b`); } },
    healthy('private-c'),
  ], { discord: () => { throw new Error(`cannot reach ${WEBHOOK}`); } });
  assert.doesNotMatch(r.logs, /secretorg|private-|SECRET|https?:/);
  for (const value of [TOKEN, WEBHOOK, 'secretorg/private-a']) assert.ok(r.masks.includes(value));
});

/** Runs the real entry point, so stdout, stderr and the runner files are what CI would see. */
async function cli(entry, { targets, webhookStatus = 200, token = TOKEN }) {
  const posts = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const reply = (status, data) => { res.writeHead(status); res.end(JSON.stringify(data)); };
      if (req.method === 'POST') { posts.push(JSON.parse(body)); return reply(webhookStatus, { id: '1' }); }
      if (req.url.includes('/gone')) return reply(404, { message: `Not Found ${req.url}` });
      if (req.url.includes('/runs')) return reply(200, { workflow_runs: [] });
      return reply(200, { default_branch: 'main', state: 'active' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), 'watchdog-'));
  const files = { GITHUB_OUTPUT: join(dir, 'out'), GITHUB_STEP_SUMMARY: join(dir, 'summary') };
  for (const file of Object.values(files)) writeFileSync(file, '');
  const child = spawn(process.execPath, [fileURLToPath(new URL(entry, import.meta.url))], {
    env: { ...files, GITHUB_API_URL: base, TARGETS: targets, GH_TOKEN: token, DISCORD_WEBHOOK_URL: `${base}/api/webhooks/1/SECRETHOOK` },
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  const output = readFileSync(files.GITHUB_OUTPUT, 'utf8');
  const summary = readFileSync(files.GITHUB_STEP_SUMMARY, 'utf8');
  rmSync(dir, { recursive: true, force: true });
  server.close();
  // The runner consumes add-mask commands and never prints them.
  const visible = log.split('\n').filter((l) => !l.startsWith('::add-mask::')).join('\n');
  return { code, posts, output, everything: `${visible}\n${output}\n${summary}` };
}

for (const entry of ['./index.js', '../dist/index.js']) {
  const targets = 'secretorg/private-a nightly-secret.yml 24\nsecretorg/gone other-secret.yml 24';
  const LEAK = /secretorg|private-a|nightly-secret|other-secret|SECRET|\/api\/webhooks|\/repos\//;

  test(`${entry}: end to end, outputs counts and leaks nothing on error paths`, async () => {
    const ok = await cli(entry, { targets: targets.split('\n')[0] });
    assert.equal(ok.code, 0, ok.everything);
    assert.equal(ok.posts.length, 1);
    assert.match(ok.output, /OVERDUE_COUNT<<\S+\n1\n/);
    assert.match(ok.output, /UNKNOWN_COUNT<<\S+\n0\n/);
    assert.doesNotMatch(ok.everything, LEAK);

    for (const options of [
      { targets },
      { targets, webhookStatus: 500 },
      { targets, token: `${TOKEN}\nsecond-line` },
      { targets: 'secretorg/private-a nightly-secret.yml never' },
    ]) {
      const bad = await cli(entry, options);
      assert.equal(bad.code, 1, bad.everything);
      assert.doesNotMatch(bad.everything, LEAK);
    }
  });
}

// Node resolves symlinks for the module it loads but not for argv[1].
test('the built action still runs when its directory is a symlink', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'watchdog-link-'));
  const link = join(dir, 'action');
  symlinkSync(fileURLToPath(new URL('..', import.meta.url)), link, 'dir');
  const child = spawn(process.execPath, [join(link, 'dist/index.js')], { env: { TARGETS: '' } });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  rmSync(dir, { recursive: true, force: true });
  assert.equal(code, 1, `expected exit 1 for empty TARGETS via a symlink, got ${code}: ${JSON.stringify(log)}`);
  assert.match(log, /TARGETS is empty/);
});
