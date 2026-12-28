// Real Chromium and real @lhci/cli against a local fixture server, so the
// manifest handling and the scratch-directory behavior are proven against
// what lhci actually writes, not what a mock assumes. Needs npm access for
// `npx @lhci/cli` and a Playwright Chromium (`npx playwright install chromium`).
//
// ci.yml installs Chromium for this action's test job, so this runs there too.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer } from 'http';
import { execFileSync, spawnSync } from 'child_process';
import { connect } from 'net';
import { parse } from 'yaml';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('@actions/core', () => ({
  setOutput: vi.fn(),
  setFailed: vi.fn(),
  notice: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));

import * as core from '@actions/core';
import { run } from './index.js';

// No <title>, no meta description, no lang: misses seo and accessibility on
// every form factor, which is all the test needs from a "bad" page.
const BAD_PAGE = '<!doctype html><html><body><h1>fixture</h1></body></html>';
const GOOD_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>fixture</title><meta name="description" content="A fixture page for the lighthouse action tests."></head>
<body><main><h1>fixture</h1></main></body></html>`;

describe('lighthouse action (real lhci)', () => {
  let server;
  let baseUrl;

  beforeAll(async () => {
    server = createServer((req, res) => {
      // Lighthouse's robots-txt audit fails on an HTML 200 for /robots.txt.
      if (req.url === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('User-agent: *\nAllow: /\n');
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(req.url === '/bad' ? BAD_PAGE : GOOD_PAGE);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(() => server.close());

  it('audits two routes at both form factors, runs RUNS times each, and leaves the checkout clean', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'lh-int-'));
    execFileSync('git', ['init', '-q'], { cwd: workspace });

    await run({
      BASE_URL: baseUrl,
      ROUTES: '/ /bad',
      RUNS: '2',
      MIN_PERFORMANCE: '0',
      MIN_ACCESSIBILITY: '0',
      MIN_BEST_PRACTICES: '0',
      MIN_SEO: '0.99',
      RESULTS_DIR: 'results',
      GITHUB_WORKSPACE: workspace,
    }, {});

    const outputs = Object.fromEntries(core.setOutput.mock.calls);
    const results = JSON.parse(outputs.LIGHTHOUSE_RESULTS);

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(results.map((r) => `${r.formFactor} ${r.url.replace(baseUrl, '')}`)).toEqual([
      'mobile /', 'mobile /bad', 'desktop /', 'desktop /bad',
    ]);
    expect(results.map((r) => r.passed)).toEqual([true, false, true, false]);
    expect(outputs.ASSERTION_FAILURES).toMatch(/mobile .*\/bad: seo \d(\.\d+)? is below the floor of 0\.99/);
    expect(outputs.ASSERTION_FAILURES).toMatch(/desktop .*\/bad: seo/);

    for (const factor of ['mobile', 'desktop']) {
      const reports = readdirSync(join(workspace, 'results', factor)).filter((f) => /\.report\.json$/.test(f));
      expect(reports, `lhr files in results/${factor}`).toHaveLength(4); // 2 routes x 2 runs
      const lhr = JSON.parse(readFileSync(join(workspace, 'results', factor, reports[0]), 'utf-8'));
      expect(lhr.configSettings.formFactor).toBe(factor);
    }

    // Only the results dir may appear in the caller's checkout.
    expect(readdirSync(workspace).filter((f) => f !== '.git')).toEqual(['results']);
  }, 300000);
});

// A tiny project the action builds and serves itself.
const BUILD = `require('fs').mkdirSync('dist', { recursive: true });
require('fs').writeFileSync('dist/index.html', ${JSON.stringify(GOOD_PAGE)});`;
const SERVER = `const { readFileSync } = require('fs');
require('http').createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': req.url === '/robots.txt' ? 'text/plain' : 'text/html' });
  res.end(req.url === '/robots.txt' ? 'User-agent: *\\nAllow: /\\n' : readFileSync('dist/index.html'));
}).listen(process.argv[2], '127.0.0.1', () => { if (process.argv[3] !== 'quiet') console.log('Local: up'); });`;

const listening = (port) =>
  new Promise((done) => {
    const socket = connect(port, '127.0.0.1');
    socket.on('connect', () => { socket.destroy(); done(true); });
    socket.on('error', () => done(false));
  });

describe('lighthouse action builds and serves the site (real lhci)', () => {
  const PORT = 41750;
  const buildStep = parse(readFileSync(new URL('./action.yml', import.meta.url), 'utf-8')).runs.steps.find(
    (s) => s.name === 'Build the site',
  );

  const project = () => {
    const workspace = mkdtempSync(join(tmpdir(), 'lh-serve-'));
    mkdirSync(join(workspace, 'site'));
    writeFileSync(join(workspace, 'site', 'build.js'), BUILD);
    writeFileSync(join(workspace, 'site', 'server.js'), SERVER);
    const built = spawnSync('bash', ['-eo', 'pipefail', '-c', buildStep.run], {
      cwd: workspace,
      env: { PATH: process.env.PATH, WORKING_DIRECTORY: 'site', BUILD_COMMAND: 'node build.js' },
    });
    expect(built.status).toBe(0);
    return workspace;
  };

  const audit = async (workspace, overrides = {}) => {
    vi.clearAllMocks();
    await run({
      ROUTES: '/',
      RUNS: '1',
      FORM_FACTORS: 'mobile desktop',
      MIN_PERFORMANCE: '0',
      WORKING_DIRECTORY: 'site',
      // `sleep` keeps a second process under the shell, so the kill has a tree to take down.
      SERVER_COMMAND: `{ sleep 600 & node server.js ${PORT}; }`,
      SERVER_READY_PATTERN: 'Local',
      PORT: String(PORT),
      RESULTS_DIR: 'results',
      GITHUB_WORKSPACE: workspace,
      ...overrides,
    }, {});
    return Object.fromEntries(core.setOutput.mock.calls);
  };

  it('serves on PORT for both form factors and leaves nothing listening after a passing run', async () => {
    const outputs = await audit(project());
    expect(core.setFailed).not.toHaveBeenCalled();
    expect(JSON.parse(outputs.LIGHTHOUSE_RESULTS).map((r) => r.url)).toEqual(Array(2).fill(`http://127.0.0.1:${PORT}/`));
    expect(await listening(PORT)).toBe(false);
  }, 300000);

  it('leaves nothing listening after a run that misses a floor', async () => {
    // A floor of 1 on a page with no <main> landmark or description cannot pass.
    const workspace = project();
    writeFileSync(join(workspace, 'site', 'dist', 'index.html'), BAD_PAGE);
    const outputs = await audit(workspace, { MIN_SEO: '1' });
    expect(outputs.ASSERTION_FAILURES).toMatch(/seo/);
    expect(await listening(PORT)).toBe(false);
  }, 300000);

  it('fails after the timeout, naming the pattern, with no reports and no server left', async () => {
    const workspace = project();
    const started = Date.now();
    // lhci is mid-audit when the timeout kills it, and Chrome runs in its own
    // process group, so look for it by a flag nothing else passes.
    const marker = `--lh-test-${process.pid}-${started}`;
    await audit(workspace, {
      SERVER_COMMAND: `node server.js ${PORT} quiet`,
      SERVER_READY_TIMEOUT: '3000',
      CHROME_FLAGS: `--no-sandbox --headless=new ${marker}`,
    });
    const survivors = () => spawnSync('pgrep', ['-af', '--', marker], { encoding: 'utf-8' }).stdout.trim();
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/SERVER_READY_PATTERN "Local" within 3000 ms/));
    expect(Date.now() - started).toBeLessThan(30000);
    expect(existsSync(join(workspace, 'results', 'mobile', 'manifest.json'))).toBe(false);
    expect(await listening(PORT)).toBe(false);
    await vi.waitFor(() => expect(survivors()).toBe(''), { timeout: 5000 });
  }, 300000);
});
