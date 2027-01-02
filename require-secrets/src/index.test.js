import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('./index.js', import.meta.url));

// Runs the entry point the way the action's step does: lists in prefixed
// variables, secrets in the environment, outputs in a file.
function run({ required = '', optional = '', json = '', env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'require-secrets-'));
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const result = spawnSync(process.execPath, [entry], {
    encoding: 'utf8',
    env: {
      ...env,
      REQUIRE_SECRETS_REQUIRED: required,
      REQUIRE_SECRETS_OPTIONAL: optional,
      REQUIRE_SECRETS_JSON: json,
      GITHUB_OUTPUT: output,
    },
  });
  const outputs = readFileSync(output, 'utf8');
  rmSync(dir, { recursive: true, force: true });
  return { status: result.status, log: result.stdout + result.stderr, outputs };
}

const errors = (log) => log.split('\n').filter((line) => line.startsWith('::error::'));

test('reports every missing required name in one error and fails', () => {
  const result = run({ required: 'API_KEY  TOKEN\nDB_URL SET', env: { SET: 'value', TOKEN: '' } });
  assert.equal(result.status, 1, result.log);
  assert.deepEqual(errors(result.log), ['::error::Missing required secrets: API_KEY, TOKEN, DB_URL. Set them in the env: of the step that uses require-secrets.']);
});

test('passes with no missing output when every name is set', () => {
  const result = run({ required: 'API_KEY', optional: 'HOOK', env: { API_KEY: 'k', HOOK: 'h' } });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.outputs, 'MISSING_OPTIONAL=[]\n');
});

test('treats a whitespace-only value as missing', () => {
  const result = run({ required: 'API_KEY', env: { API_KEY: ' \n\t ' } });
  assert.equal(result.status, 1, result.log);
  assert.match(errors(result.log)[0], /Missing required secrets: API_KEY\./);
});

test('warns about missing optional names, outputs them and passes', () => {
  const result = run({ required: 'API_KEY', optional: 'HOOK\nOTHER SET', env: { API_KEY: 'k', OTHER: '  ', SET: 's' } });
  assert.equal(result.status, 0, result.log);
  assert.match(result.log, /^::warning::Optional secrets not set: HOOK, OTHER$/m);
  assert.equal(result.outputs, 'MISSING_OPTIONAL=["HOOK","OTHER"]\n');
});

test('does not treat inherited object properties as set secrets', () => {
  const result = run({ required: 'toString constructor __proto__' });
  assert.equal(result.status, 1, result.log);
  assert.match(errors(result.log)[0], /toString, constructor, __proto__\./);
});

test('accepts secrets named like the action inputs', () => {
  const result = run({ required: 'REQUIRED OPTIONAL JSON', json: 'JSON', env: { REQUIRED: 'a', OPTIONAL: 'b', JSON: '{}' } });
  assert.equal(result.status, 0, result.log);
});

test('fails on invalid JSON, naming the secret without its value or the parser message', () => {
  const value = '{"client_secret": "s3cr3t-XYZ" oops';
  let parserMessage;
  try { JSON.parse(value); } catch (error) { parserMessage = error.message; }
  const result = run({ required: 'TOKEN_JSON', optional: 'EXTRA_JSON', json: 'TOKEN_JSON EXTRA_JSON', env: { TOKEN_JSON: value, EXTRA_JSON: 'nope-9Q' } });
  assert.equal(result.status, 1, result.log);
  assert.deepEqual(errors(result.log), ['::error::Not valid JSON: TOKEN_JSON, EXTRA_JSON.']);
  for (const leak of ['s3cr3t', 'client_secret', 'nope-9Q', parserMessage, 'position']) {
    assert.ok(!result.log.includes(leak), `log contains ${leak}: ${result.log}`);
  }
});

test('skips the JSON check for an unset optional name', () => {
  const result = run({ optional: 'EXTRA_JSON', json: 'EXTRA_JSON' });
  assert.equal(result.status, 0, result.log);
});

for (const [label, lists, message] of [
  ['a name with a dash', { required: 'GOOD bad-name' }, /REQUIRED entry 2 is not a valid environment variable name/],
  ['a name starting with a digit', { optional: '1ABC' }, /OPTIONAL entry 1 is not a valid/],
  ['a value pasted where a name belongs', { required: 'A', json: 'p@ss.w0rd' }, /JSON entry 1 is not a valid/],
  ['empty REQUIRED and OPTIONAL', { required: ' \n ' }, /REQUIRED and OPTIONAL are both empty/],
  ['a JSON name in neither list', { required: 'A', json: 'B' }, /JSON lists B, which is in neither REQUIRED nor OPTIONAL/],
  ['a name the action uses itself', { required: 'REQUIRE_SECRETS_REQUIRED' }, /REQUIRED entry 1 starts with REQUIRE_SECRETS_, which the action reserves/],
]) {
  test(`rejects ${label}`, () => {
    const result = run({ ...lists, env: { A: 'a' } });
    assert.equal(result.status, 1, result.log);
    assert.match(errors(result.log).join('\n'), message);
    assert.ok(!result.log.includes('p@ss'), result.log);
    assert.equal(result.outputs, '');
  });
}

test('never writes a secret value to logs or outputs on any path', () => {
  const secret = 'zz-SECRET-VALUE-1\nzz-SECRET-VALUE-2';
  const json = JSON.stringify({ key: 'zz-SECRET-JSON' });
  for (const lists of [
    { required: 'A J', json: 'J' },
    { required: 'A J MISSING', optional: 'GONE' },
    { required: 'A', json: 'A' },
    { required: 'A bad-name' },
    { required: 'A', json: 'J' },
  ]) {
    const result = run({ ...lists, env: { A: secret, J: json } });
    assert.ok(!(result.log + result.outputs).includes('zz-SECRET'), result.log + result.outputs);
  }
});

// Runs the command from action.yml so a renamed variable or script path fails here.
test('action.yml passes its inputs under the names the script reads', () => {
  const action = readFileSync(new URL('../action.yml', import.meta.url), 'utf8');
  const dir = mkdtempSync(join(tmpdir(), 'require-secrets-'));
  const mapped = Object.fromEntries([...action.matchAll(/^ +(REQUIRE_SECRETS_\w+): \$\{\{ inputs\.(\w+) \}\}$/gm)].map((m) => [m[2], m[1]]));
  assert.deepEqual(Object.keys(mapped).sort(), ['JSON', 'OPTIONAL', 'REQUIRED']);
  const command = action.match(/^ +run: (.+)$/m)[1];
  const result = spawnSync('bash', ['-c', command], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GITHUB_ACTION_PATH: fileURLToPath(new URL('..', import.meta.url)),
      GITHUB_OUTPUT: join(dir, 'output'),
      [mapped.REQUIRED]: 'A',
      [mapped.OPTIONAL]: 'B',
      [mapped.JSON]: 'A',
      A: '[1]',
    },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(join(dir, 'output'), 'utf8'), 'MISSING_OPTIONAL=["B"]\n');
  rmSync(dir, { recursive: true, force: true });
});
