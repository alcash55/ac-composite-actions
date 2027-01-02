import { appendFileSync } from 'node:fs';

// The caller's secrets share this process's environment, so the action's own
// variables carry a prefix that no real secret name should use.
const PREFIX = 'REQUIRE_SECRETS_';
const env = process.env;

// Own properties only: process.env inherits names like toString.
const isSet = (name) => Object.hasOwn(env, name) && env[name].trim() !== '';

function fail(message) {
  console.log(`::error::${message}`);
  process.exitCode = 1;
}

// A bad entry is reported by position. It may be a secret value pasted where a
// name belongs, so it is never printed.
function parseList(input, problems) {
  const entries = (env[`${PREFIX}${input}`] ?? '').split(/\s+/).filter(Boolean);
  entries.forEach((entry, index) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry)) {
      problems.push(`${input} entry ${index + 1} is not a valid environment variable name. List names such as API_KEY, not values.`);
    } else if (entry.startsWith(PREFIX)) {
      problems.push(`${input} entry ${index + 1} starts with ${PREFIX}, which the action reserves.`);
    }
  });
  return [...new Set(entries)];
}

function isJson(value) {
  try {
    JSON.parse(value);
    return true;
  } catch {
    // The parser's message quotes the input, so it is dropped.
    return false;
  }
}

function main() {
  const problems = [];
  const required = parseList('REQUIRED', problems);
  const optional = parseList('OPTIONAL', problems).filter((name) => !required.includes(name));
  const json = parseList('JSON', problems);
  if (problems.length) return problems.forEach(fail);

  if (!required.length && !optional.length) return fail('REQUIRED and OPTIONAL are both empty. List at least one name.');
  const unlisted = json.filter((name) => !required.includes(name) && !optional.includes(name));
  if (unlisted.length) return fail(`JSON lists ${unlisted.join(', ')}, which is in neither REQUIRED nor OPTIONAL.`);

  const missing = required.filter((name) => !isSet(name));
  const missingOptional = optional.filter((name) => !isSet(name));
  const invalid = json.filter((name) => isSet(name) && !isJson(env[name]));

  if (missingOptional.length) console.log(`::warning::Optional secrets not set: ${missingOptional.join(', ')}`);
  appendFileSync(env.GITHUB_OUTPUT, `MISSING_OPTIONAL=${JSON.stringify(missingOptional)}\n`);
  if (missing.length) fail(`Missing required secrets: ${missing.join(', ')}. Set them in the env: of the step that uses require-secrets.`);
  if (invalid.length) fail(`Not valid JSON: ${invalid.join(', ')}.`);
}

main();
