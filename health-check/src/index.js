import { appendFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseInputs } from './inputs.js';
import { createLogCleaner } from './log.js';

const MAX_BODY_BYTES = 1024 * 1024;
const SNIPPET_CHARS = 200;

// Reads at most MAX_BODY_BYTES. Leaving the loop early cancels the download.
async function readBody(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_BODY_BYTES) break;
  }
  // TextDecoder drops a byte order mark, which JSON.parse would reject.
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), tooLarge: size > MAX_BODY_BYTES };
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
  const name = clean(json.field);
  let field;
  try {
    field = lookup(JSON.parse(text), json.path);
  } catch (error) {
    // JSON.parse accepts nesting that overflows the stack in JSON.stringify.
    const problem = error instanceof RangeError ? 'nested too deeply to compare' : 'not valid JSON';
    return { got: `a response that is ${problem}`, body: text };
  }
  if (!field.found) return { got: `a response where ${name} is missing`, body: text };
  if (field.text === json.value) return null;
  return { expected: `${name} = "${clean(json.value)}"`, got: `${name} = "${clean(field.text)}"` };
}

// Resolves with the response once its headers arrive. node:http rather than
// fetch, which gives up on a connection after 10 seconds and on headers after
// 300, whatever TIMEOUT_SECONDS says. It also never follows redirects, which
// keeps a login page from passing as healthy and keeps credentials from
// travelling to another address.
function send(url, headers, signal) {
  const { request } = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    // agent: false gives each try its own connection, so a stale one cannot
    // fail a healthy service.
    request(url, { headers, signal, agent: false }, resolve)
      .on('error', reject)
      // A protocol switch closes without a response or an error.
      .on('close', () => reject(new Error('closed without a response')))
      .end();
  });
}

// One try. A single signal covers the connection, headers and body.
async function tryOnce(config, clean) {
  const signal = AbortSignal.timeout(config.timeoutMs);
  const noAnswer = (error) => ({
    got: signal.aborted
      ? `no complete response within ${config.timeoutMs / 1000} seconds`
      // The code only: an error message can name the host or its IP address.
      : `no response (${error.code ?? 'request failed'})`,
  });

  let response;
  try {
    response = await send(config.requestUrl, config.headers, signal);
  } catch (error) {
    return { status: '', failure: noAnswer(error) };
  }

  const status = response.statusCode;
  let body;
  let bodyError;
  try {
    const received = await readBody(response);
    // Without a length or chunks, the timeout closing the socket looks like the
    // normal end of the body. That partial text must not be logged: a secret cut
    // in half is not redacted.
    signal.throwIfAborted();
    body = received;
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
    console.log(`::error::Health check failed after ${tries}. Expected ${expectation}, got ${result.failure.got}.`);
    process.exitCode = 1;
  } else {
    console.log(`Healthy after ${tries}: status ${result.status}.`);
  }
}

await main();
