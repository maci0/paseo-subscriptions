import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, realpath, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { BrowserProfile, Family } from "../../shared/model";
import { KeyedMutex } from "./json-file";
import { browserProfilesDir, isOwnBrowserProfile, reachesCliHome, samePath, within } from "./paths";
import { describeError } from "./redact";

const SAFE_DIRECT_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/;
// biome-ignore-start lint/suspicious/noControlCharactersInRegex: Reject control bytes and NUL in profile IDs.
const UNSAFE_ID_CHARS = /[\u0000-\u001f\u007f\\/]/;
// biome-ignore-end lint/suspicious/noControlCharactersInRegex: End control-byte check.

const profileLocks = new KeyedMutex();

/**
 * Validates and maps an account ID to a collision-free single path segment under `browserProfilesDir()`.
 * Rejects empty, whitespace-padded, path-traversal, separator, leading-dot, and control-character inputs.
 */
export function sanitizeBrowserProfileId(accountId: string): string {
  if (
    !accountId ||
    accountId.length > 128 ||
    accountId.trim() !== accountId ||
    UNSAFE_ID_CHARS.test(accountId) ||
    accountId.startsWith(".") ||
    accountId.includes("..")
  ) {
    throw new Error("Invalid account ID for isolated browser profile.");
  }
  if (SAFE_DIRECT_ID.test(accountId)) return accountId;
  const stem = accountId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 96);
  const digest = createHash("sha256").update(accountId).digest("hex").slice(0, 12);
  const sanitized = stem ? `${stem}-${digest}` : `acct-${digest}`;
  if (!SAFE_DIRECT_ID.test(sanitized)) throw new Error("Invalid account ID for isolated browser profile.");
  return sanitized;
}

/** Deterministic isolated browser profile path: `<dataDir>/browser-profiles/<sanitized-account-id>`. */
export function browserProfilePath(accountId: string): string {
  const base = resolve(browserProfilesDir());
  const segment = sanitizeBrowserProfileId(accountId);
  const target = resolve(base, segment);
  if (dirname(target) !== base || target === base || !within(target, base)) {
    throw new Error("Browser profile path escaped the browser profiles directory.");
  }
  return target;
}

/** Creates `<dataDir>/browser-profiles/<sanitized-account-id>` with strict `0700` permissions. */
export function ensureBrowserProfileDir(accountId: string): Promise<string> {
  const target = browserProfilePath(accountId);
  return profileLocks.run(target, async () => {
    const base = resolve(browserProfilesDir());
    await mkdir(base, { recursive: true, mode: 0o700 });
    const baseStat = await lstat(base);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      throw new Error("Browser profiles root must be a local directory.");
    }
    if (process.platform !== "win32") await chmod(base, 0o700);

    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
      throw new Error("Browser profile path must be a local directory.");
    }
    await mkdir(target, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await chmod(target, 0o700);

    const [realBase, realTarget] = await Promise.all([realpath(base), realpath(target)]);
    if (realTarget === realBase || !within(realTarget, realBase) || (await reachesCliHome(target))) {
      throw new Error("Browser profile path resolved outside the browser profiles directory.");
    }
    return target;
  });
}

/** True only when `profileDir` is a real, non-symlinked directory directly under `browserProfilesDir()`. */
export async function browserProfileExists(profileDir: string): Promise<boolean> {
  if (!(await isOwnBrowserProfile(profileDir))) return false;
  const entry = await lstat(profileDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  });
  return typeof entry === "boolean" ? false : entry.isDirectory() && !entry.isSymbolicLink();
}

/**
 * Deletes an isolated browser profile directory directly under `browserProfilesDir()`.
 * Refuses symlinks, paths outside `browserProfilesDir()`, and CLI homes.
 */
export function removeBrowserProfileDir(profileDir: string): Promise<boolean> {
  const path = resolve(profileDir);
  return profileLocks.run(path, async () => {
    if (path !== profileDir || !(await isOwnBrowserProfile(profileDir))) return false;
    const entry = await lstat(profileDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!entry) return true;
    if (entry.isSymbolicLink() || !entry.isDirectory()) return false;
    const [realBase, realTarget] = await Promise.all([
      realpath(resolve(browserProfilesDir())).catch(() => null),
      realpath(profileDir).catch(() => null),
    ]);
    if (!realBase || !realTarget || realTarget === realBase || !within(realTarget, realBase)) return false;
    await rm(profileDir, { recursive: true, force: true });
    return true;
  });
}

/** Authenticated browser-profile context passed to gated server-side lookup hooks. */
export interface BrowserProfileContext {
  readonly accountId: string;
  readonly family: Family;
  readonly profileDir: string;
}

export interface BrowserProfileLookupOptions {
  /** Must mirror `experimental.isolatedBrowserProfiles`; lookups refuse when false. */
  enabled: boolean;
  /** Optional provider guard to prevent cross-provider lookups. */
  expectedFamily?: Family;
}

export type BrowserProfileLookupResult<T> = { ok: true; data: T } | { ok: false; error: string };

export type BrowserProfileLookupFn<T> = (context: BrowserProfileContext) => Promise<T>;

/**
 * Gated helper contract for future read-only or authenticated account-info lookups backed by an
 * account's isolated browser profile. Re-verifies feature gating, ownership, and directory integrity
 * before invoking `lookup`, and redacts cookies, tokens, emails, and paths from any thrown error.
 */
export async function runWithBrowserProfile<T>(
  account: { id: string; family: Family; browserProfile?: BrowserProfile },
  options: BrowserProfileLookupOptions,
  lookup: BrowserProfileLookupFn<T>,
): Promise<BrowserProfileLookupResult<T>> {
  if (!options.enabled) {
    return { ok: false, error: "Isolated in-app browser profiles are disabled." };
  }
  if (options.expectedFamily && account.family !== options.expectedFamily) {
    return { ok: false, error: "Account provider does not match the requested lookup." };
  }
  if (!account.browserProfile?.enabled) {
    return { ok: false, error: "No isolated browser profile is configured for this account." };
  }
  let expectedDir: string;
  try {
    expectedDir = browserProfilePath(account.id);
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
  if (!samePath(account.browserProfile.profileDir, expectedDir) || !(await browserProfileExists(expectedDir))) {
    return { ok: false, error: "The account's isolated browser profile is missing or invalid." };
  }
  try {
    const data = await lookup({
      accountId: account.id,
      family: account.family,
      profileDir: expectedDir,
    });
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}

/** Strips raw cookie headers, session tokens, emails, and home paths from text before logging or display. */
export function sanitizeBrowserProfileText(text: string): string {
  return describeError(text);
}
