import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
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
  error: vi.fn(),
}));

import * as core from '@actions/core';
import { formatSpell, run, MAX_COMMENT_LENGTH, OVERFLOW_HEADING } from './index.js';

beforeEach(() => {
  vi.clearAllMocks();
});

// Required: the output-name contract that the CSPELL_ERRORS/SPELL_ERRORS
// mismatch in the sibling spellcheck action would have caught.
describe('action.yml <-> index.js output contract', () => {
  it('declares every output the code sets, and sets every output action.yml declares', () => {
    const doc = parse(readFileSync(new URL('./action.yml', import.meta.url), 'utf-8'));

    expect(declaredOutputNames(doc)).not.toHaveLength(0);

    const scan = scanSetOutputCalls(actionSourceFiles(fileURLToPath(new URL('.', import.meta.url))));

    expect(outputContractProblems({ action: 'format-message', doc, scan })).toEqual([]);
  });
});

describe('formatSpell', () => {
  it('returns an empty string for an empty/undefined message rather than throwing', () => {
    expect(formatSpell('')).toBe('');
    expect(formatSpell(undefined)).toBe('');
  });

  it('returns an empty string for an empty error array', () => {
    expect(formatSpell('[]')).toBe('');
  });

  // Returning '' here posted nothing and passed, which read as a clean check.
  it('throws on invalid JSON instead of reporting a clean check', () => {
    expect(() => formatSpell('not json')).toThrow(/SPELL_MESSAGE is not valid JSON/);
  });

  it('throws when SPELL_MESSAGE is JSON but not an array', () => {
    expect(() => formatSpell('{"file":"a.md"}')).toThrow(/must be a JSON array/);
  });

  it('renders a "# Spell Check" heading with one section per file', () => {
    const message = formatSpell(
      JSON.stringify([
        { file: 'docs/a.md', output: "a.md:1:1 - Unknown word (wrod)" },
        { file: 'docs/b.md', output: "b.md:2:3 - Unknown word (mispelled)" },
      ])
    );

    expect(message.startsWith('# Spell Check')).toBe(true);
    expect(message).toContain('docs/a.md');
    expect(message).toContain('docs/b.md');
    expect(message).toContain('wrod');
    expect(message).toContain('mispelled');
  });

  // The overflow heading must match one of delete-comment's filter prefixes
  // verbatim, or a later run can never find and remove this comment.
  it('switches to the "too many errors" heading once the body would be too large', () => {
    const hugeErrors = Array.from({ length: 50 }, (_, i) => ({
      file: `docs/file-${i}.md`,
      output: 'x'.repeat(2000),
    }));

    const message = formatSpell(JSON.stringify(hugeErrors));

    expect(message.startsWith(`${OVERFLOW_HEADING}\n`)).toBe(true);
    const deleteComment = readFileSync(
      new URL('../notifications/github-comments/delete-comment/index.js', import.meta.url),
      'utf-8',
    );
    expect(deleteComment, 'delete-comment does not filter on OVERFLOW_HEADING').toContain(`'${OVERFLOW_HEADING}'`);
    expect(message.length).toBeLessThan(MAX_COMMENT_LENGTH);
    // Every file is still named, even though its cspell output was dropped.
    expect(message).toContain('docs/file-0.md');
    expect(message).toContain('docs/file-49.md');
  });

  it('never produces a body over the GitHub comment size limit', () => {
    const hugeErrors = Array.from({ length: 200 }, (_, i) => ({
      file: `docs/file-${i}.md`,
      output: 'x'.repeat(5000),
    }));

    const message = formatSpell(JSON.stringify(hugeErrors));

    expect(message.length).toBeLessThanOrEqual(MAX_COMMENT_LENGTH);
  });
});

describe('run', () => {
  it('reads SPELL_MESSAGE and sets FORMATTED_MESSAGE', () => {
    const original = process.env.SPELL_MESSAGE;
    process.env.SPELL_MESSAGE = JSON.stringify([{ file: 'a.md', output: 'bad word' }]);

    try {
      const result = run();

      expect(result).toContain('# Spell Check');
      expect(core.setOutput).toHaveBeenCalledWith('FORMATTED_MESSAGE', result);
    } finally {
      process.env.SPELL_MESSAGE = original;
    }
  });

  it('sets FORMATTED_MESSAGE to an empty string rather than skipping the output when clean', () => {
    const original = process.env.SPELL_MESSAGE;
    process.env.SPELL_MESSAGE = '[]';

    try {
      run();

      expect(core.setOutput).toHaveBeenCalledWith('FORMATTED_MESSAGE', '');
    } finally {
      process.env.SPELL_MESSAGE = original;
    }
  });
});
