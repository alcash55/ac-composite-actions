/**
 * Turns a checker action's output (spellcheck, axe, ATS) into the markdown
 * body of its pull request comment. Pure formatting: the upsert-comment
 * script owns marker handling and talking to GitHub.
 *
 * An empty body means "this check is clean, remove your old comment".
 *
 * Filenames, words, selectors, and axe help text all come from the PR author
 * or the page under test. Every one goes through codeSpan or escapeText so it
 * cannot add markdown, HTML, a link, or an @mention to the comment.
 */

import * as core from '@actions/core';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * GitHub rejects comment bodies over 65536 characters. Same budget as
 * format-message, leaving room for the marker and the truncation notice.
 */
export const MAX_BODY_LENGTH = 60000;

/**
 * The body reaches upsert-comment in an env var, which Linux caps at 128 KiB.
 * 60,000 non-ASCII characters can be three times that many bytes.
 */
const MAX_BODY_BYTES = 120_000;

/** Room kept free for the "N more not shown" notice joinWithinLimit appends. */
const NOTICE_RESERVE = 200;

const MAX_SELECTORS_PER_VIOLATION = 3;
const MAX_TEXT_LENGTH = 200;

/**
 * Collapses control characters and whitespace runs, and caps the length.
 * A value may not carry a line break, or it could start a new markdown block.
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
export function cleanText(value, max = MAX_TEXT_LENGTH) {
  // eslint-disable-next-line no-control-regex
  const flat = String(value ?? '').replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Wraps text in an inline code span that cannot be closed early. The fence
 * is one backtick longer than the longest backtick run inside the text.
 * Inside a code span markdown, HTML, and @mentions are all inert.
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
export function codeSpan(value, max = MAX_TEXT_LENGTH) {
  const text = cleanText(value, max);
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longestRun + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text || ' '}${pad}${fence}`;
}

/**
 * Escapes free text (not code) so it renders as literal text: no markdown,
 * no HTML, no @mention pings.
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
export function escapeText(value, max = MAX_TEXT_LENGTH) {
  return cleanText(value, max)
    .replace(/[\\`*_[\]<>|#~&]/g, (char) => `\\${char}`)
    .replace(/@/g, '@​');
}

/**
 * Only plain https links make it into the comment, so a crafted helpUrl
 * cannot smuggle in a javascript: link or break out of the link syntax.
 * @param {unknown} value
 * @returns {string | null}
 */
export function safeUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== 'https:') {
      return null;
    }
    // encodeURIComponent leaves ( and ) alone, which would end the link.
    return url.href.replace(/[()<>\s]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
  } catch {
    return null;
  }
}

/**
 * Joins blocks until the budget runs out, then says how many were dropped.
 * @param {string[]} header
 * @param {string[]} blocks
 * @param {string} noun - what a dropped block is, for the notice
 * @param {number} [limit]
 * @returns {string}
 */
export function joinWithinLimit(header, blocks, noun, limit = MAX_BODY_LENGTH) {
  const lines = [...header];
  let length = lines.join('\n').length;
  let bytes = Buffer.byteLength(lines.join('\n'));
  let shown = 0;

  for (const block of blocks) {
    // Reserve room for the notice so appending it cannot push us over.
    const size = Buffer.byteLength(block);
    if (length + block.length + NOTICE_RESERVE > limit || bytes + size + NOTICE_RESERVE > MAX_BODY_BYTES) {
      break;
    }
    lines.push(block);
    length += block.length + 1;
    bytes += size + 1;
    shown += 1;
  }

  if (shown < blocks.length) {
    // Blank line first: right after a table row or list item, GFM would absorb the notice into it.
    lines.push('', `_${blocks.length - shown} more ${noun} not shown. See the workflow run log for the full list._`);
  }

  return lines.join('\n');
}

const CSPELL_LINE = /^.*?:(\d+):\d+\s+-\s+(?:Unknown|Forbidden) word \((.+?)\)(?:\s+Suggestions: \[(.*)\])?\s*$/;

const MAX_SUGGESTIONS = 3;

/**
 * Pulls { word, lines, suggestions } out of raw `cspell lint --show-suggestions`
 * output. cspell prints
 * `path:line:col - Unknown word (word) Suggestions: [best*, second, third]`;
 * the `*` marks its preferred fix. A word with no suggestions has no
 * `Suggestions:` part. Anything else (summary lines, a future format change)
 * is ignored here and handled by the caller.
 * @param {string} output
 * @returns {{ word: string, lines: number[], suggestions: string[] }[]} unique words in first-seen order
 */
export function parseCspellOutput(output) {
  const byWord = new Map();

  for (const rawLine of String(output ?? '').split('\n')) {
    const match = CSPELL_LINE.exec(rawLine.trim());
    if (!match) {
      continue;
    }
    const [, line, word, rawSuggestions] = match;
    const entry = byWord.get(word) ?? { word, lines: [], suggestions: [] };
    entry.lines.push(Number(line));
    if (entry.suggestions.length === 0 && rawSuggestions) {
      entry.suggestions = rawSuggestions
        .split(',')
        .map((suggestion) => suggestion.trim().replace(/\*$/, ''))
        .filter(Boolean)
        .slice(0, MAX_SUGGESTIONS);
    }
    byWord.set(word, entry);
  }

  return [...byWord.values()];
}

function parseJson(raw, kind) {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`DATA for ${kind} was not valid JSON (${error.message}). Received: ${cleanText(raw, 80)}`);
  }
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const MAX_LINKS_PER_WORD = 5;

/**
 * Builds a link to a line of a file at a commit, or null when it cannot be
 * made safely. A filename is PR content, so each path segment is
 * percent-encoded (including the characters encodeURIComponent leaves alone
 * that would end a markdown link), and a path that could climb out of the
 * blob URL or that is not a repo path (a rendered-mode route) gets no link.
 * @param {{ repo?: string, sha?: string }} context
 * @param {string} file - repo-relative path
 * @param {number} line
 * @returns {string | null}
 */
export function lineUrl({ repo, sha } = {}, file, line) {
  if (!REPO_PATTERN.test(repo ?? '') || !SHA_PATTERN.test(sha ?? '')) {
    return null;
  }

  const path = String(file ?? '');
  const segments = path.split('/');
  if (!path || path.startsWith('/') || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null;
  }

  const encoded = segments
    .map((segment) =>
      encodeURIComponent(segment).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    )
    .join('/');

  return `https://github.com/${repo}/blob/${sha}/${encoded}#L${Number(line)}`;
}

/**
 * @param {unknown} data - SPELL_ERRORS: array of { file, output }
 * @param {{ repo?: string, sha?: string }} [context] - where file:line links point; none means plain text
 * @returns {string} markdown, '' when there are no spelling errors
 */
export function formatSpellcheck(data, context = {}) {
  // Wrong-shape data throws. Treating it as clean deleted the last real
  // comment whenever the checker's output format drifted.
  if (!Array.isArray(data) || data.some((entry) => typeof entry?.file !== 'string')) {
    throw new Error('Spellcheck data must be an array of { file, output }.');
  }

  if (data.length === 0) {
    return '';
  }

  // One entry per word per file, each naming its own file and line. A flat
  // list reads better than a heading per file, since most files have one or
  // two typos and every entry stays self-contained when someone quotes it.
  const blocks = [];
  let wordCount = 0;

  for (const { file, output } of data) {
    const words = parseCspellOutput(output);

    if (words.length === 0) {
      // Format we do not recognise: show cspell's own text rather than nothing.
      const raw = String(output ?? '').trim().slice(0, 1000).replace(/`{3,}/g, '` ` `');
      blocks.push(`- ${codeSpan(file)}:\n\n\`\`\`text\n${raw}\n\`\`\`\n`);
      continue;
    }

    for (const { word, lines, suggestions } of words) {
      wordCount += 1;
      const places = lines.slice(0, MAX_LINKS_PER_WORD).map((line) => {
        const label = codeSpan(`${file}:${line}`);
        const url = lineUrl(context, file, line);
        return url ? `[${label}](${url})` : label;
      });
      const more = lines.length > MAX_LINKS_PER_WORD ? `, ...and ${lines.length - MAX_LINKS_PER_WORD} more` : '';
      const fix = suggestions.length ? ` → ${suggestions.map((s) => codeSpan(s, 80)).join(', ')}` : '';
      blocks.push(`- ${codeSpan(word, 80)}${fix}: ${places.join(', ')}${more}`);
    }
  }

  return joinWithinLimit(
    [
      '## Spelling errors',
      '',
      `Found ${wordCount || 'some'} misspelled word(s) in ${data.length} file(s). Fix them or add real terms to the project dictionary.`,
      '',
    ],
    blocks,
    'misspelling(s)'
  );
}

/**
 * @param {unknown} data - AXE_VIOLATIONS: array of { route, violations, variant? }
 * @returns {string} markdown, '' when no route has a violation
 */
export function formatAxe(data) {
  if (!Array.isArray(data) || data.some((entry) => !Array.isArray(entry?.violations))) {
    throw new Error('Axe data must be an array of { route, violations }.');
  }

  const routes = data.filter((entry) => entry.violations.length > 0);

  if (routes.length === 0) {
    return '';
  }

  const total = routes.reduce((sum, entry) => sum + entry.violations.length, 0);

  const blocks = routes.map((entry) => {
    const items = entry.violations.map((violation) => {
      const nodes = Array.isArray(violation.nodes) ? violation.nodes : [];
      const url = safeUrl(violation.helpUrl);
      const help = escapeText(violation.help ?? '');
      const link = url ? ` ([docs](${url}))` : '';
      const impact = escapeText(violation.impact ?? 'unknown', 20);
      const head = `- **${impact}** ${codeSpan(violation.id, 80)}: ${help}${link}, ${nodes.length} element(s)`;

      const selectors = nodes.slice(0, MAX_SELECTORS_PER_VIOLATION).map((node) => {
        const target = Array.isArray(node?.target) ? node.target.flat(Infinity).join(' ') : node?.target;
        return `  - ${codeSpan(target)}`;
      });
      const extra = nodes.length - MAX_SELECTORS_PER_VIOLATION;
      if (extra > 0) {
        selectors.push(`  - ...and ${extra} more`);
      }

      return [head, ...selectors].join('\n');
    });

    const variant = entry.variant ? ` (${codeSpan(entry.variant)})` : '';
    return `### ${codeSpan(entry.route)}${variant}\n\n${items.join('\n')}\n`;
  });

  // With variants one route has several entries, so counting them as routes overstates it.
  const noun = routes.some((entry) => entry.variant) ? 'check(s)' : 'route(s)';

  return joinWithinLimit(
    ['## Accessibility violations', '', `axe found ${total} violation(s) on ${routes.length} ${noun}.`, ''],
    blocks,
    noun
  );
}

const LIGHTHOUSE_CATEGORIES = ['performance', 'accessibility', 'best-practices', 'seo'];

function lighthouseScore(value) {
  // Display only. Four places hides float noise (0.15000000000000002) but keeps
  // 0.896 distinct from a 0.9 floor, so a near miss never reads as a tie.
  return Number.isFinite(value) ? String(Number(value.toFixed(4))) : '-';
}

/**
 * @param {unknown} data - LIGHTHOUSE_RESULTS: array of { url, formFactor, scores, floors, passed }
 * @returns {string} markdown, '' when nothing ran or every entry passed
 */
export function formatLighthouse(data) {
  // `passed` comes from the producer, but a null score or a score under its
  // floor fails the row whatever it says.
  const entries = (Array.isArray(data) ? data : [])
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => {
      const scores = entry.scores ?? {};
      const floors = entry.floors ?? {};
      const failures = [...new Set([...LIGHTHOUSE_CATEGORIES, ...Object.keys(floors)])]
        .filter((category) => !Number.isFinite(scores[category]) || scores[category] < floors[category])
        .map((category) => `${escapeText(category, 40)} ${lighthouseScore(scores[category])}, floor ${lighthouseScore(floors[category])}`);
      return { entry, scores, failures, failed: entry.passed !== true || failures.length > 0 };
    });

  if (!entries.some(({ failed }) => failed)) {
    return '';
  }

  const byFactor = new Map();
  for (const item of entries) {
    const factor = cleanText(item.entry.formFactor, 30) || 'unknown';
    byFactor.set(factor, [...(byFactor.get(factor) ?? []), item]);
  }

  // One block per row, so joinWithinLimit can only drop whole rows. The first
  // row of a section carries the heading and table head; dropping is in order,
  // so a section never appears without its head.
  const blocks = [];
  for (const [factor, rows] of byFactor) {
    const title = escapeText(factor.charAt(0).toUpperCase() + factor.slice(1), 30);
    const head = `\n### ${title}\n\n| URL | Performance | Accessibility | Best practices | SEO | Result |\n|---|---|---|---|---|---|\n`;

    rows.forEach(({ entry, scores, failures, failed }, index) => {
      const result = failed ? `fail: ${failures.join('; ') || 'below floor'}` : 'pass';
      // A pipe inside a code span still ends a table cell. Encoding it avoids
      // backslash escapes, which misparse when the URL already has a backslash.
      const url = codeSpan(entry.url).replace(/\|/g, '%7C');
      const cells = LIGHTHOUSE_CATEGORIES.map((category) => lighthouseScore(scores[category]));
      blocks.push(`${index === 0 ? head : ''}| ${[url, ...cells, result].join(' | ')} |`);
    });
  }

  const failed = entries.filter((item) => item.failed).length;
  return joinWithinLimit(
    ['## Lighthouse', '', `${failed} of ${entries.length} run(s) fell below a score floor.`],
    blocks,
    'URL(s)'
  );
}

/**
 * @param {unknown} data - the ats-check outputs: { ATS_SCORE, ATS_REPORT, ATS_PASSED, ATS_RESUME }
 * @returns {string} markdown, always non-empty: a passing score is still worth showing
 */
export function formatAts(data) {
  const score = Number(data?.ATS_SCORE);
  const report = typeof data?.ATS_REPORT === 'string' ? data.ATS_REPORT.trim() : '';

  if (!Number.isFinite(score) || !report) {
    throw new Error(
      `ATS data needs a numeric ATS_SCORE and a non-empty ATS_REPORT. Received score ${cleanText(data?.ATS_SCORE, 20)}, report length ${report.length}`
    );
  }

  const passed = String(data.ATS_PASSED) === 'true';
  // ats-check puts its own H1 on the report. Drop it so the comment has one
  // heading, with the verdict in it.
  // The heading above already carries the score, so drop the report's own
  // "Overall Score" line. ats-check's log and report output keep it.
  const body = report.replace(/^# .*\n+/, '').replace(/^\*\*Overall Score: .*\*\*\n+/m, '');

  // Name the resume: one PR can carry several ATS comments, one per PDF.
  const resume = cleanText(data.ATS_RESUME, 100);
  const subject = resume ? ` (${escapeText(resume, 100)})` : '';

  const lines = [`## ATS check${subject}: ${passed ? 'passed' : 'needs work'} (${score}/100)`, ''];
  return joinWithinLimit(lines, body.split('\n'), 'report line(s)');
}

/**
 * A workflow's failure notice. It goes through the marker path like the
 * checker comments so each matrix variant owns its own notice (COMMENT_KEY),
 * instead of the heading match that let variants delete each other's (#105).
 * @param {unknown} data - { workflow, subject?, run_url? }
 * @returns {string} markdown
 */
export function formatFailure(data) {
  const workflow = cleanText(data?.workflow, 100);

  if (!workflow) {
    throw new Error(`Failure data needs a workflow name. Received keys: ${Object.keys(data ?? {}).join(', ') || 'none'}`);
  }

  const subject = cleanText(data.subject, 100);
  const heading = `## ${escapeText(workflow, 100)}${subject ? ` (${escapeText(subject, 100)})` : ''}: failed`;
  const url = safeUrl(data.run_url);
  const run = url ? `[workflow run](${url})` : 'workflow run';

  return [heading, '', `⚠️ The workflow failed before it could finish. See the ${run} for details.`].join('\n');
}

/**
 * @param {unknown} data - the redacted FINDINGS array, or the reporter's
 *   { findings, total } when the artifact holds only the first 100
 * @returns {string} markdown, '' when there are no findings
 */
export function formatSecrets(data) {
  const findings = Array.isArray(data) ? data : data?.findings;
  const total = Array.isArray(data) ? data.length : data?.total;

  if (!Array.isArray(findings) || !Number.isInteger(total) || total < findings.length) {
    throw new Error('Secret scan data must contain findings and a total.');
  }

  if (!total) {
    return '';
  }

  const header = ['## Secret scan', '', `${total} finding(s). Rotate any live credentials.`, ''];
  if (total > findings.length) {
    header.push(`Showing the first ${findings.length} findings. See the job summary for the scan result.`, '');
  }

  const blocks = findings.map(
    (f) => `- ${codeSpan(f.file)}:${codeSpan(f.line)} | Rule ${codeSpan(f.rule)} | Commit ${codeSpan(f.commit)} | [REDACTED]`
  );
  return joinWithinLimit(header, blocks, 'findings');
}

const FORMATTERS = {
  spellcheck: formatSpellcheck,
  axe: formatAxe,
  ats: formatAts,
  failure: formatFailure,
  secrets: formatSecrets,
  lighthouse: formatLighthouse,
};

export const KINDS = Object.keys(FORMATTERS);

/**
 * @param {string} kind - one of {@link KINDS}
 * @param {string} rawData - the checker's JSON output
 * @param {{ repo?: string, sha?: string }} [context] - for file:line links
 * @returns {string} comment body, '' for a clean run
 */
export function formatComment(kind, rawData, context = {}) {
  const formatter = FORMATTERS[kind];

  if (!formatter) {
    throw new Error(`KIND must be one of ${KINDS.join(', ')}, received "${kind}"`);
  }

  if (!rawData || !rawData.trim()) {
    // Only a failure notice is cleared with empty DATA, on purpose, by a
    // workflow that succeeded. A checker kind with no data means its step set
    // no output, and clearing the comment then would hide that.
    if (kind === 'failure') {
      return '';
    }
    throw new Error(`DATA for ${kind} is empty. The checker step set no output.`);
  }

  return formatter(parseJson(rawData, kind), context);
}

function readData(path) {
  let data;
  try {
    data = readFileSync(path, 'utf-8');
  } catch (error) {
    throw new Error(`DATA_PATH ${path} could not be read: ${error.message}`);
  }
  if (!data.trim()) {
    throw new Error(`DATA_PATH ${path} is empty.`);
  }
  return data;
}

export function run(env = process.env) {
  const data = env.DATA_PATH ? readData(env.DATA_PATH) : env.DATA;
  const body = formatComment(env.KIND, data, { repo: env.REPO, sha: env.SHA });
  core.setOutput('BODY', body);
  return body;
}

// Run only as the entry point, so tests can import helpers. Checking NODE_ENV
// instead made the action a silent no-op in jobs that set NODE_ENV=test.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    run();
  } catch (e) {
    core.setFailed(`Format Comment failed: ${e.message}`);
  }
}
