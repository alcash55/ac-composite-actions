import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { parse } from 'yaml';

// The PR comment is wired in action.yml, not in index.js, so a typo in the
// wiring would only show up on a live PR. Pin the wiring here.
const doc = parse(readFileSync(new URL('./action.yml', import.meta.url), 'utf-8'));
const steps = doc.runs.steps;
const commentStep = steps.find((step) => step.id === 'comment');

describe('action.yml PR comment wiring', () => {
  it('delegates to notifications/pr-comment with KIND lighthouse', () => {
    expect(commentStep?.uses, "no step with id 'comment' that uses a pr-comment action").toBe(
      'alcash55/ac-composite-actions/notifications/pr-comment@main',
    );
    expect(commentStep.with.KIND).toBe('lighthouse');
  });

  // Missed floors leave the audit step green, so this posts on them. An lhci
  // error fails it, and posting partial or empty results would clear the comment.
  it('feeds it the results, whenever the audit step succeeded, whatever failed elsewhere', () => {
    expect(commentStep.with.DATA).toBe('${{ steps.lighthouse.outputs.LIGHTHOUSE_RESULTS }}');
    expect(commentStep.if).toBe("${{ !cancelled() && steps.lighthouse.outcome == 'success' }}");
  });

  it('runs after the run and the upload, and before the final fail step', () => {
    const order = ['lighthouse', 'comment'].map((id) => steps.findIndex((s) => s.id === id));
    const upload = steps.findIndex((s) => s.uses?.startsWith('actions/upload-artifact@'));
    expect(order[0]).toBeLessThan(upload);
    expect(upload).toBeLessThan(order[1]);
    expect(order[1]).toBe(steps.length - 2);
    expect(steps.at(-1).name).toBe('Fail on assertion');
  });

  it('takes an optional COMMENT_KEY and forwards it to pr-comment', () => {
    expect(doc.inputs.COMMENT_KEY.default).toBe('');
    expect(commentStep.with.COMMENT_KEY).toBe('${{ inputs.COMMENT_KEY }}');
  });

  it('can be turned off, and is on by default', () => {
    expect(doc.inputs.COMMENT_ON_PR.default).toBe('true');
    expect(commentStep.with.COMMENT_ON_PR).toBe('${{ inputs.COMMENT_ON_PR }}');
  });

  it('forwards every input pr-comment needs to find the PR', () => {
    for (const name of ['GH_TOKEN', 'GITHUB_ORG', 'PR_NUMBER']) {
      expect(doc.inputs[name]?.default, `action.yml input ${name}`).toBe('');
      expect(commentStep.with[name]).toBe(`\${{ inputs.${name} }}`);
    }
  });

  it('documents the marker', () => {
    expect(doc.description).toMatch(/`lighthouse`[\s\S]*COMMENT_KEY/);
  });
});
