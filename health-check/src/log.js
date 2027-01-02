// Makes text from the URL, the network or the response safe to print.

// Shorter strings are too common to hide without mangling the message.
const MIN_SECRET_CHARS = 3;

// The response can be 1 MiB of hostile text and this runs outside the per-try
// timeout, so every pattern here has to stay linear. Each URL is matched once,
// whole, and trimmed in a callback.
const URL_IN_TEXT = /\bhttps?:\/\/[^\s"'<>]*/gi;

function stripUrl(url) {
  const end = url.search(/[?#]/);
  // Global, for a second address carried in the path.
  return (end < 0 ? url : url.slice(0, end)).replace(/\/\/[^/]*@/g, '//');
}

export function createLogCleaner(secrets) {
  // Longest first, so one secret inside another does not leave a remainder.
  const hidden = [...new Set(secrets)]
    .filter((secret) => secret.length >= MIN_SECRET_CHARS)
    .sort((a, b) => b.length - a.length);

  // Redaction runs before shortening, so a cut cannot leave half a secret.
  return (text, maxChars = 300) => {
    let out = String(text);
    for (const secret of hidden) out = out.replaceAll(secret, '***');
    out = out.replace(URL_IN_TEXT, stripUrl);
    if (out.length > maxChars) out = `${out.slice(0, maxChars)}...`;
    return out
      .replaceAll('%', '%25')
      .replaceAll('\r', '%0D')
      .replaceAll('\n', '%0A')
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      // The runner also acts on "##[command]" in the middle of a line.
      .replaceAll('##[', '## [');
  };
}
