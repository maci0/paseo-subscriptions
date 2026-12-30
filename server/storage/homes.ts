import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { ANTHROPIC_API, type ApiKeyKind, type ApiSummary, type Family, type TrafficSwitches } from "../../shared/model";
import { isRecord } from "../../shared/record";
import { keyHint, truncateTail } from "../../shared/text";
import {
  AZURE_FILE,
  BEDROCK_FILE,
  bedrockSettingsForHome,
  isAzureHome,
  isBedrockHome,
  OTHER_PROVIDER_ENV,
  syncAzureConfig,
} from "./account-files";
import type { ApiConfig } from "./api-config";
import {
  KeyedMutex,
  keepPreviousCopyLogged,
  listDirectoryNames,
  parseJson,
  readJson,
  readJsonOrKeptCopy,
  readRecoverableJson,
  readText,
  syncPath,
  timestampStamp,
  writeJsonAtomic,
  writeTextAtomic,
} from "./json-file";
import {
  codexSqliteHomeFromEnv,
  dataDir,
  inHomesDir,
  isOwnHome,
  isOwnMainHome,
  mainClaudeDir,
  mainClaudeGlobalConfig,
  mainClaudeStorageDir,
  mainCodexHome,
  mainConfigHome,
  mainGrokHome,
  mainMuseConfigDir,
  mainPiDir,
  mainsDir,
  reachesCliHome,
  samePath,
  shownPath,
  within,
} from "./paths";
import { providerEnv } from "./provider-config";
import {
  bypassesProxy,
  maskProxy,
  NO_PROXY_KEYS,
  noProxyFromEnv,
  PROXY_KEYS,
  proxyFromEnv,
  REQUIRED_NO_PROXY,
  withClaudeNoProxy,
  withoutClaudeDomains,
  withoutDomains,
  withRequiredNoProxy,
} from "./proxy-env";
import { describeError } from "./redact";
import { forgetSyncs, lastSync, markSynced, recentlySynced, SYNC_STATE_MAX } from "./sync-state";

/**
 * A managed account home is a real directory holding that account's own credentials and account
 * caches, with every other entry symlinked to the CLI's main home. Settings, skills, plugins, MCP
 * config and conversation history stay shared, so an agent can move between accounts
 * and Paseo still finds its transcript.
 */
interface OverlaySpec {
  main: string;
  /** Directories created in main up front so they are shared, not created per account. */
  shareDirs: readonly string[];
  /** A private entry that earlier versions linked. */
  sharedBefore?: string;
  isPrivate(name: string): boolean;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    // Permission and other transient failures are not "missing": callers act on false (seed a fresh
    // config over an account's own, retry a sync as if unwritten), so only ENOENT/ENOTDIR mean absent.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** One sync or edit of a home at a time, so a sync never writes back what an edit just replaced, and a move waits for both. */
const homeLocks = new KeyedMutex();

/** Runs `section` with the home's lock held: the one lock every writer to a home takes, so no caller can write around a sync. */
export function withHome<T>(home: string, section: () => Promise<T>): Promise<T> {
  return homeLocks.run(resolve(home), section);
}

/**
 * Asked with the home's lock held, before anything is written: an account removed meanwhile gets no
 * home back.
 */
async function stillWanted(wanted: (() => Promise<boolean>) | undefined): Promise<void> {
  if (wanted && !(await wanted())) throw new Error("That account no longer exists.");
}

/**
 * The links the sync made in a home, by name, with where each points (from and to, for one just
 * replaced). A link that isn't as recorded is the user's and stays. Where it points can't tell: main's
 * own entry may be a link to elsewhere (dotfiles).
 */
const OVERLAY_LINKS = ".zerosub-links.json";

async function writeOverlayLinks(home: string, links: Json): Promise<void> {
  await writeJsonAtomic(join(home, OVERLAY_LINKS), links, { createParent: false });
}

async function syncOverlay(home: string, spec: OverlaySpec): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(spec.main, { recursive: true, mode: 0o700 });
  for (const directory of spec.shareDirs) await mkdir(join(spec.main, directory), { recursive: true });
  // Not in a home that keeps all its other entries to itself (Vertex): its one link is never synced again.
  const recorded = !spec.isPrivate(OVERLAY_LINKS);
  const made = recorded ? await readJsonObject(join(home, OVERLAY_LINKS)) : null;
  const own = (await isOwnHome(home)) || (await isOwnMainHome(home));
  const main = resolve(spec.main);
  const mains = [main, await realpath(main).catch(() => main)];
  // Without a record yet: every link in a home of the plugin's (`isOwnHome`), in a user's only links into main.
  const ours = (name: string, raw: string) => {
    if (made) return [made[name]].flat().includes(raw);
    if (own) return true;
    const pointsAt = resolve(home, raw);
    return mains.some((main) => pointsAt !== main && within(pointsAt, main));
  };

  const linkedBefore = async (name: string) =>
    name === spec.sharedBefore && ours(name, await readlink(join(home, name)));

  const existing = new Map<string, boolean>();
  for (const entry of await readdir(home, { withFileTypes: true })) {
    // Earlier versions linked main's kept copies in, where they read as this account's own.
    if (entry.isSymbolicLink() && (KEPT_COPY.test(entry.name) || (await linkedBefore(entry.name))))
      await unlink(join(home, entry.name));
    else if (entry.name !== OVERLAY_LINKS && !spec.isPrivate(entry.name))
      existing.set(entry.name, entry.isSymbolicLink());
  }
  const names = new Set(await readdir(main));
  const links: Json = {};
  const changes: { link: string; target: string; replaces: boolean; type: "junction" | undefined }[] = [];
  for (const name of names) {
    if (name === ".DS_Store" || name === OVERLAY_LINKS || spec.isPrivate(name)) continue;
    const isLink = existing.get(name);
    if (isLink === false) continue; // A local file or directory belongs to the CLI.
    const link = join(home, name);
    // Point at the real file: Claude Code's atomic writer follows exactly one symlink, so linking to
    // a dotfiles symlink in main would make it replace the user's symlink with a plain file.
    const target = await realpath(join(main, name)).catch(() => null);
    if (!target) continue;
    let replaced: string | null = null;
    if (isLink) {
      const raw = await readlink(link).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "EINVAL") throw error;
        return null;
      });
      if (raw === null) continue;
      existing.delete(name);
      // Without a record yet, one that points where the sync would is taken as its own.
      if (!ours(name, raw) && (made || raw !== target)) continue;
      if (raw === target) {
        links[name] = target;
        continue;
      }
      replaced = raw;
    }
    const targetStat = await stat(target).catch(() => null);
    if (!targetStat) {
      if (replaced !== null) links[name] = replaced;
      continue;
    }
    links[name] = replaced === null ? target : [replaced, target];
    changes.push({
      link,
      target,
      replaces: replaced !== null,
      type: process.platform === "win32" && targetStat.isDirectory() ? "junction" : undefined,
    });
  }

  // Drop links whose target is gone, and recorded ones whose name is gone from main.
  for (const [name, isLink] of existing) {
    if (!isLink) continue;
    const link = join(home, name);
    const raw = await readlink(link).catch(() => null);
    if (raw === null || !ours(name, raw)) continue;
    if ((made && !names.has(name)) || !(await exists(link).catch(() => true)))
      await unlink(link).catch(() => undefined);
    else if (made || names.has(name)) links[name] = raw;
  }

  // Before the links change: one made without its record would read as the user's for good.
  if (recorded && canonicalJson(links) !== canonicalJson(made)) await writeOverlayLinks(home, links);
  for (const { link, target, replaces, type } of changes) {
    if (replaces) await unlink(link);
    try {
      await symlink(target, link, type);
    } catch (error) {
      console.warn(
        describeError(`[Paseo Subscriptions] could not share ${basename(link)} with ${shownPath(home)}`),
        describeError(error),
      );
    }
  }
}

/**
 * Whether `home` is a folder Paseo Subscriptions made for an account (of `family`, when given): a direct child
 * of `homesDir()`, named `<family>-<id>`, written out in full. A path with `..` in it, or one
 * elsewhere, is not, even if it starts with `homesDir()`.
 */
export function isAccountHome(home: string, family?: Family): boolean {
  if (resolve(home) !== home || !inHomesDir(home)) return false;
  const name = basename(home);
  // Homes of Cursor accounts, which became Grok accounts (see `mergeCursorAccounts`), are cleaned up as Grok's.
  return !family || name.startsWith(`${family}-`) || (family === "grok" && name.startsWith("cursor-"));
}

/**
 * Moves a managed home under its lock to `data/trash/` (kept a week, so its files can still be
 * got back; see docs/backup-restore.md), so a sync can't re-add entries meanwhile.
 * Symlinks move with the home; their targets are never followed. Only a folder made for an account
 * (`isAccountHome`) is removed; a link put in its place stays.
 *
 * Resolves `false` only when moving it to the trash failed: nothing is deleted then, and the caller
 * keeps the home on its cleanup list for a later pass. `true` means it's gone (or in the trash, with
 * leftovers the log names), or isn't one to remove.
 */
export function removeHome(home: string): Promise<boolean> {
  return withHome(home, async () => {
    if (!isAccountHome(home) || !(await isOwnHome(home)) || (await reachesCliHome(home))) return true;
    // Checked again right here: a link put in its place is never followed into the folder it points at.
    const entry = await lstat(home).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!entry?.isDirectory()) return true;
    if (!(await trashHome(home))) return false;
    lastSync.delete(home);
    lastMcpSync.delete(home);
    lastMcpKeys.delete(home);
    unreadableConfigs.delete(home);
    return true;
  });
}

/**
 * Moves a home's folder from `from` to a not-yet-existing `to`, then runs `commit` (saving the new
 * location) while holding both locks, so a waiting sync of `from` finds its account gone and never
 * recreates the folder. If `commit` fails the folder goes back. Across disks the folder is copied
 * (links as-is) and `from` deleted only after `commit` succeeds.
 */
export function moveHome(from: string, to: string, commit: () => Promise<void>): Promise<void> {
  const first = resolve(from);
  const second = resolve(to);
  if (first === second) return Promise.reject(new Error(`${to} is already there`));
  // Opposite moves must acquire their locks in the same order.
  const [a, b] = first < second ? [first, second] : [second, first];
  return withHome(a, () =>
    withHome(b, async () => {
      const entry = await lstat(from).catch(() => null);
      if (!entry?.isDirectory()) throw new Error(`${from} isn't a folder`);
      if (await lstat(to).catch(() => null)) throw new Error(`${to} is already there`);
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      const copied = await moveFolder(from, to);
      try {
        // On disk before `from` goes: a power cut must not lose the only sign-in.
        if (copied) await syncFolder(to);
        await commit();
      } catch (error) {
        if (copied) await rm(to, { recursive: true, force: true });
        else await rename(to, from);
        throw error;
      }
      if (copied) await rm(from, { recursive: true, force: true });
      for (const synced of [lastMcpSync, lastMcpKeys] as Map<string, unknown>[]) {
        if (synced.has(from)) synced.set(to, synced.get(from));
        synced.delete(from);
      }
      lastSync.delete(from);
    }),
  );
}

/** Renames `from` to `to`, or copies it there when that's another disk; says whether it copied. */
async function moveFolder(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  // Claim the destination before copying, so failure cleanup only removes our own directory.
  await mkdir(to, { mode: 0o700 });
  try {
    // Copy entries into the claimed dir so `errorOnExist` does not reject `to` itself.
    for (const name of await readdir(from)) {
      const source = join(from, name);
      const entry = await lstat(source);
      if (entry.isSocket() || entry.isFIFO()) continue;
      await cp(source, join(to, name), {
        recursive: true,
        verbatimSymlinks: true,
        preserveTimestamps: true,
        errorOnExist: true,
        force: false,
        // `cp` refuses sockets and FIFOs, and neither is of use in a copy.
        filter: async (path) => {
          const item = await lstat(path);
          return !item.isSocket() && !item.isFIFO();
        },
      });
    }
  } catch (error) {
    await rm(to, { recursive: true, force: true });
    throw error;
  }
  return true;
}

/** Flushes `folder`, everything in it and its own entry to disk. */
async function syncFolder(folder: string): Promise<void> {
  const flush = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await flush(path);
      else if (entry.isFile()) await syncPath(path);
    }
    await syncPath(directory);
  };
  await flush(folder);
  await syncPath(dirname(folder));
}

/** How long a removed account's home is kept in the trash, so its files can still be got back. */
const HOME_TRASH_MS = 7 * 24 * 60 * 60_000;
const HOME_TRASH = /^.+--\d{4}-\d{2}-\d{2}T[\d-]+Z$/;

/**
 * Moves a removed home to `data/trash/<name>--<time>` instead of deleting it (copied when `homes/`
 * is on another disk), then drops entries past the retention week. Says whether the home is in
 * the trash (or already gone): when it isn't, the caller must not delete the home either, so
 * `false` leaves it for a later cleanup pass. A failed purge of old entries doesn't undo a
 * move that already landed.
 */
async function trashHome(home: string): Promise<boolean> {
  const trash = join(dataDir(), "trash");
  try {
    await mkdir(trash, { recursive: true, mode: 0o700 });
    if (!(await lstat(trash)).isDirectory()) throw new Error(`${trash} isn't a local directory`);
    const trashed = join(trash, `${basename(home)}--${timestampStamp(new Date())}`);
    if (await moveFolder(home, trashed)) {
      try {
        await syncFolder(trashed);
      } catch (error) {
        await rm(trashed, { recursive: true, force: true });
        throw error;
      }
      // Another pass would copy what's left again, so this one is final either way.
      await rm(home, { recursive: true, force: true }).catch((error: unknown) =>
        console.error(
          describeError(
            `[Paseo Subscriptions] copied ${shownPath(home)} to the trash, but could not delete all of it. Delete what is left by hand`,
          ),
          describeError(error),
        ),
      );
    }
  } catch (error) {
    console.warn(
      describeError(`[Paseo Subscriptions] could not move ${shownPath(home)} to the trash, so it wasn't deleted`),
      describeError(error),
    );
    return false;
  }
  await purgeHomeTrash().catch((error: unknown) =>
    console.warn(`[Paseo Subscriptions] could not purge old trashed homes`, describeError(error)),
  );
  return true;
}

/**
 * Deletes trashed homes older than the retention week, taken from the stamp in each entry's
 * name. An entry that can't be removed stays for the next purge without stopping the rest.
 */
export async function purgeHomeTrash(): Promise<void> {
  const trash = join(dataDir(), "trash");
  const entry = await lstat(trash).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!entry?.isDirectory()) return;
  for (const name of await listDirectoryNames(trash)) {
    if (!HOME_TRASH.test(name)) continue;
    const stamp = name.slice(name.lastIndexOf("--") + 2);
    const parsed = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(stamp);
    const when = parsed
      ? Date.parse(`${parsed[1]}-${parsed[2]}-${parsed[3]}T${parsed[4]}:${parsed[5]}:${parsed[6]}.${parsed[7]}Z`)
      : Number.NaN;
    if (Number.isFinite(when) && Date.now() - when > HOME_TRASH_MS)
      await rm(join(trash, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Atomic-write leftovers and scratch files: never worth sharing. */
function isTemporary(name: string): boolean {
  return name.startsWith("..") || name.startsWith(".tmp") || /\.tmp(?:$|[-.])/.test(name) || KEPT_COPY.test(name);
}

/** A copy `keepPreviousCopy` left beside a file, which can hold that login's credentials. */
const KEPT_COPY = /\.before-\d{4}-\d{2}-\d{2}T/;

// --------------------------------------------------------------------------- Claude

/** The account's own settings, layered over main's `settings.json`. Claude Code never writes it. */
const ACCOUNT_SETTINGS = "settings.account.json";

/**
 * The `settings.json` last generated for an account, kept beside it: what differs from it in
 * `settings.json` was saved there since (by Claude Code's `/model`, say; see `foldSavedSettings`).
 */
const GENERATED_SETTINGS = ".settings.generated.json";

/**
 * Per-account entries, from Claude Code's own split between configuration and state: credentials,
 * the global config (it holds `oauthAccount`), account caches, org policy, telemetry and locks.
 * `settings.json` is generated per account from main's plus the account's own overrides.
 */
const CLAUDE_PRIVATE = new Set([
  ".credentials.json",
  // An AWS Bedrock account's region, credential source and (for an access key) key: never linked in from `~/.claude`.
  BEDROCK_FILE,
  "settings.json",
  ACCOUNT_SETTINGS,
  GENERATED_SETTINGS,
  ".config.json",
  ".oauth_refresh.lock",
  ".storage-write",
  ".session_ingress_token",
  ".update.lock",
  ".cc-writes",
  "backups",
  "statsig",
  "telemetry",
  "cache",
  "usage-data",
  "stats-cache.json",
  "logs",
  "debug",
  "traces",
  "startup-perf",
  "hfi-auth.json",
  "mcp-needs-auth-cache.json",
  "mcp-discovery-cache",
  "gh-pr-status-cache.json",
  "jobs",
  // Each account's own unless it's shared with main's (see `shareClaudeSessions`): the sync never links it.
  "sessions",
  "teams",
  "ide",
  "local",
  "ccr",
  "bridge-spawn",
  "active-time.json",
  "server-sessions.json",
  "server.lock",
  "computer-use.lock",
  "api-dumps",
  "dump-prompts",
  "feedback",
  "feedback-bundles",
  "antproto.json",
  "uploads",
  "shares",
  "state",
  "chrome",
  "downloads",
  "storage-v2",
  "systemd",
  "seed-admin",
  "scratch",
  "remote",
  "local-settings",
  "project-settings",
  "file-transfers",
  "mcp-skill-archives",
  "loop.md",
]);

function claudePrivate(name: string): boolean {
  return (
    CLAUDE_PRIVATE.has(name) ||
    isTemporary(name) ||
    name.startsWith(".claude.json") ||
    name.startsWith("remote-settings") ||
    name.startsWith("policy-limits") ||
    name.startsWith("daemon") ||
    name.endsWith(".lock")
  );
}

/** Account identity and account-scoped caches in `.claude.json`; never copied between accounts. */
function isAccountKey(key: string): boolean {
  return (
    key === "oauthAccount" ||
    key === "primaryApiKey" ||
    key === "customApiKeyResponses" ||
    key === "userID" ||
    key === "anonymousId" ||
    /cache/i.test(key) ||
    /subscription/i.test(key)
  );
}

/** Per-project MCP and trust settings kept in step with the main login. */
const SHARED_PROJECT_KEYS = [
  "mcpServers",
  "enabledMcpjsonServers",
  "disabledMcpjsonServers",
  "enableAllProjectMcpServers",
  "mcpContextUris",
  "allowedTools",
  // biome-ignore lint/security/noSecrets: Claude settings key name, not a credential.
  "hasTrustDialogAccepted",
] as const;

type Json = Record<string, unknown>;

/**
 * Brings main's value into an account's copy without discarding what the account added itself:
 * objects merge (main wins; entries main removed since the last sync are dropped), lists union,
 * and a `true` from main is adopted.
 */
export function mergeShared(current: unknown, main: unknown, removedKeys: ReadonlySet<string> = new Set()): unknown {
  if (isRecord(main)) {
    const merged: Json = isRecord(current) ? { ...current } : {};
    for (const key of removedKeys) if (!(key in main)) delete merged[key];
    return Object.assign(merged, main);
  }
  if (Array.isArray(main)) {
    const union = Array.isArray(current) ? [...current] : [];
    const seen = new Set(union.map((entry) => canonicalJson(entry)));
    for (const entry of main) {
      const key = canonicalJson(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      union.push(entry);
    }
    return union;
  }
  if (typeof main === "boolean") return main || current === true;
  return main === undefined ? current : main;
}

async function readJsonObject(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value = await readJsonOrKeptCopy(path);
    return isRecord(value) ? value : null;
  } catch (error) {
    // Only a missing or damaged file reads as no object (the `.claude.json` sync leaves a half-written
    // one alone). Any other failure is thrown: callers seed or overwrite the file on null.
    if ((error as NodeJS.ErrnoException).code === undefined) return null;
    throw error;
  }
}

/**
 * One of Pi's own files as Pi reads it, so nothing Pi acts on is hidden from Paseo Subscriptions: a byte order
 * mark is dropped, and in `models.json` (`comments`) so are `//` comments and trailing commas
 * (`stripJsonComments` in Pi, the same from 1.4.0 to 1.5.2). Undefined without the file; throws when Pi couldn't parse it either.
 */
export async function readPiOwnJson(path: string, comments = false): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (comments) {
    text = text
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => (match[0] === '"' ? match : ""))
      .replace(
        /"(?:\\.|[^"\\])*"|,(\s*[}\]])/g,
        (match, tail: string | undefined) => tail ?? (match[0] === '"' ? match : ""),
      );
  }
  return parseJson(text, path);
}

/** `readPiOwnJson` for a file that should hold an object: null without one, or when it doesn't parse. */
async function readPiOwnObject(path: string, comments = false): Promise<Record<string, unknown> | null> {
  const value = await readPiOwnJson(path, comments).catch(() => undefined);
  return isRecord(value) ? value : null;
}

/** For what the next sync makes again, also over a damaged one: not flushed to disk. */
const HOME_WRITE_OPTIONS = { durable: false, createParent: false };

export function writeJsonUnsynced(path: string, value: unknown): Promise<void> {
  return writeJsonAtomic(path, value, HOME_WRITE_OPTIONS);
}

/**
 * Writes a home file that holds the account's own secret or identity: flushed to disk, and its previous
 * content kept beside it, to go back to by hand (a damaged `.claude.json` is read from it too).
 */
async function replaceSecretJson(path: string, value: unknown): Promise<void> {
  await keepPreviousCopyLogged(path);
  await writeThroughLink(path, value);
}

/** Writes the file at `path`, flushed to disk: through a dotfiles symlink, not replacing it. */
async function writeThroughLink(path: string, value: unknown): Promise<void> {
  await writeJsonAtomic(await realpath(path).catch(() => path), value, { createParent: false });
}

/**
 * Claude Code guards `.claude.json` writes with a `<file>.lock` directory; take it too. False while
 * someone else holds it, else what `action` returns.
 */
async function withClaudeConfigLock(file: string, action: () => Promise<boolean>, staleMs = 10_000): Promise<boolean> {
  const lock = `${file}.lock`;
  const taken = async (): Promise<boolean> => {
    try {
      await mkdir(lock);
      return true;
    } catch {
      return false;
    }
  };
  if (!(await taken())) {
    const held = await stat(lock).catch((error: unknown) => {
      // A lock that vanishes, or one we cannot stat, is not a reason to break in: only a lock read
      // as stale (below) may be removed. A lock that cannot be stat'ed reads as just taken.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      return { mtimeMs: Date.now(), dev: -1, ino: -1 };
    });
    if (held && Date.now() - held.mtimeMs < staleMs) return false;
    if (!held) {
      // Gone between the failed mkdir and the stat: retry once before giving up for this pass.
      if (!(await taken())) return false;
    } else {
      // Remove only the stale lock we read: re-stat first, so a lock another holder took in the
      // meantime is never deleted out from under them.
      const again = await stat(lock).catch(() => null);
      if (!again || again.mtimeMs !== held.mtimeMs || again.dev !== held.dev || again.ino !== held.ino) return false;
      await rmdir(lock).catch((error: unknown) => {
        // A stale lock that cannot be removed blocks every later sync for this pass; say so
        // (the call below still refuses to run unlocked, so nothing writes without the lock).
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          console.warn(
            describeError(`[Paseo Subscriptions] could not remove the stale settings lock for ${shownPath(file)}`),
            describeError(error),
          );
      });
      // Another waiter may have taken it in between; a failed mkdir must not run the action unlocked.
      if (!(await taken())) return false;
    }
  }
  try {
    return await action();
  } finally {
    await rmdir(lock).catch((error: unknown) => {
      // A release that fails must be visible: a stuck lock silently blocks every later sync.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn(
          describeError(`[Paseo Subscriptions] could not release the settings lock for ${shownPath(file)}`),
          describeError(error),
        );
    });
  }
}

const lastMcpSync = new Map<string, number>();
/** MCP server names each home last received from main, for the user and per project, so removals in main propagate. */
const lastMcpKeys = new Map<string, McpNames>();
/** Homes with unreadable `.claude.json` at last sync, tracked to log once. */
const unreadableConfigs = new Set<string>();

/**
 * Bounds the per-home sync records above like `lastSync` (`SYNC_STATE_MAX`): a home that goes away
 * without `removeHome` clearing it would otherwise keep an entry for the daemon's lifetime.
 * A dropped record re-syncs (or re-logs) sooner; servers removed from main since then stay in the home.
 */
function boundMcpRecords(): void {
  for (const records of [lastMcpSync, lastMcpKeys] as Map<string, unknown>[]) {
    while (records.size > SYNC_STATE_MAX) {
      const oldest = records.keys().next().value;
      if (oldest === undefined) break;
      records.delete(oldest);
    }
  }
  while (unreadableConfigs.size > SYNC_STATE_MAX) {
    const oldest = unreadableConfigs.values().next().value;
    if (oldest === undefined) break;
    unreadableConfigs.delete(oldest);
  }
}

interface McpNames {
  user: ReadonlySet<string>;
  /** By project path; only projects with servers. */
  projects: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The `mcpServers` of a `.claude.json`, or of one of its projects. */
function mcpServersOf(config: unknown): Json {
  return isRecord(config) && isRecord(config.mcpServers) ? config.mcpServers : {};
}

function mcpNames(main: Json | null): McpNames {
  const projects = new Map<string, ReadonlySet<string>>();
  for (const [path, settings] of Object.entries(isRecord(main?.projects) ? main.projects : {})) {
    const names = Object.keys(mcpServersOf(settings));
    if (names.length > 0) projects.set(path, new Set(names));
  }
  return { user: new Set(Object.keys(mcpServersOf(main))), projects };
}

async function syncClaudeGlobalConfig(home: string, source = mainClaudeGlobalConfig()): Promise<void> {
  const target = join(home, ".claude.json");
  const [sourceStat, targetExists] = await Promise.all([stat(source).catch(() => null), exists(target)]);
  if (targetExists && (!sourceStat || lastMcpSync.get(home) === sourceStat.mtimeMs)) return;
  const main = sourceStat ? await readJsonObject(source) : null;

  if (!targetExists) {
    // Seed a new account with the user's preferences, MCP servers and project trust, not identity.
    const seed: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(main ?? {})) if (!isAccountKey(key)) seed[key] = value;
    seed.hasCompletedOnboarding = true;
    // Flushed: a sync never replaces one that doesn't read, and Claude Code puts the sign-in into it.
    await writeJsonAtomic(target, seed, { createParent: false });
    lastMcpSync.delete(home);
    lastMcpSync.set(home, sourceStat?.mtimeMs ?? 0);
    lastMcpKeys.delete(home);
    lastMcpKeys.set(home, mcpNames(main));
    boundMcpRecords();
    return;
  }
  if (!main || !sourceStat) return;

  const synced = await withClaudeConfigLock(target, async () => {
    const current = await readJsonObject(target);
    if (!current) {
      // The account's identity lives in this file, so one that doesn't read (half written, damaged,
      // unreadable) is never replaced by just what's shared. The next sync tries again.
      if (!unreadableConfigs.has(home))
        console.warn(
          describeError(`[Paseo Subscriptions] left ${shownPath(target)} alone: it doesn't read as a JSON object`),
        );
      unreadableConfigs.delete(home);
      unreadableConfigs.add(home);
      boundMcpRecords();
      return false;
    }
    unreadableConfigs.delete(home);
    const next: Json = { ...current };
    const received = lastMcpKeys.get(home);
    next.mcpServers = mergeShared(current.mcpServers, mcpServersOf(main), received?.user);
    const projects: Json = isRecord(current.projects) ? { ...current.projects } : {};
    const mainProjects: Json = isRecord(main.projects) ? main.projects : {};
    for (const [path, settings] of Object.entries(mainProjects)) {
      if (!isRecord(settings)) continue;
      const merged: Json = isRecord(projects[path]) ? { ...(projects[path] as Json) } : {};
      for (const key of SHARED_PROJECT_KEYS) if (key in settings) merged[key] = mergeShared(merged[key], settings[key]);
      projects[path] = merged;
    }
    // On their own: main may have dropped a project's `mcpServers`, or the project, altogether.
    for (const [path, names] of received?.projects ?? []) {
      const own = projects[path];
      if (isRecord(own) && isRecord(own.mcpServers))
        projects[path] = { ...own, mcpServers: mergeShared(own.mcpServers, mcpServersOf(mainProjects[path]), names) };
    }
    next.projects = projects;
    // Main's file changes with every session. Rewriting an unchanged one would fill the kept copies
    // with the same content.
    if (canonicalJson(next) !== canonicalJson(current)) await replaceSecretJson(target, next);
    return true;
  });
  if (synced) {
    lastMcpSync.delete(home);
    lastMcpSync.set(home, sourceStat.mtimeMs);
    lastMcpKeys.delete(home);
    lastMcpKeys.set(home, mcpNames(main));
    boundMcpRecords();
  }
}

/** The `shareMcpSignIns` preference; off until the service reads the preferences. */
let shareMcpSignIns = false;

/** Turned on, the next sync of every home runs in full, so sign-ins are shared at once. */
export function setShareMcpSignIns(on: boolean): void {
  if (on && !shareMcpSignIns) forgetSyncs();
  shareMcpSignIns = on;
}

const CLAUDE_CREDENTIALS = ".credentials.json";
/**
 * Claude Code writes its credential store holding `<dir>/.storage-write.lock` (proper-lockfile,
 * stale after 15 s), reading the file again under it, so a write made under the same lock is kept.
 */
const CLAUDE_STORAGE_LOCK = ".storage-write";
const CLAUDE_STORAGE_STALE_MS = 15_000;

function holdsMcpToken(entry: unknown): boolean {
  return (
    isRecord(entry) &&
    ((typeof entry.accessToken === "string" && entry.accessToken !== "") ||
      (typeof entry.refreshToken === "string" && entry.refreshToken !== ""))
  );
}

/**
 * Whether `candidate`, one MCP server's OAuth entry, should replace `current`: it holds a token and
 * `current` doesn't, or both have an expiry and the candidate's is later (it was issued later: a
 * refresh, or a sign-in made since). Claude Code saves no `expiresAt` when the server's token
 * response has no `expires_in`, so without one on either side nothing says which is newer, and
 * `current` stays. An entry without a token never replaces anything.
 */
export function fresherMcpOAuth(candidate: unknown, current: unknown): boolean {
  if (!holdsMcpToken(candidate)) return false;
  if (!holdsMcpToken(current)) return true;
  const expiry = (entry: unknown) =>
    isRecord(entry) && typeof entry.expiresAt === "number" && Number.isFinite(entry.expiresAt) ? entry.expiresAt : null;
  const later = expiry(candidate);
  const earlier = expiry(current);
  return later !== null && earlier !== null && later > earlier;
}

/**
 * Writes the entries of `from` fresher than the ones in `dir`'s credential store into it, under
 * Claude Code's lock; returns them. Nothing when the store isn't there (the account isn't signed
 * in: a file made here would read as a sign-in), doesn't read, or Claude Code is writing it now.
 * Its previous content isn't kept: a copy would hold refresh tokens that signing out doesn't remove.
 */
async function carryMcpOAuth(dir: string, from: Json): Promise<Json[]> {
  const file = join(dir, CLAUDE_CREDENTIALS);
  const carried: Json[] = [];
  await withClaudeConfigLock(
    join(dir, CLAUDE_STORAGE_LOCK),
    async () => {
      const current = await readRecoverableJson(file);
      if (!isRecord(current)) return false;
      const entries: Json = isRecord(current.mcpOAuth) ? current.mcpOAuth : {};
      const next: Json = { ...entries };
      for (const [key, entry] of Object.entries(from)) {
        if (isRecord(entry) && fresherMcpOAuth(entry, entries[key])) {
          next[key] = entry;
          carried.push(entry);
        }
      }
      if (carried.length === 0) return true;
      await writeThroughLink(file, { ...current, mcpOAuth: next });
      return true;
    },
    CLAUDE_STORAGE_STALE_MS,
  );
  return carried;
}

/**
 * Drops `servers` from a home's needs-auth cache: Claude Code skips a server listed there for up to
 * 4 hours without looking for a token, so one carried in would go unused until then.
 */
async function forgetNeedsAuth(home: string, servers: ReadonlySet<string>): Promise<void> {
  const file = join(home, "mcp-needs-auth-cache.json");
  const cache = await readJsonObject(file);
  if (!cache || ![...servers].some((server) => server in cache)) return;
  for (const server of servers) delete cache[server];
  await writeJsonUnsynced(file, cache);
}

/**
 * Shares MCP servers' OAuth sign-ins between main and an account: each entry of `mcpOAuth` in
 * `.credentials.json` goes wherever it's fresher (see `fresherMcpOAuth`), both ways, so a sign-in
 * or a token refresh on any account reaches every other through main. The account's own Claude
 * sign-in (`claudeAiOauth`) is never touched. Only with `shareMcpSignIns` on, and off macOS: there
 * the store is the Keychain.
 */
async function syncClaudeMcpOAuth(home: string, mainDir = mainClaudeStorageDir()): Promise<void> {
  if (!shareMcpSignIns || process.platform === "darwin") return;
  if (resolve(mainDir) === resolve(home)) return;
  const [main, own] = await Promise.all([
    readRecoverableJson(join(mainDir, CLAUDE_CREDENTIALS)),
    readRecoverableJson(join(home, CLAUDE_CREDENTIALS)),
  ]);
  if (!isRecord(main) || !isRecord(own)) return;
  const toHome = await carryMcpOAuth(home, isRecord(main.mcpOAuth) ? main.mcpOAuth : {});
  await carryMcpOAuth(mainDir, isRecord(own.mcpOAuth) ? own.mcpOAuth : {});
  const servers = new Set(
    toHome.map((entry) => entry.serverName).filter((name): name is string => typeof name === "string"),
  );
  if (servers.size > 0) await forgetNeedsAuth(home, servers);
}

/** Settings whose lists Claude Code joins across settings files, not letting one replace another. */
const JOINED_LISTS = new Set(["permissions", "hooks"]);

/**
 * Account overrides win; object values (`env`, `permissions`, …) merge one level deep. Lists in
 * `permissions` (`allow`, `deny`, …) and each `hooks` event's list are joined, main's entries first
 * and each entry once, the way Claude Code merges them across its own settings files.
 */
export function mergeSettings(main: Json, account: Json): Json {
  const merged: Json = { ...main };
  for (const [key, value] of Object.entries(account)) {
    const base = main[key];
    if (!isRecord(value) || !isRecord(base)) {
      merged[key] = value;
      continue;
    }
    const next: Json = { ...base, ...value };
    if (JOINED_LISTS.has(key)) {
      for (const [name, entries] of Object.entries(value)) {
        const inherited = base[name];
        if (Array.isArray(entries) && Array.isArray(inherited)) next[name] = joinLists(inherited, entries);
      }
    }
    merged[key] = next;
  }
  return merged;
}

function joinLists(first: readonly unknown[], second: readonly unknown[]): unknown[] {
  const entries = new Map<string, unknown>();
  for (const list of [first, second]) {
    for (const entry of list) {
      const key = canonicalJson(entry);
      if (!entries.has(key)) entries.set(key, entry);
    }
  }
  return [...entries.values()];
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key.normalize("NFC"))}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  // NFC so an NFD spelling of the same entry (a filename, a tool name) dedupes and compares
  // equal to its NFC twin, as `fold`/`nfc` do at the other text boundaries.
  return JSON.stringify(typeof value === "string" ? value.normalize("NFC") : value) ?? "null";
}

/**
 * A settings file, or null without it. One that doesn't parse throws, naming the file: an account's kept
 * copy is from before the last change, so it could lack the account's proxy or hold an old key.
 */
async function readSettings(path: string): Promise<Json | null> {
  const value = await readJson(path);
  if (value === undefined) return null;
  if (!isRecord(value)) throw new Error(`${path} is not a JSON object`);
  return value;
}

/** The CLI login's `settings.json`, which every account's is made from. */
async function readMainSettings(): Promise<Json> {
  return (await readSettings(join(mainClaudeDir(), "settings.json"))) ?? {};
}

/**
 * Writes the account's `settings.json` as main's settings with the account's overrides on top, so
 * each account can carry its own `env` (a proxy, say) while everything else stays shared.
 *
 * `settings.account.json` marks the file as the plugin's, so every home gets one (empty) at first sync, even
 * without main settings, before Claude Code can write its own `settings.json` (for `/model`, say). A
 * plain `settings.json` without the marker is hand-made and left alone, except in a home of the plugin's
 * (`isOwnHome`): there Claude Code wrote it before the marker existed, so it becomes the overrides and
 * main's settings apply under it again. A user link (`userSettingsLink`) is left alone too. A file
 * that doesn't parse stops the sync and leaves `settings.json` as it was: dropping the overrides would
 * silently send the account out without them. Claude Code's edits since the last sync are kept
 * (`foldSavedSettings`).
 */
function proxySettings(proxy: string | null): Json {
  return proxy ? { env: Object.fromEntries(PROXY_KEYS.map((key) => [key, proxy])) } : {};
}

async function syncClaudeSettings(
  home: string,
  from: { main: string; account: string | null; proxy?: string | null } = { main: mainClaudeDir(), account: home },
): Promise<void> {
  const target = join(home, "settings.json");
  const overrides = join(home, ACCOUNT_SETTINGS);
  const current = await lstat(target).catch(() => null);
  if (current?.isSymbolicLink() && (await userSettingsLink(home))) return;
  let account = await readSettings(overrides);
  if (!account && current && !current.isSymbolicLink()) {
    if (!current.isFile() || !((await isOwnHome(home)) || (await isOwnMainHome(home)))) return;
    account = (await readSettings(target)) ?? {};
    await replaceSecretJson(overrides, account);
    console.log(
      describeError(
        `[Paseo Subscriptions] kept ${shownPath(target)}, which had no ${ACCOUNT_SETTINGS}, as that account's own settings; main's settings apply under it again`,
      ),
    );
  }
  if (!account) {
    account = {};
    // Flushed, as `settings.json` below: a sync refuses one that a crash left empty.
    await writeJsonAtomic(overrides, account, { createParent: false });
  }
  // Read before folding: it tells main's entries in a saved list from the account's own.
  const main = samePath(from.main, mainClaudeDir())
    ? await readMainSettings()
    : ((await readSettings(join(from.main, "settings.json"))) ?? {});
  const base =
    from.account && from.account !== home
      ? ((await readSettings(join(from.account, ACCOUNT_SETTINGS))) ?? {})
      : proxySettings(from.proxy ?? null);
  const inherited = { ...process.env, ...providerEnv("claude") };
  // An AWS Bedrock account's settings are made to agree with its sessions' environment (see account-files.ts).
  const generate = async (own: Json): Promise<string | null> => {
    const plain = accountSettings(main, mergeSettings(base, own), inherited);
    const settings =
      from.account && isBedrockHome(from.account) ? await bedrockSettingsForHome(from.account, plain) : plain;
    return settings && `${JSON.stringify(settings, null, 2)}\n`;
  };
  const saved = current?.isFile() ? await readFile(target, "utf8").catch(() => null) : null;
  let next = await generate(account);
  // A file that already holds what these overrides make has no edits in it, even when a sync that
  // stopped before the last write below left an older generated copy.
  if (current?.isFile() && saved !== next) {
    const folded = await foldSavedSettings(home, account, mergeSettings(main, base));
    if (folded) {
      account = folded;
      await replaceSecretJson(overrides, account);
      next = await generate(account);
    }
  }
  // A Bedrock account whose bedrock.json can't be read keeps its last settings.
  if (next === null) return;
  if (saved !== next) {
    // Claude Code can save the file while the steps above run: that edit is folded in first.
    if (saved !== null && (await readFile(target, "utf8").catch(() => null)) !== saved) {
      if (saved.trim()) await writeTextAtomic(join(home, GENERATED_SETTINGS), saved, { createParent: false });
      return syncClaudeSettings(home, from);
    }
    await writeTextAtomic(target, next, { createParent: false });
  }
  // After `settings.json`: the other way around, the old settings would read as edits to the new ones.
  const generated = join(home, GENERATED_SETTINGS);
  if ((await readFile(generated, "utf8").catch(() => null)) !== next)
    await writeTextAtomic(generated, next, { createParent: false });
}

/**
 * Fold edits since the last generated `settings.json` into `account` to preserve changes like
 * `/model` and plugin enablement. Add changed settings (only changed keys within objects such
 * as `enabledPlugins`) and drop removed overrides. Main's remaining settings still apply.
 * For `JOINED_LISTS`, retain only account entries (see `ownEntries`) so main's changes propagate.
 * Return null with no edits (an empty file, which a crash can leave, has none) or no prior
 * generated copy. Older homes get that copy now.
 */
async function foldSavedSettings(home: string, account: Json, main: Json): Promise<Json | null> {
  const target = join(home, "settings.json");
  const [previous, current] = await Promise.all([
    readText(join(home, GENERATED_SETTINGS)).catch(() => undefined),
    readText(target),
  ]);
  if (!current?.trim()) return null;
  const now = parseJson(current, target);
  if (!isRecord(now)) throw new Error(`${target} is not a JSON object`);
  if (previous === undefined || previous === current) return null;
  let before: unknown;
  try {
    before = parseJson(previous, join(home, GENERATED_SETTINGS));
  } catch {
    return null;
  }
  if (!isRecord(before)) return null;
  // Key order and NFC/NFD spelling are not edits: Claude Code may rewrite the file either way,
  // and treating that as a change would freeze main-derived values into the account's overrides.
  const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
  const next: Json = { ...account };
  let changed = false;
  for (const key of new Set([...Object.keys(before), ...Object.keys(now)])) {
    const was = before[key];
    const is = now[key];
    if (same(was, is)) continue;
    changed = true;
    if (is === undefined) {
      delete next[key];
    } else if (isRecord(is) && isRecord(was)) {
      const own: Json = isRecord(next[key]) ? { ...next[key] } : {};
      const inherited = isRecord(main[key]) ? main[key] : {};
      for (const name of new Set([...Object.keys(was), ...Object.keys(is)])) {
        if (same(was[name], is[name])) continue;
        const saved = is[name];
        // Main's entries: those in its settings now, and those of the generated file this was saved over.
        const value =
          JOINED_LISTS.has(key) && Array.isArray(saved)
            ? ownEntries(saved, [inherited[name], was[name]], own[name])
            : saved;
        if (value === undefined) delete own[name];
        else own[name] = value;
      }
      if (Object.keys(own).length > 0) next[key] = own;
      else delete next[key];
    } else {
      next[key] = is;
    }
  }
  return changed ? next : null;
}

/**
 * From the joined `list` in an account's `settings.json`, retain entries in `own` or absent from
 * every `inherited` list. Filter hook groups per hook because Claude Code appends to the existing
 * matcher group, including main's. Ignore key order when comparing. Return undefined if empty.
 */
function ownEntries(list: readonly unknown[], inherited: readonly unknown[], own: unknown): unknown[] | undefined {
  const theirs = settingsListKeys(inherited.flatMap((entries) => (Array.isArray(entries) ? entries : [])));
  const ours = settingsListKeys(Array.isArray(own) ? own : []);
  const kept: unknown[] = [];
  for (const entry of list) {
    if (!isHookGroup(entry)) {
      const key = canonicalJson(entry);
      if (!theirs.get(null)?.has(key) || ours.get(null)?.has(key)) kept.push(entry);
      continue;
    }
    const matcher = canonicalJson(entry.matcher ?? "");
    const shared = theirs.get(matcher);
    const owned = ours.get(matcher);
    const hooks = shared
      ? entry.hooks.filter((hook) => {
          const key = canonicalJson(hook);
          return !shared.has(key) || owned?.has(key);
        })
      : entry.hooks;
    if (hooks.length > 0) kept.push(hooks.length === entry.hooks.length ? entry : { ...entry, hooks });
  }
  return kept.length > 0 ? kept : undefined;
}

/** An entry of a `hooks` event's list: the hooks to run, and what they match (none is the same as ""). */
interface HookGroup {
  matcher?: unknown;
  hooks: unknown[];
}

function isHookGroup(value: unknown): value is HookGroup {
  return isRecord(value) && Array.isArray(value.hooks);
}

function settingsListKeys(entries: readonly unknown[]): Map<string | null, Set<string>> {
  const result = new Map<string | null, Set<string>>();
  for (const entry of entries) {
    const group = isHookGroup(entry) ? entry : null;
    const matcher = group ? canonicalJson(group.matcher ?? "") : null;
    let keys = result.get(matcher);
    if (!keys) {
      keys = new Set();
      result.set(matcher, keys);
    }
    if (group) for (const hook of group.hooks) keys.add(canonicalJson(hook));
    else keys.add(canonicalJson(entry));
  }
  return result;
}

/**
 * An account's generated settings: main's with the account's overrides on top (see `mergeSettings`).
 * An API account (overrides holding a key) uses exactly what was entered for it: `API_ACCOUNT_ENV`
 * goes under its own `env`, and main's `apiKeyHelper` is left out, since Claude Code would send the
 * helper's answer with or instead of the key. Each sync thus corrects files generated before pinning.
 *
 * An account with its own proxy also gets `no_proxy` and `NO_PROXY`, both set to its otherwise
 * effective no-proxy list (from `inherited`, Paseo's start environment, then the merged `env`) minus
 * entries that would send Anthropic or Claude traffic past the proxy, plus localhost, 127.0.0.1 and
 * `downloads.claude.ai`. Claude Code applies them over what it inherits, so a `NO_PROXY` in main's
 * settings, the daemon or a shell can't send the account direct while the plugin's calls for it use the
 * proxy. Other accounts get the plain merge.
 */
export function accountSettings(
  main: Json,
  account: Json,
  inherited: Readonly<Record<string, string | undefined>> = {},
): Json {
  const accountEnv = stringEnv(account);
  const merged = mergeSettings(main, account);
  if (keyKindOf(accountEnv)) {
    const env: Json = {
      ...(isRecord(main.env) ? main.env : {}),
      ...API_ACCOUNT_ENV,
      ...(isRecord(account.env) ? account.env : {}),
    };
    if (typeof env.ANTHROPIC_BASE_URL !== "string" || !env.ANTHROPIC_BASE_URL.trim())
      env.ANTHROPIC_BASE_URL = ANTHROPIC_API;
    merged.env = env;
    if (!("apiKeyHelper" in account)) delete merged.apiKeyHelper;
  }
  if (proxyFromEnv(accountEnv)) {
    const env: Json = isRecord(merged.env) ? { ...merged.env } : {};
    const noProxy = withClaudeNoProxy(withoutClaudeDomains(noProxyFromEnv({ ...inherited, ...stringEnv({ env }) })));
    for (const key of NO_PROXY_KEYS) env[key] = noProxy;
    merged.env = env;
  }
  return merged;
}

function stringEnv(settings: Json | null): Record<string, string> {
  const env = isRecord(settings?.env) ? settings.env : {};
  const strings: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (typeof value === "string") strings[key] = value;
  return strings;
}

export async function readClaudeAccountEnv(home: string): Promise<Record<string, string>> {
  // Unreadable overrides must not read as "no settings": callers decide own-proxy and key custody
  // from this env, so a damaged or for now unreadable file throws instead of letting a
  // plain-http:// key cross an inherited proxy unchecked.
  return stringEnv(await readSettings(join(home, ACCOUNT_SETTINGS)));
}

/**
 * Where `home`'s `settings.json` links to when the link is the user's: in a home that isn't
 * the plugin's (see `isOwnHome`), a link to anything but main's settings, which homes of earlier
 * versions link to. Such a link stays unchanged.
 */
async function userSettingsLink(home: string): Promise<string | null> {
  const target = join(home, "settings.json");
  const to = await readlink(target).catch(() => null);
  if (to === null || (await isOwnHome(home))) return null;
  const main = join(mainClaudeDir(), "settings.json");
  if (resolve(home, to) === resolve(main)) return null;
  const [real, mainReal] = await Promise.all([realpath(target).catch(() => null), realpath(main).catch(() => null)]);
  return real !== null && real === mainReal ? null : to;
}

/**
 * The account's overrides, to edit; a hand-made `settings.json` becomes them, so taking the home over
 * loses nothing. Throws while main's settings don't parse: the account couldn't be regenerated, so its
 * overrides would show a proxy it doesn't use.
 */
async function readOverrides(home: string): Promise<Json> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const link = await userSettingsLink(home);
  // Overrides written here would never reach Claude Code, which reads the linked file.
  if (link)
    throw new Error(
      `${join(home, "settings.json")} links to ${link}, which Paseo Subscriptions leaves as it is: set this there instead`,
    );
  await readMainSettings();
  // What was saved in `settings.json` since the last sync goes in first: folded in after the edit, it
  // could undo it.
  if (await exists(join(home, ACCOUNT_SETTINGS))) await syncClaudeSettings(home);
  const account = await readSettings(join(home, ACCOUNT_SETTINGS));
  if (account) return account;
  const target = join(home, "settings.json");
  const current = await lstat(target).catch(() => null);
  return current?.isFile() ? ((await readSettings(target)) ?? {}) : {};
}

/**
 * Writes the account's overrides (see `readOverrides`) with `edit` applied to their `env`, then
 * regenerates `settings.json`.
 */
async function editOverridesEnv(home: string, edit: (env: Json) => void): Promise<void> {
  const account = await readOverrides(home);
  const env: Json = isRecord(account.env) ? { ...account.env } : {};
  edit(env);
  const next: Json = { ...account, env };
  if (Object.keys(env).length === 0) delete next.env;
  await replaceSecretJson(join(home, ACCOUNT_SETTINGS), next);
  await syncClaudeSettings(home);
  forgetSyncs();
}

/**
 * Sets (or clears, with `null`) the account's proxy and regenerates its `settings.json` at once.
 * All four proxy variables get the same value, so nothing Claude Code inherits (a lower-case
 * `https_proxy` in the shell, say) can outrank it, and the generated file pins the no-proxy list
 * too (see `accountSettings`). `wanted` as for `stillWanted`.
 */
export function writeAccountProxy(home: string, proxy: string | null, wanted?: () => Promise<boolean>): Promise<void> {
  return withHome(home, async () => {
    await stillWanted(wanted);
    await editOverridesEnv(home, (env) => {
      for (const key of PROXY_KEYS) {
        if (proxy) env[key] = proxy;
        else delete env[key];
      }
    });
  });
}

// --------------------------------------------------------------------------- API accounts

const KEY_VARIABLE: Record<ApiKeyKind, string> = { api_key: "ANTHROPIC_API_KEY", auth_token: "ANTHROPIC_AUTH_TOKEN" };
const TRAFFIC_VARIABLE: Record<keyof TrafficSwitches, string> = {
  disableTelemetry: "DISABLE_TELEMETRY",
  disableErrorReporting: "DISABLE_ERROR_REPORTING",
  disableNonessentialTraffic: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
};

/**
 * What an API account's generated `env` holds under its own values: a base URL (Anthropic's unless
 * the account has one) and blanks for every other way Claude Code would pick up a key or token,
 * extra request headers, or another provider (Bedrock, Vertex and the like) instead of the base
 * URL. Claude Code applies `settings.json` `env` over the environment it was started with, so these
 * also beat what the daemon or the shell exports.
 */
const API_ACCOUNT_ENV: Readonly<Record<string, string>> = {
  ...Object.fromEntries(OTHER_PROVIDER_ENV.map((name) => [name, ""])),
  CLAUDE_CODE_USE_BEDROCK: "",
  ANTHROPIC_BASE_URL: ANTHROPIC_API,
};

/** Which key the account's own `env` holds, if any: what makes it an API account. */
function keyKindOf(env: Record<string, string>): ApiKeyKind | null {
  return env.ANTHROPIC_AUTH_TOKEN ? "auth_token" : env.ANTHROPIC_API_KEY ? "api_key" : null;
}

/**
 * Proxy that can read an added Claude account's plain http:// requests to `baseUrl`, including
 * the key. Null for https://, no proxy or a bypass. Apply generated settings env over daemon
 * and Paseo env, as Claude Code does. `through` tests another proxy (for example a new CLI proxy)
 * with the same bypass list; `through === null` checks the resulting settings with the account's
 * own proxy cleared, without writing to disk. Both http_proxy and https_proxy count.
 */
export async function claudeClearTextProxy(
  home: string,
  baseUrl: string | null,
  through?: string | null,
  entryEnv?: Readonly<Record<string, string>>,
): Promise<string | null> {
  if (!baseUrl || !plainHttp(baseUrl)) return null;
  let settings: Json | null;
  if (through === null) {
    const main = await readMainSettings();
    const target = join(home, "settings.json");
    const current = await lstat(target).catch(() => null);
    let account = await readSettings(join(home, ACCOUNT_SETTINGS));
    if (!account) {
      account = current?.isFile() ? ((await readSettings(target)) ?? {}) : {};
    } else if (current?.isFile()) {
      account = (await foldSavedSettings(home, account, main)) ?? account;
    }
    const nextEnv: Json = isRecord(account.env) ? { ...account.env } : {};
    for (const key of PROXY_KEYS) delete nextEnv[key];
    const nextAccount: Json = { ...account, env: nextEnv };
    if (Object.keys(nextEnv).length === 0) delete nextAccount.env;
    const inherited = { ...process.env, ...providerEnv("claude") };
    settings = accountSettings(main, nextAccount, inherited);
  } else {
    // An unreadable settings file must not read as "no proxy": the no-proxy list it may carry is
    // what keeps this key direct, so the check throws and names the file.
    settings = await readSettings(join(home, "settings.json"));
  }
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...providerEnv("claude"),
    ...entryEnv,
    ...stringEnv(settings),
  };
  const proxy = through ?? proxyFromEnv(env);
  return proxy && !bypassesProxy(noProxyFromEnv(env), baseUrl) ? proxy : null;
}

/**
 * Whether `home` holds a Claude account: signed in (`oauthAccount` in its `.claude.json`, or a
 * `.credentials.json` off macOS), or an API key of its own. A folder made again by a sync has none.
 */
export async function claudeHomeHoldsAccount(home: string): Promise<boolean> {
  const config = await readJson(join(home, ".claude.json")).catch(() => undefined);
  if (isRecord(config) && isRecord(config.oauthAccount)) return true;
  if ((await lstat(join(home, ".credentials.json")).catch(() => null))?.isFile()) return true;
  return (await readAccountApi(home).catch(() => null)) !== null;
}

/**
 * The account's API settings with the key reduced to a hint (its last four characters, or empty for
 * a short key), or null without its own key.
 */
export async function readAccountApi(home: string): Promise<ApiSummary | null> {
  return accountApiFromEnv(await readClaudeAccountEnv(home));
}

export function accountApiFromEnv(env: Record<string, string>): ApiSummary | null {
  const keyKind = keyKindOf(env);
  if (!keyKind) return null;
  const on = (name: string) => Boolean(env[name]) && env[name] !== "0" && env[name]?.toLowerCase() !== "false";
  const key = (env[KEY_VARIABLE[keyKind]] ?? "").trim();
  return {
    keyKind,
    keyHint: keyHint(key),
    baseUrl: env.ANTHROPIC_BASE_URL || null,
    disableTelemetry: on(TRAFFIC_VARIABLE.disableTelemetry),
    disableErrorReporting: on(TRAFFIC_VARIABLE.disableErrorReporting),
    disableNonessentialTraffic: on(TRAFFIC_VARIABLE.disableNonessentialTraffic),
  };
}

/**
 * Stores an API account's key, base URL and traffic switches in its overrides. No base URL is
 * stored for Anthropic's API; the generated settings write it (`accountSettings`). An off switch is
 * omitted, not set to 0, so main's settings decide. An `x-api-key` key is also approved in the
 * account's `.claude.json`, as answering Claude Code's "use this API key?" would, so sessions don't
 * ask. `wanted` as for `stillWanted`.
 */
export function writeAccountApi(home: string, config: ApiConfig, wanted?: () => Promise<boolean>): Promise<void> {
  return withHome(home, async () => {
    await stillWanted(wanted);
    await storeAccountApi(home, config);
  });
}

async function storeAccountApi(home: string, config: ApiConfig): Promise<void> {
  const previous = stringEnv(await readOverrides(home));
  const replaced = previous.ANTHROPIC_AUTH_TOKEN || previous.ANTHROPIC_API_KEY || null;
  const key = config.key?.trim() || replaced;
  if (!key) throw new Error("Enter the API key or token");
  const baseUrl = config.baseUrl?.trim() ? normalizeBaseUrl(config.baseUrl) : null;
  // A kept key only goes where it went before: sending it somewhere new takes typing it again.
  if (!config.key?.trim() && (previous.ANTHROPIC_BASE_URL || null) !== baseUrl) {
    throw new Error("Enter the key again to use it with a different base URL");
  }
  if (config.keyKind === "api_key") await approveApiKey(home, key, replaced);
  await editOverridesEnv(home, (env) => {
    for (const name of Object.values(KEY_VARIABLE)) delete env[name];
    env[KEY_VARIABLE[config.keyKind]] = key;
    if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
    else delete env.ANTHROPIC_BASE_URL;
    for (const [field, name] of Object.entries(TRAFFIC_VARIABLE) as [keyof TrafficSwitches, string][]) {
      if (config[field]) env[name] = "1";
      else delete env[name];
    }
  });
}

/**
 * Claude Code remembers an approved key by its last 20 characters. NFC first, as `keyHint` and
 * `keyDigest` do: an NFD pasted key would otherwise approve (or fail to retire) a different tail.
 */
function keyFingerprint(key: string): string {
  return truncateTail(key.trim().normalize("NFC"), 20);
}

async function approveApiKey(home: string, key: string, replaced: string | null): Promise<void> {
  const file = join(home, ".claude.json");
  // Seed a new home first, so the account still gets the user's preferences and MCP servers.
  if (!(await exists(file))) await syncClaudeGlobalConfig(home);
  const approve = keyFingerprint(key);
  const retire = replaced ? keyFingerprint(replaced) : null;
  const done = await withClaudeConfigLock(file, async () => {
    const value = await readJson(file);
    const config: Json = isRecord(value) ? value : {};
    const responses: Json = isRecord(config.customApiKeyResponses) ? config.customApiKeyResponses : {};
    const list = (entry: unknown) =>
      Array.isArray(entry) ? entry.filter((item): item is string => typeof item === "string") : [];
    const approved = list(responses.approved).filter((item) => item !== retire && item !== approve);
    const rejected = list(responses.rejected).filter((item) => item !== approve);
    await replaceSecretJson(file, {
      ...config,
      customApiKeyResponses: { ...responses, approved: [...approved, approve], rejected },
    });
    return true;
  });
  if (!done) throw new Error("Claude Code is writing this account's settings right now. Try again in a moment.");
}

const CLAUDE_SHARED_DIRS = ["projects", "file-history", "todos", "plans", "tasks", "session-env", "shell-snapshots"];

/**
 * Sync shared entries, `.claude.json` and generated settings under the home lock, so no
 * edit is overwritten. Check optional `wanted` after locking so removed homes are never written
 * or recreated.
 */
export function prepareClaudeHome(home: string, force = false, wanted?: () => Promise<boolean>): Promise<void> {
  return withHome(home, async () => {
    if (wanted && !(await wanted())) return;
    if (recentlySynced(home, force)) return;
    await syncOverlay(home, {
      main: mainClaudeDir(),
      shareDirs: CLAUDE_SHARED_DIRS,
      isPrivate: claudePrivate,
    });
    await syncClaudeGlobalConfig(home);
    await syncClaudeSettings(home);
    // Last, and on its own: a credential store that can't be written now is tried again next sync.
    await syncClaudeMcpOAuth(home).catch((error: unknown) =>
      console.warn(
        describeError(`[Paseo Subscriptions] could not share MCP sign-ins with ${shownPath(home)}`),
        describeError(error),
      ),
    );
    markSynced(home);
  });
}

// --------------------------------------------------------------------------- Claude config folders of their own

function claudeMainFolder(main: string): string {
  return join(mainsDir(), createHash("sha256").update(resolve(main)).digest("hex").slice(0, 16));
}

const MAIN_MARKER = ".main";
export const UNUSED_MAIN_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

interface MainMarker {
  main: string;
  unusedSince?: number;
}

async function readMainMarker(folder: string): Promise<MainMarker | null> {
  const marker = await readJsonObject(join(folder, MAIN_MARKER));
  const main = marker?.main;
  if (typeof main !== "string" || !isAbsolute(main) || claudeMainFolder(main) !== folder) return null;
  const since = marker?.unusedSince;
  return typeof since === "number" ? { main, unusedSince: since } : { main };
}

/** Per-account home in a provider-owned Claude config folder: `mains/<hash>/<accountId>`. */
export function claudeMainHome(main: string, accountId: string): string {
  if (!/^[\w-]+$/.test(accountId)) throw new Error(`${accountId} can't name a folder`);
  return join(claudeMainFolder(main), accountId);
}

async function syncApprovedKeys(home: string, from: string): Promise<void> {
  const key = "customApiKeyResponses";
  const source = await readJsonObject(from);
  const target = join(home, ".claude.json");
  const current = await readJsonObject(target);
  if (!source || !current || canonicalJson(current[key]) === canonicalJson(source[key])) return;
  await withClaudeConfigLock(target, async () => {
    const latest = await readJsonObject(target);
    if (!latest) return false;
    const next: Json = { ...latest };
    if (key in source) next[key] = source[key];
    else delete next[key];
    await writeJsonAtomic(target, next, { createParent: false });
    return true;
  });
}

/** Builds or refreshes an account's home in a provider-owned Claude config folder (`main`). */
export function prepareClaudeMainHome(
  main: string,
  accountId: string,
  accountHome: string | null,
  wanted?: () => Promise<boolean>,
  mainProxy: string | null = null,
): Promise<string> {
  const home = claudeMainHome(main, accountId);
  return withHome(home, async () => {
    await stillWanted(wanted);
    if (recentlySynced(home, false)) return home;
    const folder = claudeMainFolder(main);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (!(await readMainMarker(folder)))
      await writeJsonAtomic(join(folder, MAIN_MARKER), { main: resolve(main) } satisfies MainMarker, {
        createParent: false,
      });
    await syncOverlay(home, { main, shareDirs: CLAUDE_SHARED_DIRS, isPrivate: claudePrivate });
    await syncClaudeGlobalConfig(home, join(main, ".claude.json"));
    await syncClaudeSettings(home, { main, account: accountHome, proxy: mainProxy });
    await syncApprovedKeys(home, accountHome ? join(accountHome, ".claude.json") : mainClaudeGlobalConfig());
    await syncClaudeMcpOAuth(home, main).catch((error: unknown) =>
      console.warn(
        describeError(`[Paseo Subscriptions] could not share MCP sign-ins with ${shownPath(home)}`),
        describeError(error),
      ),
    );
    markSynced(home);
    return home;
  });
}

function signedInAs(profile: unknown, identity: string | null): boolean {
  const split = identity?.indexOf("|") ?? -1;
  if (!identity || split < 0 || !isRecord(profile) || typeof profile.emailAddress !== "string") return false;
  const organization = identity.slice(0, split);
  return (
    profile.emailAddress.toLowerCase() === identity.slice(split + 1) &&
    (organization === "personal" || profile.organizationUuid === organization)
  );
}

/** Whether the account is signed in as itself in its home inside `main`. */
export async function claudeMainSignedIn(main: string, accountId: string, identity: string | null): Promise<boolean> {
  const home = claudeMainHome(main, accountId);
  const store = await readJsonObject(join(home, CLAUDE_CREDENTIALS));
  return (
    holdsMcpToken(store?.claudeAiOauth) &&
    signedInAs((await readJsonObject(join(home, ".claude.json")))?.oauthAccount, identity)
  );
}

export async function hasClaudeMainHome(main: string, accountId: string): Promise<boolean> {
  return (await lstat(claudeMainHome(main, accountId)).catch(() => null))?.isDirectory() ?? false;
}

export async function claudeMainsOnDisk(): Promise<string[]> {
  const mains: string[] = [];
  for (const name of await readdir(mainsDir()).catch(() => [] as string[])) {
    const marker = await readMainMarker(join(mainsDir(), name));
    if (marker) mains.push(marker.main);
  }
  return mains;
}

/** Removes homes in `mainsDir()` for deleted accounts or folders missing/unused past `UNUSED_MAIN_KEEP_MS`. */
export async function pruneClaudeMainHomes(
  accounts: ReadonlySet<string>,
  mains?: ReadonlySet<string>,
  logout?: (home: string) => Promise<void>,
  now = Date.now(),
): Promise<void> {
  for (const name of await readdir(mainsDir()).catch(() => [] as string[])) {
    const folder = join(mainsDir(), name);
    if (!(await lstat(folder).catch(() => null))?.isDirectory()) continue;
    const marker = await readMainMarker(folder);
    let unused = false;
    if (mains !== undefined && marker && mains.has(marker.main)) {
      if (marker.unusedSince !== undefined)
        await writeJsonAtomic(join(folder, MAIN_MARKER), { main: marker.main } satisfies MainMarker, {
          createParent: false,
        });
    } else if (mains !== undefined && marker) {
      const gone = await lstat(marker.main).then(
        () => false,
        (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""),
      );
      unused = gone || (marker.unusedSince !== undefined && now - marker.unusedSince >= UNUSED_MAIN_KEEP_MS);
      if (!unused && marker.unusedSince === undefined)
        await writeJsonAtomic(join(folder, MAIN_MARKER), { main: marker.main, unusedSince: now } satisfies MainMarker, {
          createParent: false,
        });
    } else {
      unused = mains !== undefined;
    }
    for (const accountId of await readdir(folder).catch(() => [] as string[])) {
      if (accountId.startsWith(".") || (!unused && accounts.has(accountId))) continue;
      const home = join(folder, accountId);
      await withHome(home, async () => {
        if (!(await isOwnMainHome(home)) || (await reachesCliHome(home))) return;
        if (!(await lstat(home).catch(() => null))?.isDirectory()) return;
        const store = await readJsonObject(join(home, CLAUDE_CREDENTIALS));
        if (logout && holdsMcpToken(store?.claudeAiOauth)) {
          await logout(home).catch((error: unknown) =>
            console.warn(
              describeError(`[Paseo Subscriptions] could not sign out of ${shownPath(home)} before deleting it`),
              describeError(error),
            ),
          );
        }
        await rm(home, { recursive: true, force: true });
        lastSync.delete(home);
        lastMcpSync.delete(home);
        lastMcpKeys.delete(home);
      });
    }
    if (unused) await rm(folder, { recursive: true, force: true });
  }
}

/** Let Claude resume transcripts from main while keeping the Vertex configuration private. */
export function prepareVertexClaudeHome(home: string): Promise<void> {
  return withHome(home, async () => {
    const projects = await lstat(join(home, "projects")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (projects) return;
    await syncOverlay(home, {
      main: mainClaudeDir(),
      shareDirs: ["projects"],
      isPrivate: (name) => name !== "projects",
    });
  });
}

/** Whether a Claude home's `sessions` is main's, through a link (see `shareClaudeSessions`). */
export async function claudeSessionsShared(home: string): Promise<boolean> {
  const sessions = join(home, "sessions");
  if (!(await lstat(sessions).catch(() => null))?.isSymbolicLink()) return false;
  const target = await realpath(join(mainClaudeDir(), "sessions")).catch(() => null);
  return target !== null && (await realpath(sessions).catch(() => null)) === target;
}

/**
 * Share `sessions` with main or restore a private directory. Sync leaves that user choice intact.
 * To share, copy private sessions into main's without overwriting, save the old directory as
 * `sessions.bak-<time>` beside the link, then link to main's. Unsharing replaces the link with
 * an empty directory and keeps shared entries in main's.
 */
export function shareClaudeSessions(home: string, share: boolean, wanted?: () => Promise<boolean>): Promise<void> {
  return withHome(home, async () => {
    await stillWanted(wanted);
    const sessions = join(home, "sessions");
    const main = join(mainClaudeDir(), "sessions");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(main, { recursive: true, mode: 0o700 });
    const target = await realpath(main);
    const current = await lstat(sessions).catch(() => null);
    const linked = current?.isSymbolicLink() ? (await realpath(sessions).catch(() => null)) === target : false;
    if (current?.isSymbolicLink() && !linked)
      throw new Error(`${sessions} is a link to another folder. Remove it by hand first.`);
    if (share) {
      if (linked) return;
      if (current && !current.isDirectory()) throw new Error(`${sessions} isn't a folder. Remove it by hand first.`);
      if (
        current &&
        !(await rmdir(sessions).then(
          () => true,
          () => false,
        ))
      ) {
        await cp(sessions, target, {
          recursive: true,
          verbatimSymlinks: true,
          preserveTimestamps: true,
          force: false,
          errorOnExist: false,
        });
        await rename(sessions, `${sessions}.bak-${timestampStamp(new Date())}`);
      }
      await symlink(target, sessions, process.platform === "win32" ? "junction" : undefined);
    } else {
      if (!linked) return;
      await unlink(sessions);
      await mkdir(sessions, { mode: 0o700 });
    }
  });
}

// --------------------------------------------------------------------------- Codex

/** Codex's MCP sign-ins, on a host without a keyring. */
const CODEX_MCP_SIGN_INS = ".credentials.json";

/** Per-account entries in a Codex home: credentials and caches keyed to the ChatGPT account. */
const CODEX_PRIVATE = new Set([
  "auth.json",
  CODEX_MCP_SIGN_INS,
  // An Azure OpenAI account's endpoint and key: never linked in from `~/.codex`, whatever the home.
  AZURE_FILE,
  "secrets",
  "models_cache.json",
  "cloud-config-bundle-cache.json",
  "cache",
  "plugins",
  ".tmp",
  "tmp",
  "log",
  "thread-writer-locks",
  "mcp-oauth-locks",
  "sqlite",
  "ipc",
  ".codex-global-state.json",
  "computer-use",
  "browser",
]);

function codexPrivate(name: string): boolean {
  return (
    CODEX_PRIVATE.has(name) ||
    isTemporary(name) ||
    name.includes("codex-global-state") ||
    /\.sqlite(?:-wal|-shm|-journal)?$/.test(name) ||
    name.endsWith(".lock")
  );
}

/**
 * Brings a Codex home's shared entries in step with main; `wanted` as for `prepareClaudeHome`. An
 * Azure OpenAI account's home (see azure.ts) also keeps `config.toml` to itself: it's the shared one
 * with the plugin's Azure provider set, remade here and at each session open.
 */
export function prepareCodexHome(home: string, force = false, wanted?: () => Promise<boolean>): Promise<void> {
  return withHome(home, async () => {
    if (wanted && !(await wanted())) return;
    const azure = isAzureHome(home);
    if (recentlySynced(home, force)) {
      if (azure) await syncAzureConfig(home);
      return;
    }
    await syncOverlay(home, {
      main: mainCodexHome(),
      shareDirs: ["sessions", "archived_sessions"],
      sharedBefore: CODEX_MCP_SIGN_INS,
      isPrivate: azure ? (name) => codexPrivate(name) || name === "config.toml" : codexPrivate,
    });
    if (azure) await syncAzureConfig(home);
    markSynced(home);
  });
}

/**
 * The session directory `home` will read. The CLI login (`null`, or the main Codex home) is the
 * directory itself. Any other home counts only when `sessions` is a symlink or a Windows junction
 * to that directory: a plain folder, including one left behind when a junction fails, is its own
 * copy and must not be treated as shared.
 */
async function codexSessionsRoot(home: string | null): Promise<string | null> {
  const main = mainCodexHome();
  const homeIsMain = !home || samePath(home, main);
  const sessions = homeIsMain ? join(main, "sessions") : join(home, "sessions");
  const info = await lstat(sessions).catch(() => null);
  if (!info) return null;
  if (!homeIsMain && !info.isSymbolicLink()) return null;
  if (homeIsMain && !info.isDirectory() && !info.isSymbolicLink()) return null;
  return realpath(sessions).catch(() => null);
}

/** Both homes read one session directory, so one agent can reload the thread on the other account. */
export async function codexSessionsShared(destinationHome: string | null, sourceHome: string | null): Promise<boolean> {
  const destination = await codexSessionsRoot(destinationHome);
  const source = await codexSessionsRoot(sourceHome);
  return destination !== null && destination === source;
}

/** Where the main Codex home keeps its SQLite state; managed homes point there so thread metadata is shared. */
export async function codexSqliteHome(): Promise<string | null> {
  const fromEnv = codexSqliteHomeFromEnv();
  if (fromEnv) return fromEnv;
  const config = await readFile(join(mainCodexHome(), "config.toml"), "utf8").catch(() => "");
  // A `sqlite_home` in the (shared) config.toml already applies to every account.
  if (/^\s*sqlite_home\s*=/m.test(config)) return null;
  return mainCodexHome();
}

// --------------------------------------------------------------------------- Grok

// Linux Grok includes these sources in its sandbox plan and rejects retargetable paths.
const GROK_POLICY_SOURCES: readonly string[] = [
  "hooks",
  "hooks-paths",
  "config.toml",
  "trusted_folders.toml",
  "sandbox.toml",
  "bundled",
  "bundles",
];

/**
 * Per-account entries in a Grok home: the login (`auth.json`, or a file `GROK_AUTH_PATH` names there),
 * MCP sign-ins, what Grok fetched for this account (settings, model list, experiments, the team's
 * managed config and requirements), and the running processes' own state: locks, sockets, the leader,
 * logs, crash reports and trace uploads (sent with this account's login). Linux also keeps real
 * copies of the sandbox policy sources. The rest, including sessions, is shared.
 */
const GROK_PRIVATE = new Set([
  "auth.json",
  "mcp_credentials.json",
  "settings_cache.json",
  "models_cache.json",
  "experiments_remote_opt_out",
  "managed_config.toml",
  "managed_config_cache.json",
  "managed_config.sig.json",
  "managed_identity.sig.json",
  "staged",
  "requirements.toml",
  "active_sessions.json",
  "logs",
  "upload_queue",
  "memtrace",
  "crash",
  ".metadata_version",
]);

const GROK_POLICY_COPIES = ".zerosub-grok-policy.json";

async function grokPolicyFingerprint(path: string): Promise<string> {
  const entry = await lstat(path);
  const hash = createHash("sha256");
  hash.update(JSON.stringify(entry.mode));
  if (entry.isSymbolicLink()) {
    hash.update(await readlink(path));
  } else if (entry.isDirectory()) {
    // Entries are independent reads; hashing them one at a time made a wide policy
    // directory pay the sum of every child. Sorted order keeps the digest unchanged.
    const names = (await readdir(path)).sort();
    const childHashes = await Promise.all(names.map((name) => grokPolicyFingerprint(join(path, name))));
    for (const [index, name] of names.entries()) hash.update(JSON.stringify([name, childHashes[index]]));
  } else if (entry.isFile()) {
    for await (const chunk of createReadStream(path)) hash.update(chunk);
  } else {
    throw new Error(`Unsupported Grok policy source: ${path}`);
  }
  return hash.digest("hex");
}

export function grokPrivate(name: string): boolean {
  // NFC the name first: macOS hands out NFD, so a decomposed spelling must not slip a
  // credential-shaped name past the exact/pattern checks below into a shared home.
  const plain = name.normalize("NFC");
  return (
    GROK_PRIVATE.has(plain) ||
    plain === GROK_POLICY_COPIES ||
    (process.platform === "linux" && GROK_POLICY_SOURCES.includes(plain)) ||
    isTemporary(plain) ||
    /auth|credential|token|secret/i.test(plain) ||
    plain.startsWith("leader") ||
    /\.(?:lock|sock|pid)$/.test(plain)
  );
}

/** Brings a Grok home's shared entries in step with main; `wanted` as for `prepareClaudeHome`. */
export async function prepareGrokHome(home: string, force = false, wanted?: () => Promise<boolean>): Promise<void> {
  await withHome(home, async () => {
    if (wanted && !(await wanted())) return;
    if (recentlySynced(home, force)) return;
    const main = mainGrokHome();
    await syncOverlay(home, { main, shareDirs: ["sessions"], isPrivate: grokPrivate });
    if (process.platform === "linux") {
      const manifest = join(home, GROK_POLICY_COPIES);
      const copies = (await readJsonObject(manifest)) ?? {};
      for (const name of GROK_POLICY_SOURCES) {
        const source = await realpath(join(main, name)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        const target = join(home, name);
        if (!source) {
          // Gone from main: so is the copy made of it, unless it was changed here.
          const made = copies[name];
          if (typeof made !== "string") continue;
          const copy = await lstat(target).catch(() => null);
          if (copy && !copy.isSymbolicLink() && (await grokPolicyFingerprint(target)) === made)
            await rm(target, { recursive: true, force: true });
          delete copies[name];
          await writeJsonUnsynced(manifest, copies);
          continue;
        }
        const entry = await lstat(target).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (entry?.isSymbolicLink()) {
          // Keep account-specific links; only convert the link made by the old overlay.
          if (resolve(home, await readlink(target)) !== source) continue;
        } else if (entry) {
          const copy = await grokPolicyFingerprint(target);
          if ((await grokPolicyFingerprint(source)) === copy) {
            // Also one whose record is missing (a stop right after it was placed), so it follows main again.
            if (copies[name] !== copy) {
              copies[name] = copy;
              await writeJsonUnsynced(manifest, copies);
            }
            continue;
          }
          if (copies[name] !== copy) continue;
        }

        const temporary = join(home, `.${randomBytes(6).toString("hex")}.tmp`);
        try {
          await cp(source, temporary, { recursive: true, verbatimSymlinks: true });
          const fingerprint = await grokPolicyFingerprint(temporary);
          if (entry && (entry.isDirectory() || (await lstat(temporary)).isDirectory())) {
            const backup = `${temporary}.previous`;
            await rename(target, backup);
            try {
              await rename(temporary, target);
            } catch (error) {
              await rename(backup, target);
              throw error;
            }
            await rm(backup, { force: true, recursive: true });
          } else {
            await rename(temporary, target);
          }
          copies[name] = fingerprint;
          await writeJsonUnsynced(manifest, copies);
        } finally {
          await rm(temporary, { recursive: true, force: true });
        }
      }
    }
    markSynced(home);
  });
}

// --------------------------------------------------------------------------- Muse

/** Per-account entries in Muse Code's config dir (`auth.json` and its lock); everything else stays shared. */
const MUSE_PRIVATE = new Set(["auth.json", ".auth.json.lock"]);

/** Mirrors `mainConfigHome()` into a Muse home (`XDG_CONFIG_HOME`) with only `muse/auth.json` private. */
export async function prepareMuseHome(home: string, force = false, wanted?: () => Promise<boolean>): Promise<void> {
  await withHome(home, async () => {
    if (wanted && !(await wanted())) return;
    if (recentlySynced(home, force)) return;
    await syncOverlay(home, {
      main: mainConfigHome(),
      shareDirs: [],
      isPrivate: (name) => name === "muse" || isTemporary(name),
    });
    await syncOverlay(join(home, "muse"), {
      main: mainMuseConfigDir(),
      shareDirs: [],
      isPrivate: (name) => MUSE_PRIVATE.has(name) || isTemporary(name),
    });
    markSynced(home);
  });
}

// --------------------------------------------------------------------------- Pi

/** Checks a base URL typed by the user: http(s), no query or fragment, no trailing slash. */
export function normalizeBaseUrl(input: string): string {
  let url: URL;
  try {
    // NFC first: `URL` percent-encodes the spelling as typed, so an NFD path would store `/cafe%CC%81`.
    url = new URL(input.trim().normalize("NFC"));
  } catch {
    throw new Error("Enter the base URL as a URL, like https://api.example.com");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("The base URL must start with http:// or https://");
  if (url.username || url.password) throw new Error("Put credentials in the key field, not in the base URL");
  // Tested on the input: `URL` drops a bare `?` or `#`, and has already resolved any `..`.
  if (/[?#]/.test(input)) throw new Error("The base URL can't have a query or fragment");
  if (/%2e/i.test(url.pathname)) throw new Error("The base URL can't have an encoded dot (%2e)");
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * An added Pi account's own settings, kept by Paseo Subscriptions in its home (mode 600): the Anthropic API key
 * and base URL it uses, and its proxy. Pi never reads it; `auth.json` and `models.json` are made
 * from it (see `preparePiHome`), and the proxy goes to the account's sessions as environment
 * variables (see `PiAdapter.env`).
 */
const PI_ACCOUNT_FILE = "zerosub.json";

/** Whether `home` holds a Pi account: its key, base URL and proxy are in its account file. */
export async function piHomeHoldsAccount(home: string): Promise<boolean> {
  return (await lstat(join(home, PI_ACCOUNT_FILE)).catch(() => null))?.isFile() === true;
}

interface PiAccount {
  key: string | null;
  baseUrl: string | null;
  proxy: string | null;
}

/**
 * Entries of Pi's agent directory an added account keeps to itself: its sign-ins (`auth.json`) and
 * where its Anthropic requests go (`models.json`), both made here, Pi's model catalog cache, which
 * it fills from the providers it can reach with its own key, the plugin's file, and locks and
 * scratch files. Settings, sessions, extensions, skills, prompts and the rest are shared.
 */
function piPrivate(name: string): boolean {
  return (
    name === PI_ACCOUNT_FILE ||
    name === "zerosub.env" ||
    name.startsWith("auth.json") ||
    name.startsWith("models.json") ||
    name.startsWith("models-store.json") ||
    name.endsWith(".lock") ||
    isTemporary(name)
  );
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** The account's own settings; empty ones without the file. One that doesn't parse throws (see `readSettings`). */
export async function readPiAccount(home: string): Promise<PiAccount> {
  return piAccountFrom(await readSettings(join(home, PI_ACCOUNT_FILE)));
}

/**
 * The account's settings to start an agent with. Unlike in `readPiAccount`, a missing `zerosub.json`
 * throws: the folder is being moved (renamed away while Pi's processes are checked) or gone, and an
 * agent started from empty settings would run without the account's proxy for good.
 */
export async function readPiAccountForAgents(home: string): Promise<PiAccount> {
  const value = await readSettings(join(home, PI_ACCOUNT_FILE));
  if (!value) throw new Error(`${home} has no ${PI_ACCOUNT_FILE} (it may be moving)`);
  return piAccountFrom(value);
}

function piAccountFrom(value: Record<string, unknown> | null): PiAccount {
  return { key: stringOrNull(value?.key), baseUrl: stringOrNull(value?.baseUrl), proxy: stringOrNull(value?.proxy) };
}

async function writePiAccount(home: string, account: PiAccount): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const value: Json = {};
  if (account.key) value.key = account.key;
  if (account.baseUrl) value.baseUrl = account.baseUrl;
  if (account.proxy) value.proxy = account.proxy;
  await replaceSecretJson(join(home, PI_ACCOUNT_FILE), value);
}

/**
 * The account's `auth.json`: the API keys the CLI login keeps for other providers (OpenRouter's,
 * say), which are safe to copy, and the account's own Anthropic key in place of any the CLI login
 * has. Subscription sign-ins (OAuth) aren't copied: each copy would refresh its token on its own,
 * and the first refresh would leave the other with a spent one. Pi uses a stored key before any in
 * the environment, so the daemon's `ANTHROPIC_API_KEY` can't take this one's place; the key is
 * stored escaped (see `piLiteral`) so Pi reads it as it was typed.
 */
export function piAuth(main: unknown, key: string | null): Json {
  const auth: Json = {};
  if (isRecord(main)) {
    for (const [provider, entry] of Object.entries(main)) {
      if (provider !== "anthropic" && isRecord(entry) && entry.type === "api_key") auth[provider] = entry;
    }
  }
  if (key) auth.anthropic = { type: "api_key", key: piLiteral(key) };
  return auth;
}

/**
 * `value` written so Pi reads it back unchanged. Pi resolves a stored key as config: one starting
 * with `!` is run as a shell command, and `$NAME` or `${NAME}` is filled in from the environment, so
 * a key containing either would be run or changed (and one that came out empty would fall back to
 * the environment's key). In Pi's syntax `$$` stands for `$`, and `$!` for `!`.
 */
export function piLiteral(value: string): string {
  const escaped = value.split("$").join("$$");
  return escaped.startsWith("!") ? `$${escaped}` : escaped;
}

/**
 * What else in a `models.json` provider entry would send another key or token along, or in its
 * place, or send the requests elsewhere (`oauth` takes each model's own base URL).
 */
const PI_OVERRIDING_AUTH = ["apiKey", "headers", "authHeader", "oauth"];

/** A model entry (`models[]`) or override (`modelOverrides`) with `keys` taken out. */
function without(entry: unknown, keys: readonly string[]): unknown {
  if (!isRecord(entry)) return entry;
  const copy: Json = { ...entry };
  for (const key of keys) delete copy[key];
  return copy;
}

/**
 * The account's `models.json`: the CLI login's, with Anthropic's requests sent to the account's base
 * URL (Pi's built-in one, `https://api.anthropic.com`, when it has none) and nothing in Anthropic's
 * entry that would send another key or extra headers, or send a model's requests elsewhere. In Pi a
 * model's own `baseUrl` and `headers` (`models[]`) outrank the provider's, and an override's
 * `headers` (`modelOverrides`) are added to its requests, so those are taken out of Anthropic's
 * models too: otherwise that model would carry the account's key to wherever the CLI login sends
 * it. Everything else (other providers, the rest of each model) stays unchanged.
 */
export function piModels(main: unknown, baseUrl: string | null): Json {
  const models: Json = isRecord(main) ? { ...main } : {};
  const providers: Json = isRecord(models.providers) ? { ...models.providers } : {};
  const anthropic: Json = isRecord(providers.anthropic) ? { ...providers.anthropic } : {};
  for (const key of [...PI_OVERRIDING_AUTH, "baseUrl"]) delete anthropic[key];
  if (Array.isArray(anthropic.models))
    anthropic.models = anthropic.models.map((model) => without(model, ["baseUrl", "headers"]));
  if (isRecord(anthropic.modelOverrides)) {
    anthropic.modelOverrides = Object.fromEntries(
      Object.entries(anthropic.modelOverrides).map(([id, entry]) => [id, without(entry, ["headers"])]),
    );
  }
  if (baseUrl) anthropic.baseUrl = baseUrl;
  if (Object.keys(anthropic).length > 0) providers.anthropic = anthropic;
  else delete providers.anthropic;
  if (Object.keys(providers).length > 0) models.providers = providers;
  else delete models.providers;
  return models;
}

/** Main's `models.json` files that didn't parse, so each is only logged once. */
const unreadablePiModels = new Set<string>();

/** Writes `value` to `path` unless it already holds exactly that. */
async function writeIfChanged(path: string, value: unknown): Promise<void> {
  const next = `${JSON.stringify(value, null, 2)}\n`;
  const current = await lstat(path).catch(() => null);
  if (current?.isFile() && (await readFile(path, "utf8").catch(() => null)) === next) return;
  await writeTextAtomic(path, next, HOME_WRITE_OPTIONS);
}

async function syncPiFiles(home: string, account: PiAccount): Promise<void> {
  const mainDir = mainPiDir();
  const mainAuth = await readPiOwnObject(join(mainDir, "auth.json"));
  await writeIfChanged(join(home, "auth.json"), piAuth(mainAuth, account.key));
  const modelsPath = join(mainDir, "models.json");
  let mainModels: unknown = {};
  try {
    mainModels = (await readPiOwnJson(modelsPath, true)) ?? {};
    unreadablePiModels.delete(modelsPath);
  } catch {
    // Still written, so the account's key never goes to a base URL it wasn't set up with.
    if (!unreadablePiModels.has(modelsPath))
      console.warn(
        describeError(
          `[Paseo Subscriptions] ${shownPath(modelsPath)} doesn't parse; added Pi accounts don't get its models until it's fixed`,
        ),
      );
    unreadablePiModels.add(modelsPath);
  }
  await writeIfChanged(join(home, "models.json"), piModels(mainModels, account.baseUrl));
}

/** Main's `settings.json` files that didn't parse, so each is only logged once. */
const unreadablePiSettings = new Set<string>();

/**
 * Account `settings.json`: symlinks to CLI login without a proxy; with a proxy, overlays `httpProxy`
 * onto CLI settings (so external `PI_CODING_AGENT_DIR=<folder> pi` uses it unless env overrides).
 * Regenerated each sync; removing the proxy restores the symlink (or leaves file without `httpProxy`
 * if CLI settings are absent).
 */
async function syncPiSettings(home: string, proxy: string | null): Promise<void> {
  const target = join(home, "settings.json");
  const current = await lstat(target).catch(() => null);
  const mainSettings = join(mainPiDir(), "settings.json");
  if (proxy) {
    let main: unknown;
    try {
      main = await readPiOwnJson(mainSettings);
      unreadablePiSettings.delete(mainSettings);
    } catch {
      if (!unreadablePiSettings.has(mainSettings))
        console.warn(
          describeError(
            `[Paseo Subscriptions] ${shownPath(mainSettings)} isn't valid JSON; added Pi accounts with a proxy keep the rest of their settings as they were until it's fixed`,
          ),
        );
      unreadablePiSettings.add(mainSettings);
      // The rest stays as it was, but never the proxy: the account's may have changed since.
      if (current?.isFile()) main = await readJsonObject(target);
    }
    // Written over the link, never through it: the CLI login's settings stay as they are.
    await writeIfChanged(target, { ...(isRecord(main) ? main : {}), httpProxy: proxy });
    return;
  }
  if (!current?.isFile()) return;
  const real = await realpath(mainSettings).catch(() => null);
  if (!real) {
    // The CLI login has none to share, so the file stays, without the proxy that was the account's:
    // Pi started on this folder would otherwise still go through it.
    const own = await readJsonObject(target);
    if (own && "httpProxy" in own) {
      const { httpProxy: _gone, ...rest } = own;
      await writeIfChanged(target, rest);
    }
    return;
  }
  // Recorded as the sync records its own links, once it has (see `syncOverlay`).
  const links = await readJsonObject(join(home, OVERLAY_LINKS));
  if (links) await writeOverlayLinks(home, { ...links, "settings.json": real });
  await unlink(target);
  await symlink(real, target);
}

/**
 * Brings an added Pi account's home in step with the CLI login's agent directory: shared entries
 * linked, `auth.json` and `models.json` made from it and the account's own settings. `wanted`, if
 * given, is asked once the home's lock is held: a home whose account has gone since the caller
 * looked stays unchanged.
 */
export function preparePiHome(
  home: string,
  force = false,
  wanted?: () => Promise<boolean>,
  afterSync?: () => Promise<void>,
): Promise<void> {
  return withHome(home, async () => {
    if (wanted && !(await wanted())) return;
    // A skipped sync still runs `afterSync`: its derivation (Pi's launch env) follows the account
    // as it stands, which a skipped sync leaves untouched.
    if (recentlySynced(home, force)) {
      await afterSync?.();
      return;
    }
    const account = await readPiAccount(home);
    const { proxy } = account;
    await syncPiSettings(home, proxy);
    const isPrivate = (name: string) => piPrivate(name) || (proxy !== null && name === "settings.json");
    await syncOverlay(home, { main: mainPiDir(), shareDirs: ["sessions"], isPrivate });
    await syncPiFiles(home, account);
    markSynced(home);
    await afterSync?.();
  });
}

/** The account's API settings with the key reduced to a hint (its last four characters, or empty for a short key); null without a key. */
export async function readPiAccountApi(home: string): Promise<ApiSummary | null> {
  return piAccountApi(await readPiAccount(home));
}

export function piAccountApi({ key, baseUrl }: PiAccount): ApiSummary | null {
  if (!key) return null;
  return { keyHint: keyHint(key), baseUrl };
}

/**
 * Stores a Pi account's Anthropic key (`null` keeps the current one) and base URL, then remakes its
 * `auth.json` and `models.json`. A kept key only goes where it went before; a new address requires
 * retyping it, so nobody can redirect it without knowing it. `wanted` as for `stillWanted`.
 */
export function writePiAccountApi(
  home: string,
  config: { key: string | null; baseUrl: string | null },
  wanted?: () => Promise<boolean>,
  afterEdit?: () => Promise<void>,
): Promise<void> {
  return withHome(home, async () => {
    await stillWanted(wanted);
    const previous = await readPiAccount(home);
    const key = config.key?.trim() || previous.key;
    if (!key) throw new Error("Enter the API key");
    const baseUrl = config.baseUrl?.trim() ? normalizeBaseUrl(config.baseUrl) : null;
    if (!config.key?.trim() && previous.baseUrl !== baseUrl)
      throw new Error("Enter the key again to use it with a different base URL");
    const account = { ...previous, key, baseUrl };
    await writePiAccount(home, account);
    await syncPiFiles(home, account);
    await afterEdit?.();
  });
}

/**
 * Sets (or clears, with `null`) a Pi account's proxy, for its sessions started afterward (see
 * `PiAdapter.env`). `wanted` as for `stillWanted`. `inherited` says which proxy the account would go
 * through without one of its own, for a key that clearing it would send there in the clear.
 */
export function writePiAccountProxy(
  home: string,
  proxy: string | null,
  wanted?: () => Promise<boolean>,
  inherited?: (baseUrl: string | null) => Promise<{ proxy: string; from: string } | null>,
  afterEdit?: () => Promise<void>,
): Promise<void> {
  return withHome(home, async () => {
    await stillWanted(wanted);
    const previous = await readPiAccount(home);
    // Without its own, the account goes through the proxy it inherits: a plain-http:// key would then
    // cross that one in the clear, as through a new one of its own, to this machine too (`inherited`
    // is null where the no-proxy list keeps the base URL direct; see `crossesInheritedProxy`).
    if (!proxy && previous.proxy && previous.key && plainHttp(previous.baseUrl)) {
      const next = await inherited?.(previous.baseUrl);
      if (next) {
        throw new Error(
          `This account sends its key over plain http://, and without its own proxy it would go through ${maskProxy(next.proxy)} (${next.from}), which could read it. Switch to an https:// base URL first, or keep this proxy.`,
        );
      }
    }
    // As with a new base URL, a key is never sent somewhere new: over plain http:// a proxy reads it.
    if (proxy && proxy !== previous.proxy) {
      if (previous.key && sentInTheClear(previous.baseUrl)) {
        throw new Error(
          "This account sends its key over plain http://, which a proxy can read. To use a new proxy, remove the account and add it again with its key and the proxy, or switch to an https:// base URL.",
        );
      }
      const exposed = await clearTextProviders(false);
      if (exposed.length > 0) {
        throw new Error(
          `Pi's own models.json sends the API key for ${exposed.join(", ")} over plain http://, and every Pi account gets that key, so a proxy could read it. Use https:// there, or a gateway on this machine, before setting a proxy.`,
        );
      }
    }
    await writePiAccount(home, { ...previous, proxy });
    await syncPiSettings(home, proxy);
    await afterEdit?.();
  });
}

/**
 * The variables Pi takes each of its own providers' key from when it has none stored
 * (`getApiKeyEnvVars` in pi-ai): every name any version from 1.4.0 on reads, as a name an older or
 * newer Pi doesn't read only refuses a proxy it could have allowed. 1.5.1 added
 * `qwen-token-plan-individual-cn`; the per-plan Qwen variables come after 1.5.2 (on Pi's main
 * branch, not released yet). Anthropic's are in `PI_ANTHROPIC_CREDENTIAL_ENV`.
 */
const PI_KEY_ENV: Readonly<Record<string, string | readonly string[]>> = {
  "github-copilot": "COPILOT_GITHUB_TOKEN",
  "ant-ling": "ANT_LING_API_KEY",
  "qwen-token-plan": ["QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
  "qwen-token-plan-cn": ["QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
  "qwen-token-plan-individual": ["QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
  "qwen-token-plan-individual-cn": ["QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
  openai: "OPENAI_API_KEY",
  azure: "AZURE_OPENAI_API_KEY",
  nvidia: "NVIDIA_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  google: "GEMINI_API_KEY",
  "google-vertex": "GOOGLE_CLOUD_API_KEY",
  groq: "GROQ_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  xai: "XAI_API_KEY",
  typesafe: "TYPESAFE_API_KEY",
  radius: "RADIUS_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  "vercel-ai-gateway": "AI_GATEWAY_API_KEY",
  zai: "ZAI_API_KEY",
  "zai-coding-cn": "ZAI_CODING_CN_API_KEY",
  mistral: "MISTRAL_API_KEY",
  minimax: "MINIMAX_API_KEY",
  "minimax-cn": "MINIMAX_CN_API_KEY",
  moonshotai: "MOONSHOT_API_KEY",
  "moonshotai-cn": "MOONSHOT_API_KEY",
  huggingface: "HF_TOKEN",
  fireworks: "FIREWORKS_API_KEY",
  together: "TOGETHER_API_KEY",
  baseten: "BASETEN_API_KEY",
  opencode: "OPENCODE_API_KEY",
  "opencode-go": "OPENCODE_API_KEY",
  "kimi-coding": "KIMI_API_KEY",
  meta: "META_API_KEY",
  "cloudflare-workers-ai": "CLOUDFLARE_API_KEY",
  "cloudflare-ai-gateway": "CLOUDFLARE_API_KEY",
  xiaomi: "XIAOMI_API_KEY",
  "xiaomi-token-plan-cn": "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "xiaomi-token-plan-ams": "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "xiaomi-token-plan-sgp": "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
};

/**
 * The variables that give Pi's own login something of Anthropic's to send: a key or token, headers
 * the SDK adds to every request, or the federation rule Pi gets a token for when it has no key.
 */
const PI_ANTHROPIC_CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_FEDERATION_RULE_ID",
];

/**
 * Providers that Pi's `models.json` sends over plain `http://` through the proxy (remote for added
 * accounts, see `sentInTheClear`; anything not kept direct by no-proxy for login, see
 * `crossesInheritedProxy`) with a credential (`auth.json`, `models.json` `apiKey`/`headers`/
 * `authHeader`, or a key in the daemon's env or Paseo's Pi provider `env`).
 *
 * Added accounts check credentials inherited from CLI login (`auth.json` API keys via `piAuth`,
 * excluding sign-ins and Anthropic, which uses the account's own). `login=true` checks all
 * credentials including Anthropic's and sign-ins; unparseable `models.json` is refused for login (added
 * accounts receive none, see `syncPiFiles`).
 */
export async function clearTextProviders(login: boolean): Promise<string[]> {
  const auth = (await readPiOwnObject(join(mainPiDir(), "auth.json"))) ?? {};
  const modelsPath = join(mainPiDir(), "models.json");
  let models: unknown;
  try {
    models = await readPiOwnJson(modelsPath, true);
  } catch {
    if (login)
      throw new Error(
        `${modelsPath} doesn't parse, so Paseo Subscriptions can't tell whether a key there would cross the proxy over plain http://. Fix it before setting a proxy.`,
      );
  }
  const providers = isRecord(models) && isRecord(models.providers) ? models.providers : {};
  const env: Record<string, string | undefined> = { ...process.env, ...providerEnv("pi") };
  const inEnv = (name: string) =>
    (name === "anthropic" ? PI_ANTHROPIC_CREDENTIAL_ENV : [PI_KEY_ENV[name] ?? []].flat()).some((key) =>
      env[key]?.trim(),
    );
  // The login's proxy is also `httpProxy` in Pi's own settings, which a `pi` run from a terminal
  // applies without the plugin's no-proxy list, and Pi adds none of its own: so for the login, this
  // machine's addresses count too unless the no-proxy list keeps them direct.
  const clear = (value: unknown) =>
    typeof value === "string" && (login ? crossesInheritedProxy(value, env) : sentInTheClear(value));
  // Set to something: an empty key or header list, or `authHeader: false`, sends nothing.
  const set = (value: unknown) =>
    isRecord(value)
      ? Object.keys(value).length > 0
      : value !== undefined && value !== null && value !== false && value !== "";
  const carries = (entry: unknown) =>
    isRecord(entry) && ["apiKey", "headers", "authHeader"].some((key) => set(entry[key]));
  return Object.entries(providers)
    .filter(([name, config]) => {
      if ((name === "anthropic" && !login) || !isRecord(config)) return false;
      const list = Array.isArray(config.models) ? config.models.filter(isRecord) : [];
      const overrides = isRecord(config.modelOverrides) ? Object.values(config.modelOverrides) : [];
      const entry = auth[name];
      const stored = isRecord(entry) && (login || entry.type === "api_key");
      const shared = stored || inEnv(name) || carries(config) || overrides.some(carries);
      // A model sends what the provider carries, plus its own headers, to its own base URL or the provider's.
      return (
        list.some((model) => clear(model.baseUrl ?? config.baseUrl) && (shared || carries(model))) ||
        (clear(config.baseUrl) && shared)
      );
    })
    .map(([name]) => name);
}

/**
 * Whether requests to `baseUrl` would cross a proxy Paseo Subscriptions gives an added account unencrypted:
 * plain http:// to anywhere but the hosts that always stay direct (`REQUIRED_NO_PROXY`, which
 * Paseo Subscriptions puts in that account's no-proxy list; see `proxyVariables`). For a proxy Pi takes itself,
 * see `crossesInheritedProxy`.
 */
export function sentInTheClear(baseUrl: string | null): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return url.protocol === "http:" && !(REQUIRED_NO_PROXY as readonly string[]).includes(host);
  } catch {
    // An http:// base URL that doesn't parse still means clear text: true, so that a proxy
    // change a key would cross is refused. (Any other value that doesn't parse stays false.)
    return /^http:/i.test(baseUrl.trim());
  }
}

/** Whether `baseUrl` is plain http://, which any proxy it goes through can read. */
export function plainHttp(baseUrl: string | null): boolean {
  if (!baseUrl) return false;
  try {
    return new URL(baseUrl).protocol === "http:";
  } catch {
    return /^http:/i.test(baseUrl.trim());
  }
}

/** Where Anthropic's API and sign-in live; a proxy set for Pi must not be gone around for them. */
const PI_ANTHROPIC_DOMAINS = ["anthropic.com", "claude.ai", "claude.com"];

/**
 * The no-proxy list Paseo Subscriptions gives a Pi agent it sends through a proxy: the one in `env`, the agent's
 * environment otherwise, without anything that would send Anthropic's traffic, or `baseHost`'s, past
 * the proxy (`*`, or an entry like `.com`; see `withoutDomains`), plus this machine's addresses.
 */
export function piAgentNoProxy(env: Record<string, string | undefined>, baseHost: string | null = null): string {
  return withRequiredNoProxy(
    withoutDomains(noProxyFromEnv(env), baseHost ? [...PI_ANTHROPIC_DOMAINS, baseHost] : PI_ANTHROPIC_DOMAINS),
  );
}

/**
 * Whether a Pi process goes straight to `target` past a proxy it inherits. Only when both no-proxy
 * lists keep it direct: the one in `env`, as a `pi` run from a terminal reads it (as undici does:
 * `no_proxy` wherever it's set, even empty, else `NO_PROXY`), and the one Paseo Subscriptions gives its agents
 * (`piAgentNoProxy`), which drops `*` and entries like `.com`.
 */
export function piKeepsDirect(target: string, env: Record<string, string | undefined>): boolean {
  return bypassesProxy(env.no_proxy ?? env.NO_PROXY ?? null, target) && bypassesProxy(piAgentNoProxy(env), target);
}

/**
 * Whether requests to `baseUrl` would cross a proxy Pi takes from `httpProxy` or the environment
 * (`env`, the one Pi starts with) unencrypted: plain http:// that the no-proxy lists don't keep
 * direct (see `piKeepsDirect`). Pi adds nothing to the list a `pi` from a terminal reads, and undici,
 * which Pi sends its requests with, keeps no host direct without it, this machine included.
 */
export function crossesInheritedProxy(
  baseUrl: string | null,
  env: Record<string, string | undefined> = { ...process.env, ...providerEnv("pi") },
): boolean {
  return baseUrl !== null && plainHttp(baseUrl) && !piKeepsDirect(baseUrl, env);
}
