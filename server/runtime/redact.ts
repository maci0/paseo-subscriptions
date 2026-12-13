/**
 * Personal data redaction for server-side error text that reaches daemon logs or
 * timeline rows: account emails (and the identity keys embedding them) and the
 * operating-system username in home paths. Error text itself can carry both —
 * a CLI login failure names the account, a filesystem error names its home.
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

/** Both redactions, for one line of error text. Pass the daemon user's home when known. */
export function redactPersonalData(text: string, home: string = ""): string {
  return redactHomePaths(redactEmail(text), home);
}

/** One line of error text, personal data removed: what daemon logs and timeline rows may carry. */
export function describeError(error: unknown, home: string = ""): string {
  const text = error instanceof Error ? error.message : String(error);
  return redactPersonalData(text.replace(/[\r\n]+/g, " "), home);
}
