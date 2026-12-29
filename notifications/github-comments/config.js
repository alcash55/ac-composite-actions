/**
 * Env parsing shared by send-, delete- and upsert-comment. Each script used to
 * carry its own copy, so a fix to one never reached the others.
 */

/**
 * Throws when any of the named env vars is empty.
 * @param {Record<string, string | undefined>} env
 * @param {string[]} keys
 */
export function requireEnv(env, keys) {
  const missing = keys.filter((key) => !env[key]);

  if (missing.length) {
    throw new Error(`Missing required input(s): ${missing.join(', ')}`);
  }
}

/**
 * Splits "owner/repo".
 * @param {string} value
 * @returns {{ owner: string, repo: string }}
 */
export function parseRepo(value) {
  const parts = String(value).split('/');

  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`ORG must be in "owner/repo" form, received "${value}"`);
  }

  return { owner: parts[0], repo: parts[1] };
}

/**
 * Matched strictly rather than parsed: parseInt('12abc') is 12 and
 * parseInt('1.5') is 1, either of which would target the wrong pull request.
 * @param {string} value
 * @returns {number}
 */
export function parsePrNumber(value) {
  const raw = String(value).trim();

  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`PR_NUMBER must be a positive integer, received "${value}"`);
  }

  return Number.parseInt(raw, 10);
}
