import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

// Shared by the five action-contract tests (diff, ats-check, axe-check,
// format-message, spellcheck) so they check the same thing the same way.
//
// This file imports neither `yaml` nor `vitest`. The repo root has no
// node_modules, and each action installs its own copy of both, so the test
// passes in the parsed action.yml and asserts on the returned problems.

const SKIPPED_DIRS = new Set(["node_modules", "dist", "fixtures"]);

/** Output names action.yml exposes to callers, read from each `value:` reference. */
export function declaredOutputNames(doc) {
  return Object.values(doc.outputs ?? {}).map((output) => {
    const match = String(output.value).match(/steps\.[\w-]+\.outputs\.([A-Za-z0-9_]+)/);

    if (!match) {
      throw new Error(`Could not parse an output reference from: ${output.value}`);
    }

    return match[1];
  });
}

/**
 * Every non-test .js file in an action directory, helper modules included.
 * Scanning the whole directory, not just index.js, means an output set from a
 * helper module is still seen by the reverse check.
 */
export function actionSourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);

    if (entry.isDirectory()) {
      return SKIPPED_DIRS.has(entry.name) ? [] : actionSourceFiles(path);
    }

    return entry.name.endsWith(".js") && !entry.name.includes(".test.") ? [path] : [];
  });
}

/**
 * Finds every `setOutput(...)` call in the given files. A call whose first
 * argument is not a plain string literal lands in `dynamic`: the scan cannot
 * know what name it sets, so the test fails and a person decides.
 */
export function scanSetOutputCalls(files) {
  const names = new Set();
  const dynamic = [];

  for (const file of files) {
    const source = readFileSync(file, "utf-8");

    for (const match of source.matchAll(/\bsetOutput\(\s*([^,)]*)/g)) {
      const literal = match[1].trim().match(/^["'`]([A-Za-z0-9_]+)["'`]$/);

      if (literal) {
        names.add(literal[1]);
      } else {
        dynamic.push(`${relative(process.cwd(), file)}: setOutput(${match[1].trim()}, ...)`);
      }
    }
  }

  return { names, dynamic };
}

/**
 * Compares what action.yml declares with what the code sets, in both
 * directions, and returns one readable line per problem. Empty means the
 * contract holds.
 *
 * `internalOutputs` maps a step output that is set on purpose but not
 * declared (the action's own later steps read it) to the reason why. Each
 * entry must be set by the code and read by a step in action.yml, so the list
 * cannot go stale or hide an output nobody uses.
 */
export function outputContractProblems({
  action,
  doc,
  scan,
  internalOutputs = {},
  declared = declaredOutputNames(doc),
}) {
  const problems = [];
  const declaredList = declared.join(", ");

  for (const name of declared) {
    if (!scan.names.has(name)) {
      problems.push(
        `${action}: action.yml declares output "${name}" but the code never calls setOutput("${name}", ...)`,
      );
    }
  }

  const runSteps = JSON.stringify(doc.runs ?? {});

  for (const name of [...scan.names].sort()) {
    if (declared.includes(name)) continue;

    if (name in internalOutputs) {
      if (!new RegExp(`steps\\.[\\w-]+\\.outputs\\.${name}\\b`).test(runSteps)) {
        problems.push(
          `${action}: "${name}" is listed as internal but no step in action.yml reads it, so nothing uses it`,
        );
      }
      continue;
    }

    problems.push(
      `${action}: the code sets output "${name}" but action.yml does not declare it, so callers cannot read it. Declared outputs: [${declaredList}]. Declare it in action.yml, or stop setting it.`,
    );
  }

  for (const name of Object.keys(internalOutputs)) {
    if (!scan.names.has(name)) {
      problems.push(`${action}: "${name}" is listed as internal but the code never sets it`);
    }
  }

  for (const call of scan.dynamic) {
    problems.push(
      `${action}: ${call} uses a name the scan cannot read. Use a string literal so the contract can be checked.`,
    );
  }

  return problems;
}
