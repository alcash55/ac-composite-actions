// Linux caps one env string at 128 KiB, and a large site's violations are
// bigger than that. These run the real step scripts from the YAML, so a value
// put back into env fails here with E2BIG.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const yaml = (path) => parse(readFileSync(here(path), 'utf-8'));

const axeAction = yaml('./action.yml');
const commentAction = yaml('../../notifications/pr-comment/action.yml');
const workflow = yaml('../../.github/workflows/accessibility-analysis.yml');

const checkStep = axeAction.runs.steps.find((s) => s.id === 'axe_check');
const commentStep = axeAction.runs.steps.find((s) => s.id === 'comment');
const [formatStep, upsertStep] = commentAction.runs.steps;
const failureStep = workflow.jobs.accessibility.steps.find((s) => s.name === 'Fail on any axe violation');

/** Fills `${{ }}`. The operators these files use mean the same in JavaScript. */
const fill = (template, context) =>
  String(template).replace(/\$\{\{(.*?)\}\}/g, (_, expression) =>
    String(new Function(...Object.keys(context), `return (${expression});`)(...Object.values(context)) ?? '')
  );

const fillAll = (map = {}, context) =>
  Object.fromEntries(Object.entries(map).map(([name, value]) => [name, fill(value, context)]));

let dir;

/** Runs a step's script with its env from the YAML and returns what it output. */
function runStep(step, context) {
  const output = join(dir, `output-${Math.random().toString(36).slice(2)}`);
  writeFileSync(output, '');
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: output,
      GITHUB_WORKSPACE: dir,
      ...fillAll(step.env, context),
    },
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  });
  // @actions/core writes NAME<<DELIMITER, the value, then DELIMITER.
  const outputs = {};
  for (const [, name, , value] of readFileSync(output, 'utf-8').matchAll(/^(\w+)<<(\S+)\n([\s\S]*?)\n\2$/gm)) {
    outputs[name] = value;
  }
  return { ...result, outputs };
}

const github = (actionPath) => ({
  action_path: actionPath,
  repository: 'octo/site',
  sha: 'a'.repeat(40),
  token: 'unused',
  event: { pull_request: { head: { sha: '' }, number: '' } },
});

const inputsFor = (action, given) => ({
  ...Object.fromEntries(Object.entries(action.inputs).map(([name, input]) => [name, input.default ?? ''])),
  ...given,
});

function scan(entries) {
  writeFileSync(join(dir, 'results.json'), JSON.stringify(entries));
  const check = runStep(checkStep, {
    inputs: inputsFor(axeAction, { RESULTS_PATH: 'results.json' }),
    github: github(here('.')),
  });
  expect(check.error, 'spawning the check step').toBeUndefined();
  expect(check.status, check.stdout + check.stderr).toBe(0);
  return { check, steps: { axe_check: { outputs: check.outputs, outcome: 'success' } } };
}

/** The check step, then the comment action's format step, wired as the YAML wires them. */
function scanAndFormat(entries) {
  const { check, steps } = scan(entries);
  const inputs = inputsFor(commentAction, fillAll(commentStep.with, { inputs: inputsFor(axeAction, {}), steps }));
  const format = runStep(formatStep, { inputs, github: github(here('../../notifications/pr-comment')) });
  expect(format.error, 'spawning the format step').toBeUndefined();
  expect(format.status, format.stdout + format.stderr).toBe(0);

  return { check, steps, inputs, format };
}

const entriesWith = (count, selector) =>
  Array.from({ length: count }, (_, i) => ({
    route: `/page-${i}`,
    violations: [
      {
        id: 'color-contrast',
        impact: 'serious',
        help: 'Elements must meet minimum color contrast ratio thresholds',
        nodes: [0, 1, 2].map((n) => ({ target: [selector(i, n)], html: `<a>${'x'.repeat(1200)}</a>` })),
      },
    ],
  }));

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'axe-large-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('violations larger than one env var can hold', () => {
  const entries = entriesWith(60, (i, n) => `main > a.link-${i}-${n}`);

  it('is a payload over 200 KB', () => {
    expect(Buffer.byteLength(JSON.stringify(entries))).toBeGreaterThan(200_000);
  });

  it('reaches the PR comment through the check and format steps', () => {
    const { check, format } = scanAndFormat(entries);

    expect(JSON.parse(check.outputs.AXE_VIOLATIONS)).toEqual(entries);
    expect(format.outputs.BODY).toContain('axe found 60 violation(s) on 60 route(s).');
  });

  it.skipIf(spawnSync('jq', ['--version']).status !== 0)('fails the workflow and lists every route', () => {
    const { steps } = scan(entries);
    const result = runStep(failureStep, { steps, inputs: {}, github: github(dir) });

    expect(result.error, 'spawning the failure step').toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain('Axe found 60 accessibility violation(s)');
    expect(result.stdout).toContain('Route /page-59:\n  - color-contrast: main > a.link-59-0');
  });

  it.skipIf(spawnSync('jq', ['--version']).status !== 0)('splits "##[" in the failure step, which the runner reads as a command', () => {
    const { steps } = scan(entriesWith(1, () => '##[stop-commands]x'));
    const result = runStep(failureStep, { steps, inputs: {}, github: github(dir) });

    expect(result.stdout).toContain('## [stop-commands]x');
    expect(result.stdout).not.toContain('##[');
  });

  // 60,000 characters of CJK selectors is about 170 KB.
  it('keeps a non-Latin comment body small enough for the upsert step, and says what it left out', () => {
    const wide = entriesWith(200, (i, n) => `.${'链'.repeat(190)}-${i}-${n}`);
    const { steps, inputs, format } = scanAndFormat(wide);
    const upsert = runStep(upsertStep, {
      inputs,
      steps: { ...steps, format: { outputs: format.outputs } },
      github: github(here('../../notifications/pr-comment')),
    });

    expect(format.outputs.BODY).toMatch(/_\d+ more route\(s\) not shown\./);
    expect(upsert.error, 'spawning the upsert step').toBeUndefined();
    // No PR number here, so the script stops at its config check, having started.
    expect(upsert.stdout).toContain('PR_NUMBER');
  });
});
