import { describe, expect, it } from 'vitest';
import { extractUiText, looksLikeProse } from './ui-text.js';

// The words that survive extraction, in order.
const kept = (source, file = 'App.tsx') => extractUiText(source, file).split(/\s+/).filter(Boolean);

describe('extractUiText', () => {
  it('keeps line and column positions so cspell reports the original location', () => {
    const source = 'const a = 1;\nconst msg = "Hello there";\n';
    const out = extractUiText(source, 'a.ts');

    expect(out).toHaveLength(source.length);
    expect(out.split('\n')[1].indexOf('Hello')).toBe(source.split('\n')[1].indexOf('Hello'));
  });

  it('keeps prose string literals in any quote style, and drops the code around them', () => {
    expect(kept(`toast.error('Could not save your changes');\nconst x = "Try again";\nconst y = \`Signed in as \${user.name}\`;`, 'a.ts')).toEqual([
      'Could', 'not', 'save', 'your', 'changes', 'Try', 'again', 'Signed', 'in', 'as',
    ]);
  });

  it('keeps a capital-led single word but drops identifier-shaped strings', () => {
    expect(kept(`const a = "Submit"; const b = "Loading..."; const c = "fooBar"; const d = "snake_case"; const e = "SCREAMING_CASE"; const f = "click"; const g = "UserProfile";`, 'a.ts')).toEqual([
      'Submit', 'Loading...',
    ]);
  });

  it('drops import and require paths, URLs, file paths, hex colors and i18n keys', () => {
    expect(
      kept(
        [
          'import Thing from "Some Package";',
          'export { a } from "Other Thing";',
          'const lazy = import("Lazy Module");',
          'const r = require("Required Module");',
          'const u = "https://example.com/Some Page";',
          'const p = "./assets/Hero Image.png";',
          'const c = "#ff00aa";',
          'const k = t("home.hero.title");',
        ].join('\n'),
        'a.ts'
      )
    ).toEqual([]);
  });

  it('drops class lists, Tailwind utilities, CSS values and test ids', () => {
    expect(
      kept(
        [
          '<div className="flex items-center gap-2" class="Big Box" data-testid="Hero Section" style="Not This">',
          '  <span className={cn("px-4 py-2", active && "bg-red-500")} />',
          '</div>',
          'const shadow = "0 0 4px rgba(0,0,0,0.2)";',
          'const classes = "rounded-lg border p-4 md:p-6";',
        ].join('\n')
      )
    ).toEqual([]);
  });

  it('drops object keys and event names, keeps their prose values', () => {
    expect(kept(`const m = { "Some Key": "Shown to users", other: "Also shown" };\nel.addEventListener("Not Prose", fn);`, 'a.ts')).toEqual([
      'Shown', 'to', 'users', 'Also', 'shown',
    ]);
  });

  it('drops comments and regex sources', () => {
    expect(kept(`// A comment with wrods\n/* Block comment */\nconst re = /Not Prose here/g;\nconst ok = "Kept text";`, 'a.ts')).toEqual([
      'Kept', 'text',
    ]);
  });

  it('keeps JSX text nodes, including apostrophes, and skips expressions inside them', () => {
    expect(kept(`return (\n  <p>Don't miss {count} new classes</p>\n);`)).toEqual([
      "Don't", 'miss', 'new', 'classes',
    ]);
  });

  it('skips the text of code, pre, kbd and samp elements', () => {
    expect(kept(`<p>Run <code>yarn spel</code> or press <kbd>Ctrl</kbd> now</p>`)).toEqual(['Run', 'or', 'press', 'now']);
    expect(kept(`<p>Run <code>yarn spel</code> now</p>`, 'page.html')).toEqual(['Run', 'now']);
  });

  it('keeps user-facing attributes and value on buttons only', () => {
    expect(
      kept(
        [
          '<img alt="Coach Smith" src="hero.png" />',
          '<a title="Read more" aria-label="Open menu" aria-description="Opens the site menu" href="Not This">x</a>',
          '<input placeholder="Your email" value="not shown" />',
          '<input type="submit" value="Sign up" />',
          '<button value="Send now">Go</button>',
        ].join('\n')
      )
    ).toEqual([
      'Coach', 'Smith', 'Read', 'more', 'Open', 'menu', 'Opens', 'the', 'site', 'menu',
      'Your', 'email', 'Sign', 'up', 'Send', 'now', 'Go',
    ]);
  });

  it('does not read TypeScript generics or comparisons as JSX', () => {
    expect(kept(`const [a, setA] = useState<string>("");\nif (a < b && c > d) { show("Done here"); }\nconst f = <T,>(x: T) => x;`)).toEqual([
      'Done', 'here',
    ]);
  });

  it('reads HTML, skipping comments, style and script code but keeping script strings', () => {
    expect(
      kept(
        [
          '<!doctype html>',
          '<html lang="en">',
          '<head><title>Apex Fitness</title><style>.a { color: red; }</style></head>',
          '<!-- hidden note -->',
          '<body>',
          '  <h1 class="hero-title">Train with us</h1>',
          '  <script>const msg = "Thanks for joining"; const id = "hero_id";</script>',
          '</body>',
        ].join('\n'),
        'index.html'
      )
    ).toEqual(['Apex', 'Fitness', 'Train', 'with', 'us', 'Thanks', 'for', 'joining']);
  });

  it('reads Astro frontmatter as code and the rest as a template', () => {
    expect(kept(`---\nimport Layout from "../Layout.astro";\nconst heading = "Our story";\n---\n<Layout><h2>{heading}</h2><p>Since 2019</p></Layout>`, 'page.astro')).toEqual([
      'Our', 'story', 'Since', '2019',
    ]);
  });

  it('blanks escape sequences and HTML entities so they do not glue onto words', () => {
    expect(kept(`const a = "First line\\nsecond line";\nconst b = <p>Rock&nbsp;climbing &amp; more</p>;`)).toEqual([
      'First', 'line', 'second', 'line', 'Rock', 'climbing', 'more',
    ]);
  });

  it('keeps apostrophe escapes and entities inside the word, on the same line', () => {
    const out = extractUiText(`const a = 'We couldn\\'t save';\nconst b = <p>We couldn&apos;t load</p>;\nnext();`, 'App.tsx');

    expect(out.split(/\s+/).filter(Boolean)).toEqual(['We', "couldn't", 'save', 'We', "couldn't", 'load']);
    expect(out.split('\n')).toHaveLength(3);
  });

  it('drops snake_case and SCREAMING_CASE tokens inside prose', () => {
    expect(kept(`throw new Error('SUPABASE_URL must be set for user_id lookups.');`, 'a.ts')).toEqual([
      'must', 'be', 'set', 'for', 'lookups.',
    ]);
  });

  // Each of these once made the scanner skip text further down the file, with no error.
  it.each([
    ['a TSX generic with extends', 'const pick = <T extends object>(obj: T) => obj;\nconst m = "Still checked";', 'a.tsx'],
    ['a TSX generic function type', 'type Fn = <T>(x: T) => T;\nconst m = "Still checked";', 'a.tsx'],
    ['a comment inside a JSX tag', '<div\n  // note\n  onClick={go}\n>\n  Still checked\n</div>', 'a.tsx'],
    ['a self-closing script tag', '<script src="x.js" />\n<h1>Still checked</h1>', 'a.astro'],
    ['a literal brace in HTML', '<p>{</p>\n<p>Still checked</p>', 'a.html'],
  ])('keeps checking after %s', (_, source, file) => {
    expect(kept(source, file)).toEqual(['Still', 'checked']);
  });

  it('skips {{ }} interpolation in HTML templates', () => {
    expect(kept('<p>Hello {{ usrNme }} again</p>', 'a.html')).toEqual(['Hello', 'again']);
  });

  it('keeps multi-word prose in component props and meta content', () => {
    expect(kept('<EmptyState helperText="Try another search" />')).toEqual(['Try', 'another', 'search']);
    expect(kept('<meta name="description" content="Train with us">', 'a.html')).toEqual(['Train', 'with', 'us']);
  });

  it('drops directive, data and code attributes even when they have spaces', () => {
    expect(
      kept(
        '<a v-for="itm in itms" :alt="usr nme" @click="go now" data-x="Not This" aria-labelledby="hdr one" rel="noopener noreferrer" contentClassName="grow wide" preserveAspectRatio="xMidYMid meet"></a>',
        'a.vue'
      )
    ).toEqual([]);
  });
});

describe('looksLikeProse', () => {
  it.each([
    ['Welcome back', true],
    ['sign in to continue', true],
    ['Save', true],
    ['save', false],
    ['flex items-center', false],
    ['user:login', false],
    ['/api/users', false],
    ['12px', false],
    ['a > b', false],
  ])('%j -> %s', (text, expected) => {
    expect(looksLikeProse(text)).toBe(expected);
  });
});
