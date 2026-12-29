import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

// The reusable workflow repeats every input of the action. Nothing else notices
// when one is added to the action and forgotten here.
const load = (path) => parse(readFileSync(new URL(path, import.meta.url), 'utf-8'));
const action = load('./action.yml');
const workflow = load('../../.github/workflows/accessibility-analysis.yml');
const inputs = workflow.on.workflow_call.inputs;
const axeStep = workflow.jobs.accessibility.steps.find((s) => s.id === 'axe_check');

// Left out on purpose: the wrapper comments on the pull request that triggered
// it, in its own repository, with its own token. The action's defaults do that.
const NOT_EXPOSED = ['GH_TOKEN', 'GITHUB_ORG', 'PR_NUMBER'];

describe('accessibility-analysis.yml mirrors axe-check', () => {
  const expected = Object.keys(action.inputs).filter((name) => !NOT_EXPOSED.includes(name));

  it('declares exactly the action inputs, minus the exceptions', () => {
    expect(Object.keys(inputs).sort()).toEqual([...expected].sort());
    expect(Object.keys(action.inputs), 'every exception is a real action input').toEqual(
      expect.arrayContaining(NOT_EXPOSED)
    );
  });

  it.each(expected)('%s has the action default', (name) => {
    expect(String(inputs[name]?.default), `workflow default of ${name}`).toBe(String(action.inputs[name].default));
  });

  it('forwards each input under its own name, and nothing else', () => {
    expect(axeStep.with).toEqual(Object.fromEntries(expected.map((name) => [name, `\${{ inputs.${name} }}`])));
  });

  it('types BLOCK_EXTERNAL as a boolean and RETRIES as a string', () => {
    expect(inputs.BLOCK_EXTERNAL?.type).toBe('boolean');
    expect(inputs.RETRIES?.type).toBe('string');
  });
});

/** Evaluates the group's `format()` expression for one call. */
function group(values) {
  const [, template, args] = workflow.concurrency.group.match(/^\$\{\{ format\('(.*?)', (.*)\) \}\}$/);
  const parts = args.split(', ').map((arg) => {
    if (arg === 'toJSON(github.workflow)') return JSON.stringify('Accessibility');
    const input = arg.match(/^toJSON\(inputs\.(\w+)\)$/);
    if (input) return JSON.stringify(values[input[1]] ?? inputs[input[1]].default);
    expect(arg, 'the only other part is the PR number or ref').toBe('github.event.pull_request.number || github.ref');
    return '1234';
  });
  return template.replace(/\{(\d+)\}/g, (_, i) => parts[i]);
}

describe('concurrency group', () => {
  const call = {
    BASE_URL: 'http://127.0.0.1:4173',
    RESULTS_PATH: 'frontend/test-results/axe-results.json',
    VIEWPORTS: 'phone=390x844 desktop=1366x800',
    COLOR_SCHEMES: 'light dark',
  };

  it.each([
    ['COLOR_SCHEMES', 'dark'],
    ['VIEWPORTS', 'phone=390x844'],
    ['COMMENT_KEY', 'second'],
  ])('separates two calls that differ only in %s', (name, value) => {
    expect(group({ ...call, [name]: value })).not.toBe(group(call));
  });

  it.each(['ROUTES', 'WAIT_FOR'])('leaves %s out, however long it is', (name) => {
    expect(group({ ...call, [name]: 'x'.repeat(500) })).toBe(group(call));
  });

  it('keeps the PR number last, after every caller value', () => {
    expect(group(call)).toMatch(/\|1234$/);
  });

  it('stays under GitHub\'s 400 character limit for a Portfolio-sized call', () => {
    const name = group({ ...call, COMMENT_KEY: 'stateful-routes' });
    expect(name.length, name).toBeLessThan(400);
  });
});
