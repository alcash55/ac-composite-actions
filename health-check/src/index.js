import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseInputs } from './inputs.js';
import { createLogCleaner } from './log.js';

const MAX_BODY_BYTES = 1024 * 1024;
const SNIPPET_CHARS = 200;

// Reads at most MAX_BODY_BYTES. Leaving the loop early cancels the download.
async function readBody(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_BODY_BYTES) break;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), tooLarge: size > MAX_BODY_BYTES };
}

// Own properties only, so a path such as "constructor.name" is not found.
function lookup(value, path) {
  for (const segment of path) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, segment)) return { found: false };
    value = value[segment];
  }
  return { found: true, text: typeof value === 'string' ? value : JSON.stringify(value) };
}

// Returns null when the body passes, else what was wrong with it.
function checkJson({ text, tooLarge }, json, clean) {
  if (tooLarge) return { got: 'a response larger than 1 MiB' };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { got: 'a response that is not valid JSON', body: text };
  }
  const name = clean(json.field);
  const field = lookup(data, json.path);
  if (!field.found) return { got: `a response where ${name} is missing`, body: text };
  if (field.text === json.value) return null;
  return { expected: `${name} = "${clean(json.value)}"`, got: `${name} = "${clean(field.text)}"` };
}

// One try. A single signal covers the connection, headers and body.
async function tryOnce(config, clean) {
  const signal = AbortSignal.timeout(config.timeoutMs);
  const noAnswer = (error) => ({
    got: signal.aborted
      ? `no complete response within ${config.timeoutMs / 1000} seconds`
      : `no response (${clean(error.cause?.code ?? error.cause?.message ?? error.message)})`,
  });

  let response;
  try {
    // Not following redirects keeps a login page from passing as healthy and
    // keeps credentials from travelling to another address.
    response = await fetch(config.requestUrl, { headers: config.headers, redirect: 'manual', signal });
  } catch (error) {
    return { status: '', failure: noAnswer(error) };
  }

  const { status } = response;
  let body;
  let bodyError;
  try {
    body = await readBody(response);
  } catch (error) {
    bodyError = error;
  }

  // A wrong status is the better diagnosis even when the body also failed.
  if (status !== config.expectedStatus) {
    const redirect = status >= 300 && status < 400 ? ' (redirects are not followed)' : '';
    return { status, failure: { expected: `status ${config.expectedStatus}`, got: `status ${status}${redirect}`, body: body?.text } };
  }
  if (bodyError) return { status, failure: noAnswer(bodyError) };
  return { status, failure: config.json ? checkJson(body, config.json, clean) : null };
}

async function main() {
  const config = parseInputs(process.env);
  if (config.error) {
    console.log(`::error::${config.error}`);
    process.exitCode = 1;
    return;
  }

  const clean = createLogCleaner(config.secrets);
  const url = clean(config.logUrl);
  const expectation = `status ${config.expectedStatus}`
    + (config.json ? ` and ${clean(config.json.field)} = "${clean(config.json.value)}"` : '');
  const started = Date.now();
  let used = 0;
  let result;

  do {
    if (used) await sleep(config.delayMs);
    used += 1;
    result = await tryOnce(config, clean);
    if (result.failure) {
      const { expected, got, body } = result.failure;
      const reason = expected ? `expected ${expected}, got ${got}` : got;
      const snippet = body ? `. Response: ${clean(body, SNIPPET_CHARS)}` : '';
      console.log(`Attempt ${used} of ${config.attempts} failed: ${reason}${snippet}`);
    }
  } while (result.failure && used < config.attempts);

  const tries = `${used} ${used === 1 ? 'attempt' : 'attempts'}`;
  appendFileSync(process.env.GITHUB_OUTPUT, `STATUS=${result.status}\nATTEMPTS_USED=${used}\nDURATION_MS=${Date.now() - started}\n`);
  if (result.failure) {
    console.log(`::error::Health check failed for ${url} after ${tries}. Expected ${expectation}, got ${result.failure.got}.`);
    process.exitCode = 1;
  } else {
    console.log(`Healthy after ${tries}: ${url} returned status ${result.status}.`);
  }
}

await main();
