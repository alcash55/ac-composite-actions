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

// Starts low contrast and turns readable after 3 s, past the 500 ms of quiet
// that network idle already waits for. The data attribute is what WAIT_FOR
// watches, set once the text has its final color.
const FADING_HTML = `<!doctype html>
<html lang="en">
  <head><title>fading fixture</title></head>
  <body style="background:#fff">
    <main>
      <h1>fading fixture</h1>
      <p id="text" style="color:#ddd">This paragraph fades in.</p>
    </main>
    <script>
      setTimeout(() => {
        const text = document.getElementById('text');
        text.style.color = '#222';
        text.dataset.ready = '1';
      }, 3000);
    </script>
  </body>
</html>`;

// The same fade under a policy that forbids eval, with its script in a file.
const STRICT_CSP = "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'";
const STRICT_CSP_HTML = FADING_HTML.replace(/<script>[\s\S]*<\/script>/, '<script src="/fade.js"></script>');
const FADE_JS = `setTimeout(() => {
  const text = document.getElementById('text');
  text.style.color = '#222';
  window.ready = true;
}, 3000);`;

const PAGES = {
  '/target-size': TARGET_SIZE_HTML,
  '/dark-only': DARK_ONLY_HTML,
  '/fading': FADING_HTML,
  '/strict-csp': STRICT_CSP_HTML,
};

describe('runAxeSelfDriven (real browser)', () => {
  let server;
  let baseUrl;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/fade.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript' });
        return res.end(FADE_JS);
      }
      res.writeHead(200, {
        'Content-Type': 'text/html',
        ...(req.url === '/strict-csp' && { 'Content-Security-Policy': STRICT_CSP }),
      });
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

  it('scans after WAIT_FOR is true, not mid-fade', async () => {
    const ids = async (waitFor) =>
      (await runAxeSelfDriven(baseUrl, ['/fading'], DEFAULT_TAGS, { waitFor }))[0].violations.map((v) => v.id);

    expect(await ids(''), 'without WAIT_FOR').toEqual(['color-contrast']);
    expect(await ids('document.querySelector("#text").dataset.ready === "1"'), 'with WAIT_FOR').toEqual([]);
  }, 30000);

  // Each of these is truthy as a value while the page is still mid-fade.
  it.each([
    ['an arrow function', '() => window.ready === true'],
    ['an async arrow function', 'async () => window.ready === true'],
    ['a function expression', 'function () { return window.ready === true; }'],
    ['an expression ending in a semicolon', 'window.ready === true;'],
    ['a promise of a boolean', 'Promise.resolve(window.ready === true)'],
  ])(
    'waits on a strict CSP page for %s',
    async (_, waitFor) => {
      const [entry] = await runAxeSelfDriven(baseUrl, ['/strict-csp'], DEFAULT_TAGS, { waitFor });

      expect(entry.violations.map((v) => v.id), `violations after WAIT_FOR \`${waitFor}\``).toEqual([]);
    },
    30000
  );

  it('blocks requests to a second origin and keeps the BASE_URL origin', async () => {
    const hits = { external: 0, local: 0 };
    const listen = (handler) =>
      new Promise((resolve) => {
        const s = createServer(handler);
        s.listen(0, '127.0.0.1', () => resolve(s));
      });
    const external = await listen((req, res) => {
      hits.external += 1;
      res.end('');
    });
    const app = await listen((req, res) => {
      if (req.url === '/local.js') {
        hits.local += 1;
        return res.end('');
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html lang="en"><head><title>t</title>
        <script src="/local.js"></script>
        <script src="http://127.0.0.1:${external.address().port}/ext.js"></script>
        </head><body><main><h1>t</h1></main></body></html>`);
    });

    try {
      await runAxeSelfDriven(`http://127.0.0.1:${app.address().port}`, ['/'], DEFAULT_TAGS, { blockExternal: true });
    } finally {
      app.close();
      external.close();
    }

    expect(hits, 'requests that reached each server').toEqual({ external: 0, local: 1 });
  }, 30000);
});
