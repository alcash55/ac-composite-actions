import { describe, expect, it } from 'bun:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAsEntryPoint } from '../../test-support/entry-point.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const cases = [
  ['delete-comment', '::error::Delete Comment Action Failed with error: Missing required input(s)'],
  ['format-comment', '::error::Format Comment failed: KIND must be one of'],
  ['send-comment', '::error::Send Comment Action Failed with error: Missing required input(s)'],
  ['upsert-comment', '::error::Could not post the PR comment: Missing required input(s)'],
].flatMap(([name, error]) => [
  [`github-comments/${name}/index.js`, error],
  [`dist/${name}/index.js`, error],
]);

describe('entry point', () => {
  it.each(cases)('%s runs under NODE_ENV=test and fails on missing input', (file, error) => {
    const { status, output } = runAsEntryPoint(join(root, file));

    expect({ status, output }).toMatchObject({ status: 1, output: expect.stringContaining(error) });
  });
});
