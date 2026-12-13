/**
 * Personal data and secret redaction for server-side error text that reaches daemon logs or
 * timeline rows: account emails (and the identity keys embedding them), the
 * operating-system username in home paths, and credential-shaped values a CLI or
 * fetch error can echo (an `aws`/`curl` failure naming its key, a proxy header, a
 * bearer token). Error text itself can carry all of them — a CLI login failure
 * names the account, a filesystem error names its home.
 * Shared helpers only: displayed account emails are the user's own UI, not logs.
 */

import { redactEmail, redactHomePaths, redactPersonalData } from "../../shared/text";

export { redactEmail, redactHomePaths, redactPersonalData };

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

/** One line of error text, personal data and secrets removed: what daemon logs and timeline rows may carry. */
export function describeError(error: unknown, home: string = ""): string {
  const text = error instanceof Error ? error.message : String(error);
  return redactSecrets(redactPersonalData(text.replace(/[\r\n]+/g, " "), home));
}

/** A whole log line with the same redaction: interpolated labels, paths and agent ids are untrusted text, so callers redact the assembled line, not only error text. */
export function logLineText(text: string, home: string = ""): string {
  return describeError(text, home);
}
