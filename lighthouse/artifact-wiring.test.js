import { describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parse } from 'yaml';

const doc = parse(readFileSync(new URL('./action.yml', import.meta.url), 'utf-8'));
const steps = doc.runs.steps;
const at = (id) => steps.findIndex((s) => s.id === id);
const upload = steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
const naming = steps.find((s) => s.id === 'artifact');

describe('action.yml report artifact', () => {
  it('uploads with a commit-pinned upload-artifact, after the run and before the final fail step', () => {
    expect(upload?.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
    expect(at('lighthouse')).toBeLessThan(steps.indexOf(upload));
    expect(steps.indexOf(upload)).toBeLessThan(steps.length - 1);
    expect(steps.at(-1).name).toBe('Fail on assertion');
  });

  it('runs on a failed job, and UPLOAD_ARTIFACT "false" skips it', () => {
    expect(upload.if).toContain('always()');
    expect(upload.if).toContain("steps.artifact.outcome == 'success'");
    expect(naming.if).toContain('always()');
    expect(naming.if).toContain("inputs.UPLOAD_ARTIFACT != 'false'");
    expect(doc.inputs.UPLOAD_ARTIFACT.default).toBe('true');
  });

  it('uploads the whole results folder, hidden path included, for ARTIFACT_RETENTION_DAYS', () => {
    expect(upload.with).toEqual({
      name: '${{ steps.artifact.outputs.NAME }}',
      path: '${{ steps.lighthouse.outputs.REPORT_PATH }}',
      'include-hidden-files': true,
      'retention-days': '${{ inputs.ARTIFACT_RETENTION_DAYS }}',
    });
    expect(doc.inputs.ARTIFACT_RETENTION_DAYS.default).toBe('7');
  });

  const nameFor = (env = {}) => {
    const output = join(mkdtempSync(join(tmpdir(), 'lh-name-')), 'out');
    const r = spawnSync('bash', ['-eo', 'pipefail', '-c', naming.run], {
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_JOB: 'audit', GITHUB_RUN_ATTEMPT: '2', ...env },
    });
    expect(r.status).toBe(0);
    return readFileSync(output, 'utf-8').trim().replace('NAME=', '');
  };

  it('is deterministic, names the job and attempt, and differs between calls', () => {
    const base = { WORKING_DIRECTORY: 'frontend', JOB_INDEX: '0' };
    expect(nameFor(base)).toBe(nameFor(base));
    expect(nameFor(base)).toMatch(/^lighthouse-audit-2-[0-9a-f]{8}$/);
    for (const other of [{ WORKING_DIRECTORY: 'admin' }, { JOB_INDEX: '1' }, { BASE_URL: 'http://b' }, { ROUTES: '/b' }]) {
      expect(nameFor({ ...base, ...other }), JSON.stringify(other)).not.toBe(nameFor(base));
    }
  });

  it('removes symlinks from the folder before the upload, and keeps the reports and the link target', () => {
    const root = mkdtempSync(join(tmpdir(), 'lh-links-'));
    const reports = join(root, 'results');
    mkdirSync(join(reports, 'mobile'), { recursive: true });
    writeFileSync(join(reports, 'mobile', 'report.json'), '{}');
    writeFileSync(join(root, 'outside'), 'keep');
    symlinkSync(join(root, 'outside'), join(reports, 'mobile', 'leak'));
    nameFor({ GITHUB_WORKSPACE: root, REPORT_PATH: reports });
    expect(existsSync(join(reports, 'mobile', 'leak'))).toBe(false);
    expect(existsSync(join(reports, 'mobile', 'report.json'))).toBe(true);
    expect(readFileSync(join(root, 'outside'), 'utf-8')).toBe('keep');
  });

  it.each(['linked', 'parent/results'])('refuses to upload %s, which goes through a symlink', (path) => {
    const root = mkdtempSync(join(tmpdir(), 'lh-links-'));
    mkdirSync(join(root, 'real', 'results'), { recursive: true });
    symlinkSync(join(root, 'real', 'results'), join(root, 'linked'));
    symlinkSync(join(root, 'real'), join(root, 'parent'));
    const r = spawnSync('bash', ['-eo', 'pipefail', '-c', naming.run], {
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: join(root, 'out'), GITHUB_WORKSPACE: root, REPORT_PATH: join(root, path) },
      encoding: 'utf-8',
    });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('goes through a symlink');
  });

  it('uploads from a workspace that is itself reached through a symlink', () => {
    const root = mkdtempSync(join(tmpdir(), 'lh-links-'));
    mkdirSync(join(root, 'ws', 'results'), { recursive: true });
    symlinkSync(join(root, 'ws'), join(root, 'ws-link'));
    const ws = join(root, 'ws-link');
    expect(nameFor({ GITHUB_WORKSPACE: ws, REPORT_PATH: join(ws, 'results') })).toMatch(/^lighthouse-/);
  });

  it('puts a safe form of COMMENT_KEY in the name', () => {
    expect(nameFor({ COMMENT_KEY: 'Admin: app/v2' })).toMatch(/^lighthouse-audit-2-Admin--app-v2-[0-9a-f]{8}$/);
    expect(nameFor({ COMMENT_KEY: 'a/b' })).not.toBe(nameFor({ COMMENT_KEY: 'a b' }));
  });
});
