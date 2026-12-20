import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parse } from 'yaml';
import { fileURLToPath } from 'url';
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
      failOnAssertion: true,
      floors: FLOORS,
    });
  });

  it('reads custom floors, form factors, runs and FAIL_ON_ASSERTION', () => {
    const c = readConfig({
      ...BASE,
      FORM_FACTORS: 'desktop',
      RUNS: '5',
      MIN_PERFORMANCE: '0.93',
      MIN_SEO: '1',
      MIN_ACCESSIBILITY: '0',
      FAIL_ON_ASSERTION: 'false',
    });
    expect(c.formFactors).toEqual(['desktop']);
    expect(c.runs).toBe(5);
    expect(c.floors).toEqual({ performance: 0.93, accessibility: 0, 'best-practices': 0.9, seo: 1 });
    expect(c.failOnAssertion).toBe(false);
  });

  it.each([
    [{ ROUTES: '' }, /ROUTES/],
    [{ BASE_URL: '' }, /BASE_URL/],
    [{ BASE_URL: 'not a url' }, /BASE_URL/],
    [{ FORM_FACTORS: 'mobile tablet' }, /tablet/],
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

describe('evaluateScores', () => {
  it('passes a score exactly at its floor', () => {
    expect(evaluateScores({ ...GOOD, performance: 0.9 }, FLOORS)).toEqual([]);
  });

  it('fails a score just under its floor and names category, score and floor', () => {
    const misses = evaluateScores({ ...GOOD, seo: 0.89 }, FLOORS);
    expect(misses).toEqual([{ category: 'seo', score: 0.89, floor: 0.9 }]);
  });
});

describe('failureMessage', () => {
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
  const config = () => readConfig({ ...BASE, RESULTS_DIR: join(mkdtempSync(join(tmpdir(), 'lh-run-')), 'results') });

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
