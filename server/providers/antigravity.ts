import { spawn } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, utimes } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ApiSummary, LoginMethod, UsageWindow } from "../../shared/model";
import { fold, keyHint, truncateTail, usedPercent } from "../../shared/text";
import { armLoginTimeout, cancelChild, run, stripAnsi, urlFromOutput } from "../runtime/run-command";
import { ANTIGRAVITY_GATEWAY_FILE } from "../storage/account-files";
import type { ApiConfig } from "../storage/api-config";
import { normalizeBaseUrl, withHome } from "../storage/homes";
import { readJson, writeJsonAtomic } from "../storage/json-file";
import {
  NO_PROXY_KEYS,
  noProxyFromEnv,
  normalizeProxy,
  PROXY_KEYS,
  withoutDomains,
  withRequiredNoProxy,
} from "../storage/proxy-env";
import { describeError } from "../storage/redact";
import { parseProviderTime } from "../usage/readings";
import {
  type EnvPatch,
  type FamilyAdapter,
  type Identity,
  type LoginHandle,
  ProgressEmitter,
  type ProxyState,
  type RedeemReply,
  spawnEnv,
  type TurnEvent,
  type UsageRead,
} from "./adapter";
import { antigravityBinary } from "./binaries";
import { ANTIGRAVITY_AUTH_ENV } from "./families";
import { detectAntigravityLimit, detectAntigravitySignOut } from "./limits";

const unsupported = "Isolated Antigravity accounts are supported on Linux.";
const signInPrompt = /please sign in|authentication required|not signed in/i;
const invalidGrant = /oauth2:\s*["']invalid_grant["']/i;
const gatewayOnly = "Set a proxy on an Antigravity gateway account.";

/** A gateway account's settings (mode 600 in its 0700 home). The key goes only to `baseUrl`. */
interface GatewayAccount {
  baseUrl: string;
  key: string;
  proxy: string | null;
}

/** The home's gateway settings; null when it has none. Throws on an unreadable or invalid file. */
async function readGateway(home: string): Promise<GatewayAccount | null> {
  const raw = await readJson(join(home, ANTIGRAVITY_GATEWAY_FILE));
  if (raw === undefined) return null;
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const key = typeof value?.key === "string" ? value.key.trim() : "";
  const stored = typeof value?.baseUrl === "string" ? value.baseUrl : "";
  const proxy = typeof value?.proxy === "string" && value.proxy ? normalizeProxy(value.proxy) : null;
  let baseUrl: string;
  try {
    baseUrl = normalizeAntigravityGatewayUrl(stored);
  } catch {
    throw new Error(`${home} has no readable ${ANTIGRAVITY_GATEWAY_FILE}`);
  }
  if (!key || /[\r\n]/.test(key)) throw new Error(`${home} has no readable ${ANTIGRAVITY_GATEWAY_FILE}`);
  return { baseUrl, key, proxy };
}

function writeGateway(home: string, gateway: GatewayAccount): Promise<void> {
  return writeJsonAtomic(join(home, ANTIGRAVITY_GATEWAY_FILE), gateway, { mode: 0o600 });
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || (isIPv4(hostname) && hostname.startsWith("127."));
}

/** A Gemini-compatible gateway's base URL: https://, or http:// on this machine only. Drops a trailing `/v1beta`. */
export function normalizeAntigravityGatewayUrl(input: string | null | undefined): string {
  if (!input?.trim()) throw new Error("Enter the Gemini-compatible gateway's base URL.");
  const value = normalizeBaseUrl(input);
  const { protocol, hostname } = new URL(value);
  if (protocol === "http:" && !isLoopback(hostname))
    throw new Error("Use https:// for a gateway outside this machine.");
  return value.replace(/\/v1beta$/, "");
}

function forcesTokenFile(env: NodeJS.ProcessEnv): boolean {
  const flag = env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE?.trim().toLowerCase();
  return flag === "1" || flag === "true";
}

function usesTokenFile(env: NodeJS.ProcessEnv): boolean {
  return forcesTokenFile(env) || Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
}

function tokenFile(env: NodeJS.ProcessEnv): string {
  return join(env.HOME || homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

/** A failed lookup leaves the presence of a sign-in unknown. */
async function signInStoreIsEmpty(env: NodeJS.ProcessEnv, isolated: boolean): Promise<boolean> {
  try {
    await lstat(tokenFile(env));
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  if (isolated || forcesTokenFile(env)) return true;
  // The CLI login can fall back between the file and desktop keyring.
  // SearchItems reports locked entries too, without unlocking the keyring or reading secrets.
  const result = await run(
    "gdbus",
    [
      "call",
      "--session",
      "--dest",
      "org.freedesktop.secrets",
      "--object-path",
      "/org/freedesktop/secrets",
      "--method",
      "org.freedesktop.Secret.Service.SearchItems",
      "{'service': 'gemini', 'username': 'antigravity'}",
    ],
    { env, timeoutMs: 3_000 },
  );
  return result.code === 0 && result.stdout.trim() === "(@ao [], @ao [])";
}

/** Whether Google refuses the saved sign-in: agy only says so in its log, and prints its sign-in prompt. */
async function signInRefused(command: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const directory = await mkdtemp(join(tmpdir(), "paseo-agy-log-"));
  try {
    const file = join(directory, "cli.log");
    await run(command, ["--log-file", file, "models"], { env, timeoutMs: 20_000 });
    return invalidGrant.test(await readFile(file, "utf8").catch(() => ""));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * The email in agy's stored sign-in; null for an enterprise one, which can cover several organizations
 * and so matches nothing. Undefined when it can't be read.
 */
export function antigravityEmail(raw: string): string | null | undefined {
  try {
    // A UTF-8 BOM (token file edited on Windows) is not part of the JSON text, as in `parseJson`.
    const auth = JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw) as {
      auth_method?: unknown;
      id_token_email?: unknown;
    } | null;
    const email = typeof auth?.id_token_email === "string" ? fold(auth.id_token_email.trim()) : "";
    if (auth?.auth_method === "enterprise") return null;
    return auth?.auth_method === "consumer" && /^[^\s@]+@[^\s@]+$/.test(email) ? email : undefined;
  } catch {
    return undefined;
  }
}

async function cliSettings(env: NodeJS.ProcessEnv) {
  const file = join(env.HOME || homedir(), ".gemini", "antigravity-cli", "settings.json");
  return (await readJson(file)) as { auth?: { type?: unknown }; modelProvider?: unknown } | null | undefined;
}

/**
 * Whether agy runs on something billed per use instead of its saved sign-in: Google's application default
 * credentials, a gateway, or the Gemini key its settings select. A Gemini key or Google credentials in the
 * environment change nothing without such a setting.
 */
async function billedPerUse(env: NodeJS.ProcessEnv): Promise<boolean> {
  if (env.AGY_ADC_AUTH || env.AGY_LLM_GATEWAY_URL) return true;
  const settings = await cliSettings(env);
  return Boolean(settings?.modelProvider || (settings?.auth?.type === "gemini-api-key" && env.GEMINI_API_KEY));
}

async function signedInEmail(env: NodeJS.ProcessEnv): Promise<string | null | undefined> {
  const type = (await cliSettings(env))?.auth?.type;
  // agy falls back to the saved sign-in where the selected key is missing.
  if (type && type !== "oauth-personal" && type !== "gemini-api-key") return null;
  // Use agy's current store. An SSH login and the desktop login can belong to different accounts.
  if (usesTokenFile(env)) {
    return antigravityEmail(await readFile(tokenFile(env), "utf8"));
  }
  const secret = await run("secret-tool", ["lookup", "service", "gemini", "username", "antigravity"], {
    env,
    timeoutMs: 3_000,
  });
  return secret.code === 0 ? antigravityEmail(secret.stdout) : undefined;
}

/** Only ACP reports the consumer tier. Keep its empty session and project files out of the user's history. */
async function readTier(command: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const cwd = await mkdtemp(join(tmpdir(), "paseo-agy-tier-"));
  try {
    const isolated = { ...env, HOME: cwd };
    if (usesTokenFile(env)) {
      const file = tokenFile(isolated);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await symlink(tokenFile(env), file);
    }
    const request = (id: number, method: string, params: object) =>
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    let step = 1;
    let plan: string | null = null;
    const result = await run(command, ["acp", "--disable-telemetry", "--include-default-customizations=false"], {
      cwd,
      env: isolated,
      timeoutMs: 12_000,
      input: request(1, "initialize", {
        protocolVersion: 1,
        clientCapabilities: { _meta: { antigravity: { tier: true } } },
      }),
      reply(line) {
        if (!line.trim()) return;
        const message = JSON.parse(line);
        if (message.id !== step || message.method) return;
        const reply = message.result;
        const { _meta: meta } = (step === 1 ? reply?.agentCapabilities : reply) ?? {};
        const tier = meta?.antigravity?.tier;
        if (step === 1 && tier === true) {
          step++;
          return request(2, "session/new", { cwd, mcpServers: [] });
        }
        if (step === 2 && typeof reply?.sessionId === "string") {
          const name = tier?.name;
          if (typeof name === "string" && /^[\p{L}\p{N} .+()-]{1,50}$/u.test(name)) plan = name.trim() || null;
          step++;
          return request(3, "session/close", { sessionId: reply.sessionId });
        }
        return null;
      },
    });
    return result.code === 0 ? plan : null;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function parseAgyCredits(output: string): number | undefined {
  try {
    const body = JSON.parse(output);
    if (body?.status !== "SUCCESS" || body.command?.name !== "credits") return;
    const balance = body.command.data?.remaining_credits;
    if (Number.isFinite(balance) && balance >= 0) return balance;
    const match = /^Remaining credits\t(\d+)$/m.exec(body.response);
    if (match && Number.isSafeInteger(Number(match[1]))) return Number(match[1]);
  } catch {
    // No usable balance parsed.
  }
  return undefined;
}

export function parseAntigravityUsage(output: string): UsageWindow[] {
  let body: unknown;
  try {
    body = JSON.parse(output);
  } catch {
    return [];
  }
  if (!body || typeof body !== "object" || !("response" in body) || typeof body.response !== "string") return [];
  const windows = new Map<string, UsageWindow>();
  for (const line of body.response.split("\n")) {
    const [group, period, remaining, reset] = line.trim().split("\t");
    if (
      !group ||
      !/^(Weekly|Five Hour) Limit Remaining$/.test(period ?? "") ||
      !remaining ||
      !/^-?\d{1,3}(?:\.\d+)?%$/.test(remaining)
    )
      continue;
    const used = usedPercent(100 - Number(remaining.slice(0, -1)));
    if (used === null) continue;
    const span = period === "Weekly Limit Remaining" ? "Weekly" : "5-hour";
    // NFC the group first, as Claude's `str()` does for its scoped windows: an NFD spelling
    // would mint a different window id, and the id is the quota-ceiling key.
    const groupName = group.normalize("NFC");
    const key = groupName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    if (!key) continue;
    const id = `agy-${key}-${span.toLowerCase()}`;
    const resets = parseProviderTime(reset ?? "");
    windows.set(id, {
      id,
      label: `${span} · ${groupName}`,
      usedPercent: used,
      resetsAt: Number.isFinite(resets) ? new Date(resets).toISOString() : null,
    });
  }
  return [...windows.values()];
}

/** Paseo's Antigravity provider wraps the native conversation ID in its persistence token. */
export function antigravityConversationId(sessionId: string): string | null {
  if (!sessionId.startsWith("plugin:")) return sessionId;
  try {
    const value = JSON.parse(sessionId.slice("plugin:".length)) as {
      version?: number;
      data?: { conversationId?: unknown; sessionId?: unknown };
    } | null;
    const id = value?.data?.conversationId ?? value?.data?.sessionId;
    return value?.version === 1 && typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

/** Snapshot a single conversation without sharing either login's profile. */
export async function copyAntigravityConversation(
  id: string,
  from: string | null,
  to: string | null,
): Promise<boolean> {
  if (process.platform !== "linux" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return false;
  if ((from ?? homedir()) === (to ?? homedir())) return false;
  const directory = join(to ?? homedir(), ".gemini", "antigravity-cli", "conversations");
  const src = join(from ?? homedir(), ".gemini", "antigravity-cli", "conversations", `${id}.db`);
  const dest = join(directory, `${id}.db`);
  const source = await conversationFile(src);
  if (!source?.isFile()) return false;
  const existing = await conversationFile(dest);
  const wal = await conversationFile(`${src}-wal`);
  const freshness = Math.max(source.mtimeMs, wal?.mtimeMs ?? 0);
  if (
    existing &&
    (!existing.isFile() ||
      (existing.size > 0 && existing.mtimeMs > freshness) ||
      (existing.dev === source.dev && existing.ino === source.ino))
  )
    return false;
  if (await conversationInUse(dest)) return false;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(directory, ".zerosub-"));
  try {
    const backup = join(temporary, "conversation.db");
    const backupSql = backup.replaceAll("'", "''");
    const result = await run(
      "sqlite3",
      [
        "-batch",
        "-bail",
        "-init",
        "/dev/null",
        "-cmd",
        ".timeout 5000",
        // Read-only SQLite leaves empty WAL sidecars behind, blocking a switch back. Never create a missing source.
        `${pathToFileURL(src).href}?mode=rw`,
        `VACUUM INTO '${backupSql}'; ATTACH '${backupSql}' AS snapshot;
         SELECT 1 FROM snapshot.sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' LIMIT 1;`,
      ],
      { timeoutMs: 8_000 },
    );
    // SQLite accepts zero-byte and schema-less files. Keep the existing conversation in that case.
    if (result.code !== 0 || result.stdout.trim() !== "1") return false;
    await chmod(backup, 0o600);
    await utimes(backup, source.atime, new Date(Math.floor(freshness)));
    if (await conversationInUse(dest)) return false;
    if (existing) {
      const latest = await lstat(dest);
      if (
        latest.dev !== existing.dev ||
        latest.ino !== existing.ino ||
        latest.mtimeMs !== existing.mtimeMs ||
        latest.ctimeMs !== existing.ctimeMs
      )
        return false;
      await rename(backup, dest);
    } else {
      await link(backup, dest);
    }
    return true;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function conversationFile(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function conversationInUse(path: string): Promise<boolean> {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (await conversationFile(path + suffix)) return true;
  }
  return false;
}

export class AntigravityAdapter implements FamilyAdapter {
  readonly family = "antigravity" as const;
  readonly portable = false;
  readonly usageSpacingMs = 20_000;

  async env(home: string | null): Promise<EnvPatch> {
    if (!home) return {};
    if (process.platform !== "linux") throw new Error(unsupported);
    // Linux agy uses an account-specific token file in SSH mode instead of the shared desktop keyring.
    const env: EnvPatch = {
      HOME: home,
      SSH_CONNECTION: "paseo",
      ...Object.fromEntries(ANTIGRAVITY_AUTH_ENV.map((key) => [key, ""])),
    };
    const gateway = await readGateway(home);
    if (!gateway) return env;
    env.AGY_LLM_GATEWAY_URL = gateway.baseUrl;
    env.AGY_LLM_GATEWAY_API_KEY = gateway.key;
    env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = "genai";
    const { hostname, protocol } = new URL(gateway.baseUrl);
    if (gateway.proxy || protocol === "http:") {
      const inherited = noProxyFromEnv(spawnEnv({}, this.family));
      // A loopback http:// gateway stays direct; an https:// one goes through the account's proxy.
      const noProxy =
        protocol === "http:"
          ? withRequiredNoProxy(inherited, [hostname.replace(/^\[|\]$/g, "")])
          : withRequiredNoProxy(withoutDomains(inherited, [hostname]));
      if (gateway.proxy) for (const key of PROXY_KEYS) env[key] = gateway.proxy;
      for (const key of NO_PROXY_KEYS) env[key] = noProxy;
    }
    return env;
  }

  /** A gateway account's base URL and key hint; null for a Google sign-in. */
  async api(home: string | null): Promise<ApiSummary | null> {
    const gateway = home ? await readGateway(home) : null;
    return gateway ? { baseUrl: gateway.baseUrl, keyHint: keyHint(gateway.key) } : null;
  }

  /** Stores a gateway's base URL and key. A kept key (`key: null`) stays on its base URL. */
  async setApi(home: string | null, config: ApiConfig, wanted?: () => Promise<boolean>): Promise<void> {
    if (process.platform !== "linux") throw new Error(unsupported);
    if (!home) throw new Error("Add a separate Antigravity account to use a gateway.");
    if (config.keyKind !== "api_key") throw new Error("Enter a gateway API key.");
    const baseUrl = normalizeAntigravityGatewayUrl(config.baseUrl);
    await withHome(home, async () => {
      if (wanted && !(await wanted())) throw new Error("That account no longer exists.");
      await mkdir(home, { recursive: true, mode: 0o700 });
      const previous = await readGateway(home);
      const key = config.key ?? previous?.key;
      if (!key) throw new Error("Enter the gateway API key.");
      if (!config.key && previous?.baseUrl !== baseUrl)
        throw new Error("Enter the key again to use it with a different base URL.");
      await writeGateway(home, { baseUrl, key, proxy: previous?.proxy ?? null });
    });
  }

  /** Only gateway accounts take a proxy of their own. */
  async proxyState(home: string | null): Promise<ProxyState> {
    const gateway = home ? await readGateway(home) : null;
    return { own: gateway?.proxy ?? null, file: null, inherited: null, blocked: gateway ? null : gatewayOnly };
  }

  async setProxy(home: string | null, proxy: string | null, wanted?: () => Promise<boolean>): Promise<void> {
    if (process.platform !== "linux") throw new Error(unsupported);
    if (!home) throw new Error(gatewayOnly);
    await withHome(home, async () => {
      if (wanted && !(await wanted())) throw new Error("That account no longer exists.");
      const gateway = await readGateway(home);
      if (!gateway) throw new Error(gatewayOnly);
      await writeGateway(home, { ...gateway, proxy });
    });
  }

  async available(): Promise<{ ok: boolean; detail: string | null }> {
    if (process.platform !== "linux") return { ok: false, detail: unsupported };
    const command = await antigravityBinary();
    const result = await run(command, ["acp", "--help"], { env: spawnEnv({}, this.family), timeoutMs: 10_000 });
    const ok = result.code === 0 && /--login\b/.test(`${result.stdout}\n${result.stderr}`);
    return { ok, detail: ok ? null : "Install an agy version with ACP terminal sign-in (1.5.1 or later)." };
  }

  async prepareHome(home: string, wanted?: () => Promise<boolean>): Promise<void> {
    if (process.platform !== "linux") throw new Error(unsupported);
    await withHome(home, async () => {
      if (!wanted || (await wanted())) await mkdir(home, { recursive: true, mode: 0o700 });
    });
  }

  async identity(home: string | null, options: { livePlan?: boolean } = {}): Promise<Identity> {
    const command = await antigravityBinary();
    const env = spawnEnv(await this.env(home), this.family);
    const result = await run(command, ["models"], { env, timeoutMs: 20_000 });
    if (result.code !== 0) {
      // agy also prints the sign-in prompt when it can't refresh an existing token offline.
      const output = stripAnsi(`${result.stdout}\n${result.stderr}`);
      const signedOut =
        !result.timedOut &&
        result.code !== null &&
        (invalidGrant.test(output) ||
          (signInPrompt.test(output) &&
            ((await signInStoreIsEmpty(env, home !== null)) || (await signInRefused(command, env)))));
      if (!signedOut) throw new Error("Antigravity could not check the sign-in.");
    }
    const signedIn = result.code === 0;
    // Unreadable settings are reported below.
    if (signedIn && (await billedPerUse(env).catch(() => false)))
      return { signedIn, email: null, plan: "API key", organization: null, identity: null };
    const email = signedIn
      ? await signedInEmail(env).catch((error: unknown) => {
          console.warn("[Paseo Subscriptions] could not read the Antigravity sign-in email", describeError(error));
          return undefined;
        })
      : null;
    const plan = options.livePlan && email ? await readTier(command, env).catch(() => null) : null;
    if (plan && (await signedInEmail(env)) !== email)
      throw new Error("Antigravity sign-in changed during the tier check.");
    return {
      signedIn,
      ...(email === undefined && { identityUnavailable: true }),
      email: email ?? null,
      plan,
      ...(plan && { planSource: "live" }),
      organization: null,
      identity: email ? `antigravity|${email}` : null,
    };
  }

  async usage(home: string | null): Promise<UsageRead> {
    const command = await antigravityBinary();
    const env = spawnEnv(await this.env(home), this.family);
    const read = (name: string) => run(command, ["-p", name, "--output-format", "json"], { env, timeoutMs: 20_000 });
    const [result, credits] = await Promise.all([read("/usage"), read("/credits")]);
    const windows = result.code === 0 ? parseAntigravityUsage(result.stdout) : [];
    return {
      fetchedAt: new Date().toISOString(),
      windows,
      cached: false,
      resets: null,
      agyCredits: credits.code === 0 ? parseAgyCredits(credits.stdout) : undefined,
      error: windows.length ? null : "Antigravity did not report usage. Check /usage inside agy.",
    };
  }

  async login(home: string | null, _method?: LoginMethod, expectedIdentity?: string | null): Promise<LoginHandle> {
    const command = await antigravityBinary();
    const env = spawnEnv(await this.env(home), this.family);
    if (!home || !expectedIdentity) return new AntigravityLogin(command, env);

    // agy writes its login before the service can reject a different Google account.
    const staged = await mkdtemp(join(home, ".renew-"));
    const pending = { ...env, HOME: staged };
    const cleanup = () => rm(staged, { recursive: true, force: true });
    try {
      const login = new AntigravityLogin(command, pending);
      let canceled = false;
      return {
        get progress() {
          return login.progress;
        },
        onProgress: (listener) => login.onProgress(listener),
        submitCode: (code) => login.submitCode(code),
        cancel: () => {
          canceled = true;
          login.cancel();
        },
        finished: login.finished
          .then(async (result) => {
            if (!result.ok) return result;
            if (canceled) return { ok: false, message: CANCELED };
            const identity = await this.identity(staged);
            if (!identity.signedIn || !identity.identity || fold(expectedIdentity) !== identity.identity)
              return {
                ok: false,
                message: "Sign in with the original Google account, or use Add account for a different one.",
              };
            const destination = tokenFile(env);
            await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
            await chmod(tokenFile(pending), 0o600);
            if (canceled) return { ok: false, message: CANCELED };
            await rename(tokenFile(pending), destination);
            return result;
          })
          .finally(cleanup),
      };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  // Removing a managed home deletes its file-backed login with it.
  async logout(): Promise<void> {}

  async redeemReset(): Promise<RedeemReply> {
    return { outcome: "none", message: "Antigravity has no banked resets in Paseo Subscriptions.", left: null };
  }

  detectLimit(event: TurnEvent) {
    return detectAntigravityLimit(event);
  }
  detectSignOut(event: TurnEvent) {
    return detectAntigravitySignOut(event);
  }
}

const CANCELED = "Sign-in was canceled.";

export class AntigravityLogin extends ProgressEmitter implements LoginHandle {
  readonly finished: Promise<{ ok: boolean; message: string | null }>;
  private readonly child;
  private ended = false;
  private canceled = false;
  private submitted = false;
  private killTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(command: string, env: NodeJS.ProcessEnv) {
    super();
    this.child = spawn(command, ["acp", "--login", "--disable-telemetry"], {
      env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    const read = (chunk: string) => {
      output = truncateTail(output + chunk, 8192);
      const codeUrl = urlFromOutput(stripAnsi(output), ["accounts.google.com"]);
      if (codeUrl && codeUrl !== this.progress.codeUrl) this.update({ step: "waiting", codeUrl });
    };
    this.child.stdout.setEncoding("utf8").on("data", read);
    this.child.stderr.setEncoding("utf8").on("data", read);
    this.child.stdin.on("error", () => undefined);
    this.finished = new Promise((resolve) => {
      let settled = false;
      const settle = (result: { ok: boolean; message: string | null }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        resolve(result);
      };
      const timeoutTimer = armLoginTimeout(() => {
        this.killTimer = cancelChild(this.child, () => !this.ended);
        settle({ ok: false, message: "Antigravity sign-in timed out. Start again for a fresh link." });
      });
      this.child.once("error", () => {
        clearTimeout(this.killTimer);
        settle({ ok: false, message: "Could not start Antigravity sign-in." });
      });
      this.child.once("close", (code) => {
        this.ended = true;
        clearTimeout(this.killTimer);
        const failure = this.canceled ? CANCELED : "Antigravity sign-in did not finish. Start again for a fresh link.";
        settle({ ok: code === 0 && !this.canceled, message: code === 0 && !this.canceled ? null : failure });
      });
    });
  }

  async submitCode(code: string): Promise<void> {
    if (this.ended || this.submitted || !this.progress.codeUrl)
      throw new Error("Start Antigravity sign-in again for a fresh link.");
    if (!code.trim() || /[\r\n]/.test(code)) throw new Error("Paste a single authorization code or redirect URL.");
    this.submitted = true;
    try {
      this.child.stdin.end(`${code.trim()}\n`);
    } catch {
      throw new Error("Start Antigravity sign-in again for a fresh link.");
    }
  }

  cancel(): void {
    if (this.ended || this.canceled) return;
    this.canceled = true;
    this.killTimer = cancelChild(this.child, () => !this.ended);
  }
}
