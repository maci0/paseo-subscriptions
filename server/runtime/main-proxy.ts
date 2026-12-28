import { readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../../shared/record";
import {
  keepPreviousCopyLogged,
  listDirectoryNames,
  Mutex,
  parseJson,
  pruneToNewest,
  readJson,
  readJsonOrKeptCopy,
  readRecoverableJson,
  readText,
  timestampStamp,
  writeJsonAtomic,
  writeTextAtomic,
} from "../storage/json-file";
import { dataDir, mainClaudeDir, shownPath } from "../storage/paths";
import { providerEnv } from "../storage/provider-config";
import {
  bypassesProxy,
  NO_PROXY_KEYS,
  noProxyFromEnv,
  PROXY_KEYS,
  proxyFromEnv,
  withClaudeNoProxy,
  withoutClaudeDomains,
} from "../storage/proxy-env";
import { describeError } from "../storage/redact";
import { forgetSyncs } from "../storage/sync-state";

/**
 * Where the CLI login's proxy set in Paseo Subscriptions is kept while `~/.claude/settings.json` sets
 * none. Every account's settings are made from that file, so the proxy isn't added to it: the CLI
 * login's sessions and the CLI processes started for it get environment variables instead (see
 * `mainProxyEnv`). When the file sets a proxy, Claude Code applies it over those variables, so the
 * proxy is changed there instead (see `writeMainProxy`).
 */
export function mainProxyPath(): string {
  return join(dataDir(), "cli-login.json");
}

async function readSavedProxy(): Promise<string | null> {
  // Without its kept copy, a damaged file would send the CLI login out with no proxy.
  const saved = await readJsonOrKeptCopy(mainProxyPath());
  const proxy =
    saved && typeof saved === "object" && "proxy" in saved && typeof saved.proxy === "string" ? saved.proxy.trim() : "";
  return proxy || null;
}

function mainSettingsPath(): string {
  return join(mainClaudeDir(), "settings.json");
}

/** Main's settings path for display, under `~` when in the home folder. */
function mainSettingsName(): string {
  return shownPath(mainSettingsPath());
}

/** Main's settings files already reported unreadable, so each is logged once, not per session. */
const unreadableSettings = new Set<string>();

/** Backups kept of main's settings from before Paseo Subscriptions changed them. */
const SETTINGS_BACKUPS = 5;
const SETTINGS_BACKUP = /^claude-settings-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/;

/** The newest readable backup of main's settings, used while the file itself doesn't parse. */
async function newestSettingsBackup(): Promise<Record<string, unknown> | null> {
  const backups = join(dataDir(), "backups");
  // `listDirectoryNames` throws on anything but a missing folder: an unreadable backups folder
  // is not an empty one, and the caller logs the loss instead of going without the env silently.
  const names = (await listDirectoryNames(backups))
    .filter((name) => SETTINGS_BACKUP.test(name))
    .sort()
    .reverse();
  for (const name of names) {
    const saved = await readRecoverableJson(join(backups, name));
    if (isRecord(saved)) return saved;
  }
  return null;
}

/**
 * `env` from `~/.claude/settings.json`. On parse error, falls back to the newest settings backup,
 * with its proxy replaced by the last one the plugin wrote (none after it was cleared or while
 * `cli-login.json` has one; the backup's own if the record is from 2.28.0 or earlier). Without a backup, returns `{}` and logs once so CLI login keeps its saved proxy.
 */
export async function mainSettingsEnv(): Promise<Record<string, string>> {
  const path = mainSettingsPath();
  const unreadable = (why: string): Record<string, string> => {
    if (!unreadableSettings.has(path)) {
      unreadableSettings.add(path);
      console.error(
        describeError(`[Paseo Subscriptions] ${why}; its env sets no proxy for the CLI login until it's fixed`),
      );
    }
    return {};
  };
  let settings: unknown;
  let fromBackup = false;
  try {
    settings = await readJson(path);
  } catch (error) {
    // A corrupt file restores from the newest settings backup instead of losing the env. A
    // backup that can't be listed is reported the same way, not thrown past this function's
    // callers, which read the env on every session.
    try {
      settings = await newestSettingsBackup();
    } catch (backupError) {
      return unreadable(
        `${describeError(error)}; its newest settings backup couldn't be read (${describeError(backupError)})`,
      );
    }
    if (!settings) return unreadable(describeError(error));
    fromBackup = true;
  }
  if (settings !== undefined && !isRecord(settings)) return unreadable(`${shownPath(path)} is not a JSON object`);
  unreadableSettings.delete(path);
  if (settings === undefined) return {};
  const strings: Record<string, string> = {};
  if (isRecord(settings.env))
    for (const [key, value] of Object.entries(settings.env)) if (typeof value === "string") strings[key] = value;
  if (fromBackup) {
    const record = await readJsonOrKeptCopy(noProxyRecordPath()).catch(() => null);
    const wrote = isRecord(record) && typeof record.proxy === "string" ? record.proxy : null;
    const saved = await readSavedProxy().catch(() => null);
    // 2.28.0 and earlier recorded no proxy: the backup's is the last one known.
    if (saved || wrote || record === undefined) for (const key of PROXY_KEYS) delete strings[key];
    if (wrote && !saved) for (const key of PROXY_KEYS) strings[key] = wrote;
  }
  return strings;
}

/**
 * The no-proxy variables in `settingsEnv` that send Anthropic or Claude traffic past any proxy.
 * Entries Paseo Subscriptions adds itself (see `withClaudeNoProxy`) don't count: its list includes
 * Claude's updater host, which mustn't stop the proxy being changed.
 */
function bypassingClaude(settingsEnv: Readonly<Record<string, string>>): string[] {
  return NO_PROXY_KEYS.filter((key) => {
    const list = settingsEnv[key];
    return list !== undefined && withClaudeNoProxy(withoutClaudeDomains(list)) !== withClaudeNoProxy(list);
  });
}

/**
 * Why the CLI login can't get a proxy: main's settings put Anthropic or Claude on a no-proxy list,
 * which Claude Code applies over the plugin's. Null when it can.
 */
export async function mainProxyBlock(env = mainSettingsEnv()): Promise<string | null> {
  const keys = bypassingClaude(await env);
  if (keys.length === 0) return null;
  return `${mainSettingsName()} sets ${keys.join(" and ")} in its env with Anthropic or Claude on it, so Claude Code goes around any proxy for them. Take those entries out there first.`;
}

/**
 * The CLI login's own proxy: main's settings' (which Claude Code applies over all else), with `file`
 * naming them; else the one set in Paseo Subscriptions. Null when inherited.
 */
export async function readMainProxy(env = mainSettingsEnv()): Promise<{ proxy: string | null; file: string | null }> {
  const inSettings = proxyFromEnv(await env);
  if (inSettings) return { proxy: inSettings, file: mainSettingsName() };
  return { proxy: await readSavedProxy(), file: null };
}

/**
 * Records main's settings' no-proxy variables from before Paseo Subscriptions wrote its list with a
 * proxy, to restore them when the proxy is cleared (see `writeProxyToMainSettings`), plus that list and
 * the proxy.
 */
function noProxyRecordPath(): string {
  return join(dataDir(), "cli-login-no-proxy.json");
}

/**
 * Main's settings' (`env`) no-proxy variables before the plugin's list: the recorded ones
 * where that list remains, else the current value (edited manually since, say).
 */
async function noProxyBefore(env: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const recordPath = noProxyRecordPath();
  const record = await readJsonOrKeptCopy(recordPath).catch((error: unknown) => {
    console.error(
      describeError(`[Paseo Subscriptions] ${describeError(error)}; the CLI login's previous no-proxy values are lost`),
    );
    return undefined;
  });
  const wrote = isRecord(record) && typeof record.wrote === "string" ? record.wrote : null;
  const recorded = isRecord(record) && isRecord(record.before) ? record.before : {};
  const before: Record<string, unknown> = {};
  for (const key of NO_PROXY_KEYS) {
    const had = wrote !== null && env[key] === wrote ? recorded[key] : env[key];
    if (had !== undefined) before[key] = had;
  }
  return before;
}

/**
 * Sets the proxy variables in main's settings (all four to `proxy`, or none with `null`), leaving
 * the rest unchanged. A proxy brings the plugin's no-proxy list; clearing it restores the
 * file's previous no-proxy variables. Writes to the real path, so a symlinked settings file
 * (dotfiles, say) stays linked, with its permissions. The old file is first copied to `backups/`.
 */
async function writeProxyToMainSettings(proxy: string | null): Promise<void> {
  const path = await realpath(mainSettingsPath());
  const text = await readFile(path, "utf8");
  let settings: unknown;
  try {
    settings = parseJson(text, path);
  } catch {
    throw new Error(`${mainSettingsName()} isn't valid JSON`);
  }
  if (!isRecord(settings)) throw new Error(`${mainSettingsName()} is not a JSON object`);
  const env: Record<string, unknown> = isRecord(settings.env) ? { ...settings.env } : {};
  const before = await noProxyBefore(env);
  for (const key of PROXY_KEYS) {
    if (proxy) env[key] = proxy;
    else delete env[key];
  }
  let noProxy: string | null = null;
  if (proxy) {
    const stringEnv = Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
    // Written here, it outranks inherited lists, so it includes them.
    noProxy = withClaudeNoProxy(
      withoutClaudeDomains(noProxyFromEnv({ ...process.env, ...providerEnv("claude"), ...stringEnv })),
    );
    for (const key of NO_PROXY_KEYS) env[key] = noProxy;
  } else {
    for (const key of NO_PROXY_KEYS) {
      if (key in before) env[key] = before[key];
      else delete env[key];
    }
  }

  const backups = join(dataDir(), "backups");
  await writeJsonAtomic(join(backups, `claude-settings-${timestampStamp(new Date())}.json`), settings);
  const kept = (await readdir(backups)).filter((name) => SETTINGS_BACKUP.test(name)).sort();
  await pruneToNewest(backups, kept, SETTINGS_BACKUPS);

  // Recorded first, so the file never holds the plugin's list without a record of what it replaced.
  const record = noProxy ? await readText(noProxyRecordPath()).catch(() => undefined) : undefined;
  if (noProxy) {
    await keepPreviousCopyLogged(noProxyRecordPath());
    await writeJsonAtomic(noProxyRecordPath(), { before, wrote: noProxy, proxy });
  }
  const { mode } = await stat(path);
  // Claude Code can save the file (`/model`, a permission) during the writes above.
  if ((await readFile(path, "utf8")) !== text) {
    if (record !== undefined) await writeTextAtomic(noProxyRecordPath(), record);
    else if (noProxy) await rm(noProxyRecordPath(), { force: true });
    return writeProxyToMainSettings(proxy);
  }
  await writeJsonAtomic(path, { ...settings, env }, { mode: mode & 0o777 });
  if (!noProxy) await rm(noProxyRecordPath(), { force: true });
  // Every added home's settings are made from main's: have the next sync remake them.
  forgetSyncs();
}

const writes = new Mutex();

/**
 * Sets (or clears, with `null`) the CLI login's proxy: in main's settings when they set one (then
 * also used by every account without its own, and `claude` in a terminal), else in Paseo
 * Subscriptions's own file. Refused while main's settings send Anthropic past any proxy (see
 * `mainProxyBlock`).
 */
export function writeMainProxy(proxy: string | null): Promise<void> {
  return writes.run(async () => {
    const env = mainSettingsEnv();
    const block = proxy ? await mainProxyBlock(env) : null;
    if (block) throw new Error(block);
    if (proxyFromEnv(await env)) {
      await writeProxyToMainSettings(proxy);
      await rm(mainProxyPath(), { force: true });
      return;
    }
    if (proxy) {
      await keepPreviousCopyLogged(mainProxyPath());
      await writeJsonAtomic(mainProxyPath(), { proxy });
    } else await rm(mainProxyPath(), { force: true });
    // CLI login's homes in other config folders include this proxy in their settings.
    forgetSyncs();
  });
}

/**
 * Env the CLI login starts with for the proxy set in Paseo Subscriptions; empty without one or while
 * main's settings set a proxy (Claude Code would use theirs) and can be read. All four proxy variables, so nothing
 * inherited outranks it, and the no-proxy list it would otherwise have (daemon environment, the
 * Claude provider's `env` in Paseo's config, main's settings) minus entries sending Anthropic or
 * Claude traffic past it, plus localhost, 127.0.0.1 and `downloads.claude.ai`, as for an account's
 * own proxy (see `accountSettings` in server/storage/homes.ts).
 */
export async function mainProxyEnv(env = mainSettingsEnv()): Promise<Record<string, string>> {
  const settings = await env;
  const inSettings = proxyFromEnv(settings);
  // Claude Code skips a settings file that doesn't parse, so then its sessions need the proxy here.
  if (inSettings && (await readJson(mainSettingsPath()).then(Boolean, () => false))) return {};
  const proxy = inSettings ?? (await readSavedProxy());
  if (!proxy) return {};
  const noProxy = withClaudeNoProxy(
    withoutClaudeDomains(noProxyFromEnv({ ...process.env, ...providerEnv("claude"), ...settings })),
  );
  const patch: Record<string, string> = {};
  for (const key of PROXY_KEYS) patch[key] = proxy;
  for (const key of NO_PROXY_KEYS) patch[key] = noProxy;
  return patch;
}

/**
 * The proxy an account's Claude Code reaches Anthropic through when it has none of its own, and
 * where that's set: main's settings, which every added account's are made from, over the Claude
 * provider's `env` in Paseo's config, over the daemon's environment. For the CLI login (`main`),
 * a proxy in main's settings is its own, so only the other two count. Null when it goes direct.
 */
export async function inheritedClaudeProxy(
  main = false,
  settingsEnv = mainSettingsEnv(),
): Promise<{ proxy: string; from: string } | null> {
  const provider = providerEnv("claude");
  const source = await settingsEnv;
  const settings = main && proxyFromEnv(source) ? { ...source } : source;
  // As if the CLI login's own proxy were removed from main's settings.
  if (settings !== source) for (const key of PROXY_KEYS) delete settings[key];
  const env: Record<string, string | undefined> = { ...process.env, ...provider, ...settings };
  // Claude Code's order: the first proxy variable set wins.
  const key = PROXY_KEYS.find((name) => env[name]?.trim());
  const proxy = key && env[key]?.trim();
  if (!key || !proxy || bypassesProxy(noProxyFromEnv(env), "https://api.anthropic.com")) return null;
  const from =
    key in settings
      ? mainSettingsName()
      : key in provider
        ? "the Claude provider's env in Paseo's config"
        : "the daemon's environment";
  return { proxy, from };
}
