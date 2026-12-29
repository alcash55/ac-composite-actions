// Runs the real cspell CLI, unlike index.test.js, which fakes spawnSync. The
// fakes encode what cspell prints and how it exits. This file checks that
// cspell still does that, so a cspell upgrade that moves the summary line or
// changes an exit code fails here instead of reading as a clean run.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runCspell, spellCheckFile } from './index.js';

const here = dirname(fileURLToPath(import.meta.url));
const config = join(here, '..', '.cspell.json');

describe('real cspell', () => {
  it('reports a misspelling under the original file name', () => {
    const result = spellCheckFile('docs/guide.md', 'Hello wrold.\n', config);

    expect(result).toMatchObject({ file: 'docs/guide.md' });
    expect(result.output).toContain('docs/guide.md:1:7 - Unknown word (wrold)');
  });

  it('passes clean text', () => {
    expect(spellCheckFile('docs/guide.md', 'Hello world.\n', config)).toBeNull();
  });

  it('fails on a missing config instead of passing', () => {
    expect(() => spellCheckFile('docs/guide.md', 'Hello world.\n', join(here, 'missing.json'))).toThrow(
      /cspell did not check the file/
    );
  });

  it('fails when the file is outside the config\'s "files" glob', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cspell-outside-'));
    const file = join(dir, 'outside.md');
    writeFileSync(file, 'Hello wrold.\n');

    try {
      expect(() => runCspell(file, config)).toThrow(/cspell did not check the file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
