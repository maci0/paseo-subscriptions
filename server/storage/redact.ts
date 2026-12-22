/**
 * Redaction for error text that reaches daemon logs or timeline rows: account emails and the identity
 * keys holding them, usernames in home paths, and credentials a CLI or fetch error can echo.
 */

import { HIDDEN } from "../../shared/model";
import { redactPersonalData } from "../../shared/text";

/**
 * Known key prefixes. With `AUTH_VALUE` and `SECRET_PAIR` it matches credential shapes only, so
 * ordinary error text (statuses, counts, paths) stays as it is.
 */
const SECRET_VALUE =
  /\b(?:sk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{16,}|gh[opusr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|A(?:K|S)IA[0-9A-Z]{12,}|AIza[A-Za-z0-9_-]{30,}|ya29\.[A-Za-z0-9_-]{16,}|xox[bpras]-[A-Za-z0-9-]{10,})/g;
const AUTH_VALUE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
/**
 * Account identifiers: an ARN's principal (`…:user/ada`, `…:assumed-role/Admin/ada`), and a long ID
 * under a name for an org, workspace, account or member. Short IDs and other ARNs (buckets, models) stay.
 */
const ARN_PRINCIPAL =
  /\b(arn:[A-Za-z0-9-]+:(?:iam|sts):[^/\s,;"]{0,64}?(?:user|role|assumed-role|federated-user)\/)[^\s,;"]+/g;
/** The rest of a name after the word that marks it. Bounded: unbounded repeats take quadratic time on long runs. */
const NAME_REST = "[A-Za-z0-9_-]{0,64}";
/** Between a name and its value, in `name=value`, `name: value` and JSON, also JSON quoted inside a string. */
const PAIR = String.raw`(?:\\?["'])?\s*[:=]\s*`;
const IDENTITY_ID_PAIR = new RegExp(
  String.raw`((?:organization|org(?:ani[sz]ation)?[-_]?id|orguuid|workspace|account|user|member|team|principal|sub)${NAME_REST}${PAIR})("[^"]{12,}"|'[^']{12,}'|[^\s,;]{12,})`,
  "gi",
);
const SECRET_PAIR = new RegExp(
  String.raw`((?:secret|token|password|passwd|api[-_]?key|access[-_]?key|credential)${NAME_REST}${PAIR})("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;]+)`,
  "gi",
);
/**
 * The same names without a separator (`api-key <value>`, `Authorization <value>`). The value must be
 * long and without spaces, so prose beside these words stays.
 */
const SECRET_VALUE_AFTER_NAME =
  /((?:secret|token|password|passwd|api[-_ ]?key|access[-_ ]?key|credential|authorization)[A-Za-z0-9_-]{0,64}\s+)("[^"]*"|'[^']*'|[A-Za-z0-9._~+/=-]{12,})/gi;

/**
 * Terminal control characters (ESC, BEL, DEL and the C1 range): untrusted text in a log line must not
 * forge lines or terminal escapes. Tabs stay.
 */
// biome-ignore-start lint/suspicious/noControlCharactersInRegex: Strip terminal controls from log-bound text.
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// biome-ignore-end lint/suspicious/noControlCharactersInRegex: End terminal-control strip.

/** Masks proxy passwords in free text: `scheme://user:password@host`, and `user:password@host` as settings can hold it. */
export function maskProxyInText(text: string): string {
  // Without a scheme, the user part is short and starts a word: `a:b@2` inside a URL's path isn't credentials.
  return text
    .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@"']+):[^/\s@"']+@/gi, `$1:${HIDDEN}@`)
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
 * One line of an error or a message, with personal data and secrets removed: all that daemon logs and
 * timeline rows may carry. Pass the whole line when labels, paths or agent IDs in it are untrusted.
 */
export function describeError(error: unknown, home: string = ""): string {
  const text = error instanceof Error ? error.message : String(error);
  return maskProxyInText(
    redactSecrets(redactPersonalData(text.replace(/[\r\n]+/g, " ").replace(CONTROL_CHARS, " "), home)),
  );
}
