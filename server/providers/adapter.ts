import { spawn } from "node:child_process";
import type { PluginHookContext, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { ApiSummary, Billing, Family, LoginMethod, LoginStep, Usage } from "../../shared/model";
import type { RedeemOutcome } from "../../shared/rpc";
import { nfc, truncateTail } from "../../shared/text";
import { armLoginTimeout, cancelChild, stripAnsi } from "../runtime/run-command";
import type { ApiConfig } from "../storage/api-config";
import { providerEnv } from "../storage/provider-config";

type AgentRef = ReturnType<PluginHookContext["paseo"]["agents"]["ref"]>;
export type AgentTimelineItem = Awaited<ReturnType<AgentRef["timeline"]["refetch"]>>["entries"][number]["item"];

/** Provider response to a reset request. */
export interface RedeemReply {
  outcome: RedeemOutcome;
  message: string;
  left: number | null;
  /** An error that spent nothing: the reset request was never sent, or the provider refused it. */
  unspent?: true;
}

export interface Identity {
  signedIn: boolean;
  /** The CLI confirmed access but its identity store could not be read. */
  identityUnavailable?: boolean;
  email: string | null;
  plan: string | null;
  /** A provider confirmed the plan (including no plan), or only a local fallback was available. */
  planSource?: "live" | "fallback";
  organization: string | null;
  /** Key for spotting the same account twice (org + email, or ChatGPT workspace + member email). */
  identity: string | null;
  /**
   * Billing read from the provider on a live read (`livePlan`): null when read and none was stated
   * or the read failed; absent when not read.
   */
  billing?: Billing | null;
}

/**
 * `window`: a rolling usage window (5-hour, weekly, per-model) that usage readings track.
 * `budget`: a spend cap, credit balance or org budget, invisible in usage windows.
 */
export type LimitKind = "window" | "budget";

/**
 * A usage reading, plus when to ask again if the provider said to slow down. An adapter may leave
 * `credits` out; the reading is stored with `null` then.
 */
export type UsageRead = Omit<Usage, "credits"> & { credits?: Usage["credits"]; retryAt?: number };

export interface LimitHit {
  kind: LimitKind;
  /** Provider-reported reset time, if known. */
  resetsAt: string | null;
  message: string;
  /**
   * The lowercase model name a limit is scoped to ("fable", "opus"): the limit of that model's own
   * window, which leaves the account usable for other models. Null for a limit of the whole account.
   */
  scope?: string | null;
}

/** Completed turn reported by Paseo. */
export interface TurnEvent {
  outcome: PluginTurnOutcome;
  timeline: readonly AgentTimelineItem[];
  /** Paseo's id for the turn; `null` when the turn failed before it started. */
  turnId?: string | null;
}

interface LoginProgress {
  step: LoginStep;
  /** Link that finishes by itself when opened on the daemon machine (localhost callback), or the device-code page. */
  url: string | null;
  /** Link to the code to paste back. Works from any device. */
  codeUrl: string | null;
  userCode: string | null;
  message: string | null;
}

export interface LoginHandle {
  readonly progress: LoginProgress;
  onProgress(listener: (progress: LoginProgress) => void): void;
  submitCode(code: string): Promise<void>;
  cancel(): void;
  /** Settles when the flow ends. */
  readonly finished: Promise<{ ok: boolean; message: string | null }>;
}

/** Where an account's CLI gets its proxy (see `FamilyAdapter.proxyState`). */
export interface ProxyState {
  /** Its own proxy, or null if inherited. */
  own: string | null;
  /** The user's file its own proxy is kept in, where setting one changes it; null when that's the plugin's. */
  file: string | null;
  /** Inherited proxy and its source, or null for a direct connection. */
  inherited: { proxy: string; from: string } | null;
  /** Reason proxy editing is blocked, or null if allowed. */
  blocked?: string | null;
}

/**
 * Launch-environment changes for a session. `null` means "inherit the daemon's value": the key is
 * dropped from the per-session override map, and left untouched for processes Paseo Subscriptions spawns.
 */
export type EnvPatch = Record<string, string | null>;

/** Everything provider-specific. The service only talks to accounts through this. */
export interface FamilyAdapter {
  readonly family: Family;
  /** A live conversation can reopen on another account of this provider. */
  readonly portable: boolean;
  /** Minimum interval between usage checks per account, including forced refreshes. */
  readonly usageSpacingMs: number;
  available(): Promise<{ ok: boolean; detail: string | null }>;
  /**
   * Creates or refreshes a managed home: isolated credentials, everything else shared with main.
   * `wanted`, if given, is asked once nothing else works on the home; false leaves it untouched.
   */
  prepareHome(home: string, wanted?: () => Promise<boolean>): Promise<void>;
  /** Whether a managed home's sessions folder is main's (Claude only); each home has its own unless shared. */
  sessionsShared?(home: string): Promise<boolean>;
  /** Shares a managed home's sessions folder with main's, or gives it its own again; `wanted` as for `prepareHome`. */
  shareSessions?(home: string, share: boolean, wanted?: () => Promise<boolean>): Promise<void>;
  /** `home === null` is the CLI login. `session`: the folder of a session Paseo opens, if any. */
  env(home: string | null, session?: { cwd: string }): Promise<EnvPatch>;
  /** Account-specific model IDs, or null when the catalog could not be read. */
  models?(home: string | null): Promise<ReadonlySet<string> | null>;
  identity(home: string | null, options?: { livePlan?: boolean }): Promise<Identity>;
  /**
   * Usage windows and banked resets. `renewLogin` lets the adapter have the CLI refresh an expired
   * sign-in first (slow, so only for explicit requests, and at most every 30 minutes in the background).
   */
  usage(home: string | null, options?: { renewLogin?: boolean }): Promise<UsageRead>;
  /**
   * Spends one banked reset on request or with automatic resets enabled. Automatic use requires
   * the provider to still see the limit, so two hosts sharing an account can't reset it twice.
   * `retry`: an earlier call sent `claimId` already, and its answer was lost.
   */
  redeemReset(
    home: string | null,
    options?: { onlyAtLimit?: boolean; claimId?: string; retry?: boolean },
  ): Promise<RedeemReply>;
  login(home: string | null, method: LoginMethod, expectedIdentity?: string | null): Promise<LoginHandle>;
  logout(home: string): Promise<void>;
  /**
   * An API account's key (reduced to a hint), base URL and, for Claude, its key kind and traffic
   * switches; null for a subscription login. `home === null` (the CLI login) only where `mainApi` says so.
   */
  api?(home: string | null): Promise<ApiSummary | null>;
  /** The CLI login's Anthropic key and base URL can be set here too. */
  readonly mainApi?: boolean;
  /**
   * Stores an API account's key (`null` keeps the current one), base URL and, for Claude, key kind
   * and traffic switches. `wanted`, if given, is asked once nothing else works on the home; false
   * throws and writes nothing.
   */
  setApi?(home: string | null, config: ApiConfig, wanted?: () => Promise<boolean>): Promise<void>;
  /**
   * The proxy an added account's requests to `baseUrl` would cross as plain http:// (`through`: as
   * if it were that one), which could read its key; null when none would. For providers whose API
   * accounts keep their key in the home's settings (Claude's; Pi checks its own when it writes).
   */
  clearTextProxy?(
    home: string,
    baseUrl: string | null,
    through?: string | null,
    entryEnv?: Readonly<Record<string, string>>,
  ): Promise<string | null>;
  /**
   * Where an account's CLI (`home === null`: the CLI login) gets its proxy, for providers that
   * let Paseo Subscriptions set one per account (Claude's, Pi's and Antigravity gateways').
   */
  proxyState?(home: string | null): Promise<ProxyState>;
  /** Read-only account lookups sharing file reads for one Accounts response. */
  accountViewReader?(): Pick<FamilyAdapter, "proxyState" | "api">;
  /** Sets (or clears, with `null`) an account's proxy, for processes started afterward. `wanted` as for `setApi`. */
  setProxy?(home: string | null, proxy: string | null, wanted?: () => Promise<boolean>): Promise<void>;
  /** The address Anthropic sees the account's requests come from; null when they go somewhere else first. */
  egress?(home: string | null): Promise<{ ip: string; country: string | null } | null>;
  /**
   * Which of `homes` a process of the provider's CLI runs on right now, so a home isn't moved under
   * it (see `Service.placeHomes`). Providers that have it keep added accounts' homes outside `homes/`.
   */
  homesInUse?(homes: readonly string[]): Promise<Set<string>>;
  /**
   * Whether `home` holds a sign-in or key, which a folder recreated by a sync or the CLI lacks. Tells
   * which of two folders left by an interrupted move is the account.
   */
  holdsAccount?(home: string): Promise<boolean>;
  /**
   * Why `home`'s folder must stay though due to move: what the CLI keeps for it outside the folder
   * can't be carried safely (Claude's Keychain entry, when too long to write without showing it in
   * the process list). Null when it can move.
   */
  homeStays?(home: string): Promise<string | null>;
  /**
   * Before a home's folder moves from `from` to `to`: copies what the CLI keeps for it outside the
   * folder (Claude's Keychain entry on macOS) to where it looks for `to`'s, and checks the copy.
   * No-op where the sign-in lives in the folder, or once it has succeeded.
   */
  copyCredentials?(from: string, to: string): Promise<void>;
  /**
   * Undoes `copyCredentials` for a move that didn't happen: removes `to`'s copy, but only while it's
   * the same as `from`'s, so an entry that was there before is never touched.
   */
  dropCopiedCredentials?(from: string, to: string): Promise<void>;
  /**
   * Once the account's home is saved as `to`: removes `from`'s copy, but only while `to` holds a
   * sign-in of its own, so the account's login is never left nowhere. False when it left `from`'s.
   */
  dropOldCredentials?(from: string, to: string): Promise<boolean>;
  /** Looks for a subscription usage-limit failure in a finished turn. */
  detectLimit(event: TurnEvent): LimitHit | null;
  /** Looks for a turn that failed because the account's login is no longer valid. */
  detectSignOut(event: TurnEvent): string | null;
  /**
   * Mints its reset-claim ids from the run's single generator (the service's `nextId`), so one
   * seed governs a whole run. The service calls this at construction; standalone use keeps its own.
   */
  withIds?(nextId: () => string): void;
}

/**
 * Stands in for a family the service was given no adapter for: never available, so it never shows
 * and nothing is routed to it.
 */
export function missingAdapter(family: Family): FamilyAdapter {
  const none = async (): Promise<never> => {
    throw new Error(`${family} isn't set up here.`);
  };
  return {
    family,
    // Not portable: with no adapter the family's routing is unknown, so never treat a
    // history-bearing agent as movable or hand it off onto a missing adapter's account.
    portable: false,
    usageSpacingMs: 60_000,
    available: async () => ({ ok: false, detail: null }),
    prepareHome: none,
    env: async () => ({}),
    identity: none,
    usage: none,
    redeemReset: none,
    login: none,
    logout: none,
    detectLimit: () => null,
    detectSignOut: () => null,
  };
}

/**
 * The environment for a process Paseo Subscriptions spawns against `patch`: what Paseo gives a session of the
 * family's provider, the daemon's environment with the provider's configured `env` over it.
 */
export function spawnEnv(patch: EnvPatch, family: Family): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...providerEnv(family) };
  for (const [key, value] of Object.entries(patch)) if (value !== null) env[key] = value;
  return env;
}

/** Applies `patch` to a session's launch override map. */
export function applyEnv(patch: EnvPatch, requestEnv: Record<string, string>): Record<string, string> {
  const env = { ...requestEnv };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** `value` as trimmed NFC text, or null when it is not a non-empty string. */
export function str(value: unknown): string | null {
  return typeof value === "string" ? nfc(value.trim()) || null : null;
}

/** Shared helper for login handles: progress state plus listeners. */
export class ProgressEmitter {
  progress: LoginProgress = { step: "starting", url: null, codeUrl: null, userCode: null, message: null };
  private readonly listeners = new Set<(progress: LoginProgress) => void>();

  onProgress(listener: (progress: LoginProgress) => void): void {
    this.listeners.add(listener);
  }

  update(patch: Partial<LoginProgress>): void {
    this.progress = { ...this.progress, ...patch };
    for (const listener of this.listeners) listener(this.progress);
  }
}

/**
 * A CLI sign-in that prints its link (and maybe a code) and exits 0 once signed in (Grok's):
 * progress from `readLink` over the accumulated output, `failure` words the non-zero exit. No pasted code.
 */
export class CliLogin extends ProgressEmitter implements LoginHandle {
  readonly finished: Promise<{ ok: boolean; message: string | null }>;
  private readonly child;
  /** As printed: an escape sequence can end in the next chunk, so readers strip the whole. */
  private output = "";
  private canceled = false;
  private exited = false;
  private killTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    private readonly opts: {
      timeoutMessage: string;
      startMessage(error: Error): string;
      failure(lines: string[]): string;
      readLink(output: string, progress: LoginProgress): Partial<LoginProgress> | null;
      submitMessage: string;
    },
  ) {
    super();
    this.child = spawn(command, args, {
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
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
        settle({ ok: false, message: opts.timeoutMessage });
      });
      this.child.on("error", (error) => {
        clearTimeout(this.killTimer);
        settle({ ok: false, message: opts.startMessage(error) });
      });
      this.child.on("close", (code) => {
        this.exited = true;
        clearTimeout(this.killTimer);
        if (this.canceled) return settle({ ok: false, message: "Sign-in was canceled." });
        if (code === 0) return settle({ ok: true, message: null });
        const lines = stripAnsi(this.output)
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        settle({ ok: false, message: opts.failure(lines) });
      });
    });
    const read = (chunk: string) => {
      this.output = truncateTail(this.output + chunk, 16_384);
      const patch = opts.readLink(stripAnsi(this.output), this.progress);
      if (patch) this.update(patch);
    };
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", read);
    this.child.stderr.on("data", read);
  }

  async submitCode(): Promise<void> {
    throw new Error(this.opts.submitMessage);
  }

  cancel(): void {
    if (this.exited || this.canceled) return;
    this.canceled = true;
    this.killTimer = cancelChild(this.child, () => !this.exited);
  }
}
