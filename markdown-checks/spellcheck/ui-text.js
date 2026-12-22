// Pulls the text a user is likely to see out of a code file, so cspell checks
// UI copy instead of identifiers, imports and class lists.
//
// The output is the input with every non-UI character replaced by a space
// (newlines kept), so cspell's line:column points at the real place in the
// original file and the PR comment links to the right line with no remapping.
//
// A small hand-written scanner, not a parser dependency: it only has to know
// where strings, comments, regex literals, tags and text nodes start and end.
// It reads JS/TS, JSX/TSX and HTML-style templates (HTML, Vue, Svelte, Astro).

const SCRIPT = new Set(["ts", "mts", "cts", "js", "mjs", "cjs"]);
const JSX = new Set(["tsx", "jsx"]);
const TEMPLATE = new Set(["html", "htm", "vue", "svelte", "astro"]);

/** Extensions extractUiText understands. Anything else is checked whole. */
export const CODE_EXTENSIONS = [...SCRIPT, ...JSX, ...TEMPLATE];

// Elements whose text is code, not copy.
const CODE_ELEMENTS = /^(?:code|pre|kbd|samp)$/i;

const ATTRIBUTES = new Set(["title", "alt", "aria-label", "aria-description", "placeholder", "label"]);

// Keys and props whose string values are never prose.
const CODE_KEYS =
  /(?:^|[^\w-])(?:class(?:Name)?|style|href|src|srcSet|to|path|url|id|key|testId|data-[\w-]+|type|rel|target|as|variant|size|color|icon|method|mode|role|lang|locale|name|ref|pattern|format|encoding|accept|autoComplete|inputMode|htmlFor|for|fill|stroke|d|viewBox|xmlns|sizes|loading|position|align|weight)\s*[:=]\s*\{?\s*$/;

// Calls whose arguments are never prose: module paths, class merging,
// selectors, events, translation keys.
const CODE_CALLS =
  /(?:\bimport|\brequire|\bcn|\bclsx|\bclassNames|\btwMerge|\bcva|\bquerySelector(?:All)?|\bgetElementById|\baddEventListener|\bremoveEventListener|\bt|\bi18n\.t|\bgetItem|\bsetItem|\bremoveItem|\bfetch|\bnew URL|\bmatchMedia|\bdispatchEvent|\bnew (?:Custom)?Event|\bon|\bemit|\buseQuery|\bgetEnv|\bprocess\.env)\s*\(\s*$/;

// Attributes that hold expressions, ids, data or CSS, even when they have spaces.
const CODE_ATTRIBUTES = /^(?:[:@#]|v-|data-|aria-|points$|transform$|preserveAspectRatio$|value$)|class|style/i;

// TSX generics (`<T extends X>`, `<T>(x: T)`) look like opening tags. Read as
// one, the missing closing tag would silently skip the rest of the file.
const GENERIC = /^<\w+\s+extends\s|^<[A-Z]\w*>\s*\(\s*(?:\)|\w+\??\s*:)/;

/**
 * Decides whether a string literal or attribute value reads as prose.
 *
 * Heuristic, in order:
 * - URLs, paths, hex colors, CSS lengths and dotted keys are never prose.
 * - With no whitespace, only a capital-led word is prose ("Submit",
 *   "Loading...", "Email:"). Everything else (camelCase, snake_case,
 *   SCREAMING_CASE, kebab-case, PascalCase, event names) is an identifier.
 * - With whitespace, a run of lowercase tokens where any token carries `-`,
 *   `:`, `/`, `[`, `.`, `_` or a digit is a class list or CSS value
 *   ("flex items-center gap-2", "0 0 4px"). Lowercase prose with a hyphen
 *   ("pre-order now") is skipped too: the accepted false negative.
 * @param {string} text
 * @returns {boolean}
 */
export function looksLikeProse(text) {
  const value = text.trim();

  if (!/[A-Za-z]{2}/.test(value)) return false;
  if (/^(?:[a-z][\w+.-]*:\/\/|mailto:|tel:|www\.|#[0-9a-f]{3,8}$|[.~@]?\/)/i.test(value)) return false;
  if (/^-?[\d.]+(?:px|rem|em|%|vh|vw|ms|s|deg|fr)?$/.test(value)) return false;

  if (!/\s/.test(value)) {
    return /^[A-Z][a-z']+[.!?,:…]*$/.test(value);
  }

  const tokens = value.split(/\s+/);
  const classLike = tokens.every((token) => /^[a-z0-9!:\-/[\]._#%()&>=*,+'"]+$/.test(token));
  if (classLike && tokens.some((token) => /[-:/[._\d]/.test(token))) return false;

  // Code that happens to sit in a string: selectors, SQL, expressions.
  if (/[{};=<>]|=>|&&|\|\|/.test(value)) return false;

  return true;
}

/**
 * Masks a code file down to its likely UI text. Every character that is not
 * kept becomes a space; newlines survive so line numbers do too.
 * @param {string} content
 * @param {string} filePath - used only for its extension
 * @returns {string}
 */
export function extractUiText(content, filePath) {
  const ext = filePath.split(".").pop().toLowerCase();
  const src = content;
  const keep = new Uint8Array(src.length);
  const jsx = JSX.has(ext) || ext === "js";
  let i = 0;

  const markProse = (start, end) => {
    for (let k = start; k < end; k++) keep[k] = 1;
  };

  // Text before the literal on the same skeleton, for context checks.
  const before = (pos) => src.slice(Math.max(0, pos - 80), pos).split("\n").pop();

  function considerLiteral(start, end, quoteStart, quoteEnd) {
    const text = src.slice(start, end);
    const ctx = before(quoteStart);
    const after = src.slice(quoteEnd, quoteEnd + 2);

    if (CODE_CALLS.test(ctx) || CODE_KEYS.test(ctx)) return;
    if (/\b(?:import|export)\b[^;]*\bfrom\s*$|^\s*import\s*$/.test(ctx)) return;
    // An object key, not a ternary branch.
    if (/^\s*:/.test(after) && /[{,]\s*$/.test(ctx)) return;
    if (/\[\s*$/.test(ctx) && /^\s*\]/.test(after)) return;
    if (looksLikeProse(text)) markProse(start, end);
  }

  // Comments are not checked, but cspell's own directives live in them.
  // Blanking those would report words a caller has already allowed.
  function keepDirectives(start, end) {
    for (const m of src.slice(start, end).matchAll(/\b(?:c?spell|spell-?checker)::?[^\n]*/gi)) {
      markProse(start + m.index, start + m.index + m[0].length);
    }
  }

  function skipLineComment() {
    const start = i;
    while (i < src.length && src[i] !== "\n") i++;
    keepDirectives(start, i);
  }

  function skipBlockComment() {
    const start = i;
    const end = src.indexOf("*/", i + 2);
    i = end === -1 ? src.length : end + 2;
    keepDirectives(start, i);
  }

  function readQuoted(quote) {
    const open = i;
    i++;
    while (i < src.length && src[i] !== quote && src[i] !== "\n") {
      if (src[i] === "\\") i++;
      i++;
    }
    considerLiteral(open + 1, i, open, i + 1);
    i++;
  }

  function readTemplate() {
    const open = i;
    i++;
    const chunks = [];
    let chunkStart = i;
    while (i < src.length && src[i] !== "`") {
      if (src[i] === "\\") {
        i += 2;
      } else if (src[i] === "$" && src[i + 1] === "{") {
        chunks.push([chunkStart, i]);
        i += 2;
        scanCode(true);
        chunkStart = i;
      } else {
        i++;
      }
    }
    chunks.push([chunkStart, i]);
    i++;

    // Judge the template as a whole, with each ${} read as a word.
    const ctx = before(open);
    if (CODE_CALLS.test(ctx) || CODE_KEYS.test(ctx)) return;
    const joined = chunks.map(([a, b]) => src.slice(a, b)).join(" x ");
    if (looksLikeProse(joined)) for (const [a, b] of chunks) markProse(a, b);
  }

  function readRegex() {
    i++;
    let inClass = false;
    while (i < src.length && src[i] !== "\n") {
      if (src[i] === "\\") i++;
      else if (src[i] === "[") inClass = true;
      else if (src[i] === "]") inClass = false;
      else if (src[i] === "/" && !inClass) break;
      i++;
    }
    i++;
    while (/[a-z]/i.test(src[i] ?? "")) i++;
  }

  // The last non-space character and word before pos, to tell a regex from a
  // division and a JSX tag from a less-than or a generic.
  function expressionExpected(pos) {
    let k = pos - 1;
    while (k >= 0 && /\s/.test(src[k])) k--;
    if (k < 0) return true;
    if (/[(,=:[!&|?{};+\-*%<>~^]/.test(src[k])) return true;
    const word = src.slice(Math.max(0, k - 6), k + 1).match(/(\w+)$/);
    return Boolean(word && /^(?:return|typeof|case|yield|await|in|of|default)$/.test(word[1]));
  }

  // Code until EOF, or until the `}` that closes an enclosing `{`.
  function scanCode(untilBrace) {
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      const next = src[i + 1];
      if (c === "/" && next === "/") skipLineComment();
      else if (c === "/" && next === "*") skipBlockComment();
      else if (c === "'" || c === '"') readQuoted(c);
      else if (c === "`") readTemplate();
      else if (c === "/" && expressionExpected(i)) readRegex();
      else if (c === "<" && jsx && /[A-Za-z>]/.test(next ?? "") && expressionExpected(i)) {
        const saved = i;
        if (readTag() === null) i = saved + 1;
      } else if (c === "{") {
        depth++;
        i++;
      } else if (c === "}") {
        if (untilBrace && depth === 0) {
          i++;
          return;
        }
        depth--;
        i++;
      } else i++;
    }
  }

  // Reads `<name attrs>` or `<name attrs/>` starting at `<`. Returns "self",
  // "open", or null when this is not a tag after all (`<T,>(x) =>` in TSX).
  // An opened JSX element has its children read before returning.
  function readTag() {
    const tagStart = i;
    if (jsx && GENERIC.test(src.slice(i, i + 80))) return null;
    i++;
    const name = (src.slice(i).match(/^[\w.:-]*/) ?? [""])[0];
    i += name.length;
    const attrs = {};

    while (i < src.length) {
      const c = src[i];
      if (/\s/.test(c)) {
        i++;
      } else if (c === "/" && src[i + 1] === ">") {
        i += 2;
        return "self";
      } else if (c === ">") {
        i++;
        if (!jsx) return "open";
        readChildren(CODE_ELEMENTS.test(name));
        return "open";
      } else if (c === "{") {
        i++;
        scanCode(true);
      } else if (jsx && c === "/" && src[i + 1] === "/") {
        skipLineComment();
      } else if (jsx && c === "/" && src[i + 1] === "*") {
        skipBlockComment();
      } else if (/[\w@:#.-]/.test(c)) {
        const attr = src.slice(i).match(/^[\w@:#.-]+/)[0];
        i += attr.length;
        while (/[ \t]/.test(src[i] ?? "")) i++;
        if (src[i] !== "=") continue;
        i++;
        while (/[ \t]/.test(src[i] ?? "")) i++;
        if (src[i] === '"' || src[i] === "'") {
          const quote = src[i];
          const end = src.indexOf(quote, i + 1);
          if (end === -1) return null;
          const value = src.slice(i + 1, end);
          attrs[attr.toLowerCase()] = value;
          if (isUserFacingAttribute(name, attr, attrs)) {
            if (looksLikeProse(value) || /\s|^[A-Z]/.test(value)) markProse(i + 1, end);
          } else if (!CODE_ATTRIBUTES.test(attr) && !CODE_KEYS.test(` ${attr}=`)) {
            // Component props and <meta content> carry copy too. Require a
            // space, so enum-like values ("Outlined") stay out.
            if (/\s/.test(value.trim()) && looksLikeProse(value)) markProse(i + 1, end);
          }
          i = end + 1;
        } else if (src[i] === "{") {
          i++;
          scanCode(true);
        }
      } else {
        i = tagStart;
        return null;
      }
    }
    return null;
  }

  function isUserFacingAttribute(tag, attr, attrs) {
    const lower = attr.toLowerCase();
    if (ATTRIBUTES.has(lower)) return true;
    if (lower !== "value") return false;
    if (/^button$/i.test(tag)) return true;
    return /^input$/i.test(tag) && /^(?:button|submit|reset)$/i.test(attrs.type ?? "");
  }

  // JSX children: text nodes until the closing tag of this element.
  function readChildren(silent) {
    let textStart = i;
    const flush = (end) => {
      if (!silent && looksLikeText(src.slice(textStart, end))) markProse(textStart, end);
    };
    while (i < src.length) {
      const c = src[i];
      if (c === "{") {
        flush(i);
        i++;
        scanCode(true);
        textStart = i;
      } else if (c === "<" && src[i + 1] === "/") {
        flush(i);
        const end = src.indexOf(">", i);
        i = end === -1 ? src.length : end + 1;
        return;
      } else if (c === "<") {
        flush(i);
        if (readTag() === null) i++;
        textStart = i;
      } else i++;
    }
  }

  // HTML-style template: the whole file is markup; scripts are code.
  function scanTemplate() {
    if (ext === "astro" && src.startsWith("---")) {
      const end = src.indexOf("\n---", 3);
      const stop = end === -1 ? src.length : end + 4;
      i = 3;
      scanCodeUntil(stop);
      i = stop;
    }
    let textStart = i;
    const flush = (end) => {
      if (looksLikeText(src.slice(textStart, end))) markProse(textStart, end);
    };
    while (i < src.length) {
      const c = src[i];
      if (src.startsWith("<!--", i)) {
        flush(i);
        const end = src.indexOf("-->", i);
        const start = i;
        i = end === -1 ? src.length : end + 3;
        keepDirectives(start, i);
        textStart = i;
      } else if (c === "<" && /[!/?]/.test(src[i + 1] ?? "")) {
        flush(i);
        const end = src.indexOf(">", i);
        i = end === -1 ? src.length : end + 1;
        textStart = i;
      } else if (c === "<" && /[A-Za-z]/.test(src[i + 1] ?? "")) {
        flush(i);
        const name = src.slice(i + 1).match(/^[\w-]*/)[0].toLowerCase();
        const tag = readTag();
        if (tag === null) i++;
        if (tag !== "self" && (name === "script" || name === "style" || CODE_ELEMENTS.test(name))) {
          const close = src.toLowerCase().indexOf(`</${name}`, i);
          const stop = close === -1 ? src.length : close;
          if (name === "script") scanCodeUntil(stop);
          i = stop;
        }
        textStart = i;
      } else if (c === "{" && !ext.startsWith("htm")) {
        flush(i);
        i++;
        scanCode(true);
        textStart = i;
      } else if (src.startsWith("{{", i)) {
        // Plain HTML: a lone brace is text, `{{ }}` is a template expression.
        flush(i);
        const end = src.indexOf("}}", i + 2);
        i = end === -1 ? i + 2 : end + 2;
        textStart = i;
      } else i++;
    }
    flush(i);
  }

  // Code in a bounded region (a <script> body, Astro frontmatter).
  function scanCodeUntil(stop) {
    const region = extractUiText(src.slice(i, stop), "x.ts");
    for (let k = 0; k < region.length; k++) if (region[k] !== " " && region[k] !== "\n") keep[i + k] = 1;
  }

  if (TEMPLATE.has(ext)) scanTemplate();
  else scanCode(false);

  let out = "";
  for (let k = 0; k < src.length; k++) {
    out += keep[k] || src[k] === "\n" ? src[k] : " ";
  }
  return out.split("\n").map(tidyLine).join("\n");
}

const APOSTROPHE = /\\(['"])|&(?:apos|rsquo|lsquo|quot|ldquo|rdquo|#39|#x27);/g;

// Cleans one line of kept text for cspell:
// - an escaped or entity apostrophe collapses to the character itself so
//   "couldn&apos;t" reads as one word. The line is padded back to length, so
//   later columns on that line drift left by the characters removed. The
//   line number, which the PR comment links to, never moves.
// - other escapes and entities become spaces, or "\nworld" reads as a word.
// - snake_case and SCREAMING_CASE tokens (env vars, keys quoted in a message)
//   become spaces.
function tidyLine(line) {
  const collapsed = line.replace(APOSTROPHE, (m, q) => (q ?? (/quot|dquo/.test(m) ? '"' : "'")));
  return collapsed
    .padEnd(line.length)
    .replace(/\\(?:u[0-9a-f]{4}|x[0-9a-f]{2}|[a-z0-9])/gi, (m) => " ".repeat(m.length))
    .replace(/&#?\w+;/g, (m) => " ".repeat(m.length))
    .replace(/\b\w*_\w*\b/g, (m) => " ".repeat(m.length));
}

// A text node between tags is copy when it has a word in it and isn't code
// that the scanner wandered into.
function looksLikeText(text) {
  const value = text.replace(/&#?\w+;/g, " ").trim();
  return /[A-Za-z]{2}/.test(value) && !/[;=]|=>|&&|\|\|/.test(value);
}
