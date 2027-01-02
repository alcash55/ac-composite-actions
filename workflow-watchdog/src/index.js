import * as core from '@actions/core';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// This repo's run logs are public and some targets are private. Nothing that goes to `log`
// or `errors` may contain a target name, URL, token or response text. Refer to targets by
// position. Caught errors are never printed, because fetch errors quote URLs and headers.

const LIMIT = 2000;
const TRIES = 3;
const TIMEOUT_MS = 15_000;
// The length bounds keep one alert entry far below Discord's message limit.
const TARGET = /^([A-Za-z0-9-]{1,39}\/(?!\.\.? )[A-Za-z0-9._-]{1,100}) +([A-Za-z0-9._-]{1,200}\.ya?ml) +(\d{1,6}(?:\.\d{1,3})?)$/;

export function parseTargets(raw = '') {
  const targets = [];
  String(raw).split('\n').forEach((text, index) => {
    const entry = text.replace(/(^|\s)#.*/, '').trim().replace(/\s+/g, ' ');
    if (!entry) return;
    const at = { position: targets.length + 1, line: index + 1 };
    const match = TARGET.exec(entry);
    if (match && Number(match[3]) > 0) targets.push({ ...at, repo: match[1], file: match[2], maxHours: Number(match[3]) });
    else targets.push({ ...at, malformed: true });
  });
  return targets;
}

/** Packs whole entries into messages, so no target is ever cut off or dropped. */
export function chunk(entries, limit = LIMIT) {
  const messages = [];
  for (const entry of entries) {
    const last = messages.length - 1;
    if (last >= 0 && messages[last].length + 1 + entry.length <= limit) messages[last] += `\n${entry}`;
    else messages.push(entry);
  }
  return messages;
}

/** Retries network errors, 429 and 5xx. Returns null when no response ever arrived. */
async function request({ fetch, sleep }, url, init) {
  let response = null;
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (response.status !== 429 && response.status < 500) break;
    } catch {
      response = null;
    }
    if (attempt === TRIES) break;
    const retryAfter = Number(response?.headers.get('retry-after'));
    await sleep(retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : attempt * 1000);
  }
  return response;
}

// `reason` is safe to log: it is built only from a status code or a fixed string.
class Unreadable extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

async function getJson(io, path) {
  const response = await request(io, `${io.api}${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${io.token}`,
      'user-agent': 'workflow-watchdog',
      'x-github-api-version': '2022-11-28',
    },
  });
  if (!response) throw new Unreadable('network error or timeout');
  // GitHub answers 404 for a private repo the token cannot see, so no status means healthy.
  if (!response.ok) throw new Unreadable(`HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Unreadable('invalid response');
  }
}

async function latestRun(io, workflow, branch, filter = {}) {
  const query = new URLSearchParams({ branch, event: 'schedule', per_page: '1', ...filter });
  const runs = (await getJson(io, `${workflow}/runs?${query}`))?.workflow_runs;
  if (!Array.isArray(runs)) throw new Unreadable('invalid response');
  return runs[0];
}

async function check(io, { repo, file, maxHours }) {
  const branch = (await getJson(io, `/repos/${repo}`))?.default_branch;
  if (!branch) throw new Unreadable('invalid response');
  const workflow = `/repos/${repo}/actions/workflows/${file}`;
  const state = (await getJson(io, workflow))?.state;
  if (!state) throw new Unreadable('invalid response');
  const success = await latestRun(io, workflow, branch, { status: 'success' });
  // created_at is when the schedule fired. Re-running an old run moves its other timestamps.
  const time = success ? Date.parse(success.created_at) : null;
  // NaN would compare as "not overdue" below.
  if (success && !Number.isFinite(time)) throw new Unreadable('invalid response');
  if (success && io.now() - time <= maxHours * 3_600_000) return null;

  let latest;
  try {
    const run = await latestRun(io, workflow, branch);
    latest = run ? `${run.conclusion ?? run.status} <${run.html_url}>` : 'none';
  } catch {
    latest = 'could not be read';
  }
  return [
    `**Overdue** \`${repo}\` \`${file}\` (limit ${maxHours}h)`,
    `last success: ${success ? success.created_at : 'never'}`,
    `latest run: ${latest}`,
    ...(state === 'active' ? [] : [`workflow is disabled (${state})`]),
  ].join('\n');
}

async function deliver(io, webhook, content) {
  const url = new URL(webhook);
  url.searchParams.set('wait', 'true');
  // A retry after a lost response can post twice. A duplicate beats a missed alert.
  const response = await request(io, url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
    redirect: 'error',
  });
  if (!response?.ok) return response ? `HTTP ${response.status}` : 'network error, timeout or redirect';
  const message = await response.json().catch(() => null);
  return message?.id ? null : `HTTP ${response.status} without a message id`;
}

function validWebhook(value) {
  try {
    const { protocol, hostname } = new URL(value);
    // Plain http would send the webhook secret in clear text. Loopback is for tests.
    return protocol === 'https:' || (protocol === 'http:' && hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

export async function run({
  env = process.env,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  log = core.info,
  mask = core.setSecret,
} = {}) {
  const token = (env.GH_TOKEN || '').trim();
  const webhook = (env.DISCORD_WEBHOOK_URL || '').trim();
  const targets = parseTargets(env.TARGETS);
  for (const value of [token, webhook, ...targets.map((t) => t.repo)]) if (value) mask(value);

  const result = { overdue: 0, unknown: 0, errors: [] };
  if (!token) result.errors.push('GH_TOKEN is empty.');
  if (!validWebhook(webhook)) result.errors.push('DISCORD_WEBHOOK_URL is empty or not an https URL.');
  if (!targets.length) result.errors.push('TARGETS is empty.');
  if (result.errors.length) return result;

  const io = { fetch, sleep, now, token, api: env.GITHUB_API_URL || 'https://api.github.com' };
  const entries = await Promise.all(targets.map(async (target) => {
    const { position, line, repo, file } = target;
    if (target.malformed) {
      result.unknown++;
      const text = `TARGETS line ${line} is malformed`;
      result.errors.push(`target ${position}: ${text}.`);
      return `**Unknown** target ${position}: ${text}`;
    }
    try {
      const entry = await check(io, target);
      if (entry) result.overdue++;
      log(`target ${position}: ${entry ? 'overdue' : 'healthy'}`);
      return entry;
    } catch (error) {
      const reason = error instanceof Unreadable ? error.reason : 'unexpected error';
      result.unknown++;
      result.errors.push(`target ${position}: unknown (${reason}).`);
      return `**Unknown** \`${repo}\` \`${file}\`\ncould not be read: ${reason}`;
    }
  }));

  const alerts = entries.filter(Boolean);
  if (!alerts.length) return result;
  const header = `**Workflow watchdog**: ${result.overdue} overdue, ${result.unknown} unknown`;
  const messages = chunk([header, ...alerts]);
  for (const [index, content] of messages.entries()) {
    const failure = await deliver(io, webhook, content);
    if (failure) result.errors.push(`Discord delivery failed for message ${index + 1} of ${messages.length} (${failure}).`);
    else log(`Discord confirmed message ${index + 1} of ${messages.length}.`);
  }
  return result;
}

async function main() {
  const { overdue, unknown, errors } = await run();
  core.setOutput('OVERDUE_COUNT', overdue);
  core.setOutput('UNKNOWN_COUNT', unknown);
  if (errors.length) core.setFailed(errors.join(' '));
}

// Real paths on both sides. Through a symlinked action directory the two spellings differ, and
// a mismatch would skip main and pass the step without checking anything.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(() => core.setFailed('workflow-watchdog crashed. The error is withheld because logs are public.'));
}
