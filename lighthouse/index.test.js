import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parse } from 'yaml';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';
import {
  actionSourceFiles,
  declaredOutputNames,
  outputContractProblems,
  scanSetOutputCalls,
} from '../test-support/output-contract.js';

vi.mock('@actions/core', () => ({
  setOutput: vi.fn(),
  setFailed: vi.fn(),
  notice: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));

import * as core from '@actions/core';
import {
  readConfig,
  buildLhciConfig,
  evaluateScores,
  failureMessage,
  readManifestScores,
  runAudits,
  renderSummary,
  run,
} from './index.js';

const doc = parse(readFileSync(new URL('./action.yml', import.meta.url), 'utf-8'));
const BASE = { BASE_URL: 'http://127.0.0.1:4175', ROUTES: '/ /about' };
const FLOORS = { performance: 0.9, accessibility: 0.9, 'best-practices': 0.9, seo: 0.9 };
const GOOD = { performance: 0.97, accessibility: 1, 'best-practices': 1, seo: 1 };

beforeEach(() => vi.clearAllMocks());

describe('action.yml <-> index.js output contract', () => {
  it('declares every output the code sets and sets every declared output', () => {
    const scan = scanSetOutputCalls(actionSourceFiles(fileURLToPath(new URL('.', import.meta.url))));
    expect(declaredOutputNames(doc).sort()).toEqual(['LIGHTHOUSE_RESULTS', 'REPORT_PATH']);
    expect(
      outputContractProblems({
        action: 'lighthouse',
        doc,
        scan,
        internalOutputs: { ASSERTION_FAILURES: 'read by the final Fail on assertion step' },
      }),
    ).toEqual([]);
  });
});

describe('action.yml steps', () => {
  it('runs shell: bash everywhere and the fail step is last, always(), and reads FAIL_ON_ASSERTION', () => {
    const steps = doc.runs.steps;
    for (const step of steps) if (step.run) expect(step.shell, step.name).toBe('bash');
    const last = steps.at(-1);
    expect(last.name).toBe('Fail on assertion');
    expect(last.if).toMatch(/always\(\)/);
    expect(last.env.FAIL_ON_ASSERTION).toBe('${{ inputs.FAIL_ON_ASSERTION }}');
    expect(doc.inputs.FAIL_ON_ASSERTION.default).toBe('true');
  });

  it('never interpolates inputs inside run: scripts', () => {
    for (const step of doc.runs.steps) {
      expect(step.run ?? '', step.name).not.toMatch(/\$\{\{\s*inputs\./);
    }
  });
});

describe('readConfig', () => {
  it('applies the documented defaults', () => {
    const c = readConfig(BASE);
    expect(c).toMatchObject({
      baseUrl: 'http://127.0.0.1:4175',
      routes: ['/', '/about'],
      formFactors: ['mobile', 'desktop'],
      runs: 3,
      aggregation: 'median-run',
      chromeFlags: '--no-sandbox --headless=new',
      lhciVersion: '0.15.1',
      resultsDir: '.lighthouseci/results',
      floors: FLOORS,
    });
  });

  it('reads custom floors, form factors and runs', () => {
    const c = readConfig({
      ...BASE,
      FORM_FACTORS: 'desktop',
      RUNS: '5',
      MIN_PERFORMANCE: '0.93',
      MIN_SEO: '1',
      MIN_ACCESSIBILITY: '0',
    });
    expect(c.formFactors).toEqual(['desktop']);
    expect(c.runs).toBe(5);
    expect(c.floors).toEqual({ performance: 0.93, accessibility: 0, 'best-practices': 0.9, seo: 1 });
  });

  it.each([
    [{ ROUTES: '' }, /ROUTES/],
    [{ BASE_URL: '' }, /BASE_URL/],
    [{ BASE_URL: 'not a url' }, /BASE_URL/],
    [{ FORM_FACTORS: 'mobile tablet' }, /tablet/],
    [{ FORM_FACTORS: 'mobile mobile' }, /duplicate.*mobile/i],
    [{ BASE_URL: 'localhost:4173' }, /absolute URL.*localhost:4173/],
    [{ BASE_URL: 'ftp://example.com' }, /absolute URL.*ftp:\/\/example\.com/],
    [{ MIN_PERFORMANCE: 'high' }, /MIN_PERFORMANCE/],
    [{ MIN_SEO: '1.1' }, /MIN_SEO/],
    [{ MIN_ACCESSIBILITY: '-0.1' }, /MIN_ACCESSIBILITY/],
    [{ MIN_BEST_PRACTICES: '90' }, /MIN_BEST_PRACTICES/],
    [{ RUNS: '2.5' }, /RUNS/],
    [{ RUNS: '0' }, /RUNS/],
    [{ RUNS: 'three' }, /RUNS/],
    [{ AGGREGATION: 'mean' }, /AGGREGATION/],
  ])('rejects %j before anything runs', (override, message) => {
    expect(() => readConfig({ ...BASE, ...override })).toThrow(message);
  });
});

describe('readConfig FORM_FACTORS fallback', () => {
  it.each(['', '   ', '\t\n'])('falls back to mobile desktop for %j instead of running nothing', (value) => {
    expect(readConfig({ ...BASE, FORM_FACTORS: value }).formFactors).toEqual(['mobile', 'desktop']);
  });
});

describe('readConfig RESULTS_DIR safety', () => {
  const WS = '/work/repo';
  const dir = (value) => () => readConfig({ ...BASE, GITHUB_WORKSPACE: WS, RESULTS_DIR: value });

  it.each(['.', '', '  ', '../x', '/etc/lh', '/work/repo', 'out/../..'])('rejects %j and names the input and resolved path', (value) => {
    expect(dir(value)).toThrow(/RESULTS_DIR.*\/(work|etc)/);
  });

  it.each(['.lighthouseci/results', 'out/lh', '/work/repo/out'])('accepts %j', (value) => {
    expect(dir(value)).not.toThrow();
  });

  it('accepts a folder whose name only starts with two dots', () => {
    expect(dir('..foo')).not.toThrow();
  });

  const linked = () => {
    const root = mkdtempSync(join(tmpdir(), 'lh-link-'));
    const ws = join(root, 'ws');
    mkdirSync(join(ws, 'real'), { recursive: true });
    mkdirSync(join(root, 'outside'));
    symlinkSync(join(root, 'outside'), join(ws, 'out'));
    symlinkSync(join(root, 'gone'), join(ws, 'dangling'));
    symlinkSync(join(ws, 'real'), join(ws, 'in'));
    symlinkSync(ws, join(root, 'ws-link'));
    return { root, ws };
  };

  it.each(['out', 'out/lh', 'out/a/b', 'dangling', 'dangling/lh'])('rejects %j, a symlink leading outside', (RESULTS_DIR) => {
    const { ws } = linked();
    expect(() => readConfig({ ...BASE, GITHUB_WORKSPACE: ws, RESULTS_DIR })).toThrow(/RESULTS_DIR/);
  });

  it('rejects a symlink to another folder of the checkout, which would be uploaded', () => {
    const { ws } = linked();
    expect(() => readConfig({ ...BASE, GITHUB_WORKSPACE: ws, RESULTS_DIR: 'in/lh' })).toThrow(/must not go through a symlink/);
  });

  it('accepts a workspace reached through a symlink', () => {
    const { root } = linked();
    expect(() => readConfig({ ...BASE, GITHUB_WORKSPACE: join(root, 'ws-link'), RESULTS_DIR: 'real/lh' })).not.toThrow();
  });

  it('runAudits never deletes outside the workspace: run() fails before lhci for ".."', async () => {
    const lhci = vi.fn();
    await run({ ...BASE, RESULTS_DIR: '..', GITHUB_WORKSPACE: mkdtempSync(join(tmpdir(), 'lh-ws-')) }, { lhci, chromePath: '/c' });
    expect(lhci).not.toHaveBeenCalled();
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/RESULTS_DIR/));
  });
});

describe('readConfig whitespace inputs', () => {
  it.each(['RUNS', 'AGGREGATION', 'LHCI_VERSION', 'CHROME_FLAGS'])('%s of spaces behaves like unset', (name) => {
    expect(readConfig({ ...BASE, [name]: '   ' })).toEqual(readConfig(BASE));
  });

  it('trims padded values', () => {
    const c = readConfig({ ...BASE, AGGREGATION: ' pessimistic ', LHCI_VERSION: ' 0.15.1 ', CHROME_FLAGS: ' --no-sandbox ' });
    expect([c.aggregation, c.lhciVersion, c.chromeFlags]).toEqual(['pessimistic', '0.15.1', '--no-sandbox']);
  });

  it.each(['ROUTES', 'BASE_URL'])('%s of spaces is rejected as missing', (name) => {
    expect(() => readConfig({ ...BASE, [name]: '   ' })).toThrow(new RegExp(name));
  });
});

describe('buildLhciConfig', () => {
  const config = readConfig(BASE);

  it('mobile uses the Lighthouse default preset, one URL per route, and filesystem upload', () => {
    const lhci = buildLhciConfig(config, 'mobile', '/out/mobile');
    expect(lhci.ci.collect.url).toEqual(['http://127.0.0.1:4175/', 'http://127.0.0.1:4175/about']);
    expect(lhci.ci.collect.numberOfRuns).toBe(3);
    expect(lhci.ci.collect.settings.preset).toBeUndefined();
    expect(lhci.ci.collect.settings.onlyCategories).toEqual([
      'performance',
      'accessibility',
      'best-practices',
      'seo',
    ]);
    expect(lhci.ci.collect.settings.chromeFlags).toBe('--no-sandbox --headless=new');
    expect(lhci.ci.upload).toEqual({ target: 'filesystem', outputDir: '/out/mobile' });
  });

  it('desktop sets preset desktop and asserts the same floors at error level', () => {
    const lhci = buildLhciConfig(config, 'desktop', '/out/desktop');
    expect(lhci.ci.collect.settings.preset).toBe('desktop');
    expect(lhci.ci.assert.assertions['categories:performance']).toEqual([
      'error',
      { minScore: 0.9, aggregationMethod: 'median-run' },
    ]);
    expect(Object.keys(lhci.ci.assert.assertions).sort()).toEqual([
      'categories:accessibility',
      'categories:best-practices',
      'categories:performance',
      'categories:seo',
    ]);
  });
});

describe('server inputs', () => {
  const WS = '/ws';
  const PORTFOLIO = {
    GITHUB_WORKSPACE: WS,
    ROUTES: '/',
    WORKING_DIRECTORY: 'frontend',
    BUILD_COMMAND: 'bun run build',
    SERVER_COMMAND: 'bunx vite preview --host 127.0.0.1 --port 4175 --strictPort',
    SERVER_READY_PATTERN: 'Local',
  };

  it('builds the lhci server config for the Portfolio call', () => {
    const { collect } = buildLhciConfig(readConfig(PORTFOLIO), 'mobile', '/o').ci;
    expect(collect).toMatchObject({
      url: ['http://127.0.0.1:4175/'],
      startServerCommand: "cd '/ws/frontend' && bunx vite preview --host 127.0.0.1 --port 4175 --strictPort",
      startServerReadyPattern: 'Local',
      startServerReadyTimeout: 60000,
    });
  });

  it('quotes a working directory holding spaces and quotes', () => {
    const config = readConfig({ ...PORTFOLIO, WORKING_DIRECTORY: "it's here" });
    expect(buildLhciConfig(config, 'mobile', '/o').ci.collect.startServerCommand).toMatch(/^cd '\/ws\/it'\\''s here' && /);
  });

  it('leaves the ready pattern to lhci when unset, and derives the URL from PORT', () => {
    const config = readConfig({ ROUTES: '/a', SERVER_COMMAND: 'serve', PORT: '8080', SERVER_READY_TIMEOUT: '5000' });
    const { collect } = buildLhciConfig(config, 'mobile', '/o').ci;
    expect(collect.url).toEqual(['http://127.0.0.1:8080/a']);
    expect(collect).not.toHaveProperty('startServerReadyPattern');
    expect(collect.startServerReadyTimeout).toBe(5000);
  });

  it('sends no server fields with only BASE_URL', () => {
    const { collect } = buildLhciConfig(readConfig(BASE), 'mobile', '/o').ci;
    expect(Object.keys(collect).sort()).toEqual(['numberOfRuns', 'settings', 'url']);
  });

  it('SERVER_COMMAND wins over BASE_URL, and the log says so', async () => {
    const lhci = vi.fn(() => ({ status: 1 }));
    await run({ ...BASE, SERVER_COMMAND: 'serve', GITHUB_WORKSPACE: mkdtempSync(join(tmpdir(), 'lh-ws-')) }, { lhci, chromePath: '/c' });
    expect(core.info).toHaveBeenCalledWith(expect.stringMatching(/SERVER_COMMAND.*BASE_URL.*ignored/));
    expect(readConfig({ ROUTES: '/', BASE_URL: 'http://other', SERVER_COMMAND: 'serve' }).baseUrl).toBe('http://127.0.0.1:4175');
  });

  it.each([
    [{ PORT: '0' }, /PORT.*"0"/],
    [{ PORT: '70000' }, /PORT.*"70000"/],
    [{ PORT: 'x' }, /PORT/],
    [{ SERVER_READY_TIMEOUT: '1m' }, /SERVER_READY_TIMEOUT.*"1m"/],
    [{ SERVER_READY_PATTERN: '(' }, /SERVER_READY_PATTERN.*"\("/],
  ])('rejects %j', (override, message) => {
    expect(() => readConfig({ ...PORTFOLIO, ...override })).toThrow(message);
  });

  it('a server that never printed the pattern fails naming it, and stops after one form factor', async () => {
    const lhci = vi.fn(() => ({ status: null, serverNotReady: true }));
    await run({ ...PORTFOLIO, GITHUB_WORKSPACE: mkdtempSync(join(tmpdir(), 'lh-ws-')) }, { lhci, chromePath: '/c' });
    expect(lhci).toHaveBeenCalledOnce();
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/SERVER_READY_PATTERN "Local" within 60000 ms/));
  });
});

describe('evaluateScores', () => {
  it('passes a score exactly at its floor', () => {
    expect(evaluateScores({ ...GOOD, performance: 0.9 }, FLOORS)).toEqual([]);
  });

  it('fails a score just under its floor and names category, score and floor', () => {
    const misses = evaluateScores({ ...GOOD, seo: 0.89 }, FLOORS);
    expect(misses).toEqual([{ category: 'seo', score: 0.89, floor: 0.9 }]);
  });
});

describe('evaluateScores with missing scores', () => {
  it.each([undefined, null, NaN])('fails a category scoring %s', (bad) => {
    const misses = evaluateScores({ ...GOOD, seo: bad }, FLOORS);
    expect(misses.map((m) => m.category), `seo = ${bad}, floors ${JSON.stringify(FLOORS)}`).toEqual(['seo']);
  });

  it('fails a category absent from the scores object', () => {
    const { seo, ...rest } = GOOD;
    expect(evaluateScores(rest, FLOORS).map((m) => m.category)).toEqual(['seo']);
  });
});

describe('failureMessage', () => {
  it('names a missing score instead of printing undefined', () => {
    const msg = failureMessage([
      { url: 'http://x/', formFactor: 'mobile', scores: { ...GOOD, seo: null }, floors: FLOORS, passed: false },
    ]);
    expect(msg).toContain('seo has no score');
    expect(msg).toContain('0.9');
    expect(msg).not.toMatch(/undefined|null|NaN/);
  });

  it('rounds displayed scores to 4 decimals so a score and a floor that differ never print the same', () => {
    const msg = failureMessage([
      { url: 'u', formFactor: 'mobile', scores: { ...GOOD, performance: 0.8123456, seo: 0.896 }, floors: FLOORS, passed: false },
    ]);
    expect(msg).toContain('performance 0.8123 is below');
    expect(msg).toContain('seo 0.896 is below the floor of 0.9');
  });

  it('names the form factor, url, category, score and floor of each miss', () => {
    const msg = failureMessage([
      { url: 'http://x/', formFactor: 'mobile', scores: { ...GOOD, performance: 0.8 }, floors: FLOORS, passed: false },
      { url: 'http://x/', formFactor: 'desktop', scores: GOOD, floors: FLOORS, passed: true },
    ]);
    expect(msg).toContain('mobile http://x/');
    expect(msg).toContain('performance 0.8 is below the floor of 0.9');
    expect(msg).not.toContain('desktop');
  });

  it('is empty when everything passed', () => {
    expect(failureMessage([{ url: 'u', formFactor: 'mobile', scores: GOOD, floors: FLOORS, passed: true }])).toBe('');
  });

  it('splits "##[" in a URL, which the runner reads as a command', () => {
    const msg = failureMessage([
      { url: 'http://a/#x##[stop-commands]y', formFactor: 'mobile', scores: { ...GOOD, seo: 0.1 }, floors: FLOORS, passed: false },
    ]);
    expect(msg).toContain('## [stop-commands]y');
    expect(msg).not.toContain('##[');
  });
});

describe('readManifestScores', () => {
  it('keeps the representative run per url and ignores the others', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lh-manifest-'));
    const entry = (url, rep, performance) => ({
      url,
      isRepresentativeRun: rep,
      summary: { performance, accessibility: 1, 'best-practices': 1, seo: 1 },
    });
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify([entry('http://x/', false, 0.5), entry('http://x/', true, 0.8), entry('http://x/a', true, 0.9)]),
    );
    expect(readManifestScores(dir)).toEqual([
      { url: 'http://x/', scores: { performance: 0.8, accessibility: 1, 'best-practices': 1, seo: 1 } },
      { url: 'http://x/a', scores: { performance: 0.9, accessibility: 1, 'best-practices': 1, seo: 1 } },
    ]);
  });

  describe('aggregation over 3 runs where the median passes and the worst fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lh-agg-'));
    const run = (performance, rep) => ({
      url: 'http://x/',
      isRepresentativeRun: rep,
      summary: { performance, accessibility: 1, 'best-practices': 1, seo: 1 },
    });
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify([run(0.95, false), run(0.92, true), run(0.5, false)]));
    const perf = (aggregation) => readManifestScores(dir, aggregation)[0].scores.performance;

    it.each([
      ['median-run', 0.92],
      ['median', 0.92],
      ['pessimistic', 0.5],
      ['optimistic', 0.95],
    ])('%s scores performance %s', (aggregation, expected) => {
      expect(perf(aggregation), `AGGREGATION=${aggregation}, runs 0.95/0.92/0.5`).toBe(expected);
    });

    it('pessimistic fails a 0.9 floor and median-run passes it', () => {
      const floors = { ...FLOORS };
      expect(evaluateScores(readManifestScores(dir, 'pessimistic')[0].scores, floors)).toHaveLength(1);
      expect(evaluateScores(readManifestScores(dir, 'median-run')[0].scores, floors)).toEqual([]);
    });
  });

  it('optimistic ignores non-finite runs, and scores null when no run has a number', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lh-nan-'));
    const run = (performance, seo) => ({
      url: 'http://x/',
      isRepresentativeRun: false,
      summary: { performance, accessibility: 1, 'best-practices': 1, seo },
    });
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify([run(0.9, null), run(null, null), run(0.7, null)]));
    const { scores } = readManifestScores(dir, 'optimistic')[0];
    expect(scores.performance, 'optimistic over 0.9, null, 0.7').toBe(0.9);
    expect(scores.seo).toBeNull();
    expect(evaluateScores(scores, { ...FLOORS, performance: 0.5 }).map((m) => m.category)).toEqual(['seo']);
  });

  it('pessimistic: one non-finite run makes the category null, as lhci does', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lh-pess-'));
    const run = (performance) => ({
      url: 'http://x/',
      isRepresentativeRun: false,
      summary: { performance, accessibility: 1, 'best-practices': 1, seo: 1 },
    });
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify([run(0.95), run(null), run(0.96)]));
    expect(readManifestScores(dir, 'pessimistic')[0].scores.performance, 'runs 0.95, null, 0.96').toBeNull();
    for (const method of ['median', 'optimistic'])
      expect(readManifestScores(dir, method)[0].scores.performance, method).not.toBeNull();
  });

  it('a manifest entry with no summary scores null instead of throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lh-nosum-'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify([{ url: 'http://x/', isRepresentativeRun: true }]));
    expect(readManifestScores(dir, 'median-run')[0].scores.seo).toBeNull();
    expect(readManifestScores(dir, 'pessimistic')[0].scores.seo).toBeNull();
  });

  it('returns null when lhci wrote no manifest', () => {
    expect(readManifestScores(mkdtempSync(join(tmpdir(), 'lh-empty-')))).toBeNull();
  });
});

// A fake lhci: writes a manifest like the real filesystem target does.
function fakeLhci(scoresByFactor) {
  return vi.fn(({ formFactor, outputDir }) => {
    const scores = scoresByFactor[formFactor];
    if (!scores) return { status: 1 };
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(
      join(outputDir, 'manifest.json'),
      JSON.stringify(
        ['http://127.0.0.1:4175/', 'http://127.0.0.1:4175/about'].map((url) => ({
          url,
          isRepresentativeRun: true,
          summary: scores,
        })),
      ),
    );
    return { status: Object.keys(FLOORS).every((k) => scores[k] >= 0.9) ? 0 : 1 };
  });
}

describe('runAudits', () => {
  const config = () => {
    const ws = mkdtempSync(join(tmpdir(), 'lh-run-'));
    return readConfig({ ...BASE, GITHUB_WORKSPACE: ws, RESULTS_DIR: join(ws, 'results') });
  };

  it('returns 4 entries for 2 routes x 2 form factors, each with scores and floors', async () => {
    const { entries, errors } = await runAudits(config(), fakeLhci({ mobile: GOOD, desktop: GOOD }));
    expect(errors).toEqual([]);
    expect(entries.map((e) => `${e.formFactor} ${e.url}`)).toEqual([
      'mobile http://127.0.0.1:4175/',
      'mobile http://127.0.0.1:4175/about',
      'desktop http://127.0.0.1:4175/',
      'desktop http://127.0.0.1:4175/about',
    ]);
    expect(entries[0]).toEqual({
      url: 'http://127.0.0.1:4175/',
      formFactor: 'mobile',
      scores: GOOD,
      floors: FLOORS,
      passed: true,
    });
  });

  it('still audits desktop when mobile misses one floor', async () => {
    const lhci = fakeLhci({ mobile: { ...GOOD, performance: 0.5 }, desktop: GOOD });
    const { entries } = await runAudits(config(), lhci);
    expect(lhci).toHaveBeenCalledTimes(2);
    expect(entries.filter((e) => e.formFactor === 'desktop').every((e) => e.passed)).toBe(true);
    expect(entries.filter((e) => e.formFactor === 'mobile').every((e) => !e.passed)).toBe(true);
  });

  it('treats a non-zero lhci exit with every score above its floor as a tool error', async () => {
    const inner = fakeLhci({ mobile: GOOD, desktop: GOOD });
    const lhci = vi.fn(async (args) => ({ ...(await inner(args)), status: args.formFactor === 'mobile' ? 7 : 0 }));
    const { entries, errors } = await runAudits(config(), lhci);
    expect(errors).toHaveLength(1);
    expect(errors[0], 'expected the failing form factor and exit status named').toMatch(/status 7 for mobile/);
    expect(entries).toHaveLength(4);
  });

  it('does not add an error for a non-zero exit explained by a floor miss', async () => {
    const { errors } = await runAudits(config(), fakeLhci({ mobile: { ...GOOD, seo: 0.5 }, desktop: GOOD }));
    expect(errors).toEqual([]);
  });

  it('treats a route missing from the manifest as a tool error', async () => {
    const lhci = vi.fn(({ outputDir }) => {
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(
        join(outputDir, 'manifest.json'),
        JSON.stringify([{ url: 'http://127.0.0.1:4175/', isRepresentativeRun: true, summary: GOOD }]),
      );
      return { status: 0 };
    });
    const { errors } = await runAudits(config(), lhci);
    expect(errors.some((e) => e.includes('http://127.0.0.1:4175/about'))).toBe(true);
  });

  it('pessimistic with a null run reports a named miss, not an exit-status error', async () => {
    const lhci = vi.fn(({ outputDir }) => {
      mkdirSync(outputDir, { recursive: true });
      const run = (p) => ({ isRepresentativeRun: false, summary: { ...GOOD, performance: p } });
      const runs = [0.95, null, 0.96].map(run);
      const urls = ['http://127.0.0.1:4175/', 'http://127.0.0.1:4175/about'];
      writeFileSync(join(outputDir, 'manifest.json'), JSON.stringify(urls.flatMap((url) => runs.map((r) => ({ ...r, url })))));
      return { status: 1 };
    });
    const cfg = { ...config(), aggregation: 'pessimistic' };
    const { entries, errors } = await runAudits(cfg, lhci);
    expect(errors).toEqual([]);
    expect(entries.every((e) => !e.passed)).toBe(true);
    expect(failureMessage(entries)).toContain('performance has no score');
  });

  it('records an lhci error with no results and keeps going', async () => {
    const { entries, errors } = await runAudits(config(), fakeLhci({ desktop: GOOD }));
    expect(entries.map((e) => e.formFactor)).toEqual(['desktop', 'desktop']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/mobile/);
  });
});

describe('run', () => {
  const env = () => ({
    ...BASE,
    GITHUB_WORKSPACE: mkdtempSync(join(tmpdir(), 'lh-ws-')),
  });
  const outputs = () => Object.fromEntries(core.setOutput.mock.calls);

  it('mobile miss: sets all results, ASSERTION_FAILURES names the miss, never calls setFailed', async () => {
    await run(env(), { lhci: fakeLhci({ mobile: { ...GOOD, performance: 0.5 }, desktop: GOOD }), chromePath: '/chrome' });
    const results = JSON.parse(outputs().LIGHTHOUSE_RESULTS);
    expect(results).toHaveLength(4);
    expect(results.filter((r) => !r.passed).map((r) => r.formFactor)).toEqual(['mobile', 'mobile']);
    expect(outputs().ASSERTION_FAILURES).toMatch(/mobile http:\/\/127\.0\.0\.1:4175\/: performance 0\.5 is below the floor of 0\.9/);
    expect(outputs().REPORT_PATH).toMatch(/\.lighthouseci\/results$/);
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it('all green: empty ASSERTION_FAILURES', async () => {
    await run(env(), { lhci: fakeLhci({ mobile: GOOD, desktop: GOOD }), chromePath: '/chrome' });
    expect(outputs().ASSERTION_FAILURES).toBe('');
  });

  it('lhci error everywhere: LIGHTHOUSE_RESULTS is "[]" and the step fails regardless of FAIL_ON_ASSERTION', async () => {
    await run({ ...env(), FAIL_ON_ASSERTION: 'false' }, { lhci: fakeLhci({}), chromePath: '/chrome' });
    expect(outputs().LIGHTHOUSE_RESULTS).toBe('[]');
    expect(core.setFailed).toHaveBeenCalledOnce();
  });

  it('bad input: sets "[]", fails, and never launches lhci', async () => {
    const lhci = vi.fn();
    await run({ ...env(), RUNS: '2.5' }, { lhci, chromePath: '/chrome' });
    expect(lhci).not.toHaveBeenCalled();
    expect(outputs().LIGHTHOUSE_RESULTS).toBe('[]');
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/RUNS/));
  });

  it('removes its scratch directory', async () => {
    const seen = [];
    const lhci = vi.fn((args) => {
      seen.push(args.cwd);
      return fakeLhci({ mobile: GOOD, desktop: GOOD })(args);
    });
    await run(env(), { lhci, chromePath: '/chrome' });
    expect(seen.length).toBe(2);
    expect(existsSync(seen[0])).toBe(false);
  });
});

describe('playwright version', () => {
  const locked = (path) => {
    const lock = readFileSync(new URL(path, import.meta.url), 'utf-8');
    return lock.match(/^playwright@.*:\n\s+version "([^"]+)"/m)?.[1];
  };

  it('resolves the same playwright as accessibility/axe-check, so one Chromium serves both', () => {
    const mine = locked('./yarn.lock');
    const axe = locked('../accessibility/axe-check/yarn.lock');
    expect(mine, `lighthouse locks ${mine}, accessibility/axe-check locks ${axe}`).toBe(axe);
  });
});

describe('action.yml build and validation steps', () => {
  const step = (name) => doc.runs.steps.find((s) => s.name === name);
  const index = (name) => doc.runs.steps.findIndex((s) => s.name === name);

  it('validates, then builds, then installs, then audits', () => {
    const order = ['Validate inputs', 'Build the site', 'Install dependencies', 'Install Chromium', 'Lighthouse audit'];
    const positions = order.map(index);
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(positions[0], 'validation comes before every other step').toBe(0);
  });

  it('validates the same inputs the audit reads', () => {
    expect(step('Validate inputs').env).toEqual(step('Lighthouse audit').env);
  });

  it('the validate step fails with a clear error when neither SERVER_COMMAND nor BASE_URL is set', () => {
    const r = spawnSync('bash', ['-c', step('Validate inputs').run], {
      env: { PATH: process.env.PATH, ACTION_PATH: fileURLToPath(new URL('.', import.meta.url)), ROUTES: '/' },
      encoding: 'utf-8',
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/::error::.*BASE_URL is required when SERVER_COMMAND is empty/);
  });

  const runBuild = (env) => {
    const ws = mkdtempSync(join(tmpdir(), 'lh-build-'));
    mkdirSync(join(ws, 'front end'));
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step('Build the site').run], {
      cwd: ws,
      env: { PATH: process.env.PATH, ...env },
    });
    return { status: r.status, ws };
  };

  it('runs BUILD_COMMAND in WORKING_DIRECTORY', () => {
    const { status, ws } = runBuild({ WORKING_DIRECTORY: 'front end', BUILD_COMMAND: 'echo ok > built.txt' });
    expect(status).toBe(0);
    expect(existsSync(join(ws, 'front end', 'built.txt'))).toBe(true);
  });

  it.each([
    ['exit 3', 3],
    ['false | true', 1],
    ['', 0],
    ['   ', 0],
  ])('BUILD_COMMAND %j exits %i', (BUILD_COMMAND, status) => {
    expect(runBuild({ WORKING_DIRECTORY: '.', BUILD_COMMAND }).status).toBe(status);
  });

  it('keeps LIGHTHOUSE_RESULTS valid JSON when the audit step never ran', () => {
    expect(doc.outputs.LIGHTHOUSE_RESULTS.value).toContain("|| '[]'");
  });

  it('documents that a form-factor lhci error leaves LIGHTHOUSE_RESULTS partial', () => {
    expect(doc.outputs.LIGHTHOUSE_RESULTS.description).toMatch(/partial/i);
  });

  const finalStep = doc.runs.steps.at(-1);
  const runFinal = (env) =>
    spawnSync('bash', ['-c', finalStep.run], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf-8' });
  const MISS = 'mobile http://x/: seo 0.5 is below the floor of 0.9';

  it.each(['false', 'False', 'FALSE'])('FAIL_ON_ASSERTION=%s leaves the job green', (value) => {
    expect(runFinal({ ASSERTION_FAILURES: MISS, FAIL_ON_ASSERTION: value }).status).toBe(0);
  });

  it.each(['true', 'TRUE', ''])('FAIL_ON_ASSERTION=%j fails and puts the first miss in the annotation', (value) => {
    const r = runFinal({ ASSERTION_FAILURES: `${MISS}\ndesktop http://x/: seo 0.4 is below the floor of 0.9`, FAIL_ON_ASSERTION: value });
    expect(r.status).toBe(1);
    expect(r.stdout.split('\n').find((l) => l.startsWith('::error'))).toContain(MISS);
  });

  it('passes when nothing missed', () => {
    expect(runFinal({ ASSERTION_FAILURES: '', FAIL_ON_ASSERTION: 'true' }).status).toBe(0);
  });
});

describe('renderSummary', () => {
  const entry = (over = {}) => ({ url: 'http://x/', formFactor: 'mobile', scores: GOOD, floors: FLOORS, passed: true, ...over });
  const rows = (md) => md.split('\n').filter((l) => l.startsWith('|'));

  it('writes one row per URL and form factor with four scores, four floors and pass', () => {
    const md = renderSummary([entry(), entry({ formFactor: 'desktop' })]);
    expect(rows(md)).toHaveLength(4); // head, rule, 2 rows
    expect(rows(md)[2]).toBe(
      '| <code>http&#58;//x/</code> | mobile | 0.97 (floor 0.9) | 1 (floor 0.9) | 1 (floor 0.9) | 1 (floor 0.9) | pass |',
    );
  });

  it('names each failing category with its score and floor, on the failing row only', () => {
    const scores = { ...GOOD, performance: 0.5, seo: null };
    const md = renderSummary([entry({ scores, passed: false }), entry({ formFactor: 'desktop' })]);
    expect(rows(md)[2]).toMatch(/\| fail&#58; performance 0\.5 &#60; 0\.9, seo has no score, floor 0\.9 \|$/);
    expect(rows(md)[3]).toMatch(/\| pass \|$/);
  });

  it('keeps backticks, pipes, newlines and markup inert', () => {
    const url = 'http://x/`a`|b\n## c\r\n<img src=x>[d](e)_f_';
    const md = renderSummary([entry({ url })]);
    expect(rows(md)).toHaveLength(3);
    expect(rows(md)[2].split('|')).toHaveLength(9);
    expect(md.split('\n').filter((l) => l.startsWith('##'))).toEqual(['## Lighthouse']);
    // The URL cell has the one tag we write ourselves; nothing from the URL adds another.
    expect(rows(md)[2].replace(/^\| <code>(.*?)<\/code> \|/, '| $1 |')).not.toMatch(/[`<>\[\]_]/);
  });

  it('says so when nothing ran, and lists why', () => {
    expect(renderSummary([])).toContain('No Lighthouse results.');
    expect(rows(renderSummary([]))).toEqual([]);
    expect(renderSummary([], ['lhci broke |\n`x`'])).toContain('- lhci broke &#124; &#96;x&#96;');
  });
});

describe('run job summary', () => {
  const summaryFor = async (scores, extra = {}) => {
    const ws = mkdtempSync(join(tmpdir(), 'lh-sum-'));
    const file = join(ws, 'summary.md');
    await run({ ...BASE, GITHUB_WORKSPACE: ws, GITHUB_STEP_SUMMARY: file, ...extra }, { lhci: fakeLhci(scores), chromePath: '/c' });
    return readFileSync(file, 'utf-8');
  };

  it('writes the table on a run that misses a floor', async () => {
    const md = await summaryFor({ mobile: { ...GOOD, seo: 0.5 }, desktop: GOOD });
    expect(md.match(/\| pass \|/g)).toHaveLength(2);
    expect(md.match(/seo 0\.5 &#60; 0\.9/g)).toHaveLength(2);
  });

  it('writes a summary when the run never started', async () => {
    expect(await summaryFor({}, { RUNS: 'x' })).toContain('RUNS');
  });
});
