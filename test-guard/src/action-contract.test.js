import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { actionSourceFiles, outputContractProblems, scanSetOutputCalls } from '../../test-support/output-contract.js';

const doc = parse(readFileSync(new URL('../action.yml', import.meta.url), 'utf8'));

test('action.yml declares the outputs the code sets', () => {
  const scan = scanSetOutputCalls(actionSourceFiles(fileURLToPath(new URL('.', import.meta.url))));
  assert.deepEqual(outputContractProblems({ action: 'test-guard', doc, scan }), []);
  assert.deepEqual(Object.keys(doc.outputs), ['TOTAL', 'SKIPPED', 'EXECUTED', 'FAILED']);
});

test('action.yml has the issue inputs and passes them to the committed bundle', () => {
  assert.equal(doc.inputs.REPORT_PATH.required, true);
  assert.equal(doc.inputs.MAX_SKIPPED.default, '0');
  assert.equal(doc.inputs.MIN_TESTS.default, '1');
  const [step] = doc.runs.steps;
  assert.equal(step.run, 'node "$ACTION_PATH/dist/index.js"');
  for (const name of Object.keys(doc.inputs)) assert.equal(step.env[`INPUT_${name}`], `\${{ inputs.${name} }}`);
});
