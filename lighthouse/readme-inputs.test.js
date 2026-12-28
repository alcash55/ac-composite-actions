// Guards the README input tables against drifting from the YAML.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { parse } from 'yaml';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf-8');
const readme = read('../README.md').split('\n');

const actionInputs = (path) => parse(read(path)).inputs;
const workflowInputs = (path) => parse(read(path)).on.workflow_call.inputs;

const SOURCES = [
  ['## `lighthouse`', actionInputs('./action.yml')],
  ['## `accessibility/axe-check`', actionInputs('../accessibility/axe-check/action.yml')],
  ['### `lighthouse-analysis.yml`', workflowInputs('../.github/workflows/lighthouse-analysis.yml')],
  ['### `accessibility-analysis.yml`', workflowInputs('../.github/workflows/accessibility-analysis.yml')],
];

/** The lines under a heading, up to the next heading of the same or a higher level. */
function section(heading) {
  const start = readme.indexOf(heading);
  if (start === -1) throw new Error(`README.md has no "${heading}" heading`);
  const level = heading.indexOf(' ');
  let fenced = false;
  const end = readme.findIndex((line, i) => {
    if (i <= start) return false;
    if (line.startsWith('```')) fenced = !fenced;
    return !fenced && /^#+ /.test(line) && line.indexOf(' ') <= level;
  });
  return readme.slice(start + 1, end === -1 ? undefined : end);
}

/** Name to Default cell, from the section's table whose first column is "Input". */
function documented(heading) {
  const lines = section(heading);
  const header = lines.findIndex((line) => line.startsWith('| Input |'));
  if (header === -1) throw new Error(`"${heading}" has no "| Input |" table`);
  const cells = (line) => line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim());
  const column = cells(lines[header]).indexOf('Default');
  if (column === -1) throw new Error(`the input table under "${heading}" has no Default column`);

  const rows = {};
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith('|')) break;
    const [name, ...rest] = cells(line);
    rows[name.replace(/^`(.*)`$/, '$1')] = [name, ...rest][column];
  }
  return rows;
}

// An input with no default shows as required. An empty string shows as `""`.
const cellFor = ({ default: value }) =>
  value === undefined ? 'required' : value === '' ? '`""`' : `\`${value}\``;

describe.each(SOURCES)('README %s', (heading, inputs) => {
  it('lists exactly the inputs in the YAML, each with its default', () => {
    const expected = Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, cellFor(input)]));
    expect(documented(heading)).toEqual(expected);
  });
});

it('the lighthouse example only passes inputs the action has', () => {
  const lines = section('## `lighthouse`');
  const start = lines.findIndex((line) => line.includes('ac-composite-actions/lighthouse@main'));
  const block = lines.slice(start + 1, lines.indexOf('```', start));
  const names = block.map((line) => line.match(/^\s+([A-Z_]+):/)?.[1]).filter(Boolean);

  expect(names).toContain('ROUTES');
  expect(Object.keys(SOURCES[0][1])).toEqual(expect.arrayContaining(names));
});
