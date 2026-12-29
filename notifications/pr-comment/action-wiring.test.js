import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

// The wiring lives in action.yml, so a wrong gate or a lost input only shows up on a
// live PR. These read the file as text: this package has no YAML parser, and adding
// one would rewrite bun.lockb in a format CI's pinned Bun cannot read.
const action = readFileSync(new URL('./action.yml', import.meta.url), 'utf-8');

/** The text of one step, from its `- name:` line up to the next step. */
function stepBlock(name) {
  const at = action.indexOf(`    - name: ${name}\n`);
  expect(at, `step "${name}" is missing`).toBeGreaterThan(-1);
  const next = action.indexOf('\n    - name: ', at + 1);
  return action.slice(at, next === -1 ? undefined : next);
}

/** The `if:` of the step named `name`. Fails when the step has none. */
function stepGate(name) {
  const gate = stepBlock(name).match(/\n {6}if: (.+)/);
  expect(gate, `step "${name}" has no if:`).not.toBeNull();
  return gate[1];
}

describe('pr-comment action.yml', () => {
  it('reads each gate from its own step, not the next one', () => {
    expect(stepGate('Format PR comment')).not.toContain('steps.format.outcome');
    expect(stepGate('Upsert PR comment')).toContain("steps.format.outcome == 'success'");
  });

  it('comments on a pull request event', () => {
    expect(stepGate('Format PR comment')).toContain("github.event_name == 'pull_request'");
  });

  it('comments from a workflow_run reporter when the caller names the pull request', () => {
    // A reporter runs outside the PR event. Its PR number comes from a verified artifact.
    expect(stepGate('Format PR comment')).toContain("inputs.PR_NUMBER != ''");
  });

  it('still honors the COMMENT_ON_PR opt-out for both paths', () => {
    expect(stepGate('Format PR comment')).toMatch(/^\$\{\{ !cancelled\(\) && inputs\.COMMENT_ON_PR == 'true' &&/);
  });

  it('runs both steps after an earlier step failed the job, so findings still get a comment', () => {
    // No status function means an implicit success(), which skips them once a scan has failed.
    expect(stepGate('Format PR comment')).toContain('!cancelled()');
    expect(stepGate('Upsert PR comment')).toContain('!cancelled()');
  });

  it('declares FAIL_ON_ERROR, off by default, and hands it to the upsert script', () => {
    expect(action).toMatch(/\n {2}FAIL_ON_ERROR:\n(?:.*\n)*? {4}default: "false"/);
    expect(stepBlock('Upsert PR comment')).toContain('FAIL_ON_ERROR: ${{ inputs.FAIL_ON_ERROR }}');
  });

  // continue-on-error hid formatter bugs and API errors behind a green step.
  // The upsert script now decides which errors only warn.
  it('lets neither step swallow its own failure', () => {
    expect(stepBlock('Format PR comment')).not.toMatch(/^ {6}continue-on-error:/m);
    expect(stepBlock('Upsert PR comment')).not.toMatch(/^ {6}continue-on-error:/m);
  });

  it('keeps expressions out of the run scripts', () => {
    for (const name of ['Format PR comment', 'Upsert PR comment']) {
      const script = stepBlock(name).split('run: |')[1].split('\n      env:')[0];
      expect(script, `${name} run script`).not.toContain('${{');
    }
  });
});
