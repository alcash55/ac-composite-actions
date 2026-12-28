import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import * as core from "@actions/core";
import { pathToFileURL } from "node:url";

export const DEFAULT_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** The values Playwright's `colorScheme` context option takes. */
const COLOR_SCHEMES = ["light", "dark", "no-preference"];

/**
 * @param {string} [value] - VIEWPORTS: space delimited name=WIDTHxHEIGHT pairs
 * @returns {{ name: string, width: number, height: number }[]} empty when unset
 */
export function parseViewports(value = "") {
  const names = new Set();

  return value
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => {
      const [, name, width, height] = token.match(/^([^=]+)=(\d+)x(\d+)$/) ?? [];
      if (!name || !Number(width) || !Number(height)) {
        throw new Error(`VIEWPORTS: "${token}" is not name=WIDTHxHEIGHT with a positive width and height`);
      }
      if (names.has(name)) {
        throw new Error(`VIEWPORTS: "${token}" repeats the name "${name}"`);
      }
      names.add(name);
      return { name, width: Number(width), height: Number(height) };
    });
}

/**
 * @param {string} [value] - COLOR_SCHEMES: space delimited
 * @returns {string[]} ["light"] when unset
 */
export function parseColorSchemes(value = "") {
  const schemes = value.split(/\s+/).filter(Boolean);

  schemes.forEach((scheme, index) => {
    if (!COLOR_SCHEMES.includes(scheme)) {
      throw new Error(`COLOR_SCHEMES: "${scheme}" is not one of ${COLOR_SCHEMES.join(", ")}`);
    }
    if (schemes.indexOf(scheme) !== index) {
      throw new Error(`COLOR_SCHEMES: "${scheme}" is listed twice`);
    }
  });

  return schemes.length ? schemes : ["light"];
}

/**
 * Reads and validates every environment variable this action depends on.
 * At least one of two sources is required, and both may be given:
 *
 * - RESULTS_PATH: a JSON file of axe results a consumer's own e2e job
 *   already produced. No browser is installed for this source.
 * - BASE_URL + ROUTES: the action drives its own browser.
 *
 * A missing pair of inputs throws rather than silently doing nothing — the
 * whole point of this action is to fail loudly when it cannot check
 * anything, not to report a clean run that never ran.
 * @returns {{ resultsPath: string|null, baseUrl: string|null, routes: string[], tags: string[],
 *   viewports: { name: string, width: number, height: number }[], colorSchemes: string[], retries: number,
 *   waitFor: string, blockExternal: boolean }}
 */
export function readConfig(env = process.env) {
  const resultsPath = env.RESULTS_PATH || null;
  const routes = (env.ROUTES || "").split(/\s+/).filter(Boolean);
  const baseUrl = env.BASE_URL || null;
  const tags = (env.TAGS || DEFAULT_TAGS.join(","))
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);

  if (!resultsPath && !(baseUrl && routes.length)) {
    throw new Error(
      "Needs either RESULTS_PATH (axe results a consumer's own e2e job already computed) or " +
        "both BASE_URL and ROUTES (so the action can drive its own browser)."
    );
  }

  const viewports = parseViewports(env.VIEWPORTS);
  const colorSchemes = parseColorSchemes(env.COLOR_SCHEMES);

  const retries = env.RETRIES || "1";
  if (!/^\d+$/.test(retries)) {
    throw new Error(`RETRIES: "${retries}" is not a non-negative integer`);
  }

  // Page code. It only ever goes to the page as a string.
  const waitFor = (env.WAIT_FOR || "").trim();

  const blockExternal = env.BLOCK_EXTERNAL || "false";
  if (blockExternal !== "true" && blockExternal !== "false") {
    throw new Error(`BLOCK_EXTERNAL: "${blockExternal}" is not "true" or "false"`);
  }

  return {
    resultsPath,
    baseUrl,
    routes,
    tags,
    viewports,
    colorSchemes,
    retries: Number(retries),
    waitFor,
    blockExternal: blockExternal === "true",
  };
}

/**
 * Loads axe results a consumer's own e2e job already computed. Used instead
 * of driving a browser here when the caller already ran
 * @axe-core/playwright itself (e.g. against a `vite preview` build under its
 * own Playwright suite).
 *
 * Expected shape: a JSON array of { route, violations, variant? }, where
 * `variant` is an optional label such as "phone, dark" and `violations` is exactly the array AxeBuilder(...).analyze() returns as
 * `results.violations` — this action never reshapes or reinterprets it, only
 * aggregates and reports.
 * @param {string} absolutePath
 * @returns {{ route: string, violations: object[], variant?: string }[]}
 */
export function loadResultsEntries(absolutePath) {
  const text = readFileSync(absolutePath, "utf-8");
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message quotes the file, and PR code can make this path a
    // symlink to another file on the runner.
    throw new Error(`RESULTS_PATH is not valid JSON: ${absolutePath}`);
  }

  if (!Array.isArray(raw)) {
    throw new Error(`RESULTS_PATH must contain a JSON array, got ${typeof raw}`);
  }

  return raw.map((entry, index) => {
    if (!entry || !entry.route) {
      throw new Error(`Entry ${index} in ${absolutePath} is missing "route"`);
    }

    if (!Array.isArray(entry.violations)) {
      throw new Error(`Entry ${index} (${entry.route}) in ${absolutePath} is missing a "violations" array`);
    }

    if (entry.variant !== undefined && typeof entry.variant !== "string") {
      throw new Error(
        `Entry ${index} (${entry.route}) in ${absolutePath}: "variant" must be a string, got ${JSON.stringify(entry.variant)}`
      );
    }

    // Spreading keeps the key absent, not `variant: undefined`, when the entry has none.
    return {
      route: entry.route,
      ...(entry.variant !== undefined && { variant: entry.variant }),
      violations: entry.violations,
    };
  });
}

/** How long to wait for network idle after the load event. */
export const NETWORK_IDLE_TIMEOUT_MS = 10_000;

/**
 * Navigates and waits for the page to settle. goto's own "networkidle" wait
 * threw on any page that polls, holds a socket open or streams analytics, and
 * failed the whole check on a page that had rendered fine. So wait for load,
 * then give network idle a bounded try and say so when it never comes.
 * @param {import("playwright").Page} page
 * @param {string} url
 */
export async function gotoSettled(page, url) {
  await page.goto(url, { waitUntil: "load" });

  try {
    await page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_TIMEOUT_MS });
  } catch (e) {
    if (e?.name !== "TimeoutError") {
      throw e;
    }
    core.warning(
      `${url} still had network traffic ${NETWORK_IDLE_TIMEOUT_MS / 1000}s after load. Scanned it as it was then.`
    );
  }
}

/**
 * WAIT_FOR as one page script that polls itself and calls a function value.
 * Handed a bare string, Playwright takes its value as the answer, and a
 * function or a pending promise is truthy. It also evals that string again on
 * each later frame, which a strict CSP refuses. This is evaluated once.
 * @param {string} waitFor
 */
function waitForScript(waitFor) {
  // A trailing semicolon is legal on its own and a syntax error in parentheses.
  const expression = waitFor.replace(/[;\s]+$/, "");
  return `(async () => {
  for (;;) {
    let value = (${expression}
    );
    if (typeof value === "function") value = value();
    if (await value) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
})()`;
}

/**
 * Aborts every request and web socket leaving `origin`, so a scan cannot pass
 * on something the runner can reach but the next one cannot. Playwright does
 * not route the hops of a redirect, so those still go out.
 * @param {import("playwright").BrowserContext} context
 * @param {string} origin
 * @returns {Promise<() => number>} how many were blocked so far
 */
async function blockOtherOrigins(context, origin) {
  let blocked = 0;

  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === "data:" || url.protocol === "blob:" || url.origin === origin) {
      return route.continue();
    }
    blocked += 1;
    return route.abort();
  });

  // context.route does not see web sockets. ws: and wss: match http: and https:.
  await context.routeWebSocket(
    (url) => url.origin.replace(/^ws/, "http") !== origin,
    (socket) => {
      blocked += 1;
      socket.close();
    }
  );

  return () => blocked;
}

/**
 * Drives its own browser to run @axe-core/playwright per route. This is the
 * path for a repo with no e2e infrastructure of its own — a repo already
 * running Playwright (e.g. against a `vite preview` build) should prefer
 * computing violations once in its own job and passing RESULTS_PATH instead,
 * so the browser is never installed twice.
 *
 * Both `playwright` and `@axe-core/playwright` are imported dynamically so
 * requiring this module (as the test suite does) never pays for loading
 * them, and so a consumer who never uses this path never needs the browser
 * binary — only `npx playwright install` (a separate, conditional composite
 * step) pays that cost.
 * @param {string} baseUrl
 * @param {string[]} routes
 * @param {string[]} tags
 * @param {object} [options]
 * @param {{ name: string, width: number, height: number }[]} [options.viewports] - empty keeps Playwright's 1280x720
 * @param {string[]} [options.colorSchemes]
 * @param {number} [options.retries] - extra attempts for a check that threw. Violations are a result, never retried.
 * @param {string} [options.waitFor] - expression, or function, the page must make truthy before the scan
 * @param {boolean} [options.blockExternal] - abort requests to origins other than baseUrl's
 * @returns {Promise<{ route: string, violations: object[], variant?: string }[]>}
 */
export async function runAxeSelfDriven(
  baseUrl,
  routes,
  tags,
  { viewports = [], colorSchemes = ["light"], retries = 0, waitFor = "", blockExternal = false } = {}
) {
  const { chromium } = await import("playwright");
  const { default: AxeBuilder } = await import("@axe-core/playwright");
  // Launched inside the first check, so a browser that dies on launch is retried like any other.
  let browser;
  // A cleanup failure is reported but never replaces the error of the check itself.
  const closeQuietly = async (target, name) => {
    try {
      await target?.close();
    } catch (e) {
      core.warning(`Closing the ${name} failed: ${e.message}`);
    }
  };

  const origin = blockExternal ? new URL(baseUrl).origin : null;

  const scan = async (check) => {
    const { route, contextOptions, variant } = check;
    if (!browser?.isConnected()) {
      await closeQuietly(browser, "browser");
      browser = await chromium.launch();
    }

    // A dedicated context per check, not the single page browser.newPage()
    // hands back. @axe-core/playwright's analyze() opens its own blank
    // page via page.context().newPage() to collect results, and Playwright
    // refuses that call on the implicit context browser.newPage() creates
    // ("Please use browser.newContext()"). That implicit context only
    // allows one page. A context per check also means none inherits
    // cookies or storage a previous one's page set.
    const context = await browser.newContext({
      ...contextOptions,
      // Requests a service worker makes never reach context.route.
      ...(blockExternal && { serviceWorkers: "block" }),
    });
    let blockedCount;
    let entry;

    try {
      if (blockExternal) {
        blockedCount = await blockOtherOrigins(context, origin);
      }
      const page = await context.newPage();
      await gotoSettled(page, new URL(route, baseUrl).toString());
      if (waitFor) {
        try {
          await page.waitForFunction(waitForScript(waitFor));
        } catch (e) {
          throw new Error(`WAIT_FOR \`${waitFor}\` failed: ${e.message}`, { cause: e });
        }
      }
      const results = await new AxeBuilder({ page }).withTags(tags).analyze();
      entry = { route, ...(variant && { variant }), violations: results.violations };
    } catch (e) {
      // A dead context often fails to close too.
      await closeQuietly(context, "context");
      throw e;
    } finally {
      if (blockedCount) {
        core.info(`Blocked ${blockedCount()} external request(s) for ${labelOf(check)}`);
      }
    }

    await context.close();
    return entry;
  };

  try {
    const entries = [];

    // Every route at every viewport and scheme. A variant is only named when
    // there is something to tell apart, so default callers see no new key.
    const labeled = viewports.length > 0 || colorSchemes.length > 1;
    const checks = routes.flatMap((route) =>
      (viewports.length ? viewports : [null]).flatMap((viewport) =>
        colorSchemes.map((colorScheme) => ({
          route,
          contextOptions: {
            ...(viewport && { viewport: { width: viewport.width, height: viewport.height } }),
            colorScheme,
          },
          variant: labeled ? [viewport?.name, colorScheme].filter(Boolean).join(", ") : undefined,
        }))
      )
    );

    for (const check of checks) {
      const label = labelOf(check);

      for (let attempt = 1; ; attempt += 1) {
        try {
          entries.push(await scan(check));
          break;
        } catch (e) {
          if (attempt > retries) {
            throw new Error(`Route ${label} failed after ${attempt} attempt(s): ${e.message}`, { cause: e });
          }
          core.warning(`Check attempt ${attempt} of ${retries + 1} for ${label} failed, retrying: ${e.message}`);
        }
      }
    }

    return entries;
  } finally {
    await closeQuietly(browser, "browser");
  }
}

/** Selectors listed per violation before the rest are counted, not printed. */
export const MAX_SELECTORS_PER_VIOLATION = 10;

/**
 * One selector per node, nested `target` arrays (shadow DOM, iframes) flattened
 * the way format-comment does. Page-controlled text, so control characters are folded
 * into spaces: a raw newline could start a `::error::` workflow command.
 */
// RESULTS_PATH entries can come from PR code, so every field printed to the
// runner log is untrusted. A raw newline plus `::error::` is a workflow
// command; control characters (ESC, BEL) can also forge or hide output.
// The runner also reads "##[command]" anywhere in a line, so that prefix is split.
const fold = (value) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replaceAll("##[", "## [");

function selectorsOf(violation) {
  return (violation.nodes ?? []).map((node) => {
    const target = Array.isArray(node?.target) ? node.target.flat(Infinity).join(" ") : String(node?.target ?? "");
    return fold(target);
  });
}

function capped(selectors) {
  return { shown: selectors.slice(0, MAX_SELECTORS_PER_VIOLATION), hidden: Math.max(0, selectors.length - MAX_SELECTORS_PER_VIOLATION) };
}

/** "/contact (phone, dark)", or just the route for an entry without a variant. */
const labelOf = ({ route, variant }) => (variant ? `${fold(route)} (${fold(variant)})` : fold(route));

/**
 * Builds a human-readable summary of every violation, grouped by route.
 * Each line is `rule id: selector | selector`, Portfolio's own failure
 * message, so a red run says which elements broke without a PR comment (a
 * fork PR gets none).
 * @param {{ route: string, violations: object[] }[]} entries
 * @returns {string|null} null when every route is clean
 */
export function summarizeViolations(entries) {
  const withViolations = entries.filter((entry) => entry.violations.length > 0);

  if (withViolations.length === 0) {
    return null;
  }

  return withViolations
    .map((entry) => {
      const lines = entry.violations
        .map((v) => {
          const { shown, hidden } = capped(selectorsOf(v));
          const more = hidden > 0 ? ` (+${hidden} more)` : "";
          return `  - ${fold(v.id)}: ${shown.join(" | ") || "(no nodes)"}${more} -- [${fold(v.impact ?? "unknown")}] ${fold(v.help)}${
            v.helpUrl ? ` (${fold(v.helpUrl)})` : ""
          }`;
        })
        .join("\n");
      // "Route" prefix: a route of "::error::x" must not start a log line.
      return `Route ${labelOf(entry)}:\n${lines}`;
    })
    .join("\n\n");
}

// Selectors, routes and rule ids are page-controlled text. Backticks and
// newlines are what let one escape a markdown code span, so they become spaces.
const codeSpan = (text) => `\`${fold(text).replace(/`+/g, " ").trim() || " "}\``;

/** GitHub drops a step's whole job summary past 1 MiB. The rest is for the notice. */
const MAX_SUMMARY_BYTES = 1000 * 1024;

/** Whole lines up to the cap, then how many violations are missing. */
function capSummary(markdown) {
  if (Buffer.byteLength(markdown) <= MAX_SUMMARY_BYTES) {
    return markdown;
  }

  const lines = markdown.split("\n");
  let bytes = 0;
  let kept = 0;
  while (bytes + Buffer.byteLength(lines[kept]) + 1 <= MAX_SUMMARY_BYTES) {
    bytes += Buffer.byteLength(lines[kept]) + 1;
    kept += 1;
  }

  const hidden = lines.slice(kept).filter((line) => line.startsWith("- ")).length;
  return `${lines.slice(0, kept).join("\n")}\n\n_${hidden} more violation(s) not shown here. The run log lists every one._\n`;
}

/**
 * The job summary body: the same content as summarizeViolations, as markdown
 * with every page-controlled value in a code span.
 * @param {{ route: string, violations: object[] }[]} entries
 * @returns {string|null} null when every route is clean
 */
export function summaryMarkdown(entries) {
  const withViolations = entries.filter((entry) => entry.violations.length > 0);

  if (withViolations.length === 0) {
    return null;
  }

  const sections = withViolations.map((entry) => {
    const items = entry.violations.map((v) => {
      const { shown, hidden } = capped(selectorsOf(v));
      const more = hidden > 0 ? ` (+${hidden} more)` : "";
      return `- ${codeSpan(v.id)}: ${shown.map(codeSpan).join(" | ") || "(no nodes)"}${more}`;
    });
    const variant = entry.variant ? ` (${codeSpan(entry.variant)})` : "";
    return `### ${codeSpan(entry.route)}${variant}\n\n${items.join("\n")}`;
  });

  return capSummary(`## Axe accessibility violations\n\n${sections.join("\n\n")}\n`);
}

/** GitHub's limit on a job's outputs, measured as UTF-16. */
const MAX_JOB_OUTPUT_BYTES = 1024 * 1024;

/**
 * Writes the AXE_VIOLATIONS output, and the same JSON to a file named by
 * AXE_VIOLATIONS_PATH. Linux caps one env var at 128 KiB, so a later step that
 * needs a large result has to read the file. Always called, even when every route is
 * clean, so downstream steps can rely on valid JSON rather than an output
 * that only exists when there is something to report.
 * @param {{ route: string, violations: object[] }[]} entries
 */
export function setOutputs(entries) {
  const json = JSON.stringify(entries);
  core.setOutput("AXE_VIOLATIONS", json);

  // Unique per run, so two calls in one job do not overwrite each other.
  const path = join(process.env.RUNNER_TEMP || tmpdir(), `axe-violations-${randomUUID()}.json`);
  writeFileSync(path, json);
  core.setOutput("AXE_VIOLATIONS_PATH", path);

  if (json.length * 2 > MAX_JOB_OUTPUT_BYTES) {
    core.warning("AXE_VIOLATIONS is over 1 MB, too large to pass on as a job output. Read the file at AXE_VIOLATIONS_PATH.");
  }
}

export async function run() {
  const config = readConfig();
  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();

  // The file is read first, so a bad one fails before a browser starts.
  const handedOver = config.resultsPath ? loadResultsEntries(join(workspace, config.resultsPath)) : [];

  // An empty results file used to pass as a clean run that checked nothing. It
  // fails with self-driven routes too: the checks that should have written it
  // did not run, and a clean scan of other routes would hide that.
  if (config.resultsPath && handedOver.length === 0) {
    throw new Error(`${config.resultsPath} lists no routes, so nothing was checked.`);
  }

  let selfDriven = [];
  if (config.baseUrl && config.routes.length) {
    selfDriven = await runAxeSelfDriven(config.baseUrl, config.routes, config.tags, config);
  } else if (config.baseUrl || config.routes.length) {
    const [present, missing] = config.baseUrl ? ["BASE_URL", "ROUTES"] : ["ROUTES", "BASE_URL"];
    core.warning(`${present} is set without ${missing}, so only the RESULTS_PATH entries are checked.`);
  }

  const entries = [...selfDriven, ...handedOver];

  for (const entry of entries) {
    if (entry.violations.length === 0) {
      core.info(`No axe violations for ${labelOf(entry)}`);
    } else {
      core.warning(`${entry.violations.length} axe violation(s) for ${labelOf(entry)}`);
    }
  }

  setOutputs(entries);

  // After setOutputs: an unwritable GITHUB_STEP_SUMMARY throws, and the
  // output must already be set by then.
  const text = summarizeViolations(entries);
  if (text) {
    core.info(text);
    // summary.write() throws without GITHUB_STEP_SUMMARY (a local run), and a
    // violation is a result, not a failure of this step.
    if (process.env.GITHUB_STEP_SUMMARY) {
      await core.summary.addRaw(summaryMarkdown(entries), true).write();
    }
  }

  return entries;
}

// Run only as the entry point, so tests can import helpers. Checking NODE_ENV
// instead made the action a silent no-op in jobs that set NODE_ENV=test.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await run();
  } catch (e) {
    core.setFailed(`Axe accessibility check action failed: ${e.message}`);
  }
}
