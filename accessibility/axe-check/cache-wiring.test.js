import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const { steps } = parse(readFileSync(new URL('./action.yml', import.meta.url), 'utf-8')).runs;
const at = (id) => steps.findIndex((s) => s.id === id);
const cache = steps.find((s) => s.uses?.startsWith('actions/cache@'));
const version = steps[at('playwright')];

const readVersion = (actionPath) => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-version-'));
  const output = join(dir, 'out');
  writeFileSync(output, '');
  // cwd is not the action, as on a runner, where it is the caller's checkout.
  const r = spawnSync('bash', ['-eo', 'pipefail', '-c', version.run], {
    cwd: dir,
    env: { PATH: process.env.PATH, ACTION_PATH: actionPath, GITHUB_OUTPUT: output },
    encoding: 'utf-8',
  });
  const written = readFileSync(output, 'utf-8').trim();
  rmSync(dir, { recursive: true, force: true });
  return { status: r.status, written, stdout: r.stdout };
};

describe('action.yml Chromium cache', () => {
  it('reads the version, restores the cache, then installs', () => {
    expect(at('playwright')).toBeGreaterThan(-1);
    expect(steps.indexOf(cache)).toBeGreaterThan(at('playwright'));
    expect(at('install_browser')).toBeGreaterThan(steps.indexOf(cache));
    expect(steps[at('install_browser')].run).toContain('playwright install --with-deps chromium');
  });

  it('keys the browser folder on the runner OS, CPU architecture and Playwright version', () => {
    expect(cache.uses).toMatch(/^actions\/cache@[0-9a-f]{40}$/);
    expect(cache.with).toEqual({
      path: '~/.cache/ms-playwright',
      key: 'playwright-chromium-${{ runner.os }}-${{ runner.arch }}-${{ steps.playwright.outputs.VERSION }}',
    });
  });

  it('only runs where a browser is installed', () => {
    expect(version.if).toBe(steps[at('install_browser')].if);
    expect(cache.if).toBe(steps[at('install_browser')].if);
  });

  it("reads the locked version from the action's own folder", () => {
    const { version: installed } = JSON.parse(
      readFileSync(new URL('./node_modules/playwright/package.json', import.meta.url), 'utf-8')
    );
    expect(readVersion(fileURLToPath(new URL('.', import.meta.url))).written).toBe(`VERSION=${installed}`);
  });

  it('fails when the lockfile names no playwright, instead of sharing one key across versions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pw-lock-'));
    writeFileSync(join(dir, 'yarn.lock'), 'playwright-core@1.0.0:\n  version "1.0.0"\n');
    const r = readVersion(dir);
    rmSync(dir, { recursive: true, force: true });
    expect(r).toMatchObject({ status: 1, written: '' });
    expect(r.stdout).toContain('No playwright version found');
  });
});
