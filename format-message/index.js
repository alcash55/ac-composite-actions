import * as core from '@actions/core';
import { pathToFileURL } from 'node:url';

/**
 * GitHub caps an issue/PR comment body at 65536 characters; requests over
 * that are rejected outright. Kept well under it so our own markdown
 * (headings, code fences) never pushes a borderline message over the edge.
 */
export const MAX_COMMENT_LENGTH = 60000;

/** Heading used when the full list would not fit in one comment. */
export const OVERFLOW_HEADING = '# Too many spelling errors to list in full, fix these files to see each issue';

/**
 * Formats the spellcheck action's SPELL_ERRORS output (a JSON array of
 * `{ file, output }`, see markdown-checks/spellcheck) into a GitHub PR
 * comment body.
 *
 * The heading must be one of the exact prefixes
 * `notifications/github-comments/delete-comment/index.js` filters on
 * (`# Markdown Checks`, `# Broken Links`, `# Spell Check`, or
 * OVERFLOW_HEADING). Otherwise a later run's delete step can never find this
 * comment to remove it before posting a fresh one.
 *
 * @param {string} rawMessage - SPELL_MESSAGE env var, a JSON array or empty string
 * @returns {string} markdown comment body, empty string when there is nothing to report
 */
export function formatSpell(rawMessage) {
  if (!rawMessage) {
    return '';
  }

  let spellErrors;

  // Bad input fails the step. Returning '' here used to post nothing and pass,
  // which read as "no spelling errors".
  try {
    spellErrors = JSON.parse(rawMessage);
  } catch (e) {
    throw new Error(`SPELL_MESSAGE is not valid JSON: ${e.message}`);
  }

  if (!Array.isArray(spellErrors)) {
    throw new Error('SPELL_MESSAGE must be a JSON array of { file, output }');
  }

  if (spellErrors.length === 0) {
    return '';
  }

  const sections = spellErrors.map(
    ({ file, output }) => `### \`${file}\`\n\n\`\`\`\n${String(output).trim()}\n\`\`\``
  );

  const body = [
    '# Spell Check',
    '',
    `Found spelling issues in ${spellErrors.length} file(s):`,
    '',
    sections.join('\n\n'),
    '',
  ].join('\n');

  if (body.length <= MAX_COMMENT_LENGTH) {
    return body;
  }

  // Overflow: a full per-file dump would risk exceeding GitHub's comment size
  // limit. delete-comment filters on this exact heading.
  const fileList = spellErrors.map((e) => `- \`${e.file}\``).join('\n');

  return [
    OVERFLOW_HEADING,
    '',
    `${spellErrors.length} file(s) have spelling issues:`,
    '',
    fileList,
    '',
  ].join('\n');
}

export function run() {
  const formattedMessage = formatSpell(process.env.SPELL_MESSAGE);
  core.setOutput('FORMATTED_MESSAGE', formattedMessage);
  return formattedMessage;
}

// Run only as the entry point, so tests can import helpers. Checking NODE_ENV
// instead made the action a silent no-op in jobs that set NODE_ENV=test.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    run();
  } catch (e) {
    core.setFailed(`Format message action failed: ${e.message}`);
  }
}
