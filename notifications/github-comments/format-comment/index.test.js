import { describe, it, expect, mock } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Same full core shape as the other test files in this package (#21).
const core = {
  notice: mock(() => {}),
  info: mock(() => {}),
  setFailed: mock(() => {}),
  warning: mock(() => {}),
  setOutput: mock(() => {}),
};

mock.module('@actions/core', () => core);

const {
  cleanText,
  joinWithinLimit,
  codeSpan,
  escapeText,
  safeUrl,
  parseCspellOutput,
  lineUrl,
  formatSpellcheck,
  formatAxe,
  formatLighthouse,
  formatAts,
  formatFailure,
  formatComment,
  KINDS,
  run,
  MAX_BODY_LENGTH,
} = await import('./index.js');

describe('codeSpan', () => {
  it('wraps plain text in single backticks', () => {
    expect(codeSpan('docs/a.md')).toBe('`docs/a.md`');
  });

  it('uses a longer fence so a backtick in the text cannot close the span early', () => {
    expect(codeSpan('a`b')).toBe('``a`b``');
    expect(codeSpan('a``b')).toBe('```a``b```');
  });

  it('pads text that starts or ends with a backtick', () => {
    expect(codeSpan('`x')).toBe('`` `x ``');
  });

  it('flattens line breaks so a filename cannot start a new block', () => {
    expect(codeSpan('a\n# heading\r\nb')).toBe('`a # heading b`');
  });

  it('truncates long values', () => {
    expect(codeSpan('x'.repeat(500), 20)).toBe(`\`${'x'.repeat(19)}…\``);
  });
});

describe('escapeText', () => {
  it('escapes markdown and HTML so help text renders literally', () => {
    expect(escapeText('<img src=x onerror=1> *bold* [link](u) | a_b')).toBe(
      '\\<img src=x onerror=1\\> \\*bold\\* \\[link\\](u) \\| a\\_b'
    );
  });

  it('breaks @mentions so the comment cannot ping someone', () => {
    expect(escapeText('@octocat')).toBe('@​octocat');
  });
});

describe('safeUrl', () => {
  it('keeps an https link', () => {
    expect(safeUrl('https://dequeuniversity.com/rules/axe/image-alt')).toBe(
      'https://dequeuniversity.com/rules/axe/image-alt'
    );
  });

  it.each(['javascript:alert(1)', 'http://example.com', 'not a url', undefined])('drops %p', (value) => {
    expect(safeUrl(value)).toBeNull();
  });

  it('percent-encodes characters that would end the markdown link', () => {
    expect(safeUrl('https://example.com/a)b(c')).toBe('https://example.com/a%29b%28c');
  });
});

// Captured from the real spellcheck action script (cspell 10.3.3 with
// --show-suggestions) run over a README with typos. Not hand-written, so a
// cspell format change shows up here first. See the "Suggestions: []" line:
// a nonsense word gets an empty list.
const REAL = JSON.parse(readFileSync(new URL('./cspell-real-output.fixture.json', import.meta.url), 'utf-8'));
const CONTEXT = { repo: 'alcash55/Resume', sha: 'abc1234def' };

describe('parseCspellOutput', () => {
  it('reads words, lines, and the top 3 suggestions from real cspell output', () => {
    expect(parseCspellOutput(REAL[0].output)).toEqual([
      { word: 'recieve', lines: [3, 5], suggestions: ['receive', 'relieve', 'received'] },
      { word: 'seperate', lines: [3], suggestions: ['separate', 'septate', 'serrate'] },
      { word: 'wrod', lines: [3], suggestions: ['word', 'wood', 'Wood'] },
      { word: 'definately', lines: [5], suggestions: ['definitely', 'defiantly', 'definably'] },
      { word: 'xqzvbnmkjhgfdsa', lines: [7], suggestions: [] },
    ]);
  });

  it('still reads a line from cspell run without suggestions', () => {
    expect(parseCspellOutput('a.md:2:4 - Unknown word (wrod)\nCSpell: Files checked: 1')).toEqual([
      { word: 'wrod', lines: [2], suggestions: [] },
    ]);
  });

  it('returns nothing for text it does not recognise', () => {
    expect(parseCspellOutput('something else entirely')).toEqual([]);
  });
});

describe('lineUrl', () => {
  it('links to the line at the commit', () => {
    expect(lineUrl(CONTEXT, 'docs/a.md', 12)).toBe('https://github.com/alcash55/Resume/blob/abc1234def/docs/a.md#L12');
  });

  it('encodes characters in a filename that could end the markdown link or the URL', () => {
    expect(lineUrl(CONTEXT, 'a b/(x)[1]#?.md', 3)).toBe(
      'https://github.com/alcash55/Resume/blob/abc1234def/a%20b/%28x%29%5B1%5D%23%3F.md#L3'
    );
  });

  it.each([
    ['no repo', { sha: 'abc1234def' }, 'a.md'],
    ['no sha', { repo: 'a/b' }, 'a.md'],
    ['a repo with a path in it', { repo: 'a/b/../c', sha: 'abc1234def' }, 'a.md'],
    ['a sha that is not hex', { repo: 'a/b', sha: 'main' }, 'a.md'],
    ['a rendered-mode route', CONTEXT, '/about'],
    ['a path that climbs out', CONTEXT, 'docs/../../x.md'],
  ])('returns null for %s', (_name, context, file) => {
    expect(lineUrl(context, file, 1)).toBeNull();
  });
});

describe('formatSpellcheck', () => {
  const link = (line) => `[\`README.md:${line}\`](https://github.com/alcash55/Resume/blob/abc1234def/README.md#L${line})`;

  it('renders real cspell output as one entry per word with suggestions and file:line links', () => {
    expect(formatSpellcheck(REAL, CONTEXT)).toBe(
      [
        '## Spelling errors',
        '',
        'Found 5 misspelled word(s) in 1 file(s). Fix them or add real terms to the project dictionary.',
        '',
        `- \`recieve\` → \`receive\`, \`relieve\`, \`received\`: ${link(3)}, ${link(5)}`,
        `- \`seperate\` → \`separate\`, \`septate\`, \`serrate\`: ${link(3)}`,
        `- \`wrod\` → \`word\`, \`wood\`, \`Wood\`: ${link(3)}`,
        `- \`definately\` → \`definitely\`, \`defiantly\`, \`definably\`: ${link(5)}`,
        `- \`xqzvbnmkjhgfdsa\`: ${link(7)}`,
      ].join('\n')
    );
  });

  it('shows plain file:line text, no link, when the repo or commit is missing', () => {
    const body = formatSpellcheck([{ file: 'README.md', output: 'README.md:3:3 - Unknown word (wrod) Suggestions: [word*]' }]);

    expect(body).toContain('- `wrod` → `word`: `README.md:3`');
    expect(body).not.toContain('](');
  });

  it('returns an empty body when the run is clean', () => {
    expect(formatSpellcheck([], CONTEXT)).toBe('');
  });

  it('names each file in its own entries when several files have typos', () => {
    const body = formatSpellcheck(
      [
        { file: 'a.md', output: 'a.md:1:1 - Unknown word (aa) Suggestions: []' },
        { file: 'b.md', output: 'b.md:2:1 - Unknown word (bb) Suggestions: []' },
      ],
      CONTEXT
    );

    expect(body).toContain('[`a.md:1`](https://github.com/alcash55/Resume/blob/abc1234def/a.md#L1)');
    expect(body).toContain('[`b.md:2`](https://github.com/alcash55/Resume/blob/abc1234def/b.md#L2)');
  });

  it('keeps a hostile filename inside its code span and its URL', () => {
    const body = formatSpellcheck(
      [{ file: 'x`](evil)<!-- m -->.md', output: 'x:4:1 - Unknown word (a)' }],
      CONTEXT
    );

    // The label is a code span with a fence longer than the backtick inside it.
    expect(body).toContain('[``x`](evil)<!-- m -->.md:4``](https://github.com/');
    // In the URL the brackets, parens, angle brackets, and spaces are percent-encoded.
    expect(body).toContain('/blob/abc1234def/x%60%5D%28evil%29%3C%21--%20m%20--%3E.md#L4)');
    expect(body.startsWith('## Spelling errors')).toBe(true);
  });

  it('drops the link, keeps the text, for a filename with an empty path segment', () => {
    const body = formatSpellcheck([{ file: 'a//b.md', output: 'x:4:1 - Unknown word (a)' }], CONTEXT);

    expect(body).toContain('- `a`: `a//b.md:4`');
  });

  it('falls back to the raw cspell text when it cannot parse it', () => {
    const body = formatSpellcheck([{ file: 'a.md', output: 'cspell changed its format' }], CONTEXT);

    expect(body).toContain('```text\ncspell changed its format\n```');
  });

  it('truncates under the GitHub size limit and says how many entries were dropped', () => {
    const many = Array.from({ length: 4000 }, (_, i) => ({
      file: `docs/file-${i}.md`,
      output: `f:1:1 - Unknown word (word${i}) Suggestions: [a*, b, c]`,
    }));

    const body = formatSpellcheck(many, CONTEXT);

    expect(body.length).toBeLessThanOrEqual(MAX_BODY_LENGTH);
    expect(body).toMatch(/_\d+ more misspelling\(s\) not shown/);
    // A line directly after a table row or list item would be absorbed into it.
    const lines = body.split('\n');
    expect(lines[lines.length - 2]).toBe('');
  });
});

describe('formatAxe', () => {
  const violation = {
    id: 'image-alt',
    impact: 'critical',
    help: 'Images must have alternate text',
    helpUrl: 'https://dequeuniversity.com/rules/axe/image-alt',
    nodes: [{ target: ['img.hero'] }, { target: ['#a', '.b'] }, { target: [['iframe', 'img']] }, { target: ['img.four'] }],
  };

  it('shows rule, impact, count, help link, and the first selectors per route', () => {
    expect(formatAxe([{ route: '/about', violations: [violation] }, { route: '/', violations: [] }])).toBe(
      [
        '## Accessibility violations',
        '',
        'axe found 1 violation(s) on 1 route(s).',
        '',
        '### `/about`',
        '',
        '- **critical** `image-alt`: Images must have alternate text ([docs](https://dequeuniversity.com/rules/axe/image-alt)), 4 element(s)',
        '  - `img.hero`',
        '  - `#a .b`',
        '  - `iframe img`',
        '  - ...and 1 more',
        '',
      ].join('\n')
    );
  });

  describe('variant', () => {
    const found = [{ id: 'x', impact: 'minor', help: 'h', nodes: [] }];
    const headings = (body) => body.split('\n').filter((line) => line.startsWith('### '));

    it('leaves a body without variants byte for byte as before', () => {
      expect(formatAxe([{ route: '/', violations: found }, { route: '/', violations: found }])).toBe(
        [
          '## Accessibility violations',
          '',
          'axe found 2 violation(s) on 2 route(s).',
          '',
          '### `/`',
          '',
          '- **minor** `x`: h, 0 element(s)',
          '',
          '### `/`',
          '',
          '- **minor** `x`: h, 0 element(s)',
          '',
        ].join('\n')
      );
    });

    it('names the variant in each heading and keeps one section per entry', () => {
      const body = formatAxe([
        { route: '/', variant: 'phone, dark', violations: found },
        { route: '/', variant: 'desktop, light', violations: found },
      ]);

      expect(headings(body)).toEqual(['### `/` (`phone, dark`)', '### `/` (`desktop, light`)']);
      expect(body).toContain('axe found 2 violation(s) on 2 check(s).');
    });

    it('renders a variant with backticks and newlines inert', () => {
      const body = formatAxe([{ route: '/', variant: 'a`b\n# Heading @bob', violations: found }]);

      expect(headings(body)).toEqual(['### `/` (``a`b # Heading @bob``)']);
      expect(body.split('\n').filter((line) => line.startsWith('# '))).toEqual([]);
    });
  });

  it('returns an empty body when no route has violations', () => {
    expect(formatAxe([{ route: '/', violations: [] }])).toBe('');
    expect(formatAxe([])).toBe('');
  });

  it('escapes help text and drops a non-https help link', () => {
    const body = formatAxe([
      {
        route: '/',
        violations: [{ id: 'x', impact: null, help: '<script>@bob', helpUrl: 'javascript:alert(1)', nodes: [] }],
      },
    ]);

    expect(body).toContain('**unknown** `x`: \\<script\\>@​bob, 0 element(s)');
    expect(body).not.toContain('javascript:');
    expect(body).not.toContain('<script>');
  });
});

describe('formatLighthouse', () => {
  const entry = (overrides = {}) => ({
    url: 'http://127.0.0.1:4175/',
    formFactor: 'mobile',
    scores: { performance: 0.97, accessibility: 1, 'best-practices': 1, seo: 1 },
    floors: { performance: 0.93, accessibility: 1, 'best-practices': 0.96, seo: 1 },
    passed: true,
    ...overrides,
  });
  const failing = (overrides = {}) =>
    entry({ passed: false, scores: { performance: 0.81, accessibility: 1, 'best-practices': 1, seo: 1 }, ...overrides });

  it('returns an empty body for no results or all-passing results', () => {
    expect(formatComment('lighthouse', '[]')).toBe('');
    expect(formatComment('lighthouse', JSON.stringify([entry(), entry({ formFactor: 'desktop' })]))).toBe('');
  });

  it('renders one table per form factor and names the failing category, score and floor', () => {
    const body = formatLighthouse([failing(), entry({ formFactor: 'desktop' })]);

    expect(body).toContain('### Mobile');
    expect(body).toContain('### Desktop');
    expect(body.indexOf('### Mobile')).toBeLessThan(body.indexOf('### Desktop'));
    expect(body).toContain('| `http://127.0.0.1:4175/` | 0.81 | 1 | 1 | 1 | fail: performance 0.81, floor 0.93 |');
    expect(body).toContain('| `http://127.0.0.1:4175/` | 0.97 | 1 | 1 | 1 | pass |');
  });

  it('lists every failing category', () => {
    const body = formatLighthouse([
      failing({ scores: { performance: 0.81, accessibility: 0.9, 'best-practices': 1, seo: 1 } }),
    ]);

    expect(body).toContain('fail: performance 0.81, floor 0.93; accessibility 0.9, floor 1');
  });

  it('names a category with a missing score, even when its floor is 0', () => {
    const body = formatLighthouse([
      failing({
        scores: { performance: 0.97, accessibility: 1, 'best-practices': 1, seo: null },
        floors: { performance: 0.93, accessibility: 1, 'best-practices': 0.96, seo: 0 },
      }),
    ]);

    expect(body).toContain('fail: seo -, floor 0 |');
    expect(body).not.toContain('below floor');
  });

  it('names a NaN or absent score as failing', () => {
    const body = formatLighthouse([
      failing({
        scores: { performance: Number.NaN, accessibility: 1, 'best-practices': 1 },
        floors: { performance: 0, accessibility: 1, 'best-practices': 0.96, seo: 0 },
      }),
    ]);

    expect(body).toContain('fail: performance -, floor 0; seo -, floor 0 |');
  });

  it('rounds displayed scores and floors to two decimals', () => {
    const body = formatLighthouse([
      failing({
        scores: { performance: (0.1 + 0.2) / 2, accessibility: 1, 'best-practices': 1, seo: 1 },
        floors: { performance: 0.9300000000000001, accessibility: 1, 'best-practices': 0.96, seo: 1 },
      }),
    ]);

    expect(body).toContain('| 0.15 | 1 | 1 | 1 | fail: performance 0.15, floor 0.93 |');
    expect(body).not.toContain('0.15000000000000002');
  });

  it('fails an entry marked passed when a score is null or non-finite', () => {
    const body = formatLighthouse([
      entry({ scores: { performance: 0.97, accessibility: 1, 'best-practices': 1, seo: null } }),
    ]);

    expect(body).toContain('fail: seo -, floor 1 |');
  });

  it('fails an entry marked passed when a score is below its floor', () => {
    const body = formatLighthouse([entry({ scores: { performance: 0.5, accessibility: 1, 'best-practices': 1, seo: 1 } })]);

    expect(body).toContain('fail: performance 0.5, floor 0.93 |');
  });

  it('does not round a near-miss up to its floor', () => {
    const body = formatLighthouse([
      failing({
        scores: { performance: 0.896, accessibility: 1, 'best-practices': 1, seo: 1 },
        floors: { performance: 0.9, accessibility: 1, 'best-practices': 0.96, seo: 1 },
      }),
    ]);

    expect(body).toContain('performance 0.896, floor 0.9 |');
  });

  it('keeps a url with a backslash before a pipe in one cell', () => {
    const body = formatLighthouse([failing({ url: 'http://x/a\\|b' })]);
    const row = body.split('\n').find((line) => line.includes('http://x/a'));

    expect(row).toBeDefined();
    // Lead pipe, url, four scores and the result: 7 pipes, and none escaped by a backslash.
    expect(row.split('|').length - 1).toBe(7);
    expect(row).not.toMatch(/\\\|/);
  });

  it('keeps a hostile url inert', () => {
    const body = formatLighthouse([
      failing({ url: 'http://x/`a`|b\n[click](https://evil.example)\n<img src=x> @bob' }),
    ]);
    const row = body.split('\n').find((line) => line.includes('evil.example'));

    expect(row).toBeDefined();
    // One URL cell: the pipe is escaped, so the row still has 7 unescaped pipes.
    expect(row.replace(/\\\|/g, '').split('|').length - 1).toBe(7);
    expect(row).toMatch(/^\| ``/);
    expect(row).toContain('`` ');
    expect(body.split('\n').filter((line) => line.startsWith('[click]')).length).toBe(0);
  });

  it('escapes a hostile form factor', () => {
    const body = formatLighthouse([failing({ formFactor: '<b>x</b>\n# hi' })]);

    expect(body).not.toContain('<b>');
    expect(body.split('\n').filter((line) => line.startsWith('# hi')).length).toBe(0);
  });

  it('truncates with the notice instead of cutting a row', () => {
    const many = Array.from({ length: 2000 }, (_, i) => failing({ url: `http://127.0.0.1/${'p'.repeat(60)}${i}` }));
    const body = formatLighthouse(many);

    expect(body.length).toBeLessThanOrEqual(MAX_BODY_LENGTH);
    expect(body).toMatch(/_\d+ more URL\(s\) not shown\./);
    // GFM renders a line right after a table row as another row.
    const lines = body.split('\n');
    expect(lines[lines.length - 2]).toBe('');
    const rows = body.split('\n').filter((line) => line.startsWith('| `'));
    for (const row of rows) {
      expect(row.endsWith('floor 0.93 |')).toBe(true);
    }
  });

  it('registers the kind', () => {
    expect(KINDS).toContain('lighthouse');
  });
});

describe('formatAts', () => {
  const report =
    '# ATS Compatibility Report ✅ PASSED\n\n**Overall Score: 85/100**\n\n## Score Breakdown\n\n| Category | Score |\n|---|---|\n| Skills | 15/15 |\n\n_Passing threshold: 70/100_';

  it('puts the verdict and score in one heading and keeps the rest of the report', () => {
    expect(formatAts({ ATS_SCORE: '85', ATS_PASSED: 'true', ATS_REPORT: report })).toBe(
      '## ATS check: passed (85/100)\n\n## Score Breakdown\n\n| Category | Score |\n|---|---|\n| Skills | 15/15 |\n\n_Passing threshold: 70/100_'
    );
  });

  it('names the resume in the heading', () => {
    const body = formatAts({ ATS_SCORE: '88', ATS_PASSED: 'false', ATS_RESUME: 'fullstack.pdf', ATS_REPORT: report });

    expect(body.split('\n')[0]).toBe('## ATS check (fullstack.pdf): needs work (88/100)');
  });

  it('escapes markdown and mentions in a resume filename', () => {
    const heading = formatAts({ ATS_SCORE: '88', ATS_PASSED: 'true', ATS_RESUME: 'a_b@c.pdf', ATS_REPORT: report }).split('\n')[0];

    expect(heading).toBe('## ATS check (a\\_b@\u200bc.pdf): passed (88/100)');
  });

  it('shows the score once, not again in an Overall Score line', () => {
    const body = formatAts({ ATS_SCORE: '50', ATS_PASSED: 'false', ATS_REPORT: report.replace(/85/g, '50') });

    expect(body).toContain('## ATS check: needs work (50/100)');
    expect(body).not.toContain('Overall Score');
    expect(body.match(/50\/100/g)).toHaveLength(1);
  });

  it('names what was wrong when the data is unusable', () => {
    expect(() => formatAts({ ATS_SCORE: 'abc', ATS_REPORT: '' })).toThrow(
      'ATS data needs a numeric ATS_SCORE and a non-empty ATS_REPORT. Received score abc, report length 0'
    );
  });
});

describe('formatFailure', () => {
  const runUrl = 'https://github.com/alcash55/Resume/actions/runs/123';

  it('names the workflow and the resume, and links the run', () => {
    expect(formatFailure({ workflow: 'Resume analysis', subject: 'resume/fullstack.pdf', run_url: runUrl })).toBe(
      `## Resume analysis (resume/fullstack.pdf): failed\n\n⚠️ The workflow failed before it could finish. See the [workflow run](${runUrl}) for details.`
    );
  });

  it('leaves the subject out when there is none', () => {
    expect(formatFailure({ workflow: 'Resume analysis', run_url: runUrl }).split('\n')[0]).toBe('## Resume analysis: failed');
  });

  it('escapes markdown in the subject and drops a non-https run link', () => {
    const body = formatFailure({ workflow: 'Resume analysis', subject: 'a_b@c.pdf', run_url: 'javascript:alert(1)' });

    expect(body.split('\n')[0]).toBe('## Resume analysis (a\\_b@\u200bc.pdf): failed');
    expect(body).not.toContain('javascript:');
    expect(body).toContain('See the workflow run for details.');
  });

  it('names what was wrong when the workflow name is missing', () => {
    expect(() => formatFailure({ subject: 'x.pdf' })).toThrow('Failure data needs a workflow name. Received keys: subject');
  });

  it('removes the notice when the data is empty, so a passing re-run clears it', () => {
    expect(formatComment('failure', '')).toBe('');
  });
});

describe('formatComment', () => {
  it('formats secret metadata without ever displaying a supplied match', () => {
    const body = formatComment('secrets', JSON.stringify([{ file: 'key`file.env\n# injected', line: 2, rule: 'aws', commit: 'abc123', match: 'do-not-print-this' }]));
    expect(body).toContain('[REDACTED]');
    expect(body).not.toContain('do-not-print-this');
    expect(body).not.toContain('\n# injected');
    expect(formatComment('secrets', '[]')).toBe('');
  });

  it('reports the total when the artifact caps the finding list', () => {
    const body = formatComment('secrets', JSON.stringify({ total: 150, findings: [{ file: 'a.env', line: 1, rule: 'aws', commit: 'abc' }] }));
    expect(body).toContain('150 finding(s)');
    expect(body).toContain('Showing the first 1 findings');
  });

  it('rejects an unknown kind and lists the valid ones', () => {
    expect(() => formatComment('nope', '[]')).toThrow('KIND must be one of spellcheck, axe, ats, failure, secrets, lighthouse, received "nope"');
  });

  // Empty DATA from a checker means its step set no output. Clearing the
  // comment then would read as a clean check.
  it.each(['spellcheck', 'axe', 'ats', 'secrets'])('throws on empty %s data instead of clearing the comment', (kind) => {
    expect(() => formatComment(kind, '')).toThrow(`DATA for ${kind} is empty`);
  });

  it.each([
    ['spellcheck', '{"file":"a.md"}'],
    ['spellcheck', '[{"output":"no file"}]'],
    ['axe', '{"violations":[]}'],
    ['axe', '[{"route":"/"}]'],
  ])('throws on wrong-shape %s data %s', (kind, raw) => {
    expect(() => formatComment(kind, raw)).toThrow(/must be an array/);
  });

  it('names the kind and the input when the JSON is bad', () => {
    expect(() => formatComment('axe', '{oops')).toThrow(/DATA for axe was not valid JSON .* Received: \{oops/);
  });
});

describe('run', () => {
  it('writes the body to the BODY output', () => {
    const body = run({ KIND: 'spellcheck', DATA: JSON.stringify([{ file: 'a.md', output: 'a:1:1 - Unknown word (zz)' }]) });

    expect(core.setOutput).toHaveBeenCalledWith('BODY', body);
    expect(body).toContain('`zz`');
  });
});

describe('run with DATA_PATH', () => {
  const spelled = (word) => JSON.stringify([{ file: 'a.md', output: `a:1:1 - Unknown word (${word})` }]);
  const file = (contents) => {
    const path = join(mkdtempSync(join(tmpdir(), 'data-path-')), 'data.json');
    writeFileSync(path, contents);
    return path;
  };

  it('reads the file, which wins over DATA', () => {
    const body = run({ KIND: 'spellcheck', DATA: spelled('fromenv'), DATA_PATH: file(spelled('fromfile')) });

    expect(body).toContain('`fromfile`');
    expect(body).not.toContain('fromenv');
  });

  it('names the path of a file it cannot read, and does not fall back to DATA', () => {
    const missing = join(tmpdir(), 'no-such-dir', 'data.json');

    expect(() => run({ KIND: 'spellcheck', DATA: spelled('zz'), DATA_PATH: missing })).toThrow(
      `DATA_PATH ${missing} could not be read`
    );
  });

  it('fails on an empty file, naming the path', () => {
    const empty = file('');

    expect(() => run({ KIND: 'axe', DATA_PATH: empty })).toThrow(`DATA_PATH ${empty} is empty`);
  });
});

describe('comment body size in bytes', () => {
  // The body reaches the upsert step in an env var, capped at 128 KiB.
  it('stays under 120,000 bytes for non-ASCII text', () => {
    const body = joinWithinLimit(['## h'], Array.from({ length: 1000 }, () => '链'.repeat(100)), 'thing(s)');

    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(120_000);
    expect(body).toContain('more thing(s) not shown');
  });
});

describe('cleanText', () => {
  it('strips control characters', () => {
    expect(cleanText('a\u0000b\u001bc')).toBe('a b c');
  });
});
