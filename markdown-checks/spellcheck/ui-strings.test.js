// UI strings in code files, checked by the real cspell binary against the
// real .cspell.json in a real git checkout. No mocks: the point is that
// identifiers, class lists and import paths never reach cspell, and a typo
// in user-facing copy is reported at its line in the original file.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { run } from './index.js';

const CSPELL_CONFIG_PATH = new URL('../.cspell.json', import.meta.url).pathname;

describe('source mode over code files (real cspell, real git)', () => {
  let cwdBefore;
  let envBefore;
  let workdir;

  beforeEach(() => {
    cwdBefore = process.cwd();
    envBefore = { ...process.env };
    workdir = mkdtempSync(join(tmpdir(), 'spellcheck-ui-'));
    process.chdir(workdir);
    execSync('git init -q', { cwd: workdir });
    for (const key of ['DIFF', 'BRANCH', 'GITHUB_ORG', 'GH_TOKEN', 'DICTIONARY', 'SPELLCHECK_MODE']) {
      delete process.env[key];
    }
    Object.assign(process.env, { GITHUB_WORKSPACE: workdir, CSPELL_CONFIG_PATH });
  });

  afterEach(() => {
    process.chdir(cwdBefore);
    process.env = envBefore;
    rmSync(workdir, { recursive: true, force: true });
  });

  function commit(files) {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(workdir, name), content);
    }
    execSync('git add -A', { cwd: workdir });
  }

  it('flags a typo in JSX text at its real line, and nothing from the surrounding code', async () => {
    commit({
      'Hero.tsx': [
        'import { cnx } from "@/lib/utilz";',
        'export function Hero({ usrName }: Props) {',
        '  const qrxState = useQrx("qrx_state");',
        '  return (',
        '    <section className="flex items-centr gap-2" data-testid="hero-sectn">',
        '      <h1 title="Welcome back">Welcom to the gym</h1>',
        '    </section>',
        '  );',
        '}',
      ].join('\n'),
    });
    process.env.EXTENSIONS = 'tsx';

    const result = await run();

    expect(result).toHaveLength(1);
    expect(result[0].file).toBe('Hero.tsx');
    const words = [...result[0].output.matchAll(/Unknown word \((\w+)\)/g)].map((m) => m[1]);
    expect(words).toEqual(['Welcom']);
    expect(result[0].output).toMatch(/Hero\.tsx:6:\d+/);
  });

  it("still honors cspell directives written in a code file's comments", async () => {
    commit({
      'a.ts': [
        '// cspell:words Zorptastic',
        'const a = "Zorptastic offer today";',
        '/* cspell:disable-next-line */',
        'const b = "Qwzzy plans today";',
      ].join('\n'),
      'b.html': '<!-- cspell:ignore Vlorp -->\n<p>Vlorp classes today</p>',
    });
    process.env.EXTENSIONS = 'ts,html';

    expect(await run()).toEqual([]);
  });
});
