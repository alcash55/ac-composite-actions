// Real Chromium and the real @axe-core/playwright, unlike index.test.js's
// mocked runAxeSelfDriven tests. Those mocks proved the call plumbing but not
// that a page from a browser.newPage()-style context actually satisfies
// AxeBuilder.analyze(). The regression in issue #27 only surfaced against
// the real package, where analyze() opens its own blank page via
// page.context().newPage(), and Playwright refuses that on an owned,
// single-page context ("Please use browser.newContext()"). This file guards
// against that regression coming back.
//
// Skipped in CI: ci.yml never installs a browser for this action's test job
// (its own header says the suite should never hit anything real), so
// Chromium is not available there. Run this locally with
// `npx playwright install chromium` done once, via `yarn test`.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'http';
import { DEFAULT_TAGS, runAxeSelfDriven } from './index.js';

const FIXTURE_HTML = `<!doctype html>
<html>
  <head><title>axe-check fixture</title></head>
  <body>
    <img src="missing-alt.png">
    <h1>axe-check fixture page</h1>
  </body>
</html>`;

// Only violation is target-size (wcag22aa, in axe-core 4.13 and 4.14): two
// 10px links with no spacing. Alt text, lang, title and landmarks are all valid.
const TARGET_SIZE_HTML = `<!doctype html>
<html lang="en">
  <head><title>target size fixture</title></head>
  <body>
    <main>
      <h1>target size fixture</h1>
      <div style="display:flex">
        <a href="#a" style="display:block;width:10px;height:10px;background:#000" aria-label="first"></a><a href="#b" style="display:block;width:10px;height:10px;background:#000" aria-label="second"></a>
      </div>
    </main>
  </body>
</html>`;

describe.skipIf(process.env.CI)('runAxeSelfDriven (real browser)', () => {
  let server;
  let baseUrl;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(req.url === '/target-size' ? TARGET_SIZE_HTML : FIXTURE_HTML);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(() => {
    server.close();
  });

  it('drives a real page and reports the fixture violation without throwing', async () => {
    const entries = await runAxeSelfDriven(baseUrl, ['/'], ['wcag2a', 'wcag2aa']);

    expect(entries).toHaveLength(1);
    expect(entries[0].route).toBe('/');
    expect(entries[0].violations.some((v) => v.id === 'image-alt')).toBe(true);
  }, 30000);

  it('reports a WCAG 2.2 AA only violation under the default tags', async () => {
    const entries = await runAxeSelfDriven(baseUrl, ['/target-size'], DEFAULT_TAGS);

    expect(
      entries[0].violations.map((v) => v.id),
      'rule ids reported for /target-size with DEFAULT_TAGS'
    ).toEqual(['target-size']);
  }, 30000);

  it('does not report it when the caller passes only wcag2a,wcag2aa', async () => {
    const entries = await runAxeSelfDriven(baseUrl, ['/target-size'], ['wcag2a', 'wcag2aa']);

    expect(
      entries[0].violations.map((v) => v.id),
      'rule ids reported for /target-size with TAGS=wcag2a,wcag2aa'
    ).toEqual([]);
  }, 30000);
});
