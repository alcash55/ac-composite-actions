import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { readReport } from './index.js';

const fixture = (name) => readFileSync(new URL(`../fixtures/${name}.xml`, import.meta.url), 'utf8');
const counts = ({ total, skipped, executed, failed }) => ({ total, skipped, executed, failed });

// Bun nests <testsuite> per describe block and repeats the counts at each level.
for (const runner of ['vitest', 'bun']) {
  test(`${runner}: nested suites are counted from test cases`, () => {
    assert.deepEqual(counts(readReport(fixture(`${runner}-basic`))), { total: 3, skipped: 1, executed: 2, failed: 0 });
  });
}
test('pytest: one passing and one skipped test', () => {
  assert.deepEqual(counts(readReport(fixture('pytest-basic'))), { total: 2, skipped: 1, executed: 1, failed: 0 });
});

// Every one of these came from a real runner; see the README for versions.
const broken = {
  'vitest-failing': [3, 2],
  'bun-failing': [3, 2],
  'pytest-failing': [3, 2],
  'vitest-hook': [4, 2],
  'bun-hook': [3, 2],
  'vitest-load': [1, 1],
  'pytest-load': [1, 1],
  'vitest-unhandled': [2, 1],
};
for (const [name, [total, failed]] of Object.entries(broken)) {
  test(`${name}: <failure> and <error> count as failed tests`, () => {
    const report = readReport(fixture(name));
    assert.deepEqual([report.total, report.failed], [total, failed]);
  });
}

test('pytest: a module skipped at import counts as one skipped test', () => {
  assert.deepEqual(counts(readReport(fixture('pytest-modskip'))), { total: 1, skipped: 1, executed: 0, failed: 0 });
});

// No runner here writes these shapes, so they are written by hand.
test('a suite-level error with no test case is reported', () => {
  const xml = '<testsuites><testsuite name="db" errors="1"><error message="no database"/></testsuite></testsuites>';
  assert.deepEqual(readReport(xml).suiteErrors, ['db: no database']);
});
test('a suite that only declares an error in its attributes is reported', () => {
  const xml = '<testsuite name="db" errors="1" tests="0"></testsuite>';
  assert.deepEqual(readReport(xml).suiteErrors, ['db: reports errors="1"']);
});

for (const name of ['vitest-basic', 'bun-basic', 'pytest-basic']) {
  test(`${name}: every truncation is rejected`, () => {
    const xml = fixture(name).trimEnd();
    for (let length = 0; length < xml.length; length += 1) {
      assert.throws(() => readReport(xml.slice(0, length)), Error, `accepted the first ${length} characters`);
    }
  });
}

test('empty, non-XML, non-JUnit and multi-root files are rejected', () => {
  assert.throws(() => readReport(''), /empty/);
  assert.throws(() => readReport('  \n'), /empty/);
  assert.throws(() => readReport('Tests: 3 passed'), /well-formed|JUnit/);
  assert.throws(() => readReport('{"tests":3}'), /well-formed|JUnit/);
  assert.throws(() => readReport('<coverage><testcase/></coverage>'), /not JUnit/);
  assert.throws(() => readReport('<testsuites/><testsuites/>'), /JUnit|well-formed/);
});

test('external and internal DTD entities are never resolved', () => {
  const doc = (declaration) =>
    `<!DOCTYPE t [${declaration}]><testsuites><testsuite><testcase name="&x;"><skipped/></testcase></testsuite></testsuites>`;
  assert.throws(() => readReport(doc('<!ENTITY x SYSTEM "file:///etc/passwd">')), /[Ee]ntit/);
  assert.deepEqual(readReport(doc('<!ENTITY x "expanded">')).skippedNames, ['&x;']);
});

test('XML escapes in test names are decoded once', () => {
  assert.equal(
    readReport(fixture('bun-hostile')).skippedNames[0],
    '::error::pwned\n::add-mask::x\r100% <img src=x onerror=alert(1)> [a](http://example.com) `b` | c & "d"',
  );
});

// pytest writes one <testcase> with no name when it is interrupted before any test finishes.
test('pytest: the empty test case from an interrupted run is not a test', () => {
  assert.deepEqual(counts(readReport(fixture('pytest-interrupted'))), { total: 0, skipped: 0, executed: 0, failed: 0 });
});

for (const [child, skipped, failed] of [['failure', 0, 1], ['error', 0, 1], ['skipped', 1, 0]]) {
  test(`a test case with no name still counts its <${child}>`, () => {
    const report = readReport(`<testsuite><testcase time="0"><${child}/></testcase></testsuite>`);
    assert.deepEqual([report.total, report.skipped, report.failed], [1, skipped, failed]);
  });
}
