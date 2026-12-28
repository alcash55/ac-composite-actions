import { afterAll, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

// Which inputs make action.yml install, download a browser and run which file
// is decided in YAML and bash, so only a live run would show a mistake.
const doc = parse(readFileSync(new URL('./action.yml', import.meta.url), 'utf-8'));
const step = (id) => doc.runs.steps.find((s) => s.id === id);

// A stand-in `node` that prints the script it was asked to run.
const bin = mkdtempSync(join(tmpdir(), 'axe-modes-'));
writeFileSync(join(bin, 'node'), '#!/bin/sh\necho "$1"\n');
chmodSync(join(bin, 'node'), 0o755);
afterAll(() => rmSync(bin, { recursive: true, force: true }));

const runs = (env) =>
  execFileSync('bash', ['-e', '-c', step('axe_check').run], {
    env: { PATH: `${bin}:${process.env.PATH}`, ACTION_PATH: bin, RESULTS_PATH: '', BASE_URL: '', ...env },
    encoding: 'utf-8',
  }).trim();

describe('action.yml modes', () => {
  it.each(['install', 'install_browser'])('%s runs exactly when BASE_URL is set', (id) => {
    expect(step(id).if, `steps.${id}.if`).toBe("${{ inputs.BASE_URL != '' }}");
  });

  it.each([
    ['RESULTS_PATH only', { RESULTS_PATH: 'r.json' }, `${bin}/dist/index.js`],
    ['BASE_URL only', { BASE_URL: 'http://x' }, 'index.js'],
    ['both', { RESULTS_PATH: 'r.json', BASE_URL: 'http://x' }, 'index.js'],
    // Nothing is installed here, so the bundle has to be what reports the missing input.
    ['neither', {}, `${bin}/dist/index.js`],
  ])('%s runs %s', (mode, env, script) => {
    expect(runs(env), `script run for ${JSON.stringify(env)}`).toBe(script);
  });

  it.each(['RESULTS_PATH', 'BASE_URL'])('the %s description does not say an input is ignored', (name) => {
    expect(doc.inputs[name].description).not.toMatch(/ignored|skips owning/i);
  });
});
