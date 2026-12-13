/**
 * Text boundaries shared by client and server: NFC normalization for identity-bearing
 * text (emails, labels, paths, model scopes), case folding for comparisons, and
 * grapheme-safe truncation. Length limits elsewhere count UTF-16 code units (zod);
 * normalizing to NFC before those limits keeps one limit per visible word.
 */

/** The string in NFC, so the same word spelled with combining marks compares equal. */
export function nfc(text: string): string {
  return text.normalize("NFC");
}

/**
 * Fold for case-insensitive comparison: NFC, then full lowercase mapping. JS has no
 * casefold(); toLowerCase() is the Unicode default mapping (not locale-sensitive, so
 * `I` folds to `i`, never Turkish `ı`), and `ß` stays `ß` rather than `ss`. The one
 * difference callers must not rely on: `İ` folds to `i̇` (two code points). NFC first
 * so an NFD `i` + combining dot above and a folded `İ` compare the same.
 */
export function fold(text: string | null | undefined): string {
  return (text ?? "").normalize("NFC").toLowerCase();
}

/** Whether two strings are the same text ignoring case and NFC/NFD spelling. */
export function sameText(left: string | null | undefined, right: string | null | undefined): boolean {
  return left != null && right != null && fold(left) === fold(right);
}

/** Whether `text` holds a C0 control (U+0000-U+001F) or DEL (U+007F). */
export function hasControlCharacter(text: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Testing for control characters requires naming them.
  return /[\u0000-\u001f\u007f]/.test(text);
}

/**
 * The longest prefix of `text` within `max` UTF-16 code units, never splitting a
 * grapheme cluster (combining marks, ZWJ emoji, flags) or a surrogate pair. Where
 * Intl.Segmenter is missing (older Hermes), falls back to code points, which still
 * never splits a surrogate pair.
 */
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
    return text.slice(start);
  }
  const segmenter = new Segmenter("und", { granularity: "grapheme" });
  const held = segmenter.segment(text).containing?.(skipped);
  // A cut inside the last grapheme (or past every boundary) keeps nothing: never a lone surrogate.
  if (held) return text.slice(held.index >= skipped ? held.index : held.index + held.segment.length);
  for (const part of segmenter.segment(text)) {
    if (part.index >= skipped) return text.slice(part.index);
  }
  return "";
}

/** `text` capped at `max` UTF-16 code units on a grapheme boundary, with no ellipsis. */
export function capText(text: string, max: number): string {
  return truncate(text.normalize("NFC"), max);
}

/** Keys shorter than this get no hint: their last four characters would give away too much of them. */
export const KEY_HINT_MIN_LENGTH = 12;

/** A key reduced to its last four characters for display, or empty for a short key. */
export function keyHint(key: string): string {
  return key.length >= KEY_HINT_MIN_LENGTH ? truncateTail(key, 4) : "";
}

/** First grapheme cluster uppercased (combining/ZWJ stay whole); empty stays empty. */
export function capitalizeFirst(text: string): string {
  if (!text) return text;
  const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (Segmenter) {
    const first = new Segmenter("und", { granularity: "grapheme" }).segment(text)[Symbol.iterator]().next().value;
    if (first) return (first.segment.toUpperCase() + text.slice(first.segment.length)).normalize("NFC");
  }
  const first = String.fromCodePoint(text.codePointAt(0) ?? 0);
  return (first.toUpperCase() + text.slice(first.length)).normalize("NFC");
}

/** First grapheme cluster lowercased, rest unchanged; empty stays empty. */
export function lowerFirst(text: string): string {
  if (!text) return text;
  const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (Segmenter) {
    const first = new Segmenter("und", { granularity: "grapheme" }).segment(text)[Symbol.iterator]().next().value;
    if (first) return (first.segment.toLowerCase() + text.slice(first.segment.length)).normalize("NFC");
  }
  const first = String.fromCodePoint(text.codePointAt(0) ?? 0);
  return (first.toLowerCase() + text.slice(first.length)).normalize("NFC");
}
