// Real Chromium and the real @axe-core/playwright, unlike index.test.js's
// mocked runAxeSelfDriven tests. Those mocks proved the call plumbing but not
// that a page from a browser.newPage()-style context actually satisfies
// AxeBuilder.analyze(). The regression in issue #27 only surfaced against
// the real package, where analyze() opens its own blank page via
// page.context().newPage(), and Playwright refuses that on an owned,
// single-page context ("Please use browser.newContext()"). This file guards
// against that regression coming back.
//
// ci.yml installs Chromium for this action's test job, so this runs there
// too. It serves its own fixture page on 127.0.0.1 and hits nothing outside
// the runner. Locally, run `npx playwright install chromium` once.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import AxeBuilder from '@axe-core/playwright';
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

// Dark text on the default white passes. Under a dark scheme the background goes
// near black and the same text fails contrast.
const DARK_ONLY_HTML = `<!doctype html>
<html lang="en">
  <head>
    <title>dark only contrast fixture</title>
    <style>
      body { background: #fff; color: #222; }
      @media (prefers-color-scheme: dark) { body { background: #111; } }
    </style>
  </head>
  <body>
    <main>
      <h1>dark only contrast fixture</h1>
      <p>This paragraph is only readable in the light scheme.</p>
    </main>
  </body>
</html>`;

const PAGES = { '/target-size': TARGET_SIZE_HTML, '/dark-only': DARK_ONLY_HTML };

describe('runAxeSelfDriven (real browser)', () => {
  let server;
  let baseUrl;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(PAGES[req.url] ?? FIXTURE_HTML);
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

  it('reports a dark scheme only contrast failure under dark and not light', async () => {
    const entries = await runAxeSelfDriven(baseUrl, ['/dark-only'], DEFAULT_TAGS, {
      colorSchemes: ['light', 'dark'],
    });

    expect(entries.map((e) => [e.variant, e.violations.map((v) => v.id)])).toEqual([
      ['light', []],
      ['dark', ['color-contrast']],
    ]);
  }, 30000);

  it('sizes the page to the requested viewport', async () => {
    const sizes = [];
    const spy = vi.spyOn(AxeBuilder.prototype, 'analyze').mockImplementation(async function () {
      sizes.push(this.page.viewportSize());
      return { violations: [] };
    });
    try {
      await runAxeSelfDriven(baseUrl, ['/'], DEFAULT_TAGS, {
        viewports: [{ name: 'phone', width: 390, height: 844 }],
      });
    } finally {
      spy.mockRestore();
    }

    expect(sizes).toEqual([{ width: 390, height: 844 }]);
  }, 30000);
});
