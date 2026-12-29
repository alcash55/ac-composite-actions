import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { parse } from 'yaml';

const load = (path) => parse(readFileSync(new URL(path, import.meta.url), 'utf-8'));
const action = load('./action.yml');
const workflow = load('../.github/workflows/lighthouse-analysis.yml');
const inputs = workflow.on.workflow_call.inputs;
const secrets = workflow.on.workflow_call.secrets;
const job = workflow.jobs.lighthouse;
const call = job.steps.find((s) => s.uses === 'alcash55/ac-composite-actions/lighthouse@main');

// A token passed as a plain input would not be masked, so it is a secret.
const SECRETS = ['GH_TOKEN'];

describe('lighthouse-analysis.yml mirrors lighthouse/action.yml', () => {
  it('takes exactly the action inputs', () => {
    expect(Object.keys(inputs).concat(Object.keys(secrets)).sort()).toEqual(Object.keys(action.inputs).sort());
    expect(Object.keys(secrets)).toEqual(SECRETS);
  });

  it.each(Object.keys(action.inputs).filter((n) => !SECRETS.includes(n)))('%s has the same default', (name) => {
    expect(String(inputs[name].default ?? '')).toBe(String(action.inputs[name].default ?? ''));
    expect(['string', 'boolean']).toContain(inputs[name].type);
  });

  it('forwards every input to the action step', () => {
    const expected = Object.fromEntries(
      Object.keys(action.inputs).map((n) => [n, `\${{ ${SECRETS.includes(n) ? 'secrets' : 'inputs'}.${n} }}`]),
    );
    expect(call.with).toEqual(expected);
  });

  it('accepts the Portfolio call as written, quoted floors included', () => {
    const portfolio = {
      WORKING_DIRECTORY: 'frontend',
      BUILD_COMMAND: 'bun run build',
      SERVER_COMMAND: 'bunx vite preview --host 127.0.0.1 --port 4175 --strictPort',
      SERVER_READY_PATTERN: 'Local',
      ROUTES: '/  /projects/portfolio-website  /experience/ncr-voyix-docs  /contact',
      MIN_PERFORMANCE: '0.93',
      MIN_ACCESSIBILITY: '1',
      MIN_BEST_PRACTICES: '0.96',
      MIN_SEO: '1',
    };
    for (const name of Object.keys(portfolio)) expect(inputs[name]?.type, name).toBe('string');
  });

  it('checks out, calls the action, and adds no upload, failure step or permissions of its own', () => {
    expect(job.steps.map((s) => s.uses)).toEqual(['actions/checkout@v7', call.uses]);
    expect(workflow.permissions).toBeUndefined();
    expect(job.permissions).toBeUndefined();
  });

  it('keys concurrency on what tells calls apart, with a literal prefix and no ROUTES', () => {
    const { group, 'cancel-in-progress': cancel } = workflow.concurrency;
    expect(group).toMatch(/^\$\{\{ format\('lighthouse-analysis-\{0\}\|/);
    for (const name of ['BASE_URL', 'WORKING_DIRECTORY', 'COMMENT_KEY']) expect(group).toContain(`toJSON(inputs.${name})`);
    expect(group).not.toContain('ROUTES');
    expect(group).toMatch(/github\.event\.pull_request\.number \|\| github\.ref\) \}\}$/);
    expect(cancel).toBe(true);
  });
});
