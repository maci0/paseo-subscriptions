/**
 * Personal data and secret redaction for server-side error text that reaches daemon logs or
 * timeline rows: account emails (and the identity keys embedding them), the
 * operating-system username in home paths, and credential-shaped values a CLI or
 * fetch error can echo (an `aws`/`curl` failure naming its key, a proxy header, a
 * bearer token). Error text itself can carry all of them — a CLI login failure
 * names the account, a filesystem error names its home.
 * Shared helpers only: displayed account emails are the user's own UI, not logs.
 */

const EMAIL_ADDRESS = /[^\s@<>()[\]{},;:|]+@[^\s@<>()[\]{},;:|]+\.[^\s@<>()[\]{},;:|]+/g;
const IDENTITY_EMAIL =
  /\b(?:chatgpt-email|chatgpt|personal|cursor|antigravity|grok)\|(?:[^|\s]*\|)?[^\s@|]+@[^\s|]+(?:\|[^\s|]+)?|\b[^|\s]+\|[^\s@|]+@[^\s|]+/gi;

/** An email address as the account's identity key or standalone, replaced with `•••`. */
export function redactEmail(text: string): string {
  return text.replace(IDENTITY_EMAIL, "•••").replace(EMAIL_ADDRESS, "•••");
}

/**
 * `text` with every home path root (`/Users/<name>/`, `/home/<name>/`,
 * `C:\Users\<name>\`) collapsed to `~/`, so logs name the folder, not the person.
 */
export function redactHomePaths(text: string, home: string): string {
  let out = text;
  if (home) out = out.split(home).join("~");
  return out.replace(/\/(?:Users|home)\/[^/\s:'"]+\//g, "~/").replace(/([A-Za-z]:\\)Users\\[^\\\s:'"]+\\/g, "$1~\\");
}

/**
 * Credential-shaped values echoed into error text, replaced with `•••`: known key
 * prefixes (`sk-…`, `ghp_…`, AKIA access key IDs), bearer/basic authorization
 * values, and `name=value` / `name: value` pairs whose name says secret, token,
 * password, api key or credential. Conservative on purpose: pattern-shaped values
 * only, so ordinary error text (statuses, counts, paths) survives intact.
 */
const SECRET_VALUE =
  /\b(?:sk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{12,}|xox[bpras]-[A-Za-z0-9-]{10,})\b/g;
const AUTH_VALUE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SECRET_PAIR =
  /\b([A-Za-z0-9_-]*(?:secret|token|password|passwd|api[-_]?key|access[-_]?key|credential)[A-Za-z0-9_-]*\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi;

/** Credential-shaped values in `text`, replaced with `•••`. Callers that hold the exact secret scrub that too (see `scrub` in bedrock.ts). */
export function redactSecrets(text: string): string {
  return text.replace(SECRET_VALUE, "•••").replace(AUTH_VALUE, "$1 •••").replace(SECRET_PAIR, "$1•••");
}

/** Both redactions, for one line of error text. Pass the daemon user's home when known. */
export function redactPersonalData(text: string, home: string = ""): string {
  return redactHomePaths(redactEmail(text), home);
}

/** One line of error text, personal data and secrets removed: what daemon logs and timeline rows may carry. */
export function describeError(error: unknown, home: string = ""): string {
  const text = error instanceof Error ? error.message : String(error);
  return redactSecrets(redactPersonalData(text.replace(/[\r\n]+/g, " "), home));
}
