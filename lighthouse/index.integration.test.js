// Real Chromium and real @lhci/cli against a local fixture server, so the
// manifest handling and the scratch-directory behavior are proven against
// what lhci actually writes, not what a mock assumes. Needs npm access for
// `npx @lhci/cli` and a Playwright Chromium (`npx playwright install chromium`).
//
// Skipped in CI: ci.yml installs no browser for the test job.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer } from 'http';
import { execFileSync } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'fs';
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

describe.skipIf(process.env.CI)('lighthouse action (real lhci)', () => {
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
