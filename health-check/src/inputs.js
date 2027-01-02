// Input validation. Messages never echo a value, since any of them could hold a
// credential pasted in the wrong place.

const WHOLE = /^\d+$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const MAX_ATTEMPTS = 100;
const MAX_SECONDS = 3600;
// A path segment this long is hidden when a response repeats it on its own.
// Webhook and API tokens are longer. Route words such as "health", "status"
// and "healthz" are shorter, so messages stay readable.
const MIN_SECRET_SEGMENT = 8;

const decode = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

function parseUrl(text) {
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

// What a response or error could repeat from the address itself.
function addressSecrets({ host, hostname, pathname }) {
  const path = pathname.replace(/\/+$/, '');
  const segments = path.split('/').filter((segment) => segment.length >= MIN_SECRET_SEGMENT);
  return [host, hostname.replace(/^\[|\]$/g, ''), ...[path, ...segments].flatMap((part) => [part, decode(part)])];
}

// Returns the config for the run, or { error } for the first bad input.
export function parseInputs(env) {
  const input = (name, fallback = '') => env[`HEALTH_CHECK_${name}`] || fallback;

  const url = parseUrl(input('URL'));
  if (!url) return { error: 'URL must be an http or https address.' };

  const attemptsText = input('ATTEMPTS', '3');
  const attempts = Number(attemptsText);
  if (!WHOLE.test(attemptsText) || attempts < 1 || attempts > MAX_ATTEMPTS) {
    return { error: `ATTEMPTS must be a whole number from 1 to ${MAX_ATTEMPTS}.` };
  }

  const seconds = (name, fallback) => {
    const text = input(name, fallback);
    return DECIMAL.test(text) && Number(text) <= MAX_SECONDS ? Math.ceil(Number(text) * 1000) : null;
  };
  const timeoutMs = seconds('TIMEOUT_SECONDS', '90');
  if (!timeoutMs) return { error: `TIMEOUT_SECONDS must be a number of seconds above 0, up to ${MAX_SECONDS}.` };
  const delayMs = seconds('DELAY_SECONDS', '10');
  if (delayMs === null) return { error: `DELAY_SECONDS must be a number of seconds from 0 to ${MAX_SECONDS}.` };

  const statusText = input('EXPECTED_STATUS', '200');
  if (!/^[1-5]\d\d$/.test(statusText)) return { error: 'EXPECTED_STATUS must be a status code from 100 to 599.' };

  const field = input('JSON_FIELD');
  const value = input('JSON_VALUE');
  if (field && !value) return { error: 'JSON_VALUE is required with JSON_FIELD.' };
  if (value && !field) return { error: 'JSON_FIELD is required with JSON_VALUE.' };
  const path = field.split('.');
  if (field && path.includes('')) return { error: 'JSON_FIELD must be a dot path such as status or db.state.' };

  // Credentials in the URL become a header, and leave the address.
  // Some servers reject a request without a user agent. Compression is
  // declined because the body is read as it arrives.
  const headers = { accept: '*/*', 'accept-encoding': 'identity', 'user-agent': 'health-check' };
  const secrets = addressSecrets(url);
  const requestUrl = new URL(url);
  if (url.username || url.password) {
    const basic = Buffer.from(`${decode(url.username)}:${decode(url.password)}`).toString('base64');
    headers.authorization = `Basic ${basic}`;
    secrets.push(basic, url.username, decode(url.username), url.password, decode(url.password));
    requestUrl.username = '';
    requestUrl.password = '';
  }
  // A response may echo the query without the full address, so each part of it
  // is hidden on its own too.
  secrets.push(url.search.slice(1));
  for (const pair of url.search.slice(1).split('&')) {
    const raw = pair.slice(pair.indexOf('=') + 1);
    // Servers that parse a query as form data read + as a space.
    secrets.push(raw, decode(raw), decode(raw.replaceAll('+', ' ')));
  }

  return {
    requestUrl,
    headers,
    secrets,
    attempts,
    timeoutMs,
    delayMs,
    expectedStatus: Number(statusText),
    json: field ? { field, path, value } : null,
  };
}
