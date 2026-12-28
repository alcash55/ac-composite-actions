import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { parse } from 'yaml';
import { fileURLToPath } from 'url';
import { execFileSync, spawnSync } from 'child_process';
import {
  actionSourceFiles,
  declaredOutputNames,
  outputContractProblems,
  scanSetOutputCalls,
} from '../../test-support/output-contract.js';

vi.mock('@actions/core', () => ({
  setOutput: vi.fn(),
  setFailed: vi.fn(),
  notice: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
  summary: { addRaw: vi.fn().mockReturnThis(), write: vi.fn() },
}));

// Only exercised by runAxeSelfDriven — every other test in this file never
// touches a browser, so the mocks just have to exist, not do anything
// useful by default.
const mockAnalyze = vi.fn();
const mockPage = {
  goto: vi.fn(),
  waitForLoadState: vi.fn(),
  waitForFunction: vi.fn(),
};
const mockContext = {
  newPage: vi.fn(() => mockPage),
  close: vi.fn(),
  route: vi.fn(),
  routeWebSocket: vi.fn(),
};
const mockBrowser = {
  newContext: vi.fn(() => mockContext),
  close: vi.fn(),
  isConnected: vi.fn(() => true),
};
vi.mock('playwright', () => ({
  chromium: { launch: vi.fn(() => mockBrowser) },
}));
vi.mock('@axe-core/playwright', () => ({
  default: vi.fn().mockImplementation(() => ({
    withTags: vi.fn().mockReturnThis(),
    analyze: mockAnalyze,
  })),
}));

import * as core from '@actions/core';
import { chromium } from 'playwright';
import {
  DEFAULT_TAGS,
  readConfig,
  loadResultsEntries,
  runAxeSelfDriven,
  NETWORK_IDLE_TIMEOUT_MS,
  summarizeViolations,
  summaryMarkdown,
  MAX_SELECTORS_PER_VIOLATION,
  run,
  parseViewports,
  parseColorSchemes,
} from './index.js';

const VIOLATION = {
  id: 'image-alt',
  impact: 'critical',
  help: 'Images must have alternate text',
  helpUrl: 'https://dequeuniversity.com/rules/axe/image-alt',
  nodes: [{ target: ['img'] }],
};

let tmpDir;

beforeEach(() => {
  vi.clearAllMocks();
  mockPage.goto.mockResolvedValue(undefined);
  mockPage.waitForLoadState.mockResolvedValue(undefined);
  mockAnalyze.mockResolvedValue({ violations: [] });
  tmpDir = mkdtempSync(join(tmpdir(), 'axe-check-test-'));
});

// --- The output-name contract: action.yml's `value:` references the name
// index.js must set. If the two drift, the output is silently always empty
// — exactly the SPELL_ERRORS/CSPELL_ERRORS mismatch a previous sprint fixed
// in the spellcheck action, checked here the same way. ---
describe('action.yml <-> index.js output contract', () => {
  it('declares every output the code sets, and sets every output action.yml declares', () => {
    const doc = parse(readFileSync(new URL('./action.yml', import.meta.url), 'utf-8'));

    expect(declaredOutputNames(doc)).not.toHaveLength(0);

    const scan = scanSetOutputCalls(actionSourceFiles(fileURLToPath(new URL('.', import.meta.url))));

    expect(outputContractProblems({ action: 'accessibility/axe-check', doc, scan })).toEqual([]);
  });
});

// --- The entry-point contract: the step that sets AXE_VIOLATIONS must
// actually run this file. Yarn Classic reserves "check" as a built-in
// (its own package.json/yarn.lock integrity checker), which shadowed the
// same-named package.json script and meant `yarn check` ran yarn's own
// checker instead of index.js on every invocation since the action's first
// commit — this is exactly what would have caught it. ---
describe('action.yml run step invokes the entry point', () => {
  it('the step that produces AXE_VIOLATIONS calls node index.js directly', () => {
    const doc = parse(readFileSync(new URL('./action.yml', import.meta.url), 'utf-8'));
    const stepId = doc.outputs.AXE_VIOLATIONS.value.match(/steps\.([\w-]+)\.outputs/)[1];
    const step = doc.runs.steps.find((s) => s.id === stepId);

    expect(step, `no step with id "${stepId}" found in action.yml`).toBeTruthy();
    expect(step.run).toMatch(/\bnode\s+index\.js\b/);
  });
});

// The default lives in three files. A drift means a caller who omits TAGS gets
// a different rule set depending on whether it uses the action or the workflow.
describe('TAGS default parity', () => {
  const root = new URL('../../', import.meta.url);
  const expected = DEFAULT_TAGS.join(',');

  it('action.yml defaults TAGS to DEFAULT_TAGS', () => {
    const doc = parse(readFileSync(new URL('./action.yml', import.meta.url), 'utf-8'));
    expect(doc.inputs.TAGS.default, 'action.yml inputs.TAGS.default').toBe(expected);
  });

  it('accessibility-analysis.yml defaults TAGS to DEFAULT_TAGS', () => {
    const doc = parse(
      readFileSync(new URL('.github/workflows/accessibility-analysis.yml', root), 'utf-8')
    );
    expect(doc.on.workflow_call.inputs.TAGS.default, 'workflow inputs.TAGS.default').toBe(expected);
  });
});

describe('readConfig', () => {
  it('accepts RESULTS_PATH alone', () => {
    const config = readConfig({ RESULTS_PATH: 'axe-results.json' });
    expect(config.resultsPath).toBe('axe-results.json');
  });

  it('accepts BASE_URL + ROUTES alone', () => {
    const config = readConfig({ BASE_URL: 'https://example.com', ROUTES: '/ /about' });
    expect(config.baseUrl).toBe('https://example.com');
    expect(config.routes).toEqual(['/', '/about']);
  });

  it('defaults TAGS to the five WCAG tags Portfolio runs', () => {
    const config = readConfig({ RESULTS_PATH: 'axe-results.json' });
    expect(config.tags).toEqual(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']);
  });

  it('leaves a caller-supplied TAGS untouched', () => {
    const config = readConfig({ RESULTS_PATH: 'axe-results.json', TAGS: 'wcag2a,wcag2aa' });
    expect(config.tags).toEqual(['wcag2a', 'wcag2aa']);
  });

  it('splits a custom TAGS list', () => {
    const config = readConfig({ RESULTS_PATH: 'axe-results.json', TAGS: 'wcag2a, best-practice' });
    expect(config.tags).toEqual(['wcag2a', 'best-practice']);
  });

  it('throws when neither RESULTS_PATH nor BASE_URL+ROUTES is set', () => {
    expect(() => readConfig({})).toThrow(/Needs either RESULTS_PATH/);
  });

  it('throws when BASE_URL is set but ROUTES is empty', () => {
    expect(() => readConfig({ BASE_URL: 'https://example.com' })).toThrow(/Needs either RESULTS_PATH/);
  });

  it('throws when ROUTES is set but BASE_URL is empty', () => {
    expect(() => readConfig({ ROUTES: '/' })).toThrow(/Needs either RESULTS_PATH/);
  });
});

describe('RESULTS_PATH together with BASE_URL', () => {
  const FILE = [
    { route: '/contact', variant: 'contact-errors, phone, dark', violations: [VIOLATION] },
    { route: '/', violations: [] },
  ];
  const NAMES = ['RESULTS_PATH', 'BASE_URL', 'ROUTES', 'GITHUB_WORKSPACE'];
  let saved;

  beforeEach(() => {
    saved = NAMES.map((name) => [name, process.env[name]]);
    process.env.GITHUB_WORKSPACE = tmpDir;
    process.env.RESULTS_PATH = 'axe-results.json';
    process.env.BASE_URL = 'https://example.com';
    process.env.ROUTES = '/';
  });

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const writeResults = (entries) => writeFileSync(join(tmpDir, 'axe-results.json'), JSON.stringify(entries));

  it('outputs self-driven entries, then file entries with their variants, without deduping', async () => {
    writeResults(FILE);

    const entries = await run();

    expect(entries).toEqual([{ route: '/', violations: [] }, ...FILE]);
    expect(core.setOutput).toHaveBeenCalledWith('AXE_VIOLATIONS', JSON.stringify(entries));
  });

  it('fails on an empty results file before launching the browser', async () => {
    writeResults([]);

    await expect(run()).rejects.toThrow('axe-results.json lists no routes');
    expect(chromium.launch).not.toHaveBeenCalled();
    expect(core.setOutput).not.toHaveBeenCalled();
  });

  it.each([
    ['BASE_URL', 'ROUTES'],
    ['ROUTES', 'BASE_URL'],
  ])('with %s but no %s, checks the file alone and warns', async (present, missing) => {
    writeResults(FILE);
    delete process.env[missing];

    await expect(run()).resolves.toEqual(FILE);
    expect(chromium.launch).not.toHaveBeenCalled();
    expect(core.warning).toHaveBeenCalledWith(
      `${present} is set without ${missing}, so only the RESULTS_PATH entries are checked.`
    );
  });
});

describe('loadResultsEntries', () => {
  it('loads a valid results file', () => {
    const filePath = join(tmpDir, 'axe-results.json');
    writeFileSync(filePath, JSON.stringify([{ route: '/', violations: [VIOLATION] }]));

    expect(loadResultsEntries(filePath)).toEqual([{ route: '/', violations: [VIOLATION] }]);
  });

  it('throws when the file is not a JSON array', () => {
    const filePath = join(tmpDir, 'axe-results.json');
    writeFileSync(filePath, JSON.stringify({ route: '/', violations: [] }));

    expect(() => loadResultsEntries(filePath)).toThrow(/must contain a JSON array/);
  });

  it('throws when an entry is missing "route"', () => {
    const filePath = join(tmpDir, 'axe-results.json');
    writeFileSync(filePath, JSON.stringify([{ violations: [] }]));

    expect(() => loadResultsEntries(filePath)).toThrow(/missing "route"/);
  });

  it('throws when an entry is missing a "violations" array', () => {
    const filePath = join(tmpDir, 'axe-results.json');
    writeFileSync(filePath, JSON.stringify([{ route: '/' }]));

    expect(() => loadResultsEntries(filePath)).toThrow(/missing a "violations" array/);
  });
});

describe('variant labels', () => {
  const load = (entries) => {
    const filePath = join(tmpDir, 'axe-results.json');
    writeFileSync(filePath, JSON.stringify(entries));
    return loadResultsEntries(filePath);
  };

  it('passes a string variant through and adds no key to an entry without one', () => {
    const input = [
      { route: '/contact', variant: 'phone, dark', violations: [] },
      { route: '/', violations: [] },
    ];
    expect(JSON.stringify(load(input))).toBe(JSON.stringify(input));
  });

  it.each([7, { a: 1 }, null])('rejects variant %j, naming the entry index and route', (variant) => {
    expect(() => load([{ route: '/', violations: [] }, { route: '/contact', variant, violations: [] }])).toThrow(
      /Entry 1 \(\/contact\).*"variant" must be a string/
    );
  });

  it('leaves the log and summary of entries without a variant byte for byte as before', () => {
    const entries = [{ route: '/', violations: [VIOLATION] }];
    expect(summarizeViolations(entries)).toBe(
      'Route /:\n  - image-alt: img -- [critical] Images must have alternate text (https://dequeuniversity.com/rules/axe/image-alt)'
    );
    expect(summaryMarkdown(entries)).toBe('## Axe accessibility violations\n\n### `/`\n\n- `image-alt`: `img`\n');
  });

  it('shows the variant next to the route in the run log and job summary', async () => {
    writeFileSync(
      join(tmpDir, 'axe-results.json'),
      JSON.stringify([
        { route: '/contact', variant: 'phone, dark', violations: [VIOLATION] },
        { route: '/', variant: 'desktop\n::error::x', violations: [] },
      ])
    );
    process.env.GITHUB_WORKSPACE = tmpDir;
    process.env.RESULTS_PATH = 'axe-results.json';
    process.env.GITHUB_STEP_SUMMARY = join(tmpDir, 'summary.md');

    await run();
    delete process.env.RESULTS_PATH;
    delete process.env.GITHUB_STEP_SUMMARY;

    const info = core.info.mock.calls.map(([line]) => line);
    expect(info).toContain('No axe violations for / (desktop ::error::x)');
    expect(info.join('\n')).toContain('Route /contact (phone, dark):');
    expect(core.warning).toHaveBeenCalledWith('1 axe violation(s) for /contact (phone, dark)');
    expect(core.summary.addRaw.mock.calls[0][0]).toContain('### `/contact` (`phone, dark`)');
  });
});

describe('runAxeSelfDriven', () => {
  it('navigates to each route and collects analyze() results', async () => {
    mockAnalyze
      .mockResolvedValueOnce({ violations: [] })
      .mockResolvedValueOnce({ violations: [VIOLATION] });

    const entries = await runAxeSelfDriven('https://example.com', ['/', '/about'], ['wcag2a']);

    expect(mockPage.goto).toHaveBeenNthCalledWith(1, 'https://example.com/', { waitUntil: 'load' });
    expect(mockPage.goto).toHaveBeenNthCalledWith(2, 'https://example.com/about', { waitUntil: 'load' });
    expect(mockPage.waitForLoadState).toHaveBeenCalledWith('networkidle', { timeout: NETWORK_IDLE_TIMEOUT_MS });
    expect(entries).toEqual([
      { route: '/', violations: [] },
      { route: '/about', violations: [VIOLATION] },
    ]);
  });

  // A dedicated context per route, not one page shared for the whole run.
  // See the comment on runAxeSelfDriven itself for why browser.newPage()
  // does not work here.
  it('opens a fresh context per route and closes each one', async () => {
    mockAnalyze.mockResolvedValue({ violations: [] });

    await runAxeSelfDriven('https://example.com', ['/', '/about'], ['wcag2a']);

    expect(mockBrowser.newContext).toHaveBeenCalledTimes(2);
    expect(mockContext.close).toHaveBeenCalledTimes(2);
  });

  // A page that polls never goes network-idle. It still gets scanned, with a
  // warning, instead of failing the whole check.
  it('scans a page that never goes network-idle and warns about it', async () => {
    const timeout = Object.assign(new Error('Timeout 10000ms exceeded'), { name: 'TimeoutError' });
    mockPage.waitForLoadState.mockRejectedValueOnce(timeout);
    mockAnalyze.mockResolvedValueOnce({ violations: [VIOLATION] });

    const entries = await runAxeSelfDriven('https://example.com', ['/live'], ['wcag2a']);

    expect(entries).toEqual([{ route: '/live', violations: [VIOLATION] }]);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('https://example.com/live still had network traffic'));
  });

  it('fails on a load-state error that is not a timeout', async () => {
    mockPage.waitForLoadState.mockRejectedValueOnce(new Error('Target page has been closed'));

    await expect(runAxeSelfDriven('https://example.com', ['/'], ['wcag2a'])).rejects.toThrow(
      'Target page has been closed'
    );
  });

  it('closes the context and the browser even when a route throws', async () => {
    mockPage.goto.mockRejectedValueOnce(new Error('navigation timeout'));

    await expect(runAxeSelfDriven('https://example.com', ['/'], ['wcag2a'])).rejects.toThrow(
      'navigation timeout'
    );
    expect(mockContext.close).toHaveBeenCalledOnce();
    expect(mockBrowser.close).toHaveBeenCalledOnce();
  });
});

describe('RETRIES', () => {
  const scan = (retries) => runAxeSelfDriven('https://example.com', ['/a'], ['wcag2a'], { retries });

  it('retries a failed navigation once and warns with the attempt number', async () => {
    mockPage.goto.mockRejectedValueOnce(new Error('navigation timeout'));

    await expect(scan(1)).resolves.toEqual([{ route: '/a', violations: [] }]);
    expect(core.warning).toHaveBeenCalledOnce();
    expect(core.warning.mock.calls[0][0]).toMatch(/attempt 1 of 2.*\/a.*navigation timeout/);
    expect(mockContext.close).toHaveBeenCalledTimes(2);
  });

  it('fails after RETRIES + 1 attempts, naming the route and variant', async () => {
    mockPage.goto.mockRejectedValue(new Error('navigation timeout'));

    await expect(
      runAxeSelfDriven('https://example.com', ['/a'], ['wcag2a'], { retries: 2, colorSchemes: ['light', 'dark'] })
    ).rejects.toThrow('Route /a (light) failed after 3 attempt(s): navigation timeout');
    expect(mockPage.goto).toHaveBeenCalledTimes(3);
    expect(mockBrowser.close).toHaveBeenCalledOnce();
  });

  it('analyzes a route with violations exactly once', async () => {
    mockAnalyze.mockResolvedValue({ violations: [VIOLATION] });

    await expect(scan(3)).resolves.toEqual([{ route: '/a', violations: [VIOLATION] }]);
    expect(mockAnalyze).toHaveBeenCalledOnce();
  });

  it('retries a failed analyze, such as a crashed page', async () => {
    mockAnalyze.mockRejectedValueOnce(new Error('Page crashed'));

    await expect(scan(1)).resolves.toHaveLength(1);
    expect(mockAnalyze).toHaveBeenCalledTimes(2);
  });

  it('launches a new browser when the old one disconnected', async () => {
    mockPage.goto.mockRejectedValueOnce(new Error('browser has been closed'));
    mockBrowser.isConnected.mockReturnValueOnce(false);

    await expect(scan(1)).resolves.toHaveLength(1);
    expect(chromium.launch).toHaveBeenCalledTimes(2);
    expect(mockBrowser.close).toHaveBeenCalledTimes(2);
  });

  it('retries a browser launch that fails', async () => {
    chromium.launch.mockRejectedValueOnce(new Error('spawn failed'));

    await expect(scan(1)).resolves.toHaveLength(1);
    expect(chromium.launch).toHaveBeenCalledTimes(2);
  });

  it('keeps the check error when closing the dead context also fails', async () => {
    mockPage.goto.mockRejectedValue(new Error('Page crashed'));
    mockContext.close.mockRejectedValueOnce(new Error('context already gone'));

    await expect(scan(0)).rejects.toThrow('failed after 1 attempt(s): Page crashed');
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('context already gone'));
  });

  it.each([
    [undefined, 1],
    ['', 1],
    ['0', 0],
    ['3', 3],
  ])('reads RETRIES %j as %i', (value, expected) => {
    expect(readConfig({ RESULTS_PATH: 'x.json', RETRIES: value }).retries).toBe(expected);
  });

  it.each(['-1', 'abc', '1.5', ' '])('rejects RETRIES %j before the browser launches', async (value) => {
    process.env.BASE_URL = 'https://example.com';
    process.env.ROUTES = '/';
    process.env.RETRIES = value;
    try {
      await expect(run()).rejects.toThrow(`RETRIES: "${value}"`);
      expect(chromium.launch).not.toHaveBeenCalled();
    } finally {
      delete process.env.RETRIES;
      delete process.env.BASE_URL;
      delete process.env.ROUTES;
    }
  });
});

describe('WAIT_FOR', () => {
  const expression = 'document.querySelector("#ready") !== null';
  const scan = (options) => runAxeSelfDriven('https://example.com', ['/a', '/b'], ['wcag2a'], options);

  it('waits for the expression after navigation and before analyze, on every check', async () => {
    const calls = [];
    mockPage.goto.mockImplementation(async () => calls.push('goto'));
    mockPage.waitForFunction.mockImplementation(async (text) =>
      calls.push(text.includes(expression) ? `wait ${expression}` : `wait ${text}`)
    );
    mockAnalyze.mockImplementation(async () => (calls.push('analyze'), { violations: [] }));

    await scan({ waitFor: expression });

    const one = ['goto', `wait ${expression}`, 'analyze'];
    expect(calls).toEqual([...one, ...one]);
    mockPage.goto.mockReset();
    mockPage.waitForFunction.mockReset();
  });

  it('does not wait when empty', async () => {
    await scan({});
    expect(mockPage.waitForFunction).not.toHaveBeenCalled();
  });

  it('retries a timeout and names the expression when it gives up', async () => {
    mockPage.waitForFunction.mockRejectedValue(new Error('Timeout 30000ms exceeded'));

    await expect(scan({ waitFor: expression, retries: 1 })).rejects.toThrow(
      `Route /a failed after 2 attempt(s): WAIT_FOR \`${expression}\` failed: Timeout 30000ms exceeded`
    );
    expect(mockAnalyze).not.toHaveBeenCalled();
    mockPage.waitForFunction.mockReset();
  });

  it('never evaluates the expression in Node', () => {
    globalThis.waitForRanInNode = false;
    const config = readConfig({ RESULTS_PATH: 'x.json', WAIT_FOR: 'globalThis.waitForRanInNode = true' });
    expect(config.waitFor).toBe('globalThis.waitForRanInNode = true');
    expect(globalThis.waitForRanInNode).toBe(false);
  });
});

describe('BLOCK_EXTERNAL', () => {
  const BASE = 'https://example.com/app/';

  // Runs one check and feeds `urls` through the registered route handler
  // while the page is being analyzed.
  async function decisions(urls, options = { blockExternal: true }) {
    const outcome = {};
    mockAnalyze.mockImplementationOnce(async () => {
      const handler = mockContext.route.mock.calls[0]?.[1];
      for (const url of urls) {
        await handler?.({
          request: () => ({ url: () => url }),
          continue: async () => (outcome[url] = 'continue'),
          abort: async () => (outcome[url] = 'abort'),
        });
      }
      return { violations: [] };
    });
    await runAxeSelfDriven(BASE, ['/a'], ['wcag2a'], options);
    return outcome;
  }

  it('allows the BASE_URL origin, data: and blob:, and aborts every other origin', async () => {
    await expect(
      decisions([
        'https://example.com/main.js',
        'data:image/png;base64,AAAA',
        'blob:https://other.test/uuid',
        'https://cdn.other.test/x.js',
        'http://example.com/insecure.js',
        'https://example.com:8443/port.js',
      ])
    ).resolves.toEqual({
      'https://example.com/main.js': 'continue',
      'data:image/png;base64,AAAA': 'continue',
      'blob:https://other.test/uuid': 'continue',
      'https://cdn.other.test/x.js': 'abort',
      'http://example.com/insecure.js': 'abort',
      'https://example.com:8443/port.js': 'abort',
    });
    expect(core.info).toHaveBeenCalledWith('Blocked 3 external request(s) for /a');
  });

  it('closes web sockets to other origins only, and blocks service workers', async () => {
    await decisions([]);
    const [matches, handler] = mockContext.routeWebSocket.mock.calls[0];
    expect(matches(new URL('wss://example.com/hmr'))).toBe(false);
    expect(matches(new URL('ws://localhost:4000/socket'))).toBe(true);
    const ws = { close: vi.fn() };
    handler(ws);
    expect(ws.close).toHaveBeenCalledOnce();
    expect(mockBrowser.newContext).toHaveBeenCalledWith({ colorScheme: 'light', serviceWorkers: 'block' });
  });

  it('routes nothing when off', async () => {
    await decisions([], {});
    expect(mockContext.route).not.toHaveBeenCalled();
    expect(mockContext.routeWebSocket).not.toHaveBeenCalled();
    expect(mockBrowser.newContext).toHaveBeenCalledWith({ colorScheme: 'light' });
  });

  it.each([
    [undefined, false],
    ['', false],
    ['false', false],
    ['true', true],
  ])('reads %j as %s', (value, expected) => {
    expect(readConfig({ RESULTS_PATH: 'x.json', BLOCK_EXTERNAL: value }).blockExternal).toBe(expected);
  });

  it.each(['yes', '1', 'True'])('rejects %j', (value) => {
    expect(() => readConfig({ RESULTS_PATH: 'x.json', BLOCK_EXTERNAL: value })).toThrow(`BLOCK_EXTERNAL: "${value}"`);
  });
});

describe('parseViewports', () => {
  it('parses space delimited name=WIDTHxHEIGHT pairs', () => {
    expect(parseViewports(' phone=390x844  desktop=1366x800 ')).toEqual([
      { name: 'phone', width: 390, height: 844 },
      { name: 'desktop', width: 1366, height: 800 },
    ]);
  });

  it.each([undefined, '', '  '])('returns no viewports for %j', (value) => {
    expect(parseViewports(value)).toEqual([]);
  });

  it.each(['phone', 'phone=390', '=390x844', 'phone=0x844', 'phone=390x0', 'phone=-390x844', 'phone=390x844x2'])(
    'rejects %j, quoting it',
    (token) => {
      expect(() => parseViewports(`desktop=1366x800 ${token}`)).toThrow(`"${token}"`);
    }
  );

  it('rejects a duplicate name, quoting the second token', () => {
    expect(() => parseViewports('phone=390x844 phone=400x900')).toThrow('"phone=400x900"');
  });
});

describe('parseColorSchemes', () => {
  it.each([undefined, '', '  '])('defaults %j to light', (value) => {
    expect(parseColorSchemes(value)).toEqual(['light']);
  });

  it('accepts light, dark and no-preference', () => {
    expect(parseColorSchemes('light dark no-preference')).toEqual(['light', 'dark', 'no-preference']);
  });

  it.each(['Dark', 'sepia', 'light,dark'])('rejects %j, quoting it', (token) => {
    expect(() => parseColorSchemes(token)).toThrow(`"${token}"`);
  });

  it('rejects a repeated scheme', () => {
    expect(() => parseColorSchemes('dark dark')).toThrow('"dark"');
  });
});

describe('viewports and color schemes', () => {
  const viewports = [
    { name: 'phone', width: 390, height: 844 },
    { name: 'desktop', width: 1366, height: 800 },
  ];
  const routes = Array.from({ length: 12 }, (_, i) => `/r${i}`);

  it('runs every route at every viewport and scheme, each in its own context', async () => {
    const entries = await runAxeSelfDriven('https://example.com', routes, ['wcag2a'], {
      viewports,
      colorSchemes: ['light', 'dark'],
    });

    expect(entries).toHaveLength(48);
    expect(entries.slice(0, 4).map((e) => [e.route, e.variant])).toEqual([
      ['/r0', 'phone, light'],
      ['/r0', 'phone, dark'],
      ['/r0', 'desktop, light'],
      ['/r0', 'desktop, dark'],
    ]);
    expect(mockBrowser.newContext).toHaveBeenCalledTimes(48);
    expect(mockBrowser.newContext).toHaveBeenNthCalledWith(2, {
      viewport: { width: 390, height: 844 },
      colorScheme: 'dark',
    });
  });

  it('labels by scheme alone when there are several schemes and no viewports', async () => {
    const entries = await runAxeSelfDriven('https://example.com', ['/'], ['wcag2a'], {
      colorSchemes: ['light', 'dark'],
    });
    expect(entries.map((e) => e.variant)).toEqual(['light', 'dark']);
  });

  it('adds no variant and no viewport with neither input set', async () => {
    const entries = await runAxeSelfDriven('https://example.com', ['/'], ['wcag2a']);
    expect(JSON.stringify(entries)).toBe('[{"route":"/","violations":[]}]');
    expect(mockBrowser.newContext).toHaveBeenCalledWith({ colorScheme: 'light' });
  });

  it.each([
    ['VIEWPORTS', 'phone=big'],
    ['COLOR_SCHEMES', 'sepia'],
  ])('rejects a bad %s before the browser launches', async (name, value) => {
    process.env.BASE_URL = 'https://example.com';
    process.env.ROUTES = '/';
    process.env[name] = value;
    try {
      await expect(run()).rejects.toThrow(`"${value}"`);
      expect(chromium.launch).not.toHaveBeenCalled();
    } finally {
      delete process.env[name];
      delete process.env.BASE_URL;
      delete process.env.ROUTES;
    }
  });
});

describe('action.yml forwards the self-driven inputs', () => {
  const doc = parse(readFileSync(new URL('./action.yml', import.meta.url), 'utf-8'));
  const step = doc.runs.steps.find((s) => s.id === 'axe_check');

  it.each([
    ['VIEWPORTS', ''],
    ['COLOR_SCHEMES', 'light'],
    ['RETRIES', '1'],
    ['WAIT_FOR', ''],
    ['BLOCK_EXTERNAL', 'false'],
  ])('%s is declared with default %j and passed through env', (name, value) => {
    expect(doc.inputs[name]?.default, `inputs.${name}.default`).toBe(value);
    expect(step.env[name]).toBe(`\${{ inputs.${name} }}`);
    expect(step.run).not.toContain(`inputs.${name}`);
  });
});

describe('summarizeViolations', () => {
  it('returns null when every route is clean', () => {
    expect(summarizeViolations([{ route: '/', violations: [] }])).toBeNull();
  });

  it('prints "rule id: selector | selector" with impact, help and docs url after it', () => {
    const violation = {
      ...VIOLATION,
      nodes: [{ target: ['img.hero'] }, { target: ['img.logo'] }],
    };
    expect(summarizeViolations([{ route: '/', violations: [violation] }])).toBe(
      [
        'Route /:',
        '  - image-alt: img.hero | img.logo -- [critical] Images must have alternate text (https://dequeuniversity.com/rules/axe/image-alt)',
      ].join('\n')
    );
  });

  it('flattens nested target arrays (shadow DOM and iframes) with spaces', () => {
    const violation = { ...VIOLATION, nodes: [{ target: [['#host', ['.inner']], 'button'] }] };
    expect(summarizeViolations([{ route: '/', violations: [violation] }])).toContain(
      'image-alt: #host .inner button --'
    );
  });

  it('prints a placeholder for a violation with no nodes', () => {
    const summary = summarizeViolations([{ route: '/', violations: [{ ...VIOLATION, nodes: [] }] }]);
    expect(summary).toContain('image-alt: (no nodes) --');
    expect(summaryMarkdown([{ route: '/', violations: [{ ...VIOLATION, nodes: [] }] }])).toContain(
      '- `image-alt`: (no nodes)'
    );
  });

  it('caps the selector list and says how many were hidden', () => {
    const total = MAX_SELECTORS_PER_VIOLATION + 7;
    const nodes = Array.from({ length: total }, (_, i) => ({ target: [`#n${i}`] }));
    const summary = summarizeViolations([{ route: '/', violations: [{ ...VIOLATION, nodes }] }]);

    expect(summary, `selectors shown for ${total} nodes`).toContain(`#n${MAX_SELECTORS_PER_VIOLATION - 1}`);
    expect(summary).not.toContain(`#n${MAX_SELECTORS_PER_VIOLATION} `);
    expect(summary).toContain('(+7 more)');
  });

  it('keeps every interpolated field from starting a workflow command line', () => {
    const evil = (name) => `x\n::error::${name}\u0007\u001b[0m`;
    const entry = {
      route: '::error::route-first',
      violations: [
        {
          id: evil('id'),
          impact: evil('impact'),
          help: evil('help'),
          helpUrl: evil('helpUrl'),
          nodes: [{ target: [evil('target')] }],
        },
      ],
    };
    const lines = summarizeViolations([entry, { ...entry, route: evil('route') }]).split('\n');

    expect(
      lines.filter((line) => line.trimStart().startsWith('::')),
      `lines starting with :: in\n${lines.join('\n')}`
    ).toEqual([]);
    expect(lines.join('\n')).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
  });

  it('splits "##[", which the runner reads as a command anywhere in a line', () => {
    const evil = '##[stop-commands]x';
    const entry = {
      route: evil,
      variant: evil,
      violations: [{ id: evil, impact: evil, help: evil, helpUrl: evil, nodes: [{ target: [evil] }] }],
    };
    expect(summarizeViolations([entry])).not.toContain('##[');
  });

  it('does not quote the file when RESULTS_PATH is not JSON', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'axe-bad-')), 'r.json');
    writeFileSync(path, 'hunter2-secret');
    let message = '';
    try {
      loadResultsEntries(path);
    } catch (e) {
      message = e.message;
    }
    expect(message).toBe(`RESULTS_PATH is not valid JSON: ${path}`);
  });

  it('keeps a newline in a selector from starting a new log line', () => {
    const nodes = [{ target: ['a\n::error::pwned'] }];
    const summary = summarizeViolations([{ route: '/', violations: [{ ...VIOLATION, nodes }] }]);
    expect(summary.split('\n').filter((line) => line.startsWith('::'))).toEqual([]);
  });

  it('only lists routes that actually have violations', () => {
    const summary = summarizeViolations([
      { route: '/clean', violations: [] },
      { route: '/broken', violations: [VIOLATION] },
    ]);
    expect(summary).not.toContain('/clean');
    expect(summary).toContain('/broken');
  });
});

describe('summaryMarkdown', () => {
  it('returns null for a clean run', () => {
    expect(summaryMarkdown([{ route: '/', violations: [] }])).toBeNull();
  });

  it('groups by route and code-spans each selector', () => {
    const violation = { ...VIOLATION, nodes: [{ target: ['img.a'] }, { target: ['img.b'] }] };
    const md = summaryMarkdown([{ route: '/about', violations: [violation] }]);
    expect(md).toContain('### `/about`');
    expect(md).toContain('- `image-alt`: `img.a` | `img.b`');
  });

  it('cannot be broken out of by a backtick, pipe or newline in a selector', () => {
    const hostile = 'a`b|c\n# Heading\n[x](http://evil)';
    const violation = { ...VIOLATION, nodes: [{ target: [hostile] }] };
    const md = summaryMarkdown([{ route: '/', violations: [violation] }]);

    const item = md.split('\n').find((line) => line.startsWith('- `image-alt`'));
    expect(item, `list item for selector ${JSON.stringify(hostile)} in:\n${md}`).toBe(
      '- `image-alt`: `a b|c # Heading [x](http://evil)`'
    );
    expect(md.split('\n').filter((line) => line.startsWith('# '))).toEqual([]);
  });

  it('folds ASCII control characters out of code spans', () => {
    const violation = { ...VIOLATION, nodes: [{ target: ['a\u0007b\u001bc\u007fd'] }] };
    const md = summaryMarkdown([{ route: '/', violations: [violation] }]);
    expect(md, `summary for control chars: ${JSON.stringify(md)}`).toContain('`a b c d`');
  });
});

describe('run log lines', () => {
  it('folds a hostile route in the per-route info and warning lines', async () => {
    const route = '/a\n::error::route-injected';
    writeFileSync(join(tmpDir, 'axe-results.json'), JSON.stringify([
      { route, violations: [] },
      { route, violations: [VIOLATION] },
    ]));
    process.env.GITHUB_WORKSPACE = tmpDir;
    process.env.RESULTS_PATH = 'axe-results.json';
    delete process.env.GITHUB_STEP_SUMMARY;

    await run();
    delete process.env.RESULTS_PATH;

    const lines = [...core.info.mock.calls, ...core.warning.mock.calls]
      .flatMap(([text]) => String(text).split('\n'));
    expect(
      lines.filter((line) => line.trimStart().startsWith('::')),
      `log lines for route ${JSON.stringify(route)}`
    ).toEqual([]);
  });
});

describe('summaryMarkdown past the 1 MiB job summary cap', () => {
  // GitHub drops the whole summary of a step that writes more than 1 MiB.
  const violation = (i) => ({ id: `rule-${i}`, nodes: [{ target: [`.${'é'.repeat(1000)}`] }] });
  const entries = [{ route: '/', violations: Array.from({ length: 700 }, (_, i) => violation(i)) }];

  it('stays under the cap and says how many violations it left out', () => {
    const markdown = summaryMarkdown(entries);
    const listed = markdown.match(/^- `rule-/gm).length;

    expect(Buffer.byteLength(markdown)).toBeLessThan(1024 * 1024);
    expect(listed).toBeGreaterThan(0);
    expect(markdown).toContain(`_${700 - listed} more violation(s) not shown here.`);
  });

  it('adds no notice to a summary that fits', () => {
    expect(summaryMarkdown([{ route: '/', violations: [violation(0)] }])).not.toContain('not shown');
  });
});

describe('run', () => {
  const originalWorkspace = process.env.GITHUB_WORKSPACE;

  afterEach(() => {
    process.env.GITHUB_WORKSPACE = originalWorkspace;
  });

  it('uses RESULTS_PATH when set, without touching the browser', async () => {
    const filePath = join(tmpDir, 'axe-results.json');
    writeFileSync(filePath, JSON.stringify([{ route: '/', violations: [] }]));
    process.env.GITHUB_WORKSPACE = tmpDir;
    process.env.RESULTS_PATH = 'axe-results.json';
    delete process.env.BASE_URL;
    delete process.env.ROUTES;

    const entries = await run();

    expect(entries).toEqual([{ route: '/', violations: [] }]);
    expect(mockBrowser.close).not.toHaveBeenCalled();
    expect(core.setOutput).toHaveBeenCalledWith('AXE_VIOLATIONS', JSON.stringify(entries));

    delete process.env.RESULTS_PATH;
  });

  it('fails when RESULTS_PATH lists no routes', async () => {
    writeFileSync(join(tmpDir, 'empty.json'), '[]');
    process.env.GITHUB_WORKSPACE = tmpDir;
    process.env.RESULTS_PATH = 'empty.json';

    await expect(run()).rejects.toThrow('empty.json lists no routes, so nothing was checked.');
    expect(core.setOutput).not.toHaveBeenCalled();

    delete process.env.RESULTS_PATH;
  });

  it('drives its own browser when RESULTS_PATH is unset', async () => {
    delete process.env.RESULTS_PATH;
    process.env.BASE_URL = 'https://example.com';
    process.env.ROUTES = '/';
    mockAnalyze.mockResolvedValueOnce({ violations: [VIOLATION] });

    const entries = await run();

    expect(entries).toEqual([{ route: '/', violations: [VIOLATION] }]);
    expect(mockBrowser.close).toHaveBeenCalledOnce();

    delete process.env.BASE_URL;
    delete process.env.ROUTES;
  });

  describe('reporting violations', () => {
    const originalSummaryPath = process.env.GITHUB_STEP_SUMMARY;

    afterEach(() => {
      delete process.env.RESULTS_PATH;
      if (originalSummaryPath === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = originalSummaryPath;
    });

    function runWith(entries) {
      writeFileSync(join(tmpDir, 'axe-results.json'), JSON.stringify(entries));
      process.env.GITHUB_WORKSPACE = tmpDir;
      process.env.RESULTS_PATH = 'axe-results.json';
      process.env.GITHUB_STEP_SUMMARY = join(tmpDir, 'summary.md');
      return run();
    }

    it('logs selectors and writes the same routes to the job summary', async () => {
      const violation = { ...VIOLATION, nodes: [{ target: ['img.hero'] }, { target: ['img.logo'] }] };
      await runWith([{ route: '/', violations: [violation] }]);

      const logged = core.info.mock.calls.map(([line]) => line).join('\n');
      expect(logged, 'info log lines').toContain('image-alt: img.hero | img.logo');
      const [markdown] = core.summary.addRaw.mock.calls[0];
      expect(markdown).toContain('### `/`');
      expect(markdown).toContain('`img.hero` | `img.logo`');
      expect(core.summary.write).toHaveBeenCalledOnce();
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('sets AXE_VIOLATIONS even when the job summary cannot be written', async () => {
      const entries = [{ route: '/', violations: [VIOLATION] }];
      core.summary.write.mockRejectedValueOnce(new Error('EACCES: permission denied'));

      await expect(runWith(entries)).rejects.toThrow('EACCES');
      expect(core.setOutput, 'setOutput calls after a failed summary write').toHaveBeenCalledWith(
        'AXE_VIOLATIONS',
        JSON.stringify(entries)
      );
    });

    it('writes the same JSON to a new file under RUNNER_TEMP each run', async () => {
      const entries = [{ route: '/', violations: [VIOLATION] }];
      const paths = () => core.setOutput.mock.calls.filter(([name]) => name === 'AXE_VIOLATIONS_PATH').map(([, path]) => path);
      vi.stubEnv('RUNNER_TEMP', tmpDir);
      try {
        await runWith(entries);
        await run();
      } finally {
        vi.unstubAllEnvs();
      }

      const [first, second] = paths();
      expect(dirname(first)).toBe(tmpDir);
      expect(second).not.toBe(first);
      expect(readFileSync(first, 'utf-8')).toBe(JSON.stringify(entries));
    });

    it('warns that AXE_VIOLATIONS is too big for a job output past 1 MB', async () => {
      const big = { ...VIOLATION, help: 'h'.repeat(600_000) };
      await runWith([{ route: '/', violations: [big] }]);

      expect(core.warning.mock.calls.map(([line]) => line).join('\n').slice(0, 2000)).toContain('AXE_VIOLATIONS_PATH');
    });

    it('writes no summary and logs no violation lines on a clean run', async () => {
      await runWith([{ route: '/', violations: [] }]);

      expect(core.summary.addRaw).not.toHaveBeenCalled();
      expect(core.summary.write).not.toHaveBeenCalled();
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('still reports to the log when there is no job summary file', async () => {
      await runWith([{ route: '/', violations: [VIOLATION] }]);
      delete process.env.GITHUB_STEP_SUMMARY;
      vi.clearAllMocks();
      await run();

      expect(core.summary.write).not.toHaveBeenCalled();
      expect(core.info.mock.calls.map(([line]) => line).join('\n')).toContain('image-alt: img');
    });
  });
});

// ubuntu-latest, where CI runs this, ships jq. A machine without it skips
// rather than fails.
const hasJq = spawnSync('jq', ['--version']).status === 0;

describe.skipIf(!hasJq)('accessibility-analysis.yml failure step', () => {
  it('prints selectors per violation in "rule id: selector | selector" form', () => {
    const doc = parse(
      readFileSync(new URL('../../.github/workflows/accessibility-analysis.yml', import.meta.url), 'utf-8')
    );
    const step = doc.jobs[Object.keys(doc.jobs)[0]].steps.find((st) => st.name === 'Fail on any axe violation');
    const jqProgram = step.run.match(/jq -r '([\s\S]*?)' "\$AXE_VIOLATIONS_PATH"\n/)[1];

    const input = JSON.stringify([
      { route: '/', violations: [{ id: 'image-alt', impact: 'critical', help: 'Alt', nodes: [{ target: ['img.a'] }, { target: [['#h', '.i']] }] }] },
    ]);
    const out = execFileSync('jq', ['-r', jqProgram], { input }).toString();

    expect(out, `jq output for ${input}`).toContain('image-alt: img.a | #h .i');
  });

  it('prints the variant next to the route', () => {
    const doc = parse(
      readFileSync(new URL('../../.github/workflows/accessibility-analysis.yml', import.meta.url), 'utf-8')
    );
    const step = doc.jobs[Object.keys(doc.jobs)[0]].steps.find((st) => st.name === 'Fail on any axe violation');
    const jqProgram = step.run.match(/jq -r '([\s\S]*?)' "\$AXE_VIOLATIONS_PATH"\n/)[1];
    const input = JSON.stringify([
      { route: '/contact', variant: 'phone,\ndark', violations: [{ id: 'y', help: 'h', nodes: [] }] },
      { route: '/', violations: [{ id: 'y', help: 'h', nodes: [] }] },
    ]);
    const out = execFileSync('jq', ['-r', jqProgram], { input }).toString();

    expect(out, `jq output for ${input}`).toContain('Route /contact (phone, dark):\n');
    expect(out, `jq output for ${input}`).toContain('Route /:\n');
  });

  it('folds newlines and control characters in every printed field', () => {
    const doc = parse(
      readFileSync(new URL('../../.github/workflows/accessibility-analysis.yml', import.meta.url), 'utf-8')
    );
    const step = doc.jobs[Object.keys(doc.jobs)[0]].steps.find((st) => st.name === 'Fail on any axe violation');
    const jqProgram = step.run.match(/jq -r '([\s\S]*?)' "\$AXE_VIOLATIONS_PATH"\n/)[1];
    const evil = (name) => `x\n::error::${name}-injected\u0007`;

    const input = JSON.stringify([
      {
        route: evil('route'),
        violations: [{ id: evil('id'), impact: evil('impact'), help: evil('help'), nodes: [{ target: [evil('target')] }] }],
      },
      { route: '::error::route-first', violations: [{ id: 'y', help: 'h', nodes: [] }] },
    ]);
    const out = execFileSync('jq', ['-r', jqProgram], { input }).toString();
    const lines = out.split('\n');

    expect(
      lines.filter((line) => line.trimStart().startsWith('::')),
      `lines starting with :: in jq output for ${input}:\n${out}`
    ).toEqual([]);
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
  });
});
