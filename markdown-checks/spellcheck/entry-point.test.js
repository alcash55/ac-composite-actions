import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runAsEntryPoint } from '../../test-support/entry-point.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('entry point', () => {
  it('runs under NODE_ENV=test and fails on bad input', () => {
    const { status, output } = runAsEntryPoint(join(here, 'index.js'), { SPELLCHECK_MODE: 'bogus' });

    expect({ status, output }).toMatchObject({
      status: 1,
      output: expect.stringContaining('::error::Spell check action failed: SPELLCHECK_MODE must be'),
    });
  });
});
