import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';

// Runs the script the way action.yml does. TEST_GUARD_ENTRY points the same
// tests at the committed bundle.
const entry = process.env.TEST_GUARD_ENTRY || fileURLToPath(new URL('./index.js', import.meta.url));
const fixtures = fileURLToPath(new URL('../fixtures/', import.meta.url));

const root = mkdtempSync(join(tmpdir(), 'test-guard-'));
after(() => rmSync(root, { recursive: true, force: true }));

function workspace(files = {}) {
  const dir = mkdtempSync(join(root, 'ws-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}
const fixtureWorkspace = (name) => {
  const dir = workspace();
  copyFileSync(join(fixtures, `${name}.xml`), join(dir, 'report.xml'));
  return dir;
};

function guard(dir, inputs = {}, script = entry) {
  const output = join(root, `output-${Math.random()}`);
  const summary = join(root, `summary-${Math.random()}`);
  writeFileSync(output, '');
  writeFileSync(summary, '');
  const result = spawnSync('node', [script], {
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      GITHUB_WORKSPACE: dir,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      INPUT_REPORT_PATH: 'report.xml',
      INPUT_MAX_SKIPPED: '0',
      INPUT_MIN_TESTS: '1',
      ...inputs,
    },
  });
  const outputs = {};
  for (const [, key, value] of readFileSync(output, 'utf8').matchAll(/^(\w+)<<\S+\n(.*)\n\S+$/gm)) outputs[key] = value;
  return { status: result.status, log: `${result.stdout}${result.stderr}`, outputs, summary: readFileSync(summary, 'utf8') };
}

// What the runner shows after it unescapes a workflow command.
const shown = (log) => log.replaceAll('%0D', '\r').replaceAll('%0A', '\n').replaceAll('%25', '%');

test('a report inside the limits passes and sets the outputs', () => {
  const result = guard(fixtureWorkspace('bun-basic'), { INPUT_MAX_SKIPPED: '1', INPUT_MIN_TESTS: '2' });
  assert.equal(result.status, 0, result.log);
  assert.deepEqual(result.outputs, { TOTAL: '3', SKIPPED: '1', EXECUTED: '2', FAILED: '0' });
  assert.match(result.summary, /\| 3 \| 1 \| 2 \| 0 \|/);
});

test('too many skips fails with the count, the limit and the names', () => {
  const result = guard(fixtureWorkspace('vitest-basic'));
  assert.equal(result.status, 1);
  assert.match(shown(result.log), /Skipped 1 test, and MAX_SKIPPED is 0\./);
  assert.match(shown(result.log), /vitest-basic|basic\.test\.js: outer > inner > is skipped/);
  assert.equal(result.outputs.SKIPPED, '1');
});

test('too few executed tests fails with the count, the limit and the skipped names', () => {
  const result = guard(fixtureWorkspace('pytest-modskip'), { INPUT_MAX_SKIPPED: '5' });
  assert.equal(result.status, 1);
  assert.match(shown(result.log), /Ran 0 tests, and MIN_TESTS is 1\./);
  assert.match(shown(result.log), /test_modskip/);
});

test('only the first 20 skipped names are listed', () => {
  const cases = Array.from({ length: 25 }, (_, i) => `<testcase name="case-${i + 1}."><skipped/></testcase>`).join('');
  const result = guard(workspace({ 'report.xml': `<testsuite>${cases}</testsuite>` }), { INPUT_MIN_TESTS: '0' });
  assert.equal(result.status, 1);
  assert.match(result.log, /case-20\./);
  assert.doesNotMatch(result.log + result.summary, /case-21\./);
  assert.match(shown(result.log), /and 5 more/);
});

test('failed tests fail the step even with no skips', () => {
  const result = guard(fixtureWorkspace('pytest-failing'), { INPUT_MAX_SKIPPED: '9' });
  assert.equal(result.status, 1);
  assert.match(shown(result.log), /2 tests failed/);
  assert.match(shown(result.log), /test_failing: test_errors/);
  assert.equal(result.outputs.FAILED, '2');
});

test('a suite-level error fails the step', () => {
  const xml = '<testsuites><testsuite name="ok"><testcase name="a"/></testsuite><testsuite name="db"><error message="down"/></testsuite></testsuites>';
  const result = guard(workspace({ 'report.xml': xml }));
  assert.equal(result.status, 1);
  assert.match(shown(result.log), /db: down/);
});

for (const [label, files] of [
  ['missing', {}],
  ['empty', { 'report.xml': '' }],
  ['truncated', { 'report.xml': '<testsuites><testsuite><testcase name="a"/>' }],
  ['non-JUnit', { 'report.xml': '<html/>' }],
]) {
  test(`a ${label} report fails and reports no counts`, () => {
    const result = guard(workspace(files), { INPUT_MIN_TESTS: '0' });
    assert.equal(result.status, 1, result.log);
    assert.match(result.log, /^::error::/m);
    assert.deepEqual(result.outputs, {});
  });
}

test('a directory as REPORT_PATH fails', () => {
  const result = guard(workspace(), { INPUT_REPORT_PATH: '.' });
  assert.equal(result.status, 1);
  assert.match(result.log, /not a file/);
});

for (const name of ['INPUT_MAX_SKIPPED', 'INPUT_MIN_TESTS']) {
  for (const value of ['-1', '1.5', 'abc', '', '1e3', '0x1', '99999999999999999999']) {
    test(`${name}=${JSON.stringify(value)} fails with a clear message`, () => {
      const result = guard(fixtureWorkspace('bun-basic'), { [name]: value });
      assert.equal(result.status, 1);
      assert.match(result.log, new RegExp(`${name.slice(6)} must be a whole number, 0 or more`));
    });
  }
}

test('REPORT_PATH cannot leave the workspace, directly or through a symlink', () => {
  const outside = workspace({ 'report.xml': '<testsuite><testcase name="a"/></testsuite>' });
  const dir = workspace();
  symlinkSync(join(outside, 'report.xml'), join(dir, 'file-link.xml'));
  symlinkSync(outside, join(dir, 'dir-link'));
  for (const path of [join('..', outside.split('/').pop(), 'report.xml'), join(outside, 'report.xml'), 'file-link.xml', 'dir-link/report.xml']) {
    const result = guard(dir, { INPUT_REPORT_PATH: path });
    assert.equal(result.status, 1, path);
    assert.match(result.log, /inside the workspace/, path);
    assert.deepEqual(result.outputs, {}, path);
  }
});

test('a symlink that stays inside the workspace works, as does a symlinked workspace', () => {
  const dir = workspace({ 'real.xml': '<testsuite><testcase name="a"/></testsuite>' });
  mkdirSync(join(dir, 'sub'));
  symlinkSync(join(dir, 'real.xml'), join(dir, 'report.xml'));
  const link = join(root, `linked-${Math.random()}`);
  symlinkSync(dir, link);
  assert.equal(guard(link).status, 0);
});

for (const runner of ['vitest', 'bun', 'pytest']) {
  test(`${runner}: hostile test names cannot run commands or add markup`, () => {
    const result = guard(fixtureWorkspace(`${runner}-hostile`));
    assert.equal(result.status, 1);
    const commands = result.log.split(/\r\n|\r|\n/).filter((line) => line.trimStart().startsWith('::'));
    assert.equal(commands.length, 1, result.log);
    assert.ok(commands[0].startsWith('::error::'));
    assert.doesNotMatch(result.log, /##\[/);
    assert.doesNotMatch(result.summary, /<img|<\/pre>.*<img/);
    assert.match(result.summary, /&lt;img src=x/);
  });
}

test('names cannot close the summary block or use the ##[ command form', () => {
  const xml = '<testsuite><testcase name="&lt;/pre&gt;&lt;h1&gt;x ##[add-mask]y"><skipped/></testcase></testsuite>';
  const result = guard(workspace({ 'report.xml': xml }), { INPUT_MIN_TESTS: '0' });
  assert.equal(result.summary.split('</pre>').length, 2, result.summary);
  assert.doesNotMatch(result.summary, /<h1>/);
  assert.doesNotMatch(result.log, /##\[/);
});

test('a name with line breaks stays on one list line', () => {
  const result = guard(fixtureWorkspace('bun-hostile'), { INPUT_MIN_TESTS: '0' });
  assert.match(shown(result.log), /^- ::error::pwned\\n::add-mask::x\\r100% /m);
});

test('an interrupted pytest run fails as zero tests run', () => {
  const result = guard(fixtureWorkspace('pytest-interrupted'));
  assert.equal(result.status, 1, result.log);
  assert.match(shown(result.log), /Ran 0 tests, and MIN_TESTS is 1\./);
});

// Node resolves the script it runs to its real path but leaves argv as typed, so
// a self-hosted runner with a symlinked work directory must still run the check.
test('the built bundle runs through a symlinked action directory', () => {
  const action = join(root, 'action-link');
  symlinkSync(fileURLToPath(new URL('../', import.meta.url)), action);
  const result = guard(fixtureWorkspace('pytest-failing'), { INPUT_MAX_SKIPPED: '9' }, join(action, 'dist', 'index.js'));
  assert.equal(result.status, 1, `exit ${result.status}, log: ${JSON.stringify(result.log)}`);
  assert.match(shown(result.log), /2 tests failed/);
});
