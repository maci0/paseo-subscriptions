/**
 * Personal data and secret redaction for server-side error text that reaches daemon logs or
 * timeline rows: account emails (and the identity keys embedding them), the
 * operating-system username in home paths, and credential-shaped values a CLI or
 * fetch error can echo (an `aws`/`curl` failure naming its key, a proxy header, a
 * bearer token). Error text itself can carry all of them — a CLI login failure
 * names the account, a filesystem error names its home.
 * Shared helpers only: displayed account emails are the user's own UI, not logs.
 */

import { HIDDEN } from "../../shared/model";
import { redactPersonalData } from "../../shared/text";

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
// Account identifiers a CLI error can echo: an ARN's principal resource names the IAM
// user/role/session (`…:user/ada`, `…:assumed-role/Admin/ada`), and a long id value under
// an identity word names the org/workspace/account/member. Short values and
// non-principal ARNs (buckets, foundation models) survive, so ordinary error text
// (`workspace ws-1`, `HTTP 400`) stays intact.
const ARN_PRINCIPAL =
  /\b(arn:[A-Za-z0-9-]+:(?:iam|sts):[^/\s,;"]*?(?:user|role|assumed-role|federated-user)\/)[^\s,;"]+/g;
const IDENTITY_ID_PAIR =
  /\b([A-Za-z0-9_-]*(?:organization|org(?:ani[sz]ation)?[-_]?id|orguuid|workspace|account|user|member|team|principal|sub)[A-Za-z0-9_-]*\s*[:=]\s*)("[^"]{12,}"|'[^']{12,}'|[^\s,;]{12,})/gi;

const SECRET_PAIR =
  /\b([A-Za-z0-9_-]*(?:secret|token|password|passwd|api[-_]?key|access[-_]?key|credential)[A-Za-z0-9_-]*\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi;
/**
 * The same names with no separator (`api-key <value>`, `Authorization <value>`): a CLI or
 * fetch error that echoes a header or an env assignment without `:`/`=` would otherwise
 * pass the pair rule above verbatim into every log and timeline row. The value must be
 * credential-shaped (long, no spaces) so ordinary prose beside these words stays intact.
 */
const SECRET_VALUE_AFTER_NAME =
  /\b([A-Za-z0-9_-]*(?:secret|token|password|passwd|api[-_ ]?key|access[-_ ]?key|credential|authorization)[A-Za-z0-9_-]*\s+)("[^"]*"|'[^']*'|[A-Za-z0-9._~+/=-]{12,})/gi;

/**
 * Terminal control characters (ESC sequences incl. OSC hyperlinks, BEL, DEL and the C1
 * range) collapsed to a space: a log line carrying an agent id, an account label or a
 * CLI error must not forge extra lines or terminal escapes in a daemon log a terminal
 * may render. Newlines are collapsed by the caller first; tab stays, as it cannot
 * forge a line and some CLI output aligns columns with it.
 */
// biome-ignore-start lint/suspicious/noControlCharactersInRegex: Strip terminal controls from log-bound text.
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// biome-ignore-end lint/suspicious/noControlCharactersInRegex: End terminal-control strip.

/**
 * The proxy URLs embedded in free text (an error message, a CLI's stderr), masked at the password. Applied to
 * error text before it is logged or shown. Kept here, not in proxy-env, so the storage layer's
 * redaction funnel does not import the runtime layer it is imported by.
 */
export function maskProxyInText(text: string): string {
  // Scheme-less too (`user:secret@host:port` as stored in env/settings): the `user:` form
  // without `//` is one a CLI can echo bare, and masking only `scheme://` left it in logs.
  // The user part is length-bounded and must not be preceded by `/` (a URL path segment,
  // `…/a:b@2`, is not credentials), and the host after `@` must look like one.
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@"']+):[^/\s@"']+@/gi, `$1:${HIDDEN}@`)
    .replace(
      /(?<![^\s])[^/\s:@"']{1,64}:([^/\s@"']+)@(?=[A-Za-z0-9.-])/g,
      (m) => `${m.slice(0, m.indexOf(":"))}:${HIDDEN}@`,
    );
}

/** Identity ids (ARN principals, long org/account/member ids) in `text`, replaced with `•••`; secret shapes left for `redactSecrets`. */
export function redactIdentityIds(text: string): string {
  return text.replace(ARN_PRINCIPAL, "$1•••").replace(IDENTITY_ID_PAIR, "$1•••");
}

/** Credential-shaped values in `text`, replaced with `•••`. Callers that hold the exact secret scrub that too (see `scrub` in bedrock.ts). */
export function redactSecrets(text: string): string {
  return redactIdentityIds(
    text
      .replace(SECRET_VALUE, "•••")
      .replace(AUTH_VALUE, "$1 •••")
      .replace(SECRET_PAIR, "$1•••")
      .replace(SECRET_VALUE_AFTER_NAME, "$1•••"),
  );
}

/**
 * One line of error text, personal data and secrets removed: what daemon logs and timeline
 * rows may carry. Callers redact the assembled line, not only error text, when interpolated
 * labels, paths and agent ids are untrusted.
 */
export function describeError(error: unknown, home: string = ""): string {
  const text = error instanceof Error ? error.message : String(error);
  // Proxy passwords (`http://user:secret@host`) a CLI/fetch error echoes are masked here, at
  // the one funnel every daemon log and timeline row passes through — not only on the
  // service's own log lines, which re-apply the same mask (idempotent) to text they assemble.
  return maskProxyInText(
    redactSecrets(redactPersonalData(text.replace(/[\r\n]+/g, " ").replace(CONTROL_CHARS, " "), home)),
  );
}

export function logLineText(text: string): string {
  return describeError(text);
}
