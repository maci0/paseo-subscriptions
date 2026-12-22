import { mkdir, readdir, readFile, realpath, rm, rmdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { ANTHROPIC_API, type ApiSummary, type LoginMethod } from "../../shared/model";
import { isRecord } from "../../shared/record";
import { keyHint } from "../../shared/text";
import { anthropicEgress, hostOf, TRACE_URL } from "../runtime/egress";
import { eachProcessEnvironment, homesInEnvironment } from "../runtime/home-processes";
import { availability } from "../runtime/run-command";
import {
  clearTextProviders,
  crossesInheritedProxy,
  normalizeBaseUrl,
  piAccountApi,
  piAgentNoProxy,
  piHomeHoldsAccount,
  piKeepsDirect,
  piLiteral,
  preparePiHome,
  readPiAccount,
  readPiAccountApi,
  readPiAccountForAgents,
  readPiOwnJson,
  writePiAccountApi,
  writePiAccountProxy,
} from "../storage/homes";
import { Mutex, readJson, timestampStamp, writeJsonAtomic, writeTextAtomic } from "../storage/json-file";
import { PI_LAUNCH_ENV, shellQuote } from "../storage/launchers";
import { dataDir, mainPiDir, shownPath } from "../storage/paths";
import { providerEnv } from "../storage/provider-config";
import { bypassesProxy, NO_PROXY_KEYS, PROXY_KEYS, proxyFromEnv } from "../storage/proxy-env";
import { describeError } from "../storage/redact";
import { forgetSyncs } from "../storage/sync-state";
import {
  type EnvPatch,
  type FamilyAdapter,
  type Identity,
  type LoginHandle,
  type ProxyState,
  type RedeemReply,
  spawnEnv,
  type TurnEvent,
  type UsageRead,
} from "./adapter";
import { providerCommand } from "./binaries";
import { detectPiSignOut } from "./limits";

function mainSettingsPath(): string {
  return join(mainPiDir(), "settings.json");
}

/**
 * `httpProxy` in Pi's own `settings.json`, which Pi applies when the environment names no proxy. Only
 * written when the user sets the CLI login's proxy from its card (see `writePiMainProxy`).
 */
async function settingsProxy(): Promise<string | null> {
  const settings = await readPiOwnJson(mainSettingsPath()).catch(() => undefined);
  return isRecord(settings) && typeof settings.httpProxy === "string" && settings.httpProxy.trim()
    ? settings.httpProxy.trim()
    : null;
}

/**
 * The CLI login's proxy as its agents may get it as launch variables, or null.
 * Setting it is refused while a key would cross it over plain http:// (see `writePiMainProxy`,
 * `Service.refuseClearTextFollowers`), but those inputs can change later: `models.json` edited, the
 * no-proxy list narrowed to `*`, an account added, or a proxy set before Paseo Subscriptions gave it
 * out. The checks rerun here; while one fails agents get no proxy variables, and Pi applies
 * `httpProxy` itself with the environment's no-proxy list. Unparseable `models.json` fails.
 */
async function allowedLoginProxy(settings: Promise<string | null>): Promise<string | null> {
  const proxy = await settings;
  if (!proxy) return null;
  const clear = await clearTextProviders(true).catch(() => null);
  if (clear === null || clear.length > 0) return null;
  return proxy;
}

/** `account` is an added account's, for one without its own proxy. */
async function loginProxyForAgents(
  account?: { key: string | null; baseUrl: string | null },
  allowed?: () => Promise<string | null>,
): Promise<string | null> {
  if (account?.key && crossesInheritedProxy(account.baseUrl)) return null;
  return allowed ? allowed() : allowedLoginProxy(settingsProxy());
}

/**
 * The folder Pi keeps the CLI login's sessions for `cwd` in: `sessions/--<cwd with / as ->--` in its
 * agent directory, as Pi names it (`getDefaultSessionDirPath`, 1.4.0 to 1.5.2). Pi names it after its
 * `process.cwd()`, which is the folder's real path (`/private/tmp/x` for `/tmp/x` on macOS).
 */
export async function piSessionDir(cwd: string): Promise<string> {
  const real = await realpath(cwd).catch(() => resolve(cwd));
  const safe = `--${real.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(mainPiDir(), "sessions", safe);
}

/** Whether Pi's sessions directory is set somewhere other than its default under the agent directory. */
async function sessionDirConfigured(cwd: string): Promise<boolean> {
  const fromEnv = providerEnv("pi").PI_CODING_AGENT_SESSION_DIR ?? process.env.PI_CODING_AGENT_SESSION_DIR;
  if (fromEnv?.trim()) return true;
  const settings = await Promise.all(
    [mainSettingsPath(), join(cwd, ".pi", "settings.json")].map((path) => readPiOwnJson(path).catch(() => undefined)),
  );
  return settings.some(
    (value) => isRecord(value) && typeof value.sessionDir === "string" && value.sessionDir.trim() !== "",
  );
}

/**
 * The variables that send a Pi process through `proxy`: all four proxy variables, so nothing it
 * inherits outranks it, and both no-proxy variables (Pi reads the lower-case one first), set to the
 * list it would otherwise have without the entries that would send Anthropic's traffic, or the
 * account's base URL's, past the proxy, plus localhost and 127.0.0.1 so a gateway on this machine
 * stays direct.
 */
function proxyVariables(proxy: string, baseUrl: string | null): Record<string, string> {
  const inherited = { ...process.env, ...providerEnv("pi") };
  const base = hostOf(baseUrl);
  const noProxy = piAgentNoProxy(inherited, base);
  const env: Record<string, string> = {};
  for (const key of PROXY_KEYS) env[key] = proxy;
  for (const key of NO_PROXY_KEYS) env[key] = noProxy;
  return env;
}

/**
 * The proxy an added account's Pi goes through without one of its own, and where that's set: the Pi
 * provider's `env` in Paseo's config over the daemon's environment, else `httpProxy` in Pi's own
 * settings, which the account shares. Null when it goes direct, or the no-proxy list sends `target`
 * past it.
 */
async function inheritedPiProxy(
  target = ANTHROPIC_API,
  account: { key: string | null; baseUrl: string | null } | null = null,
  lookups?: { settings(): Promise<string | null>; allowed(): Promise<string | null> },
): Promise<{ proxy: string; from: string } | null> {
  const provider = providerEnv("pi");
  const env: Record<string, string | undefined> = { ...process.env, ...provider };
  // Where its agents are given the CLI login's proxy as variables (see `PiAdapter.env`), it
  // outranks what they inherit, and `target` goes past it only where both lists keep it direct: the
  // environment's, which a `pi` started elsewhere applies to `httpProxy` in the account's settings,
  // and the one the agents get (see `proxyVariables`), which leaves out `*` and entries like `.com`.
  // `account` is an added account's (null for the CLI login, whose own proxy doesn't count here).
  if (account) {
    const given = await loginProxyForAgents(account, lookups?.allowed);
    if (given)
      return piKeepsDirect(target, env)
        ? null
        : { proxy: given, from: `the CLI login (httpProxy in ${shownPath(mainSettingsPath())})` };
  }
  // Otherwise Pi goes as without Paseo Subscriptions: the environment's proxy, else `httpProxy`, past
  // the environment's no-proxy list.
  if (bypassesProxy(env.no_proxy ?? env.NO_PROXY ?? null, target)) return null;
  for (const key of PROXY_KEYS) {
    const proxy = env[key]?.trim();
    if (proxy)
      return { proxy, from: key in provider ? "the Pi provider's env in Paseo's config" : "the daemon's environment" };
  }
  if (!account) return null;
  const own = await (lookups ? lookups.settings() : settingsProxy());
  return own ? { proxy: own, from: `httpProxy in ${shownPath(mainSettingsPath())}` } : null;
}

/**
 * The proxy a Pi process reaches `target` through, from the environment it starts with, else Pi's
 * `httpProxy` setting, then the no-proxy list; null when it goes direct.
 */
async function piProxyFor(env: Record<string, string | undefined>, target: string): Promise<string | null> {
  const proxy = proxyFromEnv(env) ?? (await settingsProxy());
  return proxy && !bypassesProxy(env.no_proxy ?? env.NO_PROXY ?? null, target) ? proxy : null;
}

// --------------------------------------------------------------------------- the CLI login's files
//
// Only ever written when the user changes the CLI login's key, base URL or proxy from its card:
// nothing else in Paseo Subscriptions writes Pi's own files.

function mainAuthPath(): string {
  return join(mainPiDir(), "auth.json");
}

function mainModelsPath(): string {
  return join(mainPiDir(), "models.json");
}

/** The base URL the CLI login's `models.json` sends Anthropic's requests to, if it sets one. */
async function mainAnthropicBaseUrl(): Promise<string | null> {
  return anthropicBaseUrl(await readPiOwnJson(mainModelsPath(), true).catch(() => undefined));
}

function anthropicBaseUrl(models: unknown): string | null {
  const providers = isRecord(models) && isRecord(models.providers) ? models.providers : {};
  const anthropic = isRecord(providers.anthropic) ? providers.anthropic : {};
  return typeof anthropic.baseUrl === "string" && anthropic.baseUrl.trim() ? anthropic.baseUrl.trim() : null;
}

/** The Anthropic API key Pi's own login keeps in its `auth.json`; null when it has none (or signs in to Anthropic with OAuth). */
async function mainAnthropicKey(): Promise<string | null> {
  const auth = await readPiOwnJson(mainAuthPath()).catch(() => undefined);
  const entry = isRecord(auth) ? auth.anthropic : undefined;
  return isRecord(entry) && entry.type === "api_key" && typeof entry.key === "string" && entry.key.trim()
    ? entry.key.trim()
    : null;
}

/** Pi's own login's Anthropic key (reduced to a hint) and base URL; null without an Anthropic API key. */
async function readMainPiApi(): Promise<ApiSummary | null> {
  const key = await mainAnthropicKey();
  if (!key) return null;
  return {
    keyHint: keyHint(key),
    baseUrl: await mainAnthropicBaseUrl(),
  };
}

const PI_BACKUPS = 5;
const PI_BACKUP_PATTERNS: Record<"auth" | "models" | "settings", RegExp> = {
  auth: /^pi-auth-\d{4}-\d{2}-\d{2}T[\d-]+Z\.json$/,
  models: /^pi-models-\d{4}-\d{2}-\d{2}T[\d-]+Z\.json$/,
  settings: /^pi-settings-\d{4}-\d{2}-\d{2}T[\d-]+Z\.json$/,
};

/**
 * Backs up one of Pi's own files before Paseo Subscriptions changes it, to its `backups/` (readable
 * only by you), keeping the last five of each.
 */
async function backUp(kind: "auth" | "models" | "settings", value: unknown): Promise<void> {
  const backups = join(dataDir(), "backups");
  await writeJsonAtomic(join(backups, `pi-${kind}-${timestampStamp(new Date())}.json`), value);
  const kept = (await readdir(backups)).filter((name) => PI_BACKUP_PATTERNS[kind].test(name)).sort();
  // Pruning old backups only costs space if it fails; log it instead of failing the change this backup guards.
  const overflow = Math.max(0, kept.length - PI_BACKUPS);
  await Promise.all(
    kept
      .slice(0, overflow)
      .map((name) =>
        rm(join(backups, name), { force: true }).catch((error: unknown) =>
          console.error(
            describeError(`[Paseo Subscriptions] could not prune an old Pi ${kind} backup: ${describeError(error)}`),
          ),
        ),
      ),
  );
}

/**
 * How long Pi's lock on one of its files may go untouched before it's taken for one a crash left.
 * Pi's own async lock on `auth.json` (refreshing a sign-in) counts as stale after 30 s and is only
 * touched every 15 s, so anything shorter could take a live one.
 */
const PI_LOCK_STALE_MS = 30_000;

/**
 * Runs `action` holding the lock Pi takes on `file` (`auth.json`, `settings.json`: proper-lockfile's
 * `<file>.lock` folder), so a Pi process writing it meanwhile doesn't write over the change, or the
 * other way round. For a file that's a link, Pi takes the lock beside the link (`auth.json` to
 * 1.5.0, `settings.json` still in 1.5.2) or beside the file it points to (`auth.json` from 1.5.1),
 * so both are held: whichever Pi runs is kept out.
 */
async function withPiLock<T>(file: string, action: () => Promise<T>): Promise<T> {
  // Not there yet when Pi has never run.
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  // Both named through the real folder, so a folder reached through a link isn't taken for two.
  const beside = join(await realpath(dirname(file)).catch(() => dirname(file)), basename(file));
  const real = await realpath(file).catch(() => beside);
  const locks = [...new Set([`${beside}.lock`, `${real}.lock`])];
  const held: string[] = [];
  try {
    for (const lock of locks) {
      try {
        await mkdir(lock);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // Only an age that was actually read may take a lock for a stale one: a failed stat
        // (permissions, the lock vanishing then returning) read as epoch 0 would break a live lock.
        const mtimeMs = (await stat(lock).catch(() => null))?.mtimeMs;
        if (mtimeMs === undefined || Date.now() - mtimeMs < PI_LOCK_STALE_MS)
          throw new Error(`Pi is writing ${shownPath(file)} right now. Try again in a moment.`);
        await rmdir(lock).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            console.warn(
              describeError(`[Paseo Subscriptions] could not remove Pi's stale lock for ${shownPath(file)}`),
              describeError(error),
            );
        });
        await mkdir(lock);
      }
      held.push(lock);
    }
    return await action();
  } finally {
    for (const lock of held.reverse())
      await rmdir(lock).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          console.warn(
            describeError(`[Paseo Subscriptions] could not release Pi's lock for ${shownPath(file)}`),
            describeError(error),
          );
      });
  }
}

/**
 * Writes one of Pi's own files where it really is (a link to it, from a dotfiles repository say, is
 * followed, not replaced). It keeps its permissions, except that a file holding a secret (a
 * key, or a proxy with a password) is never left readable by others: it's written 0600 or stricter.
 */
async function writePiFile(path: string, value: unknown, secret: boolean): Promise<void> {
  const real = await realpath(path).catch(() => path);
  const mode = (await stat(real).catch(() => null))?.mode;
  const kept = mode === undefined ? 0o600 : mode & 0o777;
  await writeJsonAtomic(real, value, { mode: secret ? kept & 0o600 : kept });
}

/** Whether a proxy URL holds a password (or a user name, which may be one). */
function hasCredentials(proxy: string): boolean {
  try {
    const url = new URL(proxy);
    return url.username !== "" || url.password !== "";
  } catch {
    return true;
  }
}

const mainWrites = new Mutex();

/**
 * Sets (or clears, with `null`) Pi's own login's proxy as `httpProxy` in its `settings.json`, which Pi
 * applies on that login while its environment names no proxy, and which added accounts without their
 * own proxy share. Paseo Subscriptions also gives it to Pi agents as variables (see `PiAdapter.env`).
 * As for an added account, a new proxy is refused while a key or sign-in it would carry goes over plain
 * http://, from wherever Pi takes it (see `clearTextProviders`), including to this machine unless the
 * no-proxy list keeps it direct: a terminal `pi` applies the setting without our variables, and Pi adds
 * nothing to that list. The file is backed up first and written under Pi's lock.
 */
async function writePiMainProxy(proxy: string | null): Promise<void> {
  await mainWrites.run(async () => {
    if (proxy && proxy !== (await settingsProxy())) {
      const exposed = await clearTextProviders(true);
      if (exposed.includes("anthropic")) {
        throw new Error(
          "Pi's own login sends its Anthropic key or sign-in over plain http://, which a proxy can read (Pi sends even this machine's addresses through it unless NO_PROXY lists them). Use an https:// base URL for Anthropic and its models (in Pi's models.json), or list that host in NO_PROXY, before setting a proxy.",
        );
      }
      if (exposed.length > 0) {
        throw new Error(
          `Pi's own models.json sends the key or sign-in for ${exposed.join(", ")} over plain http://, so a proxy could read it (Pi sends even this machine's addresses through it unless NO_PROXY lists them). Use https:// there, or list those hosts in NO_PROXY, before setting a proxy.`,
        );
      }
    }
    await withPiLock(mainSettingsPath(), async () => {
      const settings = await readPiOwnJson(await realpath(mainSettingsPath()).catch(() => mainSettingsPath()));
      if (settings !== undefined && !isRecord(settings))
        throw new Error(`${shownPath(mainSettingsPath())} isn't a JSON object`);
      if (settings === undefined && !proxy) return;
      const next: Record<string, unknown> = { ...(settings ?? {}) };
      if (proxy) next.httpProxy = proxy;
      else delete next.httpProxy;
      // Already as wanted (a retried set, or clearing an unset proxy): leave the file and its
      // backups alone, so running the same ask twice changes nothing the second time.
      if (settings && next.httpProxy === settings.httpProxy) return;
      if (settings) await backUp("settings", settings);
      await writePiFile(mainSettingsPath(), next, proxy !== null && hasCredentials(proxy));
    });
    // Added accounts with a proxy of their own have settings made from these.
    forgetSyncs();
  });
}

/** A base URL from `models.json` as `normalizeBaseUrl` spells it, to compare with a typed one; as it is when that refuses it. */
function sameSpelling(baseUrl: string | null): string | null {
  try {
    return baseUrl && normalizeBaseUrl(baseUrl);
  } catch {
    return baseUrl;
  }
}

/**
 * Sets the Anthropic API key (`null` keeps the current one) and base URL of Pi's own login, in Pi's
 * own files, which `pi` in a terminal reads too: `anthropic` in `auth.json` (an OAuth sign-in to
 * Anthropic there is replaced by the key) and `providers.anthropic.baseUrl` in `models.json` (taken
 * out for Anthropic's API). Each is backed up first; `auth.json` is written under Pi's lock and
 * never left readable by others. As for an added account, a kept key only goes where it went before.
 */
async function writeMainPiApi(config: { key: string | null; baseUrl: string | null }): Promise<void> {
  await mainWrites.run(async () => {
    const baseUrl = config.baseUrl?.trim() ? normalizeBaseUrl(config.baseUrl) : null;
    const typed = config.key?.trim() || null;
    const modelsPath = mainModelsPath();
    const previous = await readPiOwnJson(modelsPath, true).catch(() => null);
    if (previous !== undefined && !isRecord(previous))
      throw new Error(`${shownPath(modelsPath)} can't be read. Check the Anthropic base URL there by hand.`);
    const previousBase = sameSpelling(anthropicBaseUrl(previous));
    // Rewriting as plain JSON would lose the comments Pi allows.
    const models =
      previousBase === baseUrl
        ? undefined
        : await readJson(modelsPath).catch(() => {
            throw new Error(
              `${shownPath(modelsPath)} isn't plain JSON (it may have comments), so Paseo Subscriptions leaves it as it is. Change the Anthropic base URL there by hand.`,
            );
          });
    if (models !== undefined && !isRecord(models)) throw new Error(`${shownPath(modelsPath)} isn't a JSON object`);
    const authPath = mainAuthPath();
    await withPiLock(authPath, async () => {
      const auth = await readPiOwnJson(authPath);
      if (auth !== undefined && !isRecord(auth)) throw new Error(`${shownPath(authPath)} isn't a JSON object`);
      const current = auth?.anthropic;
      const kept =
        isRecord(current) && current.type === "api_key" && typeof current.key === "string" && current.key.trim()
          ? current.key.trim()
          : null;
      if (!(typed ?? kept)) throw new Error("Enter the API key");
      if (!typed && previousBase !== baseUrl)
        throw new Error("Enter the key again to use it with a different base URL");
      // Stored escaped, as an added account's is (see `piLiteral`), so Pi reads it as typed.
      const escaped = typed ? piLiteral(typed) : null;
      const nextKey = escaped !== kept ? escaped : null;
      if (nextKey && auth) await backUp("auth", auth);
      if (previousBase !== baseUrl) {
        if (models) await backUp("models", models);
        const next: Record<string, unknown> = { ...(models ?? {}) };
        const providers: Record<string, unknown> = isRecord(next.providers) ? { ...next.providers } : {};
        const anthropic: Record<string, unknown> = isRecord(providers.anthropic) ? { ...providers.anthropic } : {};
        if (baseUrl) anthropic.baseUrl = baseUrl;
        else delete anthropic.baseUrl;
        if (Object.keys(anthropic).length > 0) providers.anthropic = anthropic;
        else delete providers.anthropic;
        if (Object.keys(providers).length > 0) next.providers = providers;
        else delete next.providers;
        // The files have separate renames. Keep the old sign-in out while changing its destination.
        const restoreAuth = nextKey && auth && current !== undefined ? auth : null;
        try {
          if (restoreAuth) {
            const withoutAnthropic = { ...restoreAuth };
            delete withoutAnthropic.anthropic;
            await writePiFile(authPath, withoutAnthropic, true);
          }
          await writePiFile(modelsPath, next, false);
        } catch (error) {
          // A durable write can fail after rename. Restore the old key only at its old destination.
          const stillOld =
            restoreAuth &&
            (await readPiOwnJson(modelsPath, true).then(
              (value) => anthropicBaseUrl(value) === previousBase,
              () => false,
            ));
          if (stillOld) await writePiFile(authPath, restoreAuth, true);
          throw error;
        }
      }
      if (nextKey) {
        const entry = isRecord(current) && current.type === "api_key" ? { ...current } : {};
        await writePiFile(authPath, { ...(auth ?? {}), anthropic: { ...entry, type: "api_key", key: nextKey } }, true);
      }
    });
    forgetSyncs();
  });
}

// --------------------------------------------------------------------------- the account's script

/**
 * Writes the account's `zerosub.env`, read by its `pi-<account>.sh`: the proxy variables its agents get
 * in Paseo, so Pi from the script goes the same way whatever the shell exports. Without a proxy it only
 * says so, and the shell's settings stand, as the daemon's do for agents. Readable only by you (a proxy
 * can hold a password); written only on change.
 */
async function writeLaunchEnv(home: string, variables: Record<string, string>): Promise<void> {
  const lines = [
    "# Written by Paseo Subscriptions: the proxy and environment this account's Pi agents get in Paseo. Don't edit: it's rewritten when that changes.",
  ];
  for (const [key, value] of Object.entries(variables)) {
    // Only a plain POSIX name may become a shell line: a caller-supplied key like `X=1; rm -rf ~ #`
    // would otherwise run when the account's launcher sources this file.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    lines.push(`export ${key}=${shellQuote(value)}`);
  }
  const content = `${lines.join("\n")}\n`;
  const path = join(home, PI_LAUNCH_ENV);
  if ((await readFile(path, "utf8").catch(() => null)) === content) return;
  await writeTextAtomic(path, content, { durable: false, createParent: false });
}

// --------------------------------------------------------------------------- adapter

/**
 * The variables that would have an added account's agents send something other than its own key:
 * - the ones Pi reads Anthropic's key or token from (`getApiKeyEnvVars` in pi-ai);
 * - `ANTHROPIC_CUSTOM_HEADERS`, which the Anthropic SDK adds to every request after the key, so an
 *   `x-api-key` or `authorization` line there replaces it;
 * - the workload identity federation ones, which Pi uses for Anthropic when no key comes out
 *   (`getAnthropicFederation` in pi-ai) and would send the token it gets for them.
 * Blank is unset to both Pi and the SDK.
 */
const PI_ANTHROPIC_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_WORKSPACE_ID",
];

export async function piHomeEnv(home: string, cwd?: string): Promise<EnvPatch> {
  const patch: EnvPatch = { PI_CODING_AGENT_DIR: home };
  // Pi would send these to the account's base URL instead of or beside its own key. Always blanked:
  // they can come from the Pi provider's `env` in Paseo's config as well as the daemon's.
  for (const key of PI_ANTHROPIC_ENV) patch[key] = "";
  // Pi writes new sessions to its agent directory's `sessions` (the CLI login's, linked in), so the
  // file would be named through the account's home, and Paseo's resume path would vanish with the
  // account. Pi is given the CLI login's folder instead.
  if (cwd && !(await sessionDirConfigured(cwd))) patch.PI_CODING_AGENT_SESSION_DIR = await piSessionDir(cwd);
  return patch;
}

/**
 * The built-in Pi provider uses the CLI login's agent directory (~/.pi/agent by default).
 * Added accounts keep an Anthropic API key, optional base URL and proxy in their own
 * `PI_CODING_AGENT_DIR`, sharing the CLI login's sessions so threads survive account removal.
 */
export class PiAdapter implements FamilyAdapter {
  readonly family = "pi" as const;
  /** Pi reopens a session from its file, whichever account it runs on. */
  readonly portable = true;
  /** Pi reports no usage; this only keeps the "no usage" note from being asked for often. */
  readonly usageSpacingMs = 60 * 60_000;
  /** Pi's own login's Anthropic key and base URL can be changed from its card. */
  readonly mainApi = true;

  async env(home: string | null, session?: { cwd: string }): Promise<EnvPatch> {
    // The CLI login's `httpProxy` is also given as variables, this machine kept
    // direct (Pi applies the setting only while its environment names no proxy, and adds no no-proxy
    // list), only while the clear-text checks pass (see `loginProxyForAgents`). The directory is
    // cleared so an agent moved back from an added account doesn't keep running on its directory.
    if (!home) {
      const mainProxy = await loginProxyForAgents();
      return { PI_CODING_AGENT_DIR: null, ...(mainProxy ? proxyVariables(mainProxy, null) : {}) };
    }
    // Throws while the folder is being moved: routing then opens the agent on the CLI login rather
    // than on the account without its proxy (see `readPiAccountForAgents`).
    const account = await readPiAccountForAgents(home);
    const patch = await piHomeEnv(home, session?.cwd);
    // Variables, so nothing inherited outranks the account's own proxy.
    // Without one it goes through the CLI login's, given the same way, while the
    // clear-text checks pass (see `loginProxyForAgents`), with its base URL's host kept in the no-proxy
    // list: the checks treat a host that list keeps direct as direct (see `crossesInheritedProxy`), so
    // its agents must go direct to it too. Otherwise it inherits what the daemon and Pi's settings give.
    if (account.proxy) Object.assign(patch, proxyVariables(account.proxy, account.baseUrl));
    else {
      const mainProxy = await loginProxyForAgents(account);
      if (mainProxy) Object.assign(patch, proxyVariables(mainProxy, null));
    }
    return patch;
  }

  async available(): Promise<{ ok: boolean; detail: string | null }> {
    const { command, prefix } = await providerCommand("pi");
    return availability(command, [...prefix, "--version"], `${command} not found`, spawnEnv({}, this.family));
  }

  async prepareHome(home: string, wanted?: () => Promise<boolean>): Promise<void> {
    // The launch env is derived inside the home lock (`afterSync`), so a proxy edit landing while
    // this sync runs can't be undone in scripts by a derivation from the proxy before it.
    await preparePiHome(home, false, wanted, async () => {
      if (wanted && !(await wanted())) return;
      await this.writeLaunchEnv(home);
    });
  }

  /**
   * Brings the account's `zerosub.env` in step with the proxy its agents get, and the Anthropic
   * variables they get blanked (`PI_ANTHROPIC_ENV`), so nothing in a shell's environment stands in for
   * the account's key or goes along with it (see `writeLaunchEnv`).
   */
  private async writeLaunchEnv(home: string): Promise<void> {
    const patch = await this.env(home);
    const variables: Record<string, string> = {};
    for (const key of [...PI_ANTHROPIC_ENV, ...PROXY_KEYS, ...NO_PROXY_KEYS]) {
      const value = patch[key];
      if (typeof value === "string") variables[key] = value;
    }
    await writeLaunchEnv(home, variables);
  }

  /**
   * Which of `homes` a Pi process runs on right now (started with that `PI_CODING_AGENT_DIR`: by
   * Paseo, or its script in a terminal), so its home isn't moved under it (see `Service.placeHomes`).
   */
  async homesInUse(homes: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    if (homes.length === 0) return found;
    await eachProcessEnvironment((line) => {
      for (const home of homesInEnvironment(line, homes, ["PI_CODING_AGENT_DIR"])) found.add(home);
    });
    return found;
  }
  /** Everything a Pi account has is in its folder, so only the folder moves; its key says which one it is. */
  holdsAccount(home: string): Promise<boolean> {
    return piHomeHoldsAccount(home);
  }

  /**
   * The CLI login always counts as signed in: Pi picks a sign-in per model from everything it has.
   * An added account is signed in while it holds a key; a refused key is learned from a failed turn.
   */
  async identity(home: string | null): Promise<Identity> {
    const signedIn = home ? Boolean((await readPiAccount(home)).key) : true;
    return { signedIn, email: null, plan: null, organization: null, identity: null };
  }

  async usage(): Promise<UsageRead> {
    return {
      fetchedAt: new Date().toISOString(),
      windows: [],
      error: "Pi doesn't report usage.",
      cached: false,
      resets: null,
    };
  }

  async redeemReset(): Promise<RedeemReply> {
    return { outcome: "none", message: "Pi has no banked resets.", left: null };
  }

  api(home: string | null): Promise<ApiSummary | null> {
    return home ? readPiAccountApi(home) : readMainPiApi();
  }

  setApi(
    home: string | null,
    config: { key: string | null; baseUrl: string | null },
    wanted?: () => Promise<boolean>,
  ): Promise<void> {
    if (!home) return writeMainPiApi({ key: config.key, baseUrl: config.baseUrl });
    return writePiAccountApi(home, { key: config.key, baseUrl: config.baseUrl }, wanted, async () =>
      this.writeLaunchEnv(home),
    );
  }

  proxyState(home: string | null): Promise<ProxyState> {
    return this.accountViewReader().proxyState(home);
  }

  accountViewReader() {
    let settings: ReturnType<typeof settingsProxy> | undefined;
    let allowed: ReturnType<typeof allowedLoginProxy> | undefined;
    const lookups = {
      settings: () => (settings ??= settingsProxy()),
      allowed: () => (allowed ??= allowedLoginProxy(lookups.settings())),
    };
    const accounts = new Map<string, ReturnType<typeof readPiAccount>>();
    const accountSettings = (home: string) => {
      const pending = accounts.get(home);
      if (pending) return pending;
      const read = readPiAccount(home);
      accounts.set(home, read);
      return read;
    };
    return {
      proxyState: async (home: string | null): Promise<ProxyState> => {
        if (!home) {
          const own = await lookups.settings();
          return {
            own,
            file: own ? shownPath(mainSettingsPath()) : null,
            inherited: own ? null : await inheritedPiProxy(),
          };
        }
        const account = await accountSettings(home);
        return {
          own: account.proxy,
          file: null,
          inherited: account.proxy ? null : await inheritedPiProxy(account.baseUrl ?? ANTHROPIC_API, account, lookups),
        };
      },
      api: async (home: string | null) => (home ? piAccountApi(await accountSettings(home)) : readMainPiApi()),
    };
  }

  async setProxy(home: string | null, proxy: string | null, wanted?: () => Promise<boolean>): Promise<void> {
    if (!home) return writePiMainProxy(proxy);
    // What it would go through once its own is cleared: read now, as the account has it. The launch
    // env is derived inside the same home lock, so a sync queued behind this edit can't rewrite it
    // from the proxy before this one.
    await writePiAccountProxy(
      home,
      proxy,
      wanted,
      async (baseUrl) => inheritedPiProxy(baseUrl ?? ANTHROPIC_API, await readPiAccount(home)),
      async () => {
        await this.writeLaunchEnv(home);
      },
    );
  }

  /**
   * The address Anthropic sees an added account's requests come from, asked of Anthropic's own host
   * the way the account's Pi reaches it. Null for an account with another base URL (whatever is there
   * reaches Anthropic from its own address); for the CLI login that's an Anthropic base URL in its `models.json`.
   */
  async egress(home: string | null): Promise<{ ip: string; country: string | null } | null> {
    // The CLI login's is checked too, but only while a proxy is set on it (`httpProxy`), and
    // not while its `models.json` sends Anthropic's requests elsewhere. Without one nothing is sent.
    if (!home && !(await settingsProxy())) return null;
    const baseUrl = home ? (await readPiAccount(home)).baseUrl : await mainAnthropicBaseUrl();
    if (baseUrl && hostOf(baseUrl) !== hostOf(ANTHROPIC_API)) return null;
    const env: Record<string, string | undefined> = { ...process.env, ...providerEnv("pi") };
    for (const [key, value] of Object.entries(await this.env(home))) if (value !== null) env[key] = value;
    return await anthropicEgress(await piProxyFor(env, TRACE_URL));
  }

  async login(_home: string | null, _method: LoginMethod): Promise<LoginHandle> {
    throw new Error("Pi accounts use an Anthropic API key: add one with Add account, or change its key from its card.");
  }

  async logout(_home: string): Promise<void> {
    // The key lives in the home itself, which is deleted next.
  }

  /** Pi's accounts are billed per use or are the CLI login, so there's no account to move to on a limit. */
  detectLimit(_event: TurnEvent): null {
    return null;
  }

  detectSignOut(event: TurnEvent): string | null {
    return detectPiSignOut(event);
  }
}
