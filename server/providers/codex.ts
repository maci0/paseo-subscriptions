import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import {
  type ApiSummary,
  type Credits,
  type LoginMethod,
  type ResetOffer,
  type Usage,
  type UsageWindow,
  WEEK_MINUTES,
} from "../../shared/model";
import { isRecord } from "../../shared/record";
import { fold, keyHint, nfc, truncateTail, usedPercent } from "../../shared/text";
import { allowedUrl, armLoginTimeout, availability, cancelChild } from "../runtime/run-command";
import { azureKeyEnv, isAzureHome, syncAzureConfig } from "../storage/account-files";
import type { ApiConfig } from "../storage/api-config";
import { codexSqliteHome, prepareCodexHome } from "../storage/homes";
import { readJson } from "../storage/json-file";
import { mainCodexHome } from "../storage/paths";
import { proxyFor } from "../storage/proxy-env";
import { describeError } from "../storage/redact";
import { epochMs, withinTtl } from "../usage/readings";
import {
  type EnvPatch,
  type FamilyAdapter,
  type Identity,
  type LoginHandle,
  ProgressEmitter,
  type RedeemReply,
  spawnEnv,
} from "./adapter";
import { azureIdentity, readAzureAccount } from "./azure";
import { CODEX_SUBSCRIPTION_URL, codexBilling, planLabel } from "./billing";
import { providerCommand } from "./binaries";
import { detectCodexLimit, detectCodexSignOut } from "./limits";
import { runStagedLogin } from "./staged-login";

/** The originator Codex's own CLI logs in with; the sign-in service knows it. */
const CLIENT_NAME = "codex_cli_rs";
// Paseo bundles the server as CommonJS and disallows importing the root package.json.
const PLUGIN_VERSION = "2.31.1";

/** Hosts whose sign-in links the app-server may hand back (parsed, so a look-alike host never matches). */
const CODEX_LOGIN_HOSTS = ["openai.com", "chatgpt.com"] as const;

type Json = Record<string, unknown>;

const MAX_FRAME_BYTES = 1024 * 1024;
const MODEL_CATALOG_TIMEOUT_MS = 3_000;
const MODEL_CATALOG_TTL_MS = 60_000;
/** Its steps time out one by one, so without this a stuck read could keep its callers waiting ~150 s. */
const READ_DEADLINE_MS = 60_000;
/** How long an unanswered reset claim's idempotency key is reused for a retry of the same claim. */
const RESET_CLAIM_KEEP_MS = 10 * 60_000;

/** Newline-delimited JSON-RPC with `codex app-server` (no `jsonrpc` field on the wire). */
class AppServer {
  private nextId = 1;
  private buffer = "";
  private bufferBytes = 0;
  /** Dropping the rest of a message over the limit, up to its newline. */
  private skipping = false;
  private warnedOversized = false;
  private warnedMalformed = false;
  private stderr = "";
  private closed = false;
  private ending = false;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly listeners = new Map<string, Set<(params: Json) => void>>();
  /** Abort listener armed by `open()` while starting; removed again when the server closes. */
  private abortSignal?: AbortSignal;
  private stopOnAbort?: () => void;
  readonly exited: Promise<void>;

  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdin.on("error", () => undefined);
    // Stream decoding preserves characters split across chunks.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (text: string) => this.receive(text));
    child.stderr.on("data", (text: string) => {
      this.stderr = truncateTail(this.stderr + text, 4_000);
    });
    this.exited = new Promise((resolve) => {
      const finish = (error?: Error) => {
        if (this.closed) return;
        this.closed = true;
        const reason = error ?? new Error(this.stderr.trim().split("\n").pop() || "Codex exited");
        for (const request of this.pending.values()) request.reject(reason);
        this.pending.clear();
        this.listeners.clear();
        resolve();
      };
      child.on("error", (error) => finish(error));
      child.on("close", () => finish());
    });
  }

  static async open(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<AppServer> {
    const { command, prefix } = await providerCommand("codex");
    signal?.throwIfAborted();
    const child = spawn(command, [...prefix, "app-server"], {
      env,
      // Own group, so close() stops everything the server started, not just the server.
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const server = new AppServer(child);
    // Stops the session wherever it is, even while it is still starting.
    server.abortSignal = signal;
    server.stopOnAbort = () => server.close();
    signal?.addEventListener("abort", server.stopOnAbort, { once: true });
    try {
      await server.request(
        "initialize",
        {
          clientInfo: { name: CLIENT_NAME, title: "Paseo Subscriptions", version: PLUGIN_VERSION },
          capabilities: { experimentalApi: false },
        },
        60_000,
      );
      server.send({ method: "initialized" });
      return server;
    } catch (error) {
      server.close();
      throw error;
    }
  }

  on(method: string, listener: (params: Json) => void): void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
  }

  request(method: string, params?: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (this.closed || this.ending) return Promise.reject(new Error("Codex is not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex did not answer ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.send(params === undefined ? { id, method } : { id, method, params });
    });
  }

  close(): void {
    if (this.closed || this.ending) return;
    this.ending = true;
    if (this.abortSignal && this.stopOnAbort) this.abortSignal.removeEventListener("abort", this.stopOnAbort);
    for (const request of this.pending.values()) request.reject(new Error("Codex was stopped"));
    this.pending.clear();
    this.child.stdin.end();
    const timer = cancelChild(this.child, () => !this.closed);
    void this.exited.then(() => clearTimeout(timer));
  }

  private send(message: Json): void {
    if (!this.closed && !this.ending) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private receive(text: string): void {
    if (this.closed || this.ending) return;
    for (let start = 0; start < text.length; ) {
      const end = text.indexOf("\n", start);
      if (!this.skipping) {
        const part = text.slice(start, end < 0 ? text.length : end);
        const bytes = this.bufferBytes + Buffer.byteLength(part, "utf8");
        if (bytes > MAX_FRAME_BYTES) {
          // A message still arriving can't be kept past the limit either: drop it and skip to its newline.
          this.buffer = "";
          this.bufferBytes = 0;
          this.skipping = true;
          this.skipOversized();
        } else if (end < 0) {
          this.buffer += part;
          this.bufferBytes = bytes;
        } else {
          const line = this.buffer + part;
          this.buffer = "";
          this.bufferBytes = 0;
          this.receiveMessage(line);
        }
      }
      if (end < 0) break;
      this.skipping = false;
      start = end + 1;
    }
  }

  private receiveMessage(line: string): void {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // The parser error quotes the frame, which can contain credentials.
      if (!this.warnedMalformed) {
        this.warnedMalformed = true;
        console.warn("[Paseo Subscriptions] skipped a malformed Codex message");
      }
      return;
    }
    if (message !== null && typeof message === "object" && !Array.isArray(message)) this.dispatch(message as Json);
  }

  /** Only that message is lost; the session and every other request carry on. */
  private skipOversized(): void {
    if (this.warnedOversized) return;
    this.warnedOversized = true;
    console.warn("[Paseo Subscriptions] skipped a Codex message over the 1 MiB limit");
  }

  private dispatch(message: Json): void {
    const id = typeof message.id === "number" ? message.id : null;
    if (id !== null && typeof message.method === "string") {
      // A request from the server (for example external token refresh); Paseo Subscriptions never uses external auth.
      this.send({ id, error: { code: -32601, message: "Not supported" } });
      return;
    }
    if (id !== null) {
      const request = this.pending.get(id);
      if (!request) return;
      this.pending.delete(id);
      const error = message.error as { message?: unknown } | undefined;
      if (error) request.reject(new Error(typeof error.message === "string" ? error.message : "Codex request failed"));
      else request.resolve(message.result);
      return;
    }
    if (typeof message.method === "string") {
      for (const listener of this.listeners.get(message.method) ?? []) listener((message.params ?? {}) as Json);
    }
  }
}

interface Snapshot {
  identity: Identity;
  usage: Usage;
}

export class CodexAdapter implements FamilyAdapter {
  readonly family = "codex" as const;
  /** ChatGPT accounts can't decrypt each other's reasoning, so threads stay on their account. */
  readonly portable = false;
  readonly usageSpacingMs = 20_000;
  private readonly snapshots = new Map<string, { at: number; pending: boolean; value: Promise<Snapshot> }>();
  private readonly modelCatalogs = new Map<
    string | null,
    { expiresAt: number; models: Promise<ReadonlySet<string> | null> }
  >();

  models(home: string | null): Promise<ReadonlySet<string> | null> {
    const cached = this.modelCatalogs.get(home);
    if (cached && cached.expiresAt > Date.now()) return cached.models;
    const models = this.readModels(home).catch(() => null);
    this.modelCatalogs.set(home, { expiresAt: Date.now() + MODEL_CATALOG_TTL_MS, models });
    return models;
  }

  private async readModels(home: string | null): Promise<ReadonlySet<string> | null> {
    const server = await AppServer.open(
      spawnEnv(await this.env(home), "codex"),
      AbortSignal.timeout(MODEL_CATALOG_TIMEOUT_MS),
    );
    try {
      const models = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const result = (await server.request("model/list", { cursor, includeHidden: true })) as Json;
        if (!Array.isArray(result?.data)) return null;
        for (const model of result.data) {
          if (!isRecord(model) || typeof model.id !== "string" || !model.id) return null;
          models.add(model.id);
        }
        const next = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
        if (next && seenCursors.has(next)) return null;
        if (next) seenCursors.add(next);
        cursor = next;
      } while (cursor);
      return models.size > 0 ? models : null;
    } finally {
      server.close();
    }
  }
  /**
   * Idempotency keys of reset claims Codex gave no outcome for, by home: a claim whose reply was lost
   * or an error may have spent the credit, so a retry reuses the key for Codex to dedup on. Cleared on
   * an outcome, and after `RESET_CLAIM_KEEP_MS`.
   */
  private readonly resetClaims = new Map<string, { key: string; at: number }>();

  /** Mints reset-claim idempotency keys from the run's single generator (see `FamilyAdapter.withIds`). */
  private nextId: () => string = randomUUID;

  withIds(nextId: () => string): void {
    this.nextId = nextId;
  }

  async env(home: string | null): Promise<EnvPatch> {
    if (!home) return { CODEX_HOME: null, CODEX_SQLITE_HOME: null };
    if (isAzureHome(home)) return this.azureEnv(home);
    const patch: EnvPatch = { CODEX_HOME: home };
    // Share thread metadata with the main home so every account sees the same threads.
    const sqlite = await codexSqliteHome();
    patch.CODEX_SQLITE_HOME = sqlite;
    // Always blanked: the token can come from the provider's `env` in Paseo's config as well as the daemon's.
    patch.CODEX_ACCESS_TOKEN = "";
    return patch;
  }

  /**
   * An Azure OpenAI account's session: its home (whose `config.toml` selects the plugin's
   * Azure provider, remade if the shared one changed) and the key in that provider's variable. Throws
   * when the key can't be read, so the session never opens on Azure without it.
   */
  private async azureEnv(home: string): Promise<EnvPatch> {
    const { endpoint, key } = await readAzureAccount(home);
    await syncAzureConfig(home);
    const patch: EnvPatch = {
      CODEX_HOME: home,
      CODEX_SQLITE_HOME: await codexSqliteHome(),
      [azureKeyEnv(endpoint)]: key,
    };
    patch.CODEX_ACCESS_TOKEN = "";
    return patch;
  }

  async available(): Promise<{ ok: boolean; detail: string | null }> {
    const { command, prefix } = await providerCommand("codex");
    return availability(command, [...prefix, "--version"], `${command} not found`, spawnEnv({}, this.family));
  }

  prepareHome(home: string, wanted?: () => Promise<boolean>): Promise<void> {
    return prepareCodexHome(home, false, wanted);
  }

  async identity(home: string | null, options: { livePlan?: boolean } = {}): Promise<Identity> {
    if (isAzureHome(home)) {
      // Nothing signs in: the key is checked when it's saved, and a refused one is learned from a turn.
      const { endpoint, key } = await readAzureAccount(home);
      return {
        signedIn: true,
        email: null,
        plan: "Azure OpenAI",
        organization: null,
        identity: azureIdentity(endpoint, key),
      };
    }
    const identity = (await this.snapshot(home)).identity;
    if (!options.livePlan || !identity.signedIn || identity.plan === "API key") return identity;
    const workspace = /^chatgpt\|([^|]+)/.exec(identity.identity ?? "")?.[1];
    const live = workspace ? await this.billing(home, workspace).catch(() => null) : null;
    // The rate-limit response can already show a free tier while billing still describes the old plan.
    if (identity.planSource === "live") {
      const mismatch = live?.plan && fold(live.plan) !== fold(identity.plan);
      return { ...identity, billing: mismatch ? null : (live?.billing ?? null) };
    }
    return {
      ...identity,
      ...(live?.plan !== undefined && { plan: live.plan, planSource: "live" }),
      billing: live?.billing ?? null,
    };
  }

  /** ChatGPT billing with the sign-in in the home's own `auth.json`, through the proxy Codex would use. */
  private async billing(home: string | null, workspace: string) {
    const auth = await readJson(join(home ?? mainCodexHome(), "auth.json"));
    const proxy = proxyFor(spawnEnv(await this.env(home), "codex"), CODEX_SUBSCRIPTION_URL);
    return codexBilling(proxy, auth, workspace);
  }

  async usage(home: string | null): Promise<Usage> {
    if (isAzureHome(home)) {
      // No plan windows: its tokens are counted per turn instead (see Service.countAzureTurn).
      return {
        fetchedAt: new Date().toISOString(),
        windows: [],
        error: null,
        cached: false,
        resets: null,
        credits: null,
      };
    }
    return (await this.snapshot(home, true)).usage;
  }

  /** One short app-server session answers both "who is this" and "how much is left". */
  private snapshot(home: string | null, fresh = false): Promise<Snapshot> {
    const key = home ?? "";
    const cached = this.snapshots.get(key);
    if (cached && (cached.pending || withinTtl(cached.at, Date.now(), fresh ? 5_000 : 15_000))) return cached.value;
    const value = this.readWithDeadline(home).finally(() => {
      const current = this.snapshots.get(key);
      if (current?.value === value) {
        current.pending = false;
        current.at = Date.now();
      }
    });
    this.snapshots.set(key, { at: Date.now(), pending: true, value });
    value.catch(() => {
      if (this.snapshots.get(key)?.value === value) this.snapshots.delete(key);
    });
    return value;
  }

  /** Everyone waiting shares this read, so when it runs out of time they all get the error and the app server stops. */
  private readWithDeadline(home: string | null): Promise<Snapshot> {
    const deadline = new AbortController();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error(`Codex did not answer within ${READ_DEADLINE_MS / 1000} s`);
        deadline.abort(error);
        reject(error);
      }, READ_DEADLINE_MS);
      timer.unref();
      this.readSnapshot(home, deadline.signal)
        .then(resolve, reject)
        .finally(() => clearTimeout(timer));
    });
  }

  private async readSnapshot(home: string | null, signal: AbortSignal): Promise<Snapshot> {
    const server = await AppServer.open(spawnEnv(await this.env(home), "codex"), signal);
    try {
      const account = await server.request("account/read", {});
      const details = isRecord(account) ? account.account : undefined;
      if (details !== null && (!isRecord(details) || typeof details.type !== "string" || !details.type))
        throw new Error("Could not read Codex sign-in status");
      const fetchedAt = new Date().toISOString();
      if (details?.type !== "chatgpt") {
        const signedIn = Boolean(details);
        return {
          identity: { signedIn, email: null, plan: signedIn ? "API key" : null, organization: null, identity: null },
          usage: {
            fetchedAt,
            windows: [],
            error: signedIn ? null : "Not signed in.",
            cached: false,
            resets: null,
            credits: null,
          },
        };
      }
      // Trim like every other adapter's `str()`: the identity folds this email, and `fold` does not trim,
      // so surrounding spaces would mint a different account identity for the same member.
      const email = typeof details.email === "string" ? nfc(details.email.trim()) || null : null;
      let plan = planLabel(details.planType);
      let planSource: Identity["planSource"] = "fallback";
      let usage: Usage;
      let accountId: string | null = null;
      let workspace: string | null = null;
      try {
        // Background reads skip the reset-credit detail lookup; the count still comes back.
        let limits = (await server.request("account/rateLimits/read", { excludeResetCreditDetails: true })) as Json;
        if (resetCount(limits.rateLimitResetCredits) > 0) {
          limits = (await server.request("account/rateLimits/read", {}).catch(() => limits)) as Json;
        }
        accountId = typeof limits.accountId === "string" ? limits.accountId : null;
        // Fold the workspace id like the member email below: stored spelling must not
        // depend on the case the server printed.
        workspace = accountId ? fold(accountId) : null;
        const current = isRecord(limits.rateLimits) ? planLabel(limits.rateLimits.planType) : null;
        if (current && fold(current) !== "unknown") {
          plan = current;
          planSource = "live";
        }
        usage = {
          fetchedAt,
          windows: parseRateLimits(limits.rateLimits),
          error: null,
          cached: false,
          resets: parseResetCredits(limits.rateLimitResetCredits),
          credits: parseCredits(limits.rateLimits),
        };
      } catch (error) {
        usage = {
          fetchedAt,
          windows: [],
          error: describeError(error),
          cached: false,
          resets: null,
          credits: null,
        };
      }
      return {
        identity: {
          signedIn: true,
          email,
          plan,
          planSource,
          organization: null,
          // A workspace can have several members. Include the email returned by account/read so
          // each member is distinct while one email's personal and Team workspaces stay separate.
          identity: workspace
            ? `chatgpt|${workspace}${email?.trim() ? `|${fold(email)}` : ""}`
            : email
              ? `chatgpt-email|${fold(email)}|${plan ?? "unknown"}`
              : null,
        },
        usage,
      };
    } finally {
      server.close();
    }
  }

  async login(home: string | null, method: LoginMethod, expectedIdentity?: string | null): Promise<LoginHandle> {
    if (isAzureHome(home)) throw new Error("Azure OpenAI accounts use an API key: change it from the account's card.");
    if (!home || !expectedIdentity) {
      this.snapshots.delete(home ?? "");
      this.modelCatalogs.delete(home);
      const server = await AppServer.open(spawnEnv(await this.env(home), "codex"));
      return new CodexLogin(server, method, () => {
        this.snapshots.delete(home ?? "");
        this.modelCatalogs.delete(home);
      });
    }

    return runStagedLogin({
      family: "codex",
      home,
      expectedIdentity,
      prepare: async (staged) => {
        await copyFile(join(home, "config.toml"), join(staged, "config.toml")).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      },
      start: async (staged) => {
        this.snapshots.delete(staged);
        this.modelCatalogs.delete(staged);
        const server = await AppServer.open(spawnEnv(await this.env(staged), "codex"));
        return new CodexLogin(server, method, () => {
          this.snapshots.delete(staged);
          this.modelCatalogs.delete(staged);
        });
      },
      readIdentity: (staged) => this.identity(staged),
      commit: async (staged, isCanceled) => {
        const source = join(staged, "auth.json");
        await chmod(source, 0o600);
        if (isCanceled()) return;
        await rename(source, join(home, "auth.json"));
        this.snapshots.delete(home);
        this.modelCatalogs.delete(home);
      },
      cleanup: async (staged) => {
        this.snapshots.delete(staged);
        this.modelCatalogs.delete(staged);
      },
    });
  }

  async logout(home: string): Promise<void> {
    // Nothing is signed in: deleting the home (and its azure.json) is all removing it takes.
    if (isAzureHome(home)) return;
    this.snapshots.delete(home);
    this.modelCatalogs.delete(home);
    const server = await AppServer.open(spawnEnv(await this.env(home), "codex"));
    try {
      await server.request("account/logout");
    } finally {
      server.close();
    }
  }

  /** An OpenAI API-key account's key, reduced to a hint; null for a ChatGPT sign-in, an Azure account or the CLI login. */
  async api(home: string | null): Promise<ApiSummary | null> {
    if (!home || isAzureHome(home)) return null;
    const auth = (await readJson(join(home, "auth.json")).catch(() => undefined)) as
      | { auth_mode?: unknown; OPENAI_API_KEY?: unknown; tokens?: unknown }
      | undefined;
    // A ChatGPT sign-in can keep an exchanged API key beside its tokens.
    if (auth?.auth_mode !== "apikey" && isRecord(auth?.tokens)) return null;
    const key = typeof auth?.OPENAI_API_KEY === "string" ? auth.OPENAI_API_KEY.trim() : "";
    if (!key) return null;
    return { keyHint: keyHint(key), baseUrl: null };
  }

  /**
   * Signs an added account's home in with an OpenAI API key through Codex's own login
   * (`account/login/start`, type `apiKey`), which writes its `auth.json`. The key always goes to
   * OpenAI's API: another endpoint is an Azure OpenAI account. `key: null` keeps the current one.
   */
  async setApi(home: string | null, config: ApiConfig, wanted?: () => Promise<boolean>): Promise<void> {
    if (!home) throw new Error("Your Codex CLI login's key isn't set here.");
    if (isAzureHome(home)) throw new Error("Azure OpenAI accounts use an API key: change it from the account's card.");
    if (config.baseUrl !== null)
      throw new Error("An OpenAI API key goes to OpenAI's API. For another endpoint, add an Azure OpenAI account.");
    if (config.keyKind !== "api_key") throw new Error("OpenAI takes an API key, not an auth token.");
    if (config.key === null) return;
    if (wanted && !(await wanted())) throw new Error("That account no longer exists.");
    await mkdir(home, { recursive: true, mode: 0o700 });
    this.snapshots.delete(home);
    const server = await AppServer.open(spawnEnv(await this.env(home), "codex"));
    try {
      await server.request("account/login/start", { type: "apiKey", apiKey: config.key });
    } catch (error) {
      throw new Error(friendlyCodexError(error instanceof Error ? error.message : String(error)));
    } finally {
      server.close();
      this.snapshots.delete(home);
    }
  }

  /**
   * Codex's own reset-credit API (what `/usage` → reset in the Codex CLI uses). It never spends a
   * credit while nothing is used up (`nothingToReset`), so automatic use needs no extra check.
   */
  async redeemReset(
    home: string | null,
    options: { onlyAtLimit?: boolean; claimId?: string } = {},
  ): Promise<RedeemReply> {
    if (isAzureHome(home)) return { outcome: "none", message: "Azure OpenAI accounts have no banked resets.", left: 0 };
    this.snapshots.delete(home ?? "");
    let server: AppServer;
    try {
      server = await AppServer.open(spawnEnv(await this.env(home), "codex"));
    } catch (error) {
      return {
        outcome: "error",
        message: `Couldn't start Codex: ${describeError(error)}. This attempt used no reset.`,
        left: null,
        unspent: true,
      };
    }
    try {
      // One idempotency key per logical claim, reused until Codex answers, so a retry after a lost
      // reply dedups instead of spending a second credit. The service persists its claim across a
      // restart (`claimId`); the in-memory map covers direct callers.
      const claimKey = home ?? "";
      // Expired claims decide nothing past `RESET_CLAIM_KEEP_MS`; drop them here so unanswered
      // claims for homes never retried don't accumulate one entry per claim for the daemon's life.
      const now = Date.now();
      for (const [key, claim] of this.resetClaims)
        if (!withinTtl(claim.at, now, RESET_CLAIM_KEEP_MS)) this.resetClaims.delete(key);
      const pending = this.resetClaims.get(claimKey);
      const idempotencyKey = options.claimId ?? (pending ? pending.key : this.nextId());
      this.resetClaims.set(claimKey, { key: idempotencyKey, at: Date.now() });
      const reply = (await server.request("account/rateLimitResetCredit/consume", { idempotencyKey }, 60_000)) as {
        outcome?: unknown;
      };
      this.resetClaims.delete(claimKey);
      const after = (await server
        .request("account/rateLimits/read", { excludeResetCreditDetails: true })
        .catch(() => null)) as Json | null;
      const left = after ? resetCount(after.rateLimitResetCredits) : null;
      return readConsumeReply(reply?.outcome, left);
    } catch (error) {
      return {
        outcome: "error",
        message: `The reset request didn't finish (${describeError(error)}). Refresh usage before trying again.`,
        left: null,
      };
    } finally {
      server.close();
      this.snapshots.delete(home ?? "");
    }
  }

  detectLimit = detectCodexLimit;
  detectSignOut = detectCodexSignOut;
}

class CodexLogin extends ProgressEmitter implements LoginHandle {
  readonly finished: Promise<{ ok: boolean; message: string | null }>;
  private loginId: string | null = null;
  private settle!: (result: { ok: boolean; message: string | null }) => void;
  private done = false;
  private cancelTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly server: AppServer,
    method: LoginMethod,
    onFinished: () => void,
  ) {
    super();
    this.finished = new Promise((resolve) => {
      this.settle = (result) => {
        if (this.done) return;
        this.done = true;
        clearTimeout(this.cancelTimer);
        clearTimeout(timeoutTimer);
        this.server.close();
        onFinished();
        resolve(result);
      };
    });
    const timeoutTimer = armLoginTimeout(() => this.settle({ ok: false, message: "Sign-in timed out. Start again." }));
    server.on("account/login/completed", (params) => {
      if (this.loginId && params.loginId && params.loginId !== this.loginId) return;
      if (params.success === true) this.settle({ ok: true, message: null });
      else
        this.settle({ ok: false, message: friendlyCodexError(typeof params.error === "string" ? params.error : null) });
    });
    void server.exited.then(() => this.settle({ ok: false, message: "Codex stopped before sign-in finished." }));
    // `begin` settles on a refused start itself; a throw past its try (a progress listener, say)
    // must still settle, not escape as an unhandled rejection with the login left waiting.
    void this.begin(method).catch((error: unknown) =>
      this.settle({ ok: false, message: friendlyCodexError(describeError(error)) }),
    );
  }

  private async begin(method: LoginMethod): Promise<void> {
    try {
      const result = (await this.server.request("account/login/start", {
        type: method === "code" ? "chatgptDeviceCode" : "chatgpt",
      })) as Json;
      this.loginId = typeof result.loginId === "string" ? result.loginId : null;
      if (result.type === "chatgptDeviceCode") {
        this.update({
          step: "waiting",
          url: allowedUrl(result.verificationUrl, CODEX_LOGIN_HOSTS, true),
          userCode: typeof result.userCode === "string" ? result.userCode : null,
          message:
            "If the page says device codes are off, turn on “device code login” in ChatGPT's security settings, or use the browser option.",
        });
      } else {
        this.update({ step: "waiting", url: allowedUrl(result.authUrl, CODEX_LOGIN_HOSTS, true) });
      }
    } catch (error) {
      this.settle({ ok: false, message: friendlyCodexError(error instanceof Error ? error.message : String(error)) });
    }
  }

  async submitCode(): Promise<void> {
    throw new Error("ChatGPT sign-in doesn't use a pasted code. Finish on the sign-in page.");
  }

  cancel(): void {
    if (this.done) return;
    const loginId = this.loginId;
    // The settle below closes the app-server after 300 ms; if the cancel request outlives that
    // it is rejected by close() and reads as "Codex was stopped": expected, so not logged.
    // A rejection before the settle is the server refusing the cancel, and until the settle fires
    // nothing else reports it, so it is logged here once.
    if (loginId)
      void this.server.request("account/login/cancel", { loginId }, 5_000).catch((error: unknown) => {
        if (!this.done) console.error("[Paseo Subscriptions] Codex sign-in cancel was refused", describeError(error));
      });
    clearTimeout(this.cancelTimer);
    this.cancelTimer = setTimeout(() => this.settle({ ok: false, message: "Sign-in was canceled." }), 300);
    this.cancelTimer.unref?.();
  }
}

function friendlyCodexError(message: string | null): string {
  // The provider's own words, minus personal data: a login failure can name the account.
  message = message ? describeError(message) : message;
  if (!message) return "Sign-in did not finish.";
  if (/device code login is not enabled/i.test(message)) {
    return "Device-code sign-in is turned off for this ChatGPT account. Turn on “device code login” in ChatGPT's security settings, or sign in with the browser option.";
  }
  if (/not completed|timed out/i.test(message)) return "Sign-in timed out or was closed. Try again.";
  return message;
}

function windowLabel(minutes: number | null): string {
  if (!minutes) return "Usage";
  if (minutes === WEEK_MINUTES) return "Weekly";
  if (minutes % 1_440 === 0) return `${minutes / 1_440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

export function parseRateLimits(snapshot: unknown): UsageWindow[] {
  if (!snapshot || typeof snapshot !== "object") return [];
  const record = snapshot as Json;
  const windows: UsageWindow[] = [];
  for (const key of ["primary", "secondary"] as const) {
    const window = record[key] as { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown } | null;
    const used = usedPercent(window?.usedPercent);
    if (!window || used === null) continue;
    // Whole minutes only: a fractional duration (90.5) would label "90.5-minute" and never match the
    // 300/10080-minute windows pace and routing look up, silently disabling both for that account.
    const minutes =
      typeof window.windowDurationMins === "number" &&
      Number.isFinite(window.windowDurationMins) &&
      Number.isInteger(window.windowDurationMins) &&
      window.windowDurationMins > 0
        ? window.windowDurationMins
        : null;
    const resetAt = epochMs(window.resetsAt);
    windows.push({
      id: key,
      label: windowLabel(minutes),
      usedPercent: used,
      resetsAt: resetAt === null ? null : new Date(resetAt).toISOString(),
      minutes,
    });
  }
  return windows;
}

/**
 * Prepaid ChatGPT credits, from `rateLimits.credits` (`balance` is a decimal string on the wire).
 * Codex bills them once the plan's windows are used up, so `null` means there are none to fall back on,
 * as does a balance at or below zero.
 */
export function parseCredits(snapshot: unknown): Credits | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const record = snapshot as Json;
  if (record.spendControlReached === true) return null;
  const credits = record.credits as { hasCredits?: unknown; unlimited?: unknown; balance?: unknown } | null;
  if (!credits || typeof credits !== "object") return null;
  const unlimited = credits.unlimited === true;
  if (!unlimited && credits.hasCredits !== true) return null;
  // A credit balance is a plain decimal: `Number` also accepts "0x10" (16), "1e3" and whitespace-padded
  // strings, so a hex/scientific cell must not read as a balance. A numeric balance must be finite.
  const balance =
    typeof credits.balance === "string" && /^\d+(?:\.\d+)?$/.test(credits.balance)
      ? Number(credits.balance)
      : typeof credits.balance === "number"
        ? credits.balance
        : Number.NaN;
  // A missing or unparseable balance on a finite plan is no cover at all: callers treat any
  // non-null credits as covering a full window, so only an explicit unlimited plan may lack one.
  if (!unlimited && !(Number.isFinite(balance) && balance > 0)) return null;
  return { balance: Number.isFinite(balance) ? balance : null, unlimited };
}

/** Banked reset credits, from `rateLimitResetCredits` (`availableCount` is a JSON number on the wire). */
function resetCount(summary: unknown): number {
  const count = (summary as { availableCount?: unknown } | null)?.availableCount;
  return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export function parseResetCredits(summary: unknown): ResetOffer | null {
  const available = resetCount(summary);
  if (available === 0) return null;
  const credits = (summary as { credits?: unknown }).credits;
  let earliest = Infinity;
  let label: string | null = null;
  if (Array.isArray(credits)) {
    for (const credit of credits) {
      if (credit?.status !== "available") continue;
      const at = epochMs(credit.expiresAt);
      if (at !== null && at < earliest) earliest = at;
      if (label === null && typeof credit.title === "string") label = credit.title.trim() || null;
    }
  }
  return {
    available,
    // Codex decides at redeem time (it answers "nothing to reset" when the limits aren't used up).
    usableNow: true,
    blockedReason: null,
    expiresAt: Number.isFinite(earliest) ? new Date(earliest).toISOString() : null,
    refills: ["5-hour", "weekly"],
    label,
  };
}

export function readConsumeReply(outcome: unknown, left: number | null): RedeemReply {
  const leftText = left === null ? "" : ` · ${left} left`;
  switch (outcome) {
    case "reset":
      return { outcome: "reset", message: `Codex usage limits reset${leftText}.`, left };
    case "nothingToReset":
      return {
        outcome: "not_limited",
        message: "Nothing to reset: this account's limits aren't used up, so the reset was kept.",
        left,
      };
    case "noCredit":
      return { outcome: "none", message: "No banked resets left on this account.", left: 0 };
    case "alreadyRedeemed":
      return { outcome: "already_used", message: `That reset was already used${leftText}.`, left };
    default:
      return { outcome: "error", message: "Codex sent an unexpected reply. Refresh usage before trying again.", left };
  }
}
