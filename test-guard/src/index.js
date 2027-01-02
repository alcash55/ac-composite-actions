import * as core from '@actions/core';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { appendFileSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// processEntities is off so nothing declared in a DOCTYPE is ever expanded.
const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  processEntities: false,
  parseTagValue: false,
  parseAttributeValue: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

// With entity processing off the parser leaves XML's own escapes in place.
// Decode those and numeric references only.
function decode(text) {
  return String(text ?? '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, ref) => {
    if (ref[0] !== '#') return NAMED[ref.toLowerCase()];
    const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

const tagOf = (node) => Object.keys(node).find((key) => key !== ':@');

function parseXml(xml) {
  if (!xml.trim()) throw new Error('The report is empty.');
  // The parser accepts some truncated documents, so validate first.
  const valid = XMLValidator.validate(xml);
  if (valid !== true) throw new Error(`The report is not well-formed XML (line ${valid.err.line}): ${valid.err.msg}`);
  const roots = parser.parse(xml).filter((node) => tagOf(node) !== '#text');
  // The validator lets a second root element through.
  if (roots.length !== 1 || !['testsuites', 'testsuite'].includes(tagOf(roots[0]))) {
    throw new Error('The report is not JUnit XML: it needs a single <testsuites> or <testsuite> root.');
  }
  return roots[0];
}

/**
 * Counts <testcase> elements. Suite attributes are never summed, because Bun
 * nests suites and repeats the totals at every level.
 */
export function readReport(xml) {
  const report = { total: 0, skipped: 0, executed: 0, failed: 0, skippedNames: [], failedNames: [], suiteErrors: [] };
  let declaredBroken = '';

  const visit = (node, suite) => {
    const tag = tagOf(node);
    if (tag === '#text') return;
    const attributes = node[':@'] ?? {};
    const name = decode(attributes.name);
    if (tag === 'testcase') {
      const children = node[tag].map(tagOf);
      const label = [decode(attributes.classname), name].filter(Boolean).join(': ');
      const broken = children.includes('failure') || children.includes('error');
      // pytest writes an empty, nameless case when a run is interrupted before
      // any test finishes. A result inside a nameless case still counts.
      if (!label && !broken && !children.includes('skipped')) return;
      report.total += 1;
      if (broken) {
        report.failed += 1;
        report.failedNames.push(label || '(unnamed)');
      } else if (children.includes('skipped')) {
        report.skipped += 1;
        report.skippedNames.push(label || '(unnamed)');
      }
      return;
    }
    if (tag === 'failure' || tag === 'error') {
      report.suiteErrors.push(`${suite || '(unnamed suite)'}: ${decode(attributes.message) || `<${tag}> outside a test case`}`);
      return;
    }
    if (tag === 'testsuite' || tag === 'testsuites') {
      for (const key of ['failures', 'errors']) {
        if (Number(attributes[key]) > 0) declaredBroken ||= `${name || '(unnamed suite)'}: reports ${key}="${attributes[key]}"`;
      }
    }
    for (const child of node[tag]) visit(child, tag === 'testsuite' ? name : suite);
  };

  visit(parseXml(xml), '');
  // A suite can declare a failure that no element carries.
  if (declaredBroken && !report.failed && !report.suiteErrors.length) report.suiteErrors.push(declaredBroken);
  report.executed = report.total - report.skipped;
  return report;
}

const MAX_NAMES = 20;
const MAX_NAME_LENGTH = 200;

export function parseLimit(name, raw) {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a whole number, 0 or more. Got "${raw}".`);
  }
  return value;
}

/** Returns the real path of the report, which must be a file inside the workspace. */
export function resolveReport(workspace, reportPath) {
  const inside = (base, target) => {
    const path = relative(base, target);
    return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  };
  const outside = () => new Error(`REPORT_PATH must stay inside the workspace. "${reportPath}" does not.`);
  const base = realpathSync(workspace);
  let real;
  try {
    real = realpathSync(resolve(base, reportPath));
  } catch (error) {
    if (!inside(base, resolve(base, reportPath))) throw outside();
    throw new Error(`No report at "${reportPath}" (${error.code}). Check that the test step writes JUnit XML there.`);
  }
  if (!inside(base, real)) throw outside();
  // A FIFO would hang the read.
  if (!statSync(real).isFile()) throw new Error(`REPORT_PATH "${reportPath}" is not a file.`);
  return real;
}

// Test names come from the code under test. One name stays on one line, and
// "##[" is broken up because the runner reads that older command form mid-line.
function oneLine(text) {
  const escaped = text
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, (char) => JSON.stringify(char).slice(1, -1))
    .replaceAll('##[', '## [');
  return escaped.length > MAX_NAME_LENGTH ? `${escaped.slice(0, MAX_NAME_LENGTH)}...` : escaped;
}

function list(title, names) {
  if (!names.length) return [];
  const rest = names.length - MAX_NAMES;
  return [title, ...names.slice(0, MAX_NAMES).map((name) => `- ${oneLine(name)}`), ...(rest > 0 ? [`and ${rest} more`] : [])];
}

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** Returns the failure message lines. Empty means the report passes. */
export function evaluate(report, { maxSkipped, minTests }) {
  const lines = [];
  const tooManySkips = report.skipped > maxSkipped;
  const tooFew = report.executed < minTests;
  if (tooManySkips) lines.push(`Skipped ${plural(report.skipped, 'test')}, and MAX_SKIPPED is ${maxSkipped}.`);
  if (tooFew) lines.push(`Ran ${plural(report.executed, 'test')}, and MIN_TESTS is ${minTests}.`);
  if (tooManySkips || tooFew) lines.push(...list('Skipped tests:', report.skippedNames));
  if (report.failed) lines.push(`${plural(report.failed, 'test')} failed.`, ...list('Failed tests:', report.failedNames));
  lines.push(...list('Errors outside a test:', report.suiteErrors));
  return lines;
}

const escapeHtml = (text) => text.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);

// GitHub renders nothing inside <pre> as Markdown, so HTML escaping covers it.
export function renderSummary(report, lines) {
  return [
    `### test-guard: ${lines.length ? 'failed' : 'passed'}`,
    '',
    '| Total | Skipped | Executed | Failed |',
    '| --- | --- | --- | --- |',
    `| ${report.total} | ${report.skipped} | ${report.executed} | ${report.failed} |`,
    '',
    ...(lines.length ? [`<pre>${escapeHtml(lines.join('\n'))}</pre>`, ''] : []),
  ].join('\n');
}

export function run(env = process.env) {
  const maxSkipped = parseLimit('MAX_SKIPPED', core.getInput('MAX_SKIPPED'));
  const minTests = parseLimit('MIN_TESTS', core.getInput('MIN_TESTS'));
  const reportPath = core.getInput('REPORT_PATH', { required: true });
  const report = readReport(readFileSync(resolveReport(env.GITHUB_WORKSPACE || process.cwd(), reportPath), 'utf8'));

  core.setOutput('TOTAL', report.total);
  core.setOutput('SKIPPED', report.skipped);
  core.setOutput('EXECUTED', report.executed);
  core.setOutput('FAILED', report.failed);

  const lines = evaluate(report, { maxSkipped, minTests });
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, renderSummary(report, lines));
  // setFailed escapes %, CR and LF, so the whole message stays one workflow command.
  if (lines.length) core.setFailed(lines.join('\n'));
  else core.info(`${plural(report.executed, 'test')} ran and ${report.skipped} skipped.`);
}

// Run only as the entry point, so tests can import helpers. Compare real paths:
// Node resolves symlinks in import.meta.url but not in argv, and a mismatch would
// exit 0 without checking anything.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    run();
  } catch (error) {
    core.setFailed(error.message);
  }
}
