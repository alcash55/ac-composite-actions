import { spawn } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { isAbsolute, join, relative, resolve } from "path";
import { pathToFileURL } from "node:url";
import * as core from "@actions/core";

// Fixed on purpose: not an input, so PWA or a future category never joins a run.
const CATEGORIES = ["performance", "accessibility", "best-practices", "seo"];
const FORM_FACTORS = ["mobile", "desktop"];
const AGGREGATIONS = ["median-run", "median", "optimistic", "pessimistic"];
const FLOOR_INPUTS = {
  performance: "MIN_PERFORMANCE",
  accessibility: "MIN_ACCESSIBILITY",
  "best-practices": "MIN_BEST_PRACTICES",
  seo: "MIN_SEO",
};

function parseFloor(env, name) {
  const raw = (env[name] ?? "").trim();
  if (raw === "") return 0.9;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${name} must be a number from 0 to 1, got "${raw}"`);
  }
  return value;
}

/**
 * Reads and validates every input before Chromium or lhci start. A bad value
 * throws: a misconfigured caller must fail loudly, not pass on a default.
 */
export function readConfig(env = process.env) {
  // Whitespace-only counts as unset for every optional string input.
  const text = (name, fallback) => (env[name] ?? "").trim() || fallback;

  const baseUrl = (env.BASE_URL ?? "").trim();
  if (!baseUrl) throw new Error("BASE_URL is required, the URL of the running site");
  // "localhost:4173" parses as a URL with protocol "localhost:", so check the protocol too.
  let protocol;
  try {
    protocol = new URL(baseUrl).protocol;
  } catch {
    protocol = "";
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error(`BASE_URL must be an absolute URL starting with http:// or https://, got "${baseUrl}"`);
  }

  const routes = (env.ROUTES ?? "").split(/\s+/).filter(Boolean);
  if (routes.length === 0) throw new Error("ROUTES is required, a space delimited list of paths");

  // Blank means "not set": an all-whitespace value would otherwise audit nothing and report green.
  const formFactors = text("FORM_FACTORS", "").split(/\s+/).filter(Boolean);
  if (formFactors.length === 0) formFactors.push(...FORM_FACTORS);
  const duplicate = formFactors.find((factor, i) => formFactors.indexOf(factor) !== i);
  if (duplicate) throw new Error(`FORM_FACTORS has duplicate value "${duplicate}", each form factor writes one report folder`);
  for (const factor of formFactors) {
    if (!FORM_FACTORS.includes(factor)) {
      throw new Error(`FORM_FACTORS has unknown value "${factor}", expected ${FORM_FACTORS.join(" or ")}`);
    }
  }

  const runsRaw = text("RUNS", "3");
  if (!/^\d+$/.test(runsRaw) || Number(runsRaw) < 1) {
    throw new Error(`RUNS must be a whole number of 1 or more, got "${runsRaw}"`);
  }

  const aggregation = text("AGGREGATION", "median-run");
  if (!AGGREGATIONS.includes(aggregation)) {
    throw new Error(`AGGREGATION must be one of ${AGGREGATIONS.join(", ")}, got "${aggregation}"`);
  }

  // The results folder is deleted before each run, so it must be a folder
  // inside the checkout, never the checkout itself or anything outside it.
  const workspace = env.GITHUB_WORKSPACE ?? process.cwd();
  const resultsDir = env.RESULTS_DIR === undefined ? ".lighthouseci/results" : env.RESULTS_DIR.trim();
  const resolvedResults = resolve(workspace, resultsDir);
  const inside = relative(workspace, resolvedResults);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
    throw new Error(
      `RESULTS_DIR must be a folder inside the workspace, got "${resultsDir}" which resolves to ${resolvedResults} (workspace ${resolve(workspace)})`,
    );
  }

  return {
    baseUrl,
    routes,
    formFactors,
    runs: Number(runsRaw),
    aggregation,
    chromeFlags: text("CHROME_FLAGS", "--no-sandbox --headless=new"),
    lhciVersion: text("LHCI_VERSION", "0.15.1"),
    resultsDir,
    floors: Object.fromEntries(CATEGORIES.map((c) => [c, parseFloor(env, FLOOR_INPUTS[c])])),
  };
}

/** The lighthouserc for one form factor. Every form factor gets the same assertions. */
export function buildLhciConfig(config, formFactor, outputDir) {
  const settings = { onlyCategories: CATEGORIES, chromeFlags: config.chromeFlags };
  if (formFactor === "desktop") settings.preset = "desktop";

  return {
    ci: {
      collect: {
        url: config.routes.map((route) => new URL(route, config.baseUrl).toString()),
        numberOfRuns: config.runs,
        settings,
      },
      assert: {
        assertions: Object.fromEntries(
          CATEGORIES.map((c) => [
            `categories:${c}`,
            ["error", { minScore: config.floors[c], aggregationMethod: config.aggregation }],
          ]),
        ),
      },
      upload: { target: "filesystem", outputDir },
    },
  };
}

/**
 * Categories scoring under their floor. A score exactly at the floor passes.
 * A missing or non-finite score fails: `undefined < floor` is false, which
 * would let a category Lighthouse never reported pass silently.
 */
export function evaluateScores(scores, floors) {
  return CATEGORIES.filter((c) => !(Number.isFinite(scores[c]) && scores[c] >= floors[c])).map((c) => ({
    category: c,
    score: scores[c],
    floor: floors[c],
  }));
}

// 4 decimals: at 2, a 0.896 score under a 0.9 floor would print "0.9 is below the floor of 0.9".
const show = (n) => Number(n.toFixed(4));

export function failureMessage(entries) {
  return entries
    .filter((entry) => !entry.passed)
    .map((entry) => {
      const misses = evaluateScores(entry.scores, entry.floors)
        .map((m) =>
          Number.isFinite(m.score)
            ? `${m.category} ${show(m.score)} is below the floor of ${show(m.floor)}`
            : `${m.category} has no score, the floor is ${show(m.floor)}`,
        )
        .join(", ");
      return `${entry.formFactor} ${entry.url}: ${misses}`;
    })
    .join("\n");
}

// Matches @lhci/utils assertions.js: pessimistic fails on any non-finite run,
// every other method asserts over the finite ones.
function aggregate(values, aggregation) {
  const sorted = values.filter(Number.isFinite).sort((x, y) => x - y);
  if (sorted.length === 0 || (aggregation === "pessimistic" && sorted.length !== values.length)) return null;
  const mid = sorted.length >> 1;
  if (aggregation === "pessimistic") return sorted[0];
  if (aggregation === "optimistic") return sorted[sorted.length - 1];
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Reads lhci's filesystem manifest.json and combines each URL's runs per the
 * AGGREGATION method. lhci flags a representative (median) run no matter which
 * method is asserted, so that flag only answers median-run. The other methods
 * need every run's summary, or a pessimistic floor would never see the worst run.
 * @returns {{ url: string, scores: object }[] | null} null when lhci wrote none
 */
export function readManifestScores(outputDir, aggregation = "median-run") {
  const path = join(outputDir, "manifest.json");
  if (!existsSync(path)) return null;
  const manifest = JSON.parse(readFileSync(path, "utf-8"));
  const byUrl = new Map();
  for (const run of manifest) byUrl.set(run.url, [...(byUrl.get(run.url) ?? []), run]);

  return [...byUrl].map(([url, runs]) => {
    if (aggregation === "median-run") {
      const rep = runs.find((r) => r.isRepresentativeRun) ?? runs[0];
      return {
        url,
        scores: Object.fromEntries(CATEGORIES.map((c) => [c, Number.isFinite(rep.summary?.[c]) ? rep.summary[c] : null])),
      };
    }
    return {
      url,
      scores: Object.fromEntries(CATEGORIES.map((c) => [c, aggregate(runs.map((r) => r.summary?.[c]), aggregation)])),
    };
  });
}

function lhciRunner({ lhciVersion, chromePath }) {
  // Async, not spawnSync: a blocked event loop would also block a fixture
  // server living in the same process (the integration test), and hang lhci.
  return ({ configPath, cwd }) =>
    new Promise((done) => {
      const child = spawn("npx", ["--yes", `@lhci/cli@${lhciVersion}`, "autorun", `--config=${configPath}`], {
        cwd,
        stdio: "inherit",
        env: { ...process.env, CHROME_PATH: chromePath },
      });
      child.on("error", (error) => done({ status: null, error }));
      child.on("close", (status) => done({ status }));
    });
}

/**
 * Runs every form factor even after one fails, so a mobile miss never hides
 * the desktop result. lhci runs from a scratch directory so Chrome profile
 * folders never land in the caller's checkout.
 */
export async function runAudits(config, lhci, workspace = process.cwd()) {
  const scratch = mkdtempSync(join(tmpdir(), "lighthouse-"));
  const entries = [];
  const errors = [];

  try {
    for (const formFactor of config.formFactors) {
      const outputDir = resolve(workspace, config.resultsDir, formFactor);
      // A stale manifest from an earlier run would pass for this run's result.
      rmSync(outputDir, { recursive: true, force: true });
      const configPath = join(scratch, `lighthouserc-${formFactor}.json`);
      writeFileSync(configPath, JSON.stringify(buildLhciConfig(config, formFactor, outputDir)));

      const result = await lhci({ configPath, cwd: scratch, formFactor, outputDir });
      const scored = readManifestScores(outputDir, config.aggregation);
      const status = result?.status ?? "unknown";

      // A failed assertion exits non-zero too, but still leaves a manifest.
      // No manifest means lhci itself broke.
      if (!scored || scored.length === 0) {
        errors.push(`lhci produced no results for ${formFactor} (exit status ${status})`);
        continue;
      }

      const expected = buildLhciConfig(config, formFactor, outputDir).ci.collect.url;
      const missing = expected.filter((url) => !scored.some((s) => s.url === url));
      if (missing.length > 0) {
        errors.push(`lhci results for ${formFactor} are missing ${missing.join(", ")}`);
      }

      let anyMiss = false;
      for (const { url, scores } of scored) {
        const passed = evaluateScores(scores, config.floors).length === 0;
        anyMiss ||= !passed;
        entries.push({ url, formFactor, scores, floors: config.floors, passed });
      }

      // Non-zero exit that no floor miss explains: lhci broke after it wrote
      // results. A floor miss stays a deferred assertion, not an error.
      if (status !== 0 && !anyMiss) {
        errors.push(`lhci exited with status ${status} for ${formFactor} although every score meets its floor`);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  return { entries, errors };
}

async function playwrightChromePath() {
  const { chromium } = await import("playwright");
  return chromium.executablePath();
}

export async function run(env = process.env, deps = {}) {
  const workspace = env.GITHUB_WORKSPACE ?? process.cwd();
  let config;

  try {
    config = readConfig(env);
    const lhci = deps.lhci ?? lhciRunner({ ...config, chromePath: deps.chromePath ?? (await playwrightChromePath()) });
    const { entries, errors } = await runAudits(config, lhci, workspace);
    const failures = failureMessage(entries);

    core.setOutput("LIGHTHOUSE_RESULTS", JSON.stringify(entries));
    core.setOutput("REPORT_PATH", resolve(workspace, config.resultsDir));
    // Internal: the final "Fail on assertion" step reads this, so summary and
    // comment steps get to run before the job goes red.
    core.setOutput("ASSERTION_FAILURES", failures);

    for (const entry of entries) {
      core.info(`${entry.formFactor} ${entry.url}: ${entry.passed ? "passed" : "below a floor"}`);
    }
    if (errors.length > 0) core.setFailed(`Lighthouse could not run: ${errors.join("; ")}`);
  } catch (e) {
    // Valid JSON on every run, including one that never started.
    core.setOutput("LIGHTHOUSE_RESULTS", "[]");
    core.setOutput("REPORT_PATH", resolve(workspace, config?.resultsDir ?? ".lighthouseci/results"));
    core.setOutput("ASSERTION_FAILURES", "");
    core.setFailed(`Lighthouse action failed: ${e.message}`);
  }
}

// Run only as the entry point, so tests can import helpers. Checking NODE_ENV
// instead would make the action a silent no-op in jobs that set NODE_ENV=test.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run();
}
