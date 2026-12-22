/** Shared text boundaries: NFC for identity text, case folding, grapheme-safe truncation. */

/** The string in NFC, so the same word spelled with combining marks compares equal. */
export function nfc(text: string): string {
  return text.normalize("NFC");
}

/**
 * Fold for case-insensitive comparison: NFC, then full lowercase mapping. JS has no
 * casefold(); toLowerCase() is the Unicode default mapping (not locale-sensitive, so
 * `I` folds to `i`, never Turkish `ı`), and `ß` stays `ß` rather than `ss`. The one
 * difference callers must not rely on: `İ` folds to `i̇` (two code points). NFC first
 * so an NFD `i` + combining dot above and a folded `İ` compare the same. A leading
 * BOM or zero-width space (pasted from a file or web page) is dropped, since it is
 * not part of the identity; the same character inside stays, so `a\u200bb` ≠ `ab`.
 */
export function fold(text: string | null | undefined): string {
  const value = (text ?? "").normalize("NFC").replace(/^[\uFEFF\u200B]+/, "");
  return value.toLowerCase();
}

/**
 * Whether `text` holds a lone surrogate: no well-formed string (JSON, UTF-8) can carry one,
 * so it is always a slice gone wrong or corrupt input. Single pass over code units: pairs are
 * consumed together, any leftover half is lone (`isWellFormed` is ES2024, past this lib).
 */
export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

/**
 * Drop lone surrogates so a truncation never emits one: not a character, and JSON/UTF-8
 * encoders replace or reject it. Well-formed text passes through unchanged.
 */
export function wellFormed(text: string): string {
  if (!hasLoneSurrogate(text)) return text;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text.slice(i, i + 2);
        i++;
      }
    } else if (code < 0xdc00 || code > 0xdfff) out += text[i];
  }
  return out;
}

/** Whether two strings are the same text ignoring case and NFC/NFD spelling. */
export function sameText(left: string | null | undefined, right: string | null | undefined): boolean {
  return left != null && right != null && fold(left) === fold(right);
}

/**
 * Whether `text` holds a C0 control (U+0000-U+001F), DEL (U+007F), a C1 control
 * (U+0080-U+009F), or an invisible format character (Cf: bidi controls, zero-width
 * spaces/joiners, BOM/word joiner, soft hyphen) that renders as nothing yet changes
 * how the text compares, displays, or is read aloud. ZWJ/ZWNJ sit in Cf but join
 * letters and emoji in many scripts (Persian, Devanagari, family emoji), so they
 * pass: only the ones with no joining role are refused.
 */
export function hasControlCharacter(text: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Testing for control characters requires naming them.
  return /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u206a-\u206f\ufeff\ufff9-\ufffb]/.test(
    text,
  );
}

/** Longest prefix within `max` UTF-16 units, never splitting a grapheme or surrogate. */
export function truncate(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (Segmenter) {
    // The grapheme holding the last kept code unit ends the prefix; `containing` answers
    // without segmenting the whole string (repeated clipping must not be quadratic).
    const segmenter = new Segmenter("und", { granularity: "grapheme" });
    const held = segmenter.segment(text).containing?.(max - 1);
    if (held)
      return text.slice(0, held.index + held.segment.length <= max ? held.index + held.segment.length : held.index);
    let end = 0;
    for (const part of segmenter.segment(text)) {
      if (end + part.segment.length > max) break;
      end += part.segment.length;
    }
    return text.slice(0, end);
  }
  let end = 0;
  for (const point of text) {
    if (end + point.length > max) break;
    end += point.length;
  }
  return text.slice(0, end);
}

/** The last `max` UTF-16 code units of `text`, starting at a grapheme boundary. */
export function truncateTail(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const skipped = text.length - max;
  const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (!Segmenter) {
    let start = skipped;
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
    return wellFormed(text.slice(start));
  }
  const segmenter = new Segmenter("und", { granularity: "grapheme" });
  const held = segmenter.segment(text).containing?.(skipped);
  // A cut inside the last grapheme (or past every boundary) keeps nothing: never a lone surrogate.
  // A lone surrogate already in the source is its own grapheme, so the tail can still carry
  // one; drop it here so every tail caller (key hints included) stays well-formed.
  if (held) return wellFormed(text.slice(held.index >= skipped ? held.index : held.index + held.segment.length));
  for (const part of segmenter.segment(text)) {
    if (part.index >= skipped) return wellFormed(text.slice(part.index));
  }
  return "";
}

// Lone surrogates in the source are their own graphemes to `truncate`, so a cap can still
// emit one; strip them at the cap boundary rather than rewriting every truncate caller.
/** `text` capped at `max` UTF-16 code units on a grapheme boundary, with no ellipsis. */
export function capText(text: string, max: number): string {
  return wellFormed(truncate(text.normalize("NFC"), max));
}

/** Keys shorter than this get no hint: their last four characters would give away too much of them. */
const KEY_HINT_MIN_LENGTH = 12;

/** A key reduced to its last four characters for display, or empty for a short key. */
export function keyHint(key: string): string {
  // NFC first, as `keyDigest` hashes: an NFD key is longer in code units, so its twin could
  // clear the length floor and show a hint its NFC spelling never would.
  const value = key.normalize("NFC");
  if (value.length < KEY_HINT_MIN_LENGTH) return "";
  const tail = truncateTail(value, 4);
  if (tail) return tail;
  // The last grapheme is wider than four units (a ZWJ sequence): show its last code point,
  // cut on a code-point boundary so the hint never ends in a lone surrogate.
  let last = "";
  for (const point of value) last = point;
  return wellFormed(last);
}

export function firstGrapheme(text: string): string {
  if (!text) return text;
  const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (Segmenter) {
    const first = new Segmenter("und", { granularity: "grapheme" }).segment(text)[Symbol.iterator]().next().value;
    if (first) return first.segment;
  }
  return String.fromCodePoint(text.codePointAt(0) ?? 0);
}

function caseFirst(text: string, map: (first: string) => string): string {
  const first = firstGrapheme(text);
  return (map(first) + text.slice(first.length)).normalize("NFC");
}

/** First grapheme cluster uppercased (combining/ZWJ stay whole); empty stays empty. */
export function capitalizeFirst(text: string): string {
  return caseFirst(text, (first) => first.toUpperCase());
}

/** First grapheme cluster lowercased, rest unchanged; empty stays empty. */
export function lowerFirst(text: string): string {
  return caseFirst(text, (first) => first.toLowerCase());
}

// Every repeat is bounded: an unbounded one takes quadratic time on a long run without spaces.
const EMAIL_ADDRESS = /[^\s@<>()[\]{},;:|]{1,64}@[^\s@<>()[\]{},;:|]{1,255}\.[^\s@<>()[\]{},;:|]{1,63}/g;
const IDENTITY_EMAIL =
  /\b(?:chatgpt-email|chatgpt|personal|cursor|antigravity|grok)\|(?:[^|\s]{0,128}\|)?[^\s@|]{1,64}@[^\s|]{1,255}(?:\|[^\s|]{1,255})?|\b[^|\s]{1,128}\|[^\s@|]{1,64}@[^\s|]{1,255}|\b(?:grok|cursor)\|[^\s|]{1,255}\|[^\s|]{1,255}/gi;

/** Emails (and identity keys embedding them) replaced by `•••` for logs/timelines. */
export function redactEmail(text: string): string {
  return text.replace(IDENTITY_EMAIL, "•••").replace(EMAIL_ADDRESS, "•••");
}

/** Home path roots (`/Users/<name>/`, `/home/<name>/`, `C:\Users\<name>\`) collapsed to `~/`. */
export function redactHomePaths(text: string, home: string): string {
  const root = home.replace(/[/\\]+$/, "");
  const parts = root ? text.split(root) : [text];
  // Only where the path ends or goes on below it: `/home/al` isn't part of `/home/alice`.
  const out = parts.reduce((done, part) => `${done}${/^(?:$|[/\\\s:'".,;()[\]{}<>])/.test(part) ? "~" : root}${part}`);
  return out
    .replace(/\/(?:Users|home)\/[^/\s:'"]+(?=$|[\s:'".,;:()[\]{}<>])/g, "~")
    .replace(/\/(?:Users|home)\/[^/\s:'"]+\//g, "~/")
    .replace(/([A-Za-z]:\\)Users\\[^\\\s:'"]+(?=$|[\s:'".,;:()[\]{}<>])/g, "$1~")
    .replace(/([A-Za-z]:\\)Users\\[^\\\s:'"]+\\/g, "$1~\\");
}

/** Both redactions; pass the daemon user's home when known. */
export function redactPersonalData(text: string, home: string = ""): string {
  return redactHomePaths(redactEmail(text), home);
}

/**
 * A provider percent, clamped to the schema's 0-100: a skewed reading must not read as
 * negative usage or a limit exceeded by 150 points downstream.
 */
export function clampPercent(value: number): number {
  // `Math.max(0, NaN)` is NaN, which would persist as a window percent and poison every
  // comparison downstream (all false). An unknown percent is no usage yet.
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}
