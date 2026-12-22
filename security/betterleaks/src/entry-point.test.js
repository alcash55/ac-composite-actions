import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAsEntryPoint } from '../../../test-support/entry-point.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Run from an empty directory so the scan fails on the missing git history
// before it downloads anything.
for (const [file, error] of [
  ['src/index.js', '::error::Required git history is missing'],
  ['dist/index.js', '::error::Required git history is missing'],
  ['src/comment.js', '::error::'],
  ['dist/comment.js', '::error::'],
]) {
  test(`${file} runs under NODE_ENV=test and fails on missing input`, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'betterleaks-entry-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));

    const { status, output } = runAsEntryPoint(join(root, file), {}, cwd);

    assert.equal(status, 1, `exit status for ${file}, output: ${output}`);
    assert.ok(output.includes(error), `expected "${error}" in output of ${file}, got: ${output}`);
  });
}
