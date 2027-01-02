import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { ApiSummary, Billing, ExtraUsage, LoginMethod, Usage, UsageWindow } from "../../shared/model";
import { isRecord } from "../../shared/record";
import { fold, sameText, truncateTail, usedPercent } from "../../shared/text";
import { anthropicEgress, hostOf, TRACE_URL } from "../runtime/egress";
import { eachProcessEnvironment, homesInEnvironment } from "../runtime/home-processes";
import {
  inheritedClaudeProxy,
  mainProxyBlock,
  mainProxyEnv,
  mainSettingsEnv,
  readMainProxy,
  writeMainProxy,
} from "../runtime/main-proxy";
import { proxiedFetch } from "../runtime/proxy";
import {
  allowedUrl,
  armLoginTimeout,
  availability,
  cancelChild,
  type RunResult,
  run,
  stripAnsi,
  urlFromOutput,
} from "../runtime/run-command";
import { CLAUDE_OVERRIDING_ENV, isBedrockHome } from "../storage/account-files";
import type { ApiConfig } from "../storage/api-config";
import {
  accountApiFromEnv,
  claudeClearTextProxy,
  claudeHomeHoldsAccount,
  claudeSessionsShared,
  prepareClaudeHome,
  readAccountApi,
  readClaudeAccountEnv,
  shareClaudeSessions,
  writeAccountApi,
  writeAccountProxy,
} from "../storage/homes";
import { readJson, writeJsonAtomic } from "../storage/json-file";
import { runStagedLogin } from "./staged-login";
import { claudeStorageHome, mainClaudeGlobalConfig } from "../storage/paths";
import { providerEnv } from "../storage/provider-config";
import { proxyFor, proxyFromEnv } from "../storage/proxy-env";
import { describeError } from "../storage/redact";
import { epochMs, retryDelayMs, withinTtl } from "../usage/readings";
import {
  type EnvPatch,
  type FamilyAdapter,
  type Identity,
  type LoginHandle,
  ProgressEmitter,
  type ProxyState,
  type RedeemReply,
  spawnEnv,
  str,
  type UsageRead,
} from "./adapter";
import { bedrockEnv, bedrockIdentity, readBedrockAccount } from "./bedrock";
import { claudeBilling, planLabel } from "./billing";
import { browserCaptureScript, providerCommand } from "./binaries";
import { CLAUDE_RESET_PROGRAM, describeResetBlock, isoTime, parseClaudeResets, readClaimReply } from "./claude-resets";
import { detectClaudeLimit, detectClaudeSignOut } from "./limits";

const API = "https://api.anthropic.com";
/** Usage plus banked resets, and extra-usage spend (Claude Code's own /usage reads spend too). */
const USAGE_WITH_SPEND = `${API}/api/oauth/usage?cedar_ember=1`;
/** The same read without spend: the fallback, and all a reset redeem needs. */
const USAGE_WITHOUT_SPEND = `${USAGE_WITH_SPEND}&skip_spend=1`;
/** How long an unanswered reset claim's `request_id` is reused for a retry of the same claim. */
const RESET_CLAIM_KEEP_MS = 10 * 60_000;
/** How long a home's last reset note is remembered: older entries are dropped so removed homes don't accumulate (see `noteResetStatus`). */
const RESET_NOTE_KEEP_MS = 24 * 60 * 60_000;

/** Hosts whose sign-in links `claude auth login` may print (parsed, so a look-alike host never matches). */
const CLAUDE_LOGIN_HOSTS = ["anthropic.com", "claude.ai", "claude.com"] as const;

function apiHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
    Accept: "application/json",
    "Content-Type": "application/json",
  };
}

function planFromTier(tier: string | null | undefined): string | null {
  if (tier === "default_claude_pro") return "pro";
  if (tier === "default_claude_free") return "free";
  if (tier === "default_claude_max_5x") return "max";
  if (tier === "default_claude_max_20x") return "ultra";
  return null;
}

function isFresh(credentials: Credentials | null): credentials is Credentials {
  return Boolean(credentials?.accessToken) && (!credentials?.expiresAt || credentials.expiresAt > Date.now() + 60_000);
}

function statusFailure(status: number): RedeemReply {
  if (status === 429)
    return { outcome: "error", message: "Too many attempts. Wait a minute and try again.", left: null };
  if (status === 401 || status === 403) {
    return {
      outcome: "error",
      message: "Claude rejected this account's sign-in. Sign it in again, then retry.",
      left: null,
    };
  }
  return { outcome: "error", message: `Claude answered with HTTP ${status}. Try again later.`, left: null };
}

function describe(error: unknown): string {
  return describeError(error, homedir());
}

/* Cancels an unread reply body so its connection releases now, not at undici's idle timeout;
   only for paths returning on status alone (JSON-read replies are already consumed). */
async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

export class ClaudeAdapter implements FamilyAdapter {
  readonly family = "claude" as const;
  readonly portable = true;
  /** Anthropic's usage endpoint answers 429 to rapid repeats. */
  readonly usageSpacingMs = 90_000;
  private readonly renewing = new Map<string, Promise<Credentials | null>>();
  private readonly resetNotes = new Map<string, string>();
  /** Last time each home's reset note was logged; older than the window is evicted (see `noteResetStatus`). */
  private readonly resetNotedAt = new Map<string, number>();
  /**
   * `request_id`s of reset claims Anthropic hasn't definitively answered, by organization and grant:
   * a claim whose response was lost may have spent the credit server-side, so a retry reuses the id
   * for Anthropic to dedup on rather than spending a second credit. `left`: how many resets there were
   * before it. Cleared on a definitive answer (a readable success, or a 4xx refusal except 429) or
   * after `RESET_CLAIM_KEEP_MS`.
   */
  private readonly resetClaims = new Map<string, { requestId: string; at: number; grant: string; left: number }>();

  /** Mints reset-claim request ids: the run's single generator, set via `withIds` (see `FamilyAdapter`). */
  private nextId: () => string = randomUUID;

  withIds(nextId: () => string): void {
    this.nextId = nextId;
  }

  constructor() {
    // Off macOS and Linux, processes per home can't be told (see `eachProcessEnvironment`), so
    // `homesInUse` isn't offered and the service keeps accounts in `homes/`, without an error.
    if (process.platform !== "darwin" && process.platform !== "linux")
      Object.defineProperty(this, "homesInUse", { value: undefined });
  }

  async env(home: string | null): Promise<EnvPatch> {
    // The CLI login's proxy set here, unless main's settings set one (see `mainProxyEnv`).
    if (!home) return { CLAUDE_CONFIG_DIR: null, CLAUDE_SECURESTORAGE_CONFIG_DIR: null, ...(await mainProxyEnv()) };
    // Both point at the home so the keychain entry and refresh locks follow it even when the
    // daemon itself runs with CLAUDE_SECURESTORAGE_CONFIG_DIR set.
    const patch: EnvPatch = { CLAUDE_CONFIG_DIR: home, CLAUDE_SECURESTORAGE_CONFIG_DIR: home };
    // Always blanked: one can come from the provider's `env` in Paseo's config as well as the daemon's.
    for (const key of CLAUDE_OVERRIDING_ENV) patch[key] = "";
    // An AWS Bedrock account: Claude Code on Bedrock with its AWS credentials (see bedrock.ts). Throws
    // when its settings can't be read, so the session isn't opened without them.
    if (isBedrockHome(home)) Object.assign(patch, bedrockEnv(await readBedrockAccount(home)));
    return patch;
  }

  async available(): Promise<{ ok: boolean; detail: string | null }> {
    const { command, prefix } = await providerCommand("claude");
    return availability(command, [...prefix, "--version"], `${command} not found`, spawnEnv({}, this.family));
  }

  prepareHome(home: string, wanted?: () => Promise<boolean>): Promise<void> {
    return prepareClaudeHome(home, false, wanted);
  }

  sessionsShared(home: string): Promise<boolean> {
    return claudeSessionsShared(home);
  }

  shareSessions(home: string, share: boolean, wanted?: () => Promise<boolean>): Promise<void> {
    return shareClaudeSessions(home, share, wanted);
  }

  proxyState(home: string | null): Promise<ProxyState> {
    return this.accountViewReader().proxyState(home);
  }

  accountViewReader() {
    let settings: ReturnType<typeof mainSettingsEnv> | undefined;
    let inherited: ReturnType<typeof inheritedClaudeProxy> | undefined;
    const accounts = new Map<string, ReturnType<typeof readClaudeAccountEnv>>();
    const accountEnv = (home: string) => {
      const pending = accounts.get(home);
      if (pending) return pending;
      const read = readClaudeAccountEnv(home);
      accounts.set(home, read);
      return read;
    };
    return {
      proxyState: async (home: string | null): Promise<ProxyState> => {
        settings ??= mainSettingsEnv();
        if (home) {
          const own = proxyFromEnv(await accountEnv(home));
          inherited ??= inheritedClaudeProxy(false, settings);
          return { own, file: null, inherited: await inherited, blocked: null };
        }
        const { proxy, file } = await readMainProxy(settings);
        return {
          own: proxy,
          file,
          inherited: await inheritedClaudeProxy(true, settings),
          blocked: await mainProxyBlock(settings),
        };
      },
      api: async (home: string | null) => (home ? accountApiFromEnv(await accountEnv(home)) : null),
    };
  }

  setProxy(home: string | null, proxy: string | null, wanted?: () => Promise<boolean>): Promise<void> {
    return home ? writeAccountProxy(home, proxy, wanted) : writeMainProxy(proxy);
  }

  egress(home: string | null): Promise<{ ip: string; country: string | null } | null> {
    // Bedrock's requests go to AWS, not Anthropic, so Anthropic's edge has nothing to say about them.
    if (isBedrockHome(home)) return Promise.resolve(null);
    return claudeEgress(home);
  }

  api(home: string | null): Promise<ApiSummary | null> {
    return home ? readAccountApi(home) : Promise.resolve(null);
  }

  clearTextProxy(
    home: string,
    baseUrl: string | null,
    through?: string | null,
    entryEnv?: Readonly<Record<string, string>>,
  ): Promise<string | null> {
    return claudeClearTextProxy(home, baseUrl, through, entryEnv);
  }

  setApi(home: string | null, config: ApiConfig, wanted?: () => Promise<boolean>): Promise<void> {
    if (!home) return Promise.reject(new Error("Your Claude CLI login's key isn't set here."));
    return writeAccountApi(home, config, wanted);
  }

  async identity(home: string | null, options: { livePlan?: boolean } = {}): Promise<Identity> {
    if (isBedrockHome(home)) {
      // Nothing signs in: the credentials are checked when they're saved, and a refusal is learned from a turn.
      const account = await readBedrockAccount(home);
      return {
        signedIn: true,
        email: null,
        plan: "AWS Bedrock",
        organization: null,
        identity: bedrockIdentity(account),
      };
    }
    const { command, prefix } = await providerCommand("claude");
    const env = spawnEnv(await this.env(home), "claude");
    const result = await run(command, [...prefix, "auth", "status", "--json"], { env, timeoutMs: 30_000 });
    const status = parseJsonObject(result.stdout);
    if (result.timedOut || typeof status?.loggedIn !== "boolean")
      throw new Error(describe(result.stderr.trim()) || "Could not read Claude sign-in status");
    const signedIn = status.loggedIn;
    // Claude Code takes a Keychain entry it couldn't read (keychain locked, `security` slower than its
    // 2 s limit) for no sign-in, so "signed out" only stands once the entry says so too.
    if (!signedIn && (await keychainSignIn(home)) !== false) {
      throw new Error("Claude reported no sign-in, but its keychain entry couldn't be read or still holds one");
    }
    const email = str(status.email);
    const orgId = str(status.orgId);
    const onKey = signedIn && (await billedPerUse(status, { ...env, ...(await settingsEnv(home).catch(() => null)) }));
    let plan = onKey ? "API key" : planLabel(status.subscriptionType);
    let planSource: Identity["planSource"];
    let billing: Billing | null | undefined;
    if (signedIn && !onKey && (email || plan === "max")) {
      const config = email
        ? await readFile(home ? join(home, ".claude.json") : mainClaudeGlobalConfig(), "utf8").catch(() => "")
        : "";
      const profile = parseJsonObject(config)?.oauthAccount as Record<string, unknown> | undefined;
      const matches =
        email &&
        fold(str(profile?.emailAddress)) === fold(email) &&
        (!orgId || fold(str(profile?.organizationUuid)) === fold(orgId));
      const name = matches ? planLabel(profile?.planDisplayName) : null;
      const tier = matches ? str(profile?.organizationRateLimitTier) : null;
      const livePlan = options.livePlan && email;
      const credentials =
        livePlan || (!name && !tier && plan === "max") ? await readCredentials(home).catch(() => null) : null;
      const live = livePlan ? await this.livePlan(home, credentials, livePlan, orgId).catch(() => null) : null;
      if (livePlan) billing = live?.billing ?? null;
      // A matching live result can explicitly end a plan. Never fill that gap from stale files.
      if (live) {
        planSource = "live";
        plan = live.plan;
      } else {
        planSource = "fallback";
        if (!plan || fold(plan) === "max")
          plan =
            name ?? planFromTier(tier) ?? (!tier && plan ? planFromTier(credentials?.rateLimitTier) : null) ?? plan;
      }
    }
    return {
      signedIn,
      email,
      plan,
      ...(planSource && { planSource }),
      organization: str(status.orgName),
      // Fold the org id like the email: stored spelling must not depend on printed case.
      identity: email ? `${fold(orgId ?? "personal")}|${fold(email)}` : null,
      ...(billing !== undefined ? { billing } : {}),
    };
  }

  private async livePlan(
    home: string | null,
    credentials: Credentials | null,
    email: string,
    orgId: string | null,
  ): Promise<{ plan: string | null; billing: Billing | null } | null> {
    const token = isFresh(credentials) ? credentials.accessToken : null;
    if (!token) return null;
    const response = await apiFetch(home, `${API}/api/oauth/profile`, {
      headers: apiHeaders(token),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      await discardBody(response);
      return null;
    }
    const profile = (await response.json()) as {
      account?: { email?: unknown; has_claude_pro?: unknown; has_claude_max?: unknown };
      organization?: {
        uuid?: unknown;
        plan_display_name?: unknown;
        rate_limit_tier?: unknown;
        subscription_status?: unknown;
      };
    } | null;
    const organization = profile?.organization;
    if (!sameText(str(profile?.account?.email), email) || (orgId && !sameText(str(organization?.uuid), orgId)))
      return null;
    if (!isRecord(organization)) return null;
    const status = fold(str(organization.subscription_status));
    const tier = planFromTier(str(organization.rate_limit_tier));
    const name = planLabel(organization.plan_display_name);
    const { has_claude_pro: pro, has_claude_max: max } = profile?.account ?? {};
    const free = tier === "free" || fold(name) === "free";
    const ended = ["expired", "inactive", "disabled"].includes(status);
    if (free || ended) return { plan: free ? "free" : null, billing: null };
    const plan = tier === "pro" ? tier : (name ?? tier ?? (max === true ? "max" : pro === true ? "pro" : null));
    if (!plan && pro === false && max === false && status !== "active") return { plan: "free", billing: null };
    if (!plan && !status && !("plan_display_name" in organization || "rate_limit_tier" in organization)) return null;
    return { plan, billing: claudeBilling(organization, Date.now()) };
  }

  async usage(home: string | null, options: { renewLogin?: boolean } = {}): Promise<UsageRead> {
    const fetchedAt = new Date().toISOString();
    // No plan windows: its tokens are counted per turn instead (see Service.countBedrockTurn).
    if (isBedrockHome(home)) return { fetchedAt, windows: [], error: null, cached: false, resets: null, credits: null };
    let credentials = await readCredentials(home).catch(() => null);
    if (!isFresh(credentials) && options.renewLogin) credentials = await this.renewLogin(home);
    const profileScope = !credentials?.scopes || credentials.scopes.includes("user:profile");
    if (credentials?.accessToken && isFresh(credentials) && profileScope) {
      try {
        // Same `cedar_ember` read as Claude Code's /limit-reset: usage plus banked resets. Spend
        // (`extra_usage`) costs Anthropic another lookup (`skip_spend` avoids it); if that fails
        // (except auth or rate limits), take the windows without spend, not none.
        const token = credentials.accessToken;
        const read = (url: string) =>
          apiFetch(home, url, { headers: apiHeaders(token), signal: AbortSignal.timeout(15_000) });
        let response = await read(USAGE_WITH_SPEND);
        const withSpend = response.ok || [401, 403, 429].includes(response.status);
        if (!withSpend) {
          await discardBody(response);
          response = await read(USAGE_WITHOUT_SPEND);
        }
        if (response.ok) {
          const body = (await response.json()) as { cedar_ember?: unknown; extra_usage?: unknown };
          const windows = parseUsage(body);
          this.noteResetStatus(home, body.cedar_ember);
          const resetStatus = parseClaudeResets(body.cedar_ember);
          return {
            fetchedAt,
            windows,
            error: null,
            cached: false,
            resets: resetStatus.offer,
            credits: null,
            checkResetsInClaude: resetStatus.checkInClaude ?? false,
            fableResets: resetStatus.fableResets,
            ...(withSpend ? { extraUsage: parseExtraUsage(body.extra_usage) } : {}),
          };
        }
        // Anthropic rate-limits this endpoint (Claude Code and Paseo read it too). Wait as asked; meanwhile
        // the last reading stays up, or Claude Code's cached copy if newer.
        if (response.status === 429) {
          await discardBody(response);
          const retryAt = Date.now() + retryDelayMs(response.headers.get("retry-after"));
          const cached = await cachedUsage(home);
          return {
            ...(cached ?? { fetchedAt, windows: [], error: null, cached: false, resets: null, credits: null }),
            retryAt,
          };
        }
        if (response.status !== 401 && response.status !== 403) {
          await discardBody(response);
          return {
            fetchedAt,
            windows: [],
            error: `Usage request failed (HTTP ${response.status})`,
            cached: false,
            resets: null,
            credits: null,
          };
        }
        await discardBody(response);
      } catch (error) {
        return {
          fetchedAt,
          windows: [],
          error: describe(error),
          cached: false,
          resets: null,
          credits: null,
        };
      }
    }
    // An idle account's token may have expired until Claude Code next uses (and refreshes) it;
    // meanwhile show Claude Code's cached utilisation for this account.
    const cached = await cachedUsage(home);
    if (cached) return cached;
    return {
      fetchedAt,
      windows: [],
      error: "Usage shows up after this account is next used.",
      cached: false,
      resets: null,
      credits: null,
    };
  }

  /** Logs (only when it changes) why an account does or doesn't show a banked reset. */
  private noteResetStatus(home: string | null, block: unknown): void {
    // The home's last segment, but `~` for one that is a username (`/Users/<name>`, `/home/<name>`).
    const last = home?.split(/[\\/]/).pop();
    const key = !home ? "CLI login" : last && !/^(Users|home)$/.test(home.split(/[\\/]/).at(-2) ?? "") ? last : "~";
    const note = describeResetBlock(block);
    const now = Date.now();
    for (const [notedKey, at] of this.resetNotedAt) {
      if (now - at > RESET_NOTE_KEEP_MS) {
        this.resetNotedAt.delete(notedKey);
        this.resetNotes.delete(notedKey);
      }
    }
    if (this.resetNotes.get(key) === note) return;
    this.resetNotes.set(key, note);
    this.resetNotedAt.set(key, now);
    // The note quotes the server's reason, surface and tier texts: one line, secrets out, like every
    // other log line (see `logLine` in service.ts), so it can't forge extra log lines.
    console.log(describeError(`[Paseo Subscriptions] Claude limit resets for ${key}: ${note}`, homedir()));
  }

  /**
   * Has Claude Code refresh an expired sign-in: `claude -p /usage` runs locally (no model call, no
   * cost) with Claude Code's own refresh-and-lock logic. Paseo Subscriptions never refreshes tokens
   * itself, so two refreshers can't race and burn a single-use refresh token.
   */
  private renewLogin(home: string | null): Promise<Credentials | null> {
    const key = home ?? "";
    let pending = this.renewing.get(key);
    if (!pending) {
      pending = (async () => {
        const { command, prefix } = await providerCommand("claude");
        await run(command, [...prefix, "-p", "/usage", "--no-session-persistence", "--output-format", "json"], {
          env: spawnEnv(await this.env(home), "claude"),
          cwd: tmpdir(),
          timeoutMs: 90_000,
        });
        return readCredentials(home).catch(() => null);
      })().finally(() => this.renewing.delete(key));
      this.renewing.set(key, pending);
    }
    return pending;
  }

  async redeemReset(
    home: string | null,
    options: { onlyAtLimit?: boolean; claimId?: string; retry?: boolean } = {},
  ): Promise<RedeemReply> {
    if (isBedrockHome(home))
      return { outcome: "none", message: "AWS Bedrock accounts have no banked resets.", left: 0 };
    let credentials = await readCredentials(home).catch(() => null);
    if (!isFresh(credentials)) credentials = await this.renewLogin(home);
    const token = credentials?.accessToken;
    if (!token || !isFresh(credentials)) {
      return {
        outcome: "error",
        message: "Couldn't use this account's sign-in. Sign it in again, then retry.",
        left: null,
        unspent: true,
      };
    }

    // Ask which grant is next: the server only accepts that one.
    let status: ReturnType<typeof parseClaudeResets>;
    try {
      const response = await apiFetch(home, USAGE_WITHOUT_SPEND, {
        headers: apiHeaders(token),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        await discardBody(response);
        return { ...statusFailure(response.status), unspent: true };
      }
      status = parseClaudeResets(((await response.json()) as { cedar_ember?: unknown }).cedar_ember);
    } catch (error) {
      return {
        outcome: "error",
        message: `Couldn't check the account's resets: ${describe(error)}`,
        left: null,
        unspent: true,
      };
    }
    if (status.offer && options.onlyAtLimit && !status.atLimit) {
      // Something refilled the account since the limit hit, for example another host sharing it spent a reset.
      return {
        outcome: "not_limited",
        message: "Claude says this account has room again, so the reset was kept.",
        left: status.offer.available,
      };
    }
    // This claim was sent before and its reply lost. Claude is off the limit now and has fewer resets
    // left, or another one next: it went through. Sent again it would spend the next one too.
    const sent = [...this.resetClaims.values()].find((claim) => claim.requestId === options.claimId);
    if (
      sent &&
      !status.atLimit &&
      ((status.offer?.available ?? 0) < sent.left || (status.nextGrantId !== null && status.nextGrantId !== sent.grant))
    )
      return {
        outcome: "already_used",
        message: "The earlier reset went through.",
        left: status.offer?.available ?? 0,
      };
    // After a restart nothing says which reset the earlier request named, so none is spent.
    if (!sent && options.retry && !status.atLimit)
      return {
        outcome: "not_limited",
        message: "An earlier reset got no answer and this account has room again, so no other one was used.",
        left: status.offer?.available ?? 0,
      };
    if (!status.offer || !status.nextGrantId) {
      return status.checkInClaude
        ? {
            outcome: "unavailable",
            message: "Check for banked resets in Claude under Settings\u00a0→\u00a0Usage.",
            left: 0,
          }
        : { outcome: "none", message: "No banked resets left on this account.", left: 0 };
    }
    if (!status.offer.usableNow) {
      return {
        outcome: "unavailable",
        message: status.offer.blockedReason ?? "The reset can't be used right now.",
        left: status.offer.available,
      };
    }

    const organization = await this.organizationId(home).catch(() => null);
    if (!organization)
      return {
        outcome: "error",
        message: "Couldn't tell which Claude organization this account belongs to.",
        left: null,
        unspent: true,
      };
    // One `request_id` per logical claim, reused until Anthropic answers definitively, so a retry
    // after a lost response dedups server-side instead of spending a second credit. The service
    // persists its claim across a restart (`claimId`); the in-memory map covers direct callers.
    const claimKey = `${organization}|${status.nextGrantId}`;
    // Expired claims decide nothing past `RESET_CLAIM_KEEP_MS`; drop them here so unanswered
    // claims for grants never retried don't accumulate one entry per claim for the daemon's life.
    const now = Date.now();
    for (const [key, claim] of this.resetClaims)
      if (!withinTtl(claim.at, now, RESET_CLAIM_KEEP_MS)) this.resetClaims.delete(key);
    const pending = this.resetClaims.get(claimKey);
    // An ID the service kept across a restart comes first: with another, the retry would spend again.
    const requestId = options.claimId || pending?.requestId || this.nextId();
    this.resetClaims.set(claimKey, {
      requestId,
      at: Date.now(),
      grant: status.nextGrantId,
      left: status.offer.available,
    });
    try {
      const response = await apiFetch(home, `${API}/api/organizations/${organization}/reset_rate_limits`, {
        method: "POST",
        headers: apiHeaders(token),
        body: JSON.stringify({ program: CLAUDE_RESET_PROGRAM, grant_id: status.nextGrantId, request_id: requestId }),
        signal: AbortSignal.timeout(25_000),
      });
      // An answer that spent nothing (a 4xx refusal, 429 excluded) ends the claim; a 5xx may have
      // spent it, so its id stays for the retry.
      const refused = response.status >= 400 && response.status < 500 && response.status !== 429;
      if (refused) this.resetClaims.delete(claimKey);
      if (!response.ok) {
        await discardBody(response);
        return { ...statusFailure(response.status), ...(refused ? { unspent: true } : {}) };
      }
      const reply = readClaimReply(await response.json().catch(() => null));
      if (reply.outcome !== "error") this.resetClaims.delete(claimKey);
      return reply;
    } catch (error) {
      return {
        outcome: "error",
        message: `The reset request didn't finish (${describe(error)}), so it may or may not have gone through. Refresh usage before trying again.`,
        left: null,
      };
    }
  }

  /** The account's organization UUID, as Claude Code records it. */
  private async organizationId(home: string | null): Promise<string | null> {
    const config = parseJsonObject(
      await readFile(home ? join(home, ".claude.json") : mainClaudeGlobalConfig(), "utf8").catch(() => ""),
    );
    const account = config?.oauthAccount as { organizationUuid?: unknown } | undefined;
    let id = typeof account?.organizationUuid === "string" ? account.organizationUuid : null;
    if (!id) {
      const { command, prefix } = await providerCommand("claude");
      const result = await run(command, [...prefix, "auth", "status", "--json"], {
        env: spawnEnv(await this.env(home), "claude"),
        timeoutMs: 30_000,
      });
      id = str(parseJsonObject(result.stdout)?.orgId);
    }
    return id && /^[0-9a-f-]{8,64}$/i.test(id) ? id : null;
  }

  async login(home: string | null, _method: LoginMethod, expectedIdentity?: string | null): Promise<LoginHandle> {
    if (isBedrockHome(home))
      throw new Error("AWS Bedrock accounts use AWS credentials: change them from the account's card.");
    const startIn = async (dir: string | null): Promise<LoginHandle> => {
      const { command, prefix } = await providerCommand("claude");
      const shim = await browserCaptureScript();
      // A private directory (mkdtemp creates it 0700): a guessable path in the shared temp dir could
      // be pre-created as a link to a file the daemon user can write, and the shim's write would follow it.
      const captureDir = shim ? await mkdtemp(join(tmpdir(), "zerosub-login-")) : null;
      try {
        const capture = captureDir ? join(captureDir, "url") : null;
        const env = spawnEnv(await this.env(dir), "claude");
        // `claude auth login` would sign in with it instead of opening its page.
        env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN = "";
        if (shim && capture) {
          env.BROWSER = shim;
          env.ZEROSUB_BROWSER_OUT = capture;
        }
        return new ClaudeLogin(command, [...prefix, "auth", "login", "--claudeai"], env, capture);
      } catch (error) {
        // The sign-in never started, so its `stop()` cleanup will never run: drop the capture dir here
        // instead of leaving it in the shared temp dir.
        if (captureDir)
          await rm(captureDir, { recursive: true, force: true }).catch((cleanupError: unknown) =>
            console.warn(
              "[Paseo Subscriptions] could not remove the sign-in capture directory after a failed sign-in start",
              describeError(cleanupError),
            ),
          );
        throw error;
      }
    };
    if (!home || !expectedIdentity) return startIn(home);

    return runStagedLogin({
      family: "claude",
      home,
      expectedIdentity,
      prepare: async (staged) => {
        await copyFile(join(home, "settings.json"), join(staged, "settings.json")).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      },
      start: (staged) => startIn(staged),
      readIdentity: (staged) => this.identity(staged),
      commit: async (staged, isCanceled) => {
        let previousSecret: string | null = null;
        let swappedKeychain = false;
        if (process.platform === "darwin") {
          const stagedSecret = await readKeychainEntry(staged);
          if (stagedSecret !== null) {
            previousSecret = await readKeychainEntry(home).catch(() => null);
            if (isCanceled()) return;
            try {
              await writeKeychainEntry(home, stagedSecret);
              swappedKeychain = true;
              if ((await readKeychainEntry(home)) !== stagedSecret) {
                throw new Error(`the Keychain entry “${keychainService(home)}” didn't read back the same`);
              }
            } catch (error) {
              if (previousSecret !== null) {
                await writeKeychainEntry(home, previousSecret).catch(() => undefined);
              } else if (swappedKeychain) {
                await deleteKeychainEntry(home).catch(() => undefined);
              }
              throw error;
            }
          }
        }
        try {
          const stagedCredsPath = join(staged, ".credentials.json");
          const hasStagedCreds = (await lstat(stagedCredsPath).catch(() => null))?.isFile() ?? false;
          if (hasStagedCreds) {
            const stagedCreds = parseJsonObject(await readFile(stagedCredsPath, "utf8").catch(() => ""));
            const liveCreds = parseJsonObject(await readFile(join(home, ".credentials.json"), "utf8").catch(() => ""));
            if (stagedCreds && !stagedCreds.mcpOAuth && isRecord(liveCreds?.mcpOAuth)) {
              await writeJsonAtomic(
                stagedCredsPath,
                { ...stagedCreds, mcpOAuth: liveCreds.mcpOAuth },
                { mode: 0o600, createParent: false },
              );
            } else {
              await chmod(stagedCredsPath, 0o600);
            }
            if (isCanceled()) return;
            await rename(stagedCredsPath, join(home, ".credentials.json"));
          }
          const stagedConfig = parseJsonObject(await readFile(join(staged, ".claude.json"), "utf8").catch(() => ""));
          if (stagedConfig && isRecord(stagedConfig.oauthAccount)) {
            const liveConfig =
              parseJsonObject(await readFile(join(home, ".claude.json"), "utf8").catch(() => "")) ?? {};
            if (isCanceled()) return;
            await writeJsonAtomic(
              join(home, ".claude.json"),
              { ...liveConfig, oauthAccount: stagedConfig.oauthAccount },
              { mode: 0o600, createParent: false },
            );
          }
        } catch (error) {
          if (swappedKeychain) {
            if (previousSecret !== null) {
              await writeKeychainEntry(home, previousSecret).catch(() => undefined);
            } else {
              await deleteKeychainEntry(home).catch(() => undefined);
            }
          }
          throw error;
        }
      },
      cleanup: async (staged) => {
        if (process.platform === "darwin") await deleteKeychainEntry(staged);
      },
    });
  }

  async logout(home: string): Promise<void> {
    // Nothing is signed in: deleting the home (and its bedrock.json) is all removing it takes.
    if (isBedrockHome(home)) return;
    const { command, prefix } = await providerCommand("claude");
    const result = await run(command, [...prefix, "auth", "logout"], {
      env: spawnEnv(await this.env(home), "claude"),
      timeoutMs: 30_000,
    });
    if (process.platform !== "darwin") return; // Elsewhere the home stores the login.
    // The CLI exits 0 even when it couldn't delete the entry, which holds a live refresh token. Thrown so
    // the cleanup tries again later, not deleting the home over it.
    await deleteKeychainEntry(home).catch((error: Error) => {
      const signedOut = result.code === 0 ? "Signed" : "Couldn't sign";
      throw new Error(`${signedOut} ${home} out, but ${error.message}`);
    });
  }

  /**
   * Which of `homes` a Claude process runs on right now (started with that `CLAUDE_CONFIG_DIR`: by
   * Paseo, or its script in a terminal), so its home isn't moved under it (see `Service.placeHomes`).
   */
  async homesInUse(homes: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    if (homes.length === 0) return found;
    await eachProcessEnvironment((line) => {
      for (const home of homesInEnvironment(line, homes, ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"]))
        found.add(home);
    });
    return found;
  }

  holdsAccount(home: string): Promise<boolean> {
    return claudeHomeHoldsAccount(home);
  }

  /**
   * Why `home`'s folder stays put: on macOS its Keychain entry moves with it (see
   * `copyCredentials`), and one too long to write through `security -i` can't. Claude Code's
   * `mcpOAuth` records alone can make it that long. Null when it can move.
   */
  async homeStays(home: string): Promise<string | null> {
    if (process.platform !== "darwin") return null; // Elsewhere the home stores the login.
    const secret = await readKeychainEntry(home);
    // Every added home's entry is named alike, so it's as long written for the folder it would move to.
    return secret !== null && addEntryCommand(home, secret) === null ? KEYCHAIN_TOO_LONG : null;
  }

  async copyCredentials(from: string, to: string): Promise<void> {
    if (process.platform !== "darwin") return; // Elsewhere the home stores the login.
    const secret = await readKeychainEntry(from);
    // Signed out, or copied before and the old entry already gone: nothing to carry over.
    if (secret === null) return;
    if (!secret.trimStart().startsWith("{") || !parseJsonObject(secret)) {
      throw new Error(
        `the Keychain entry “${keychainService(from)}” isn't what Claude Code writes, so Paseo Subscriptions left it where it is`,
      );
    }
    const there = await readKeychainEntry(to);
    if (there === secret) return;
    if (there !== null) {
      throw new Error(
        `the Keychain entry “${keychainService(to)}”, where Claude Code looks for ${to}'s sign-in, already holds another one. Delete it if nothing uses it any more, or pick another folder.`,
      );
    }
    await writeKeychainEntry(to, secret);
    if ((await readKeychainEntry(to)) !== secret) {
      await deleteKeychainEntry(to).catch((error: unknown) =>
        console.warn(
          `[Paseo Subscriptions] could not remove the Keychain entry copied to “${keychainService(to)}” after it didn't read back the same`,
          describeError(error),
        ),
      );
      throw new Error(
        `copying the Keychain entry “${keychainService(from)}” to “${keychainService(to)}” didn't read back the same`,
      );
    }
  }

  async dropCopiedCredentials(from: string, to: string): Promise<void> {
    if (process.platform !== "darwin") return;
    const copy = await readKeychainEntry(to);
    if (copy !== null && copy === (await readKeychainEntry(from))) await deleteKeychainEntry(to);
  }

  async dropOldCredentials(from: string, to: string): Promise<boolean> {
    if (process.platform !== "darwin") return true;
    if ((await readKeychainEntry(to)) === null) return (await readKeychainEntry(from)) === null;
    await deleteKeychainEntry(from);
    return true;
  }

  detectLimit = detectClaudeLimit;
  detectSignOut = detectClaudeSignOut;
}

class ClaudeLogin extends ProgressEmitter implements LoginHandle {
  readonly finished: Promise<{ ok: boolean; message: string | null }>;
  private readonly child;
  /** As printed: an escape sequence can end in the next chunk, so readers strip the whole. */
  private stdout = "";
  private stderr = "";
  private poll: ReturnType<typeof setInterval> | null = null;
  private canceled = false;
  private exited = false;
  /** The normalized code already written to the CLI, so a repeated submit writes it once. */
  private submittedCode: string | null = null;
  private killTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    private readonly capture: string | null,
  ) {
    super();
    this.child = spawn(command, args, {
      env,
      // Own group, so cancel() stops everything the sign-in started.
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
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
        this.canceled = true;
        this.killTimer = cancelChild(this.child, () => !this.exited);
        settle({ ok: false, message: "Claude sign-in timed out. Start again." });
      });
      this.child.on("error", (error) => {
        this.stop();
        settle({ ok: false, message: `Could not start Claude Code: ${describe(error)}` });
      });
      this.child.on("close", (code) => {
        this.exited = true;
        this.stop();
        if (this.canceled) return settle({ ok: false, message: "Sign-in was canceled." });
        if (code === 0) return settle({ ok: true, message: null });
        const said = stripAnsi(this.stderr);
        const failure = said
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .reverse()
          .find((line) => /login failed|error/i.test(line));
        settle({ ok: false, message: friendlyFailure(failure ?? said.trim()) });
      });
    });
    // Stream decoding preserves characters split across chunks.
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.stdout = truncateTail(this.stdout + chunk, 16_384);
      const manual = urlFromOutput(stripAnsi(this.stdout), CLAUDE_LOGIN_HOSTS, true, "/oauth/authorize");
      if (manual && manual !== this.progress.codeUrl) this.update({ codeUrl: manual, step: "waiting" });
    });
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr = truncateTail(this.stderr + chunk, 16_384);
      if (/invalid code/i.test(stripAnsi(chunk))) {
        this.update({ message: "That code didn't work. Copy the whole code from the page and paste it again." });
      }
    });
    if (capture) {
      // Elapsed-time cutoff on the monotonic clock: a wall-clock step back would otherwise
      // poll the capture file forever, and a step forward would stop it after one tick.
      const startedAt = performance.now();
      this.poll = setInterval(() => {
        void readFile(capture, "utf8")
          .then((value) => {
            const url = allowedUrl(value.trim(), CLAUDE_LOGIN_HOSTS, true);
            if (url && url !== this.progress.url) this.update({ url });
          })
          .catch((error: unknown) => {
            // Not written yet (ENOENT) is the usual case before the browser shim runs. Any other
            // failure will recur every 250 ms for 20 s, so report it once and stop polling:
            // waiting out the window without a message just looks like a sign-in that never produces a link.
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            console.error(
              "[Paseo Subscriptions] could not read the sign-in link from the browser capture file",
              describeError(error),
            );
            if (this.poll) clearInterval(this.poll);
          });
        if (performance.now() - startedAt > 20_000 && this.poll) clearInterval(this.poll);
      }, 250);
    }
  }

  async submitCode(code: string): Promise<void> {
    let value = code.trim().replace(/\s+/g, "");
    if (!value) throw new Error("Paste the code from the sign-in page.");
    // The CLI only checks that a `#state` suffix is present; the exchange uses the flow's own state.
    if (!value.includes("#")) value = `${value}#zerosub`;
    if (this.exited) throw new Error("This sign-in has ended. Start again.");
    // A double-click or retried submit must not write the code twice: the second line is read as a
    // fresh attempt by a CLI that has already consumed the first.
    if (this.submittedCode === value) return;
    this.submittedCode = value;
    this.update({ message: "Checking the code…" });
    // The child may have exited between the check above and this write; the stdin error
    // handler only keeps the daemon alive. Report it so the caller can restart sign-in.
    try {
      await new Promise<void>((resolve, reject) => {
        this.child.stdin.write(`${value}\n`, (error) => (error ? reject(error) : resolve()));
      });
    } catch {
      throw new Error("This sign-in has ended. Start again.");
    }
  }

  cancel(): void {
    if (this.exited || this.canceled) return;
    this.canceled = true;
    this.killTimer = cancelChild(this.child, () => !this.exited);
  }

  private stop(): void {
    clearTimeout(this.killTimer);
    if (this.poll) clearInterval(this.poll);
    // The capture file sits in its own private directory (see `login`); remove both.
    if (this.capture)
      void rm(dirname(this.capture), { recursive: true, force: true }).catch((error: unknown) =>
        console.warn("[Paseo Subscriptions] could not remove the sign-in capture file", describeError(error)),
      );
  }
}

function friendlyFailure(message: string): string {
  if (!message) return "Sign-in did not finish.";
  if (/status code 400/i.test(message)) return "That code was rejected. Start again and paste the newest code.";
  // The CLI's own words, minus personal data: a login failure can name the account.
  return describeError(message, homedir()).replace(/^Login failed:\s*/i, "Sign-in failed: ");
}

// --------------------------------------------------------------------------- network

/**
 * The proxy Claude Code would use for this account to reach `target`, or null if direct: Paseo's
 * launch environment (the daemon's, the provider's configured `env` over it, and for the CLI login
 * its proxy set here), with the account's `settings.json` `env` on top as at Claude Code startup,
 * then its no-proxy list. An unparseable added account's settings file is an error, not "no proxy",
 * so the token never leaves from the daemon's own address. An unparseable main one sets nothing (see
 * `mainSettingsEnv`), and the CLI login keeps its proxy set here.
 */
export async function accountProxy(home: string | null, target: string): Promise<string | null> {
  return proxyFor(await accountEnv(home), target);
}

/** The environment Claude Code starts with for this account (see `accountProxy`). */
async function accountEnv(home: string | null): Promise<Record<string, string | undefined>> {
  const env: Record<string, string | undefined> = { ...process.env, ...providerEnv("claude") };
  if (!home) {
    const settings = mainSettingsEnv();
    return Object.assign(env, await mainProxyEnv(settings), await settings);
  }
  return Object.assign(env, await settingsEnv(home));
}

/** The `env` of the account's `settings.json`, which Claude Code puts over the environment it starts in. */
async function settingsEnv(home: string | null): Promise<Record<string, string>> {
  if (!home) return mainSettingsEnv();
  const settings = await readJson(join(home, "settings.json"));
  const overrides =
    settings && typeof settings === "object" && !Array.isArray(settings)
      ? (settings as { env?: unknown }).env
      : undefined;
  const env: Record<string, string> = {};
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    for (const [key, value] of Object.entries(overrides)) if (typeof value === "string") env[key] = value;
  }
  return env;
}

/**
 * Whether agents of a sign-in run on something billed per use instead of a plan, by its
 * `claude auth status` and environment: an API key, another provider (`CLAUDE_CODE_USE_BEDROCK`), or a
 * token of the API or a gateway. `oauth_token` also stands for a subscription's `CLAUDE_CODE_OAUTH_TOKEN`,
 * and an organization's own gateway (`gateway`) can carry a plan.
 */
function billedPerUse(status: Record<string, unknown>, env: Record<string, string | undefined>): boolean {
  if (status.authMethod === "api_key" || status.authMethod === "api_key_helper") return true;
  if (!["firstParty", "gateway"].includes(str(status.apiProvider) ?? "firstParty")) return true;
  return (
    status.authMethod === "oauth_token" &&
    ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID"].some((key) => env[key]?.trim())
  );
}

/**
 * The address Anthropic sees this account's requests come from, asked of Anthropic's host through the
 * account's proxy so a domain-routing proxy takes Claude Code's path (an IP service elsewhere might
 * not). Null when requests go to another base URL, which reaches Anthropic from its own address.
 */
export async function claudeEgress(home: string | null): Promise<{ ip: string; country: string | null } | null> {
  const env = await accountEnv(home);
  const base = env.ANTHROPIC_BASE_URL?.trim();
  if (base && hostOf(base) !== hostOf(API)) return null;
  return await anthropicEgress(proxyFor(env, TRACE_URL));
}

/** Calls Anthropic with an account's token from the address that account's Claude Code uses. */
async function apiFetch(
  home: string | null,
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
): Promise<Response> {
  return proxiedFetch(await accountProxy(home, url), url, init);
}

// --------------------------------------------------------------------------- credentials (read-only)

interface Credentials {
  accessToken: string | null;
  refreshToken: string | null;
  expiresAt: number | null;
  scopes: string[] | null;
  rateLimitTier: string | null;
}

function keychainAccount(): string {
  let name: string;
  try {
    name = process.env.USER || userInfo().username;
  } catch {
    name = "claude-code-user";
  }
  return /^[a-zA-Z0-9._-]+$/.test(name) ? name : "claude-code-user";
}

/** Directory that decides where Claude Code keeps credentials for a home. */
function storageDir(home: string | null): { path: string; hashed: boolean } {
  if (home) return { path: home, hashed: true };
  return claudeStorageHome();
}

/** Matches Claude Code: "Claude Code-credentials" plus the first 8 hex of sha256(NFC path) for custom dirs. */
export function keychainService(home: string | null): string {
  const { path, hashed } = storageDir(home);
  if (!hashed) return "Claude Code-credentials";
  return `Claude Code-credentials-${createHash("sha256").update(path.normalize("NFC")).digest("hex").slice(0, 8)}`;
}

/** `security`'s exit code when there's no such keychain item (errSecItemNotFound). */
const KEYCHAIN_ITEM_NOT_FOUND = 44;

function keychainFailure(result: { code: number | null; stderr: string; timedOut: boolean }): string {
  return result.timedOut ? "timed out" : result.stderr.trim() || `exit ${result.code}`;
}

/** `security`'s answer for the home's Claude Code entry: the sign-in on stdout. */
function findKeychainEntry(home: string | null): Promise<RunResult> {
  return run(
    "/usr/bin/security",
    ["find-generic-password", "-a", keychainAccount(), "-w", "-s", keychainService(home)],
    { timeoutMs: 10_000 },
  );
}

/**
 * The home's Keychain entry exactly as Claude Code wrote it, null when there's none. Only read to
 * move it with its home (see `copyCredentials`); never logged or stored.
 */
async function readKeychainEntry(home: string): Promise<string | null> {
  const result = await findKeychainEntry(home);
  if (result.code === KEYCHAIN_ITEM_NOT_FOUND) return null;
  if (result.code !== 0)
    throw new Error(`couldn't read the Keychain entry “${keychainService(home)}” (${keychainFailure(result)})`);
  // A trailing CRLF (or lone CR) line ending from the CLI is framing, not part of the secret.
  return result.stdout.replace(/\r?\n$|\r$/, "");
}

/** Longest command `security -i` takes on one line. */
const SECURITY_LINE_MAX = 4_000;

/** Why a home whose Keychain entry is too long to copy stays put (see `ClaudeAdapter.homeStays`). */
const KEYCHAIN_TOO_LONG = "its Keychain sign-in is too long to copy without showing it in the process list";

/**
 * The `security -i` command that writes `secret` as the home's Keychain entry, or null if it's
 * longer than one line of `security -i`: the rest would run as another command.
 */
function addEntryCommand(home: string, secret: string): string | null {
  const line = `add-generic-password -U -a "${keychainAccount()}" -s "${keychainService(home)}" -X "${Buffer.from(secret, "utf8").toString("hex")}"\n`;
  // `security -i` reads this as a command line: a quote or newline an account name carried would
  // end the quoted value and run the rest as another command. The hex it holds can't, so only the
  // account and the (path-derived) service are checked.
  if (/["\\\n\r]/.test(keychainAccount()) || /["\\\n\r]/.test(keychainService(home))) return null;
  return line.length > SECURITY_LINE_MAX ? null : line;
}

/**
 * Writes the home's Keychain entry the way Claude Code does: through `security -i`'s standard
 * input, so the secret never shows in the process list.
 */
async function writeKeychainEntry(home: string, secret: string): Promise<void> {
  const service = keychainService(home);
  const line = addEntryCommand(home, secret);
  if (line === null)
    throw new Error(
      `the sign-in is too long to write to the Keychain entry “${service}” without showing it in the process list`,
    );
  const result = await run("/usr/bin/security", ["-i"], { input: line, timeoutMs: 10_000 });
  if (result.code !== 0) throw new Error(`couldn't write the Keychain entry “${service}” (${keychainFailure(result)})`);
}

async function deleteKeychainEntry(home: string): Promise<void> {
  const service = keychainService(home);
  const result = await run("/usr/bin/security", ["delete-generic-password", "-a", keychainAccount(), "-s", service], {
    timeoutMs: 10_000,
  });
  if (result.code !== 0 && result.code !== KEYCHAIN_ITEM_NOT_FOUND) {
    throw new Error(`couldn't remove the Keychain entry “${service}” (${keychainFailure(result)})`);
  }
}

/**
 * Whether the home's Keychain entry holds a Claude sign-in: false once it's gone or holds none, null
 * when it can't be read. Off macOS Claude Code keeps the sign-in in a file, and its answer stands.
 * The token is never logged or stored.
 */
async function keychainSignIn(home: string | null): Promise<boolean | null> {
  if (process.platform !== "darwin") return false;
  const result = await findKeychainEntry(home);
  if (result.code === KEYCHAIN_ITEM_NOT_FOUND) return false;
  if (result.code !== 0) return null;
  return Boolean(parseCredentials(result.stdout)?.accessToken);
}

function parseCredentials(raw: string): Credentials | null {
  let text = raw.trim();
  if (/^[0-9a-f]+$/i.test(text) && text.length % 2 === 0) text = Buffer.from(text, "hex").toString("utf8");
  const parsed = parseJsonObject(text);
  const oauth = parsed?.claudeAiOauth as Record<string, unknown> | undefined;
  if (!oauth) return null;
  return {
    accessToken: str(oauth.accessToken),
    refreshToken: str(oauth.refreshToken),
    rateLimitTier: str(oauth.rateLimitTier),
    expiresAt: epochMs(oauth.expiresAt),
    scopes: Array.isArray(oauth.scopes)
      ? oauth.scopes.filter((scope): scope is string => typeof scope === "string")
      : null,
  };
}

/** Detects a file-backed import using the CLI's login. Secrets are compared only in memory. */
export async function claudeCliCredentialConflict(home: string): Promise<"shared" | "indirect" | null> {
  if (process.platform === "darwin") return null;
  const file = join(storageDir(home).path, ".credentials.json");
  const cliFile = join(storageDir(null).path, ".credentials.json");
  const missing = (error: NodeJS.ErrnoException): null => {
    if (error.code === "ENOENT") return null;
    throw error;
  };
  const entry = await lstat(file).catch(missing);
  if (!entry) return null;
  const indirect = entry.isFile() ? null : "indirect";
  const resolved = entry.isSymbolicLink() ? await stat(file).catch(missing) : entry;
  if (!resolved?.isFile()) return indirect;

  const cliEntry = await stat(cliFile).catch(missing);
  if (!cliEntry?.isFile()) return indirect;
  if (resolved.dev === cliEntry.dev && resolved.ino === cliEntry.ino) return "shared";

  const [candidate, cli] = await Promise.all([
    readFile(file, "utf8").catch(missing),
    readFile(cliFile, "utf8").catch(missing),
  ]);
  const token = candidate && parseCredentials(candidate)?.refreshToken;
  return token && cli && token === parseCredentials(cli)?.refreshToken ? "shared" : indirect;
}

/** Supplies existing credentials to an explicit, owner-authorized copy or export. */
export async function claudeCredentialFile(home: string | null): Promise<Buffer | null> {
  if (process.platform === "darwin") {
    const result = await findKeychainEntry(home);
    if (result.code === 0 && parseCredentials(result.stdout)?.accessToken) {
      const raw = result.stdout.trim();
      return /^[0-9a-f]+$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw);
    }
  }
  const raw = await readFile(join(storageDir(home).path, ".credentials.json")).catch(() => null);
  return raw && parseCredentials(raw.toString())?.accessToken ? raw : null;
}

/** Imports a portable login into the native store when Claude uses the system Keychain. */
export async function installClaudeKeychain(
  home: string,
  file: Buffer | null,
): Promise<(() => Promise<void>) | undefined> {
  if (process.platform !== "darwin") return undefined;
  const before = await readKeychainEntry(home);
  const raw = file?.toString() ?? null;
  const next = raw && parseCredentials(raw)?.accessToken ? raw : null;
  if (next === before) return undefined;
  const restore = () => (before === null ? deleteKeychainEntry(home) : writeKeychainEntry(home, before));
  if (next === null) await deleteKeychainEntry(home);
  else await writeKeychainEntry(home, next);
  return restore;
}

export async function hostClaudeLogin() {
  const credentials = await claudeCredentialFile(null);
  if (!credentials) return null;
  const config = parseJsonObject(await readFile(mainClaudeGlobalConfig(), "utf8").catch(() => ""));
  const profile = config?.oauthAccount;
  if (!isRecord(profile)) return null;
  const email = str(profile.emailAddress);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return null;
  const organization = str(profile.organizationUuid);
  const identity = `${fold(organization ?? "personal")}|${fold(email)}`;
  const plan =
    planLabel(profile.planDisplayName) ?? planFromTier(parseCredentials(credentials.toString())?.rateLimitTier);
  return { credentials, profile, email, identity, plan, organization: null, signedIn: true };
}

/** Reads the account's OAuth token only to ask Anthropic for its usage. Never logged or stored. */
async function readCredentials(home: string | null): Promise<Credentials | null> {
  if (process.platform === "darwin") {
    const result = await findKeychainEntry(home);
    if (result.code === 0) {
      const credentials = parseCredentials(result.stdout);
      if (credentials) return credentials;
    }
  }
  const file = join(storageDir(home).path, ".credentials.json");
  return parseCredentials(await readFile(file, "utf8"));
}

async function cachedUsage(home: string | null): Promise<Usage | null> {
  const config = parseJsonObject(
    await readFile(home ? join(home, ".claude.json") : mainClaudeGlobalConfig(), "utf8").catch(() => ""),
  );
  const cache = config?.cachedUsageUtilization as { fetchedAtMs?: unknown; utilization?: unknown } | undefined;
  if (!cache || typeof cache.fetchedAtMs !== "number") return null;
  const fetchedAt = new Date(cache.fetchedAtMs);
  if (!Number.isFinite(fetchedAt.getTime())) return null;
  const windows = parseUsage(cache.utilization);
  if (windows.length === 0) return null;
  return { fetchedAt: fetchedAt.toISOString(), windows, error: null, cached: true, resets: null, credits: null };
}

const WINDOW_LABELS: Array<[key: string, label: string]> = [
  ["five_hour", "5-hour"],
  ["seven_day", "Weekly"],
  ["seven_day_opus", "Weekly · Opus"],
  ["seven_day_sonnet", "Weekly · Sonnet"],
];

/** The usage response's `extra_usage` block, or `null` when it's missing or says nothing usable. */
export function parseExtraUsage(block: unknown): ExtraUsage | null {
  if (!block || typeof block !== "object") return null;
  const record = block as Record<string, unknown>;
  if (typeof record.is_enabled !== "boolean") return null;
  const amount = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
  return {
    enabled: record.is_enabled,
    spend: amount(record.used_credits),
    limit: amount(record.monthly_limit),
    currency: typeof record.currency === "string" && record.currency ? record.currency : null,
  };
}

export function parseUsage(body: unknown): UsageWindow[] {
  if (!body || typeof body !== "object") return [];
  const record = body as Record<string, unknown>;
  const windows: UsageWindow[] = [];
  for (const [key, label] of WINDOW_LABELS) {
    const entry = record[key] as { utilization?: unknown; resets_at?: unknown } | null | undefined;
    const used = usedPercent(entry?.utilization);
    if (used !== null) windows.push({ id: key, label, usedPercent: used, resetsAt: isoTime(entry?.resets_at) });
  }
  if (Array.isArray(record.limits)) {
    for (const limit of record.limits as Array<Record<string, unknown>>) {
      const used = limit?.kind === "weekly_scoped" ? usedPercent(limit.percent) : null;
      if (used === null) continue;
      const scope = limit.scope as
        | { model?: { display_name?: unknown }; surface?: { display_name?: unknown } }
        | undefined;
      const name = str(scope?.model?.display_name) ?? str(scope?.surface?.display_name);
      if (!name) continue;
      const label = `Weekly · ${name}`;
      if (windows.some((window) => window.label === label)) continue;
      windows.push({
        id: `weekly_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
        label,
        usedPercent: used,
        resetsAt: isoTime(limit.resets_at),
      });
    }
  }
  return windows;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  try {
    const value = JSON.parse(text.slice(start)) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}
