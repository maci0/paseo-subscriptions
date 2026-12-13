import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { CodexFastUntilSchema } from "./codex-fast-date";
import { hasControlCharacter } from "./text";
import {
  ApiKeyKindSchema,
  ApiPriceSchema,
  BedrockSourceSchema,
  ExcludedModelsSchema,
  FamilySchema,
  LoginMethodSchema,
  LoginViewSchema,
  NfcStringSchema,
  StateViewSchema,
  TrafficSwitchesSchema,
} from "./model";

/** A user label: NFC-normalized before the 40-code-unit limit, so NFD and NFC spellings count alike; no control characters. */
const LabelSchema = NfcStringSchema.pipe(
  z
    .string()
    .trim()
    .min(1)
    .max(40)
    .refine((value) => !hasControlCharacter(value), "no control characters"),
);

const OkSchema = z.object({ ok: z.literal(true) });
const AccountIdSchema = z.object({ accountId: z.string() });

export const getState = defineRpc({
  name: "subscriptions.state",
  input: z.object({
    refreshUsage: z.boolean().optional(),
    /** With `refreshUsage`, only this account's usage is read. */
    accountId: z.string().optional(),
  }),
  output: StateViewSchema,
});

export const previewRoute = defineRpc({
  name: "subscriptions.preview",
  input: z.object({ family: FamilySchema, model: z.string().trim().max(200), unavailable: z.string().optional() }),
  output: z.object({
    selected: z.string().nullable(),
    reasons: z.array(z.object({ label: z.string(), reason: z.string() })),
  }),
});

export const startLogin = defineRpc({
  name: "subscriptions.login.start",
  input: z.object({
    family: FamilySchema,
    /** Re-authenticate an existing account. */
    accountId: z.string().optional(),
    method: LoginMethodSchema.default("browser"),
    /** Set the new account's proxy before CLI sign-in to route sign-in through it. */
    proxy: z.string().trim().max(2048).optional(),
    /** New Claude accounts use the default sessions folder, `~/.claude/sessions` (see `setAccountSessionsShared`). */
    shareSessions: z.boolean().optional(),
  }),
  output: LoginViewSchema,
});

export const submitLoginCode = defineRpc({
  name: "subscriptions.login.code",
  input: z.object({ loginId: z.string(), code: z.string().trim().min(1) }),
  output: LoginViewSchema,
});

export const cancelLogin = defineRpc({
  name: "subscriptions.login.cancel",
  input: z.object({ loginId: z.string() }),
  output: LoginViewSchema.nullable(),
});

export const setQuotaCeiling = defineRpc({
  name: "subscriptions.accounts.quota-ceiling",
  input: z.object({
    accountId: z.string(),
    windowId: z.string().min(1).max(128),
    percent: z.number().int().min(1).max(100),
  }),
  output: OkSchema,
});

export const setAccountPriority = defineRpc({
  name: "subscriptions.accounts.priority",
  input: z.object({
    accountId: z.string(),
    priority: z.number().int().min(1).max(9).nullable().optional(),
    weight: z.number().int().min(1).max(9).optional(),
    excludedModels: ExcludedModelsSchema.optional(),
  }),
  output: OkSchema,
});

export const setCodexFastUntil = defineRpc({
  name: "subscriptions.accounts.codex-fast-until",
  input: z.object({ accountId: z.string(), until: CodexFastUntilSchema }),
  output: OkSchema,
});

export const renameAccount = defineRpc({
  name: "subscriptions.accounts.rename",
  input: z.object({ accountId: z.string(), label: LabelSchema }),
  output: OkSchema,
});

const ApiFieldsSchema = TrafficSwitchesSchema.extend({
  /** Omit for Pi, which accepts only API keys. */
  keyKind: ApiKeyKindSchema.optional(),
  /** Empty or omitted on edit keeps the current key. */
  key: z.string().trim().max(4096).optional(),
  /** Empty for Anthropic's API. */
  baseUrl: z.string().trim().max(2048).optional(),
});

/**
 * Adds an API key or token account instead of a subscription: Claude, or Pi (an Anthropic API key its
 * agents use), with optional base URL and proxy; or ChatGPT (an OpenAI API key, `family: "codex"`,
 * no base URL or proxy).
 */
export const addApiAccount = defineRpc({
  name: "subscriptions.accounts.api.add",
  input: ApiFieldsSchema.extend({
    /** Left out, it's a Claude one when `keyKind` is given and a Pi one otherwise. */
    family: z.enum(["claude", "codex", "pi"]).optional(),
    label: LabelSchema,
    key: z.string().trim().min(1).max(4096),
    proxy: z.string().trim().max(2048).optional(),
    /** New Claude accounts use the default sessions folder, `~/.claude/sessions` (see `setAccountSessionsShared`). */
    shareSessions: z.boolean().optional(),
  }),
  output: AccountIdSchema,
});

/** Changes an API account's key (empty or omitted keeps it), base URL or traffic switches; Pi's own login's too. */
export const updateApiAccount = defineRpc({
  name: "subscriptions.accounts.api.update",
  input: ApiFieldsSchema.extend({ accountId: z.string() }),
  output: OkSchema,
});

/** Adds an Azure OpenAI account (endpoint, API key) under ChatGPT (Codex). A key the endpoint refuses isn't saved; `warning` says when it couldn't be checked. */
export const addAzureAccount = defineRpc({
  name: "subscriptions.accounts.azure.add",
  input: z.object({
    label: LabelSchema,
    /** `https://<resource>.openai.azure.com/openai/v1`; a bare resource URL gets `/openai/v1`. */
    endpoint: z.string().trim().min(1).max(2048),
    key: z.string().trim().min(1).max(4096),
  }),
  output: z.object({ accountId: z.string(), warning: z.string().nullable() }),
});

/** Changes an Azure OpenAI account's endpoint, key (empty or omitted keeps it) or price table (USD per million tokens, by model). */
export const updateAzureAccount = defineRpc({
  name: "subscriptions.accounts.azure.update",
  input: z.object({
    accountId: z.string(),
    endpoint: z.string().trim().max(2048).optional(),
    key: z.string().trim().max(4096).optional(),
    prices: z.record(z.string().trim().max(200), ApiPriceSchema).optional(),
  }),
  output: z.object({ ok: z.literal(true), warning: z.string().nullable() }),
});

const BedrockFields = {
  /** An AWS region code, like `eu-central-1`. */
  region: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .refine((value) => !hasControlCharacter(value), "no control characters"),
  source: BedrockSourceSchema,
  /** For `profile`: store only the profile name from the host's ~/.aws config. */
  profile: z.string().trim().max(128).optional(),
  /** For `keys`: store the secret and session token in the account home and never return them. */
  accessKeyId: z.string().trim().max(128).optional(),
  secretAccessKey: z.string().trim().max(1024).optional(),
  sessionToken: z.string().trim().max(4096).optional(),
  /** Model or inference-profile IDs for ANTHROPIC_MODEL and the Opus, Sonnet and Haiku defaults; empty keeps Claude Code's. */
  models: z
    .object({
      model: z.string().trim().max(200).optional(),
      opus: z.string().trim().max(200).optional(),
      sonnet: z.string().trim().max(200).optional(),
      haiku: z.string().trim().max(200).optional(),
    })
    .optional(),
};

/** Adds an AWS Bedrock account under Claude. Credentials are checked with the host's `aws` CLI if present; refused ones aren't saved; `warning` says when unchecked. */
export const addBedrockAccount = defineRpc({
  name: "subscriptions.accounts.bedrock.add",
  input: z.object({
    label: LabelSchema,
    ...BedrockFields,
    /** New Claude accounts use the default sessions folder, `~/.claude/sessions` (see `setAccountSessionsShared`). */
    shareSessions: z.boolean().optional(),
  }),
  output: z.object({ accountId: z.string(), warning: z.string().nullable() }),
});

/** Changes an AWS Bedrock account's region, credentials (an empty secret keeps it), models or price table. */
export const updateBedrockAccount = defineRpc({
  name: "subscriptions.accounts.bedrock.update",
  input: z.object({
    accountId: z.string(),
    ...BedrockFields,
    region: BedrockFields.region.optional(),
    source: BedrockFields.source.optional(),
    prices: z.record(z.string().trim().max(200), ApiPriceSchema).optional(),
  }),
  output: z.object({ ok: z.literal(true), warning: z.string().nullable() }),
});

/**
 * The host's AWS region (environment, ~/.aws/config, or its EC2 instance) to prefill the Bedrock form.
 * Requested only when the form opens; answers within a couple of seconds, null when none.
 */
export const detectBedrockRegion = defineRpc({
  name: "subscriptions.accounts.bedrock.region",
  input: z.object({}),
  output: z.object({ region: z.string().nullable(), source: z.enum(["environment", "config", "instance"]).nullable() }),
});

/** Sets a Claude or Pi account's proxy (their CLI logins' included); an empty value clears it. */
export const setAccountProxy = defineRpc({
  name: "subscriptions.accounts.proxy",
  input: z.object({ accountId: z.string(), proxy: z.string().trim().max(2048) }),
  output: z.object({ ok: z.literal(true), proxy: z.string().nullable() }),
});

/** Shares an added Claude account's sessions folder with the CLI's own, or gives it its own again. */
export const setAccountSessionsShared = defineRpc({
  name: "subscriptions.accounts.sessions",
  input: z.object({ accountId: z.string(), shared: z.boolean() }),
  output: z.object({ ok: z.literal(true), shared: z.boolean() }),
});

export const migrateClaudeLaunchers = defineRpc({
  name: "subscriptions.accounts.migrate-launchers",
  input: z.object({}),
  output: OkSchema,
});

/** Changes the folder for added Claude account homes (empty: default `~/.claude-config`); existing ones move there. `moving`: how many are due. */
export const setClaudeHomesDir = defineRpc({
  name: "subscriptions.accounts.homes",
  input: z.object({ dir: z.string().trim().max(1024) }),
  output: z.object({ ok: z.literal(true), dir: z.string(), moving: z.number() }),
});

/** Add an existing signed-in Claude Code folder in place as a Claude account. */
export const importAccount = defineRpc({
  name: "subscriptions.accounts.import",
  input: z.object({ path: z.string().trim().min(1).max(1024) }),
  output: AccountIdSchema,
});

/** Changes the folder for added Pi account homes (empty: default `~/.pi-config`); existing ones move there. `moving`: how many are due. */
export const setPiHomesDir = defineRpc({
  name: "subscriptions.accounts.pi.homes",
  input: z.object({ dir: z.string().trim().max(1024) }),
  output: z.object({ ok: z.literal(true), dir: z.string(), moving: z.number() }),
});

/** Adds back a Pi account from the folder Paseo Subscriptions kept when it was removed. */
export const importPiAccount = defineRpc({
  name: "subscriptions.accounts.pi.import",
  input: z.object({ path: z.string().trim().min(1).max(1024) }),
  output: AccountIdSchema,
});

const ReopenSummarySchema = z.object({
  reopened: z.array(z.string()),
  /** Busy agents move after their current turn. */
  deferred: z.array(z.string()),
  failed: z.array(z.object({ agentId: z.string(), error: z.string() })),
  /** Move continues after the response. Each agent's timeline records its outcome. */
  pending: z.array(z.string()).default([]),
  /** A conversation that could not move in place and continues in this account's agent instead. */
  continuedIn: z.object({ agentId: z.string(), title: z.string() }).nullable().default(null),
});
export type ReopenSummary = z.infer<typeof ReopenSummarySchema>;

/** `movedAgents`: how many agents ran on the account. `moves`: how moving them went (older servers don't say). */
export const removeAccount = defineRpc({
  name: "subscriptions.accounts.remove",
  /** `signOut`: also sign out an account whose folder stays (one kept outside the plugin's); an older server ignores it. */
  input: z.object({ accountId: z.string(), signOut: z.boolean().optional() }),
  output: z.object({ ok: z.literal(true), movedAgents: z.number(), moves: ReopenSummarySchema.optional() }),
});

export const clearAccountLimit = defineRpc({
  name: "subscriptions.accounts.available",
  input: z.object({ accountId: z.string() }),
  output: OkSchema,
});

const RedeemOutcomeSchema = z.enum([
  /** Limits were refilled. */
  "reset",
  /** The provider kept the reset because the account isn't at a limit. */
  "not_limited",
  /** No banked reset to use. */
  "none",
  "already_used",
  /** Resets are cooling down; try later. */
  "cooldown",
  /** The provider won't let this account use a reset right now. */
  "unavailable",
  /** The request failed or its result is unknown. */
  "error",
  /** Still going when the answer was sent (or one already was); the account's usage shows the result. */
  "pending",
]);
export type RedeemOutcome = z.infer<typeof RedeemOutcomeSchema>;

const RedeemResultSchema = z.object({
  outcome: RedeemOutcomeSchema,
  message: z.string(),
  /** Resets left afterwards, when the provider says. */
  left: z.number().nullable(),
  /** The agent the reset was used for, if any, was told to carry on. */
  continued: z.boolean(),
});
export type RedeemResult = z.infer<typeof RedeemResultSchema>;

export const redeemReset = defineRpc({
  name: "subscriptions.accounts.redeem",
  input: z.object({
    accountId: z.string(),
    /** An agent stopped by this account's limit; it continues after a successful reset. */
    agentId: z.string().optional(),
  }),
  output: RedeemResultSchema,
});

export const setNextAgentAccount = defineRpc({
  name: "subscriptions.accounts.next_agent",
  input: z.object({ accountId: z.string(), enabled: z.boolean() }),
  output: z.object({ until: z.string().nullable() }),
});

export const setDefaultAccount = defineRpc({
  name: "subscriptions.accounts.default",
  input: z.object({ accountId: z.string() }),
  output: ReopenSummarySchema,
});

export const setCliLoginsHidden = defineRpc({
  name: "subscriptions.accounts.hide-cli-logins",
  input: z.object({ hidden: z.boolean() }),
  output: ReopenSummarySchema,
});

/** Sets an account aside for a while (nothing is routed to it) or brings it back. */
export const setAccountEnabled = defineRpc({
  name: "subscriptions.accounts.enabled",
  input: z.object({ accountId: z.string(), enabled: z.boolean() }),
  output: ReopenSummarySchema.extend({
    /** ChatGPT conversations that stay on the disabled account because they can't change accounts. */
    stayed: z.number(),
  }),
});

/** Carries an agent's work on in a new agent on the other provider (Claude ↔ ChatGPT), or on this host's OpenCode. */
export const forkAgent = defineRpc({
  name: "subscriptions.agents.fork",
  input: z.object({ agentId: z.string(), destination: z.enum(["other", "opencode"]).default("other") }),
  output: z.object({
    agentId: z.string(),
    title: z.string(),
    /**
     * Delivery: `sent` (confirmed), `up-to-date` (nothing new), `found` (existing continuation without
     * a provable checkpoint; nothing sent), or `uncertain` (prior handoff lacks a trustworthy receipt; nothing more sent).
     */
    delivery: z.enum(["sent", "up-to-date", "found", "uncertain"]).default("sent"),
  }),
});

/** One piece of background work an agent left running after its turn, as Paseo describes it. */
const BackgroundJobSchema = z.object({
  /** Paseo's kind: `shell`, `monitor` (a watcher), or `other`. */
  kind: z.string(),
  description: z.string().nullable(),
  command: z.string().nullable(),
});
export type BackgroundJob = z.infer<typeof BackgroundJobSchema>;

/** Why `subscriptions.agents.move_before_limit` didn't move the agent (`detail` is display text). Callers treat unknown values as `refused`, not retryable. */
const MoveBeforeLimitReasonSchema = z.enum([
  /** `waiting`: a turn is running. Ask again once it ends. */
  "busy_turn",
  /** `waiting`: background work is running (see `backgroundWork`). Ask again once it ends, or with `stopBackgroundWork`. */
  "background_work",
  /** Automatic switching is off in the plugin's settings. */
  "auto_switch_off",
  /** The agent is closed, archived or gone. */
  "not_open",
  /** The agent's conversation can't change accounts in place (Codex, Grok, Cursor, Antigravity). */
  "unsupported_provider",
  /** The account is missing, of another provider, an API key or paid stand-in, or can't take the agent now. */
  "ineligible_target",
  /** The agent is pinned to an account by the user or `subscriptions.agents.account`. */
  "user_pinned",
  /** It changed accounts too often in the last 10 minutes. Ask again later. */
  "switch_guard",
  /** Another move of this agent is under way. Ask again shortly. */
  "in_progress",
  /** The reload failed; the agent stays where it was. Ask again later. */
  "reload_failed",
  /** The reload worked, but the agent opened on another account (`accountId`): the target couldn't take it by then. */
  "landed_elsewhere",
]);
export type MoveBeforeLimitReason = z.infer<typeof MoveBeforeLimitReasonSchema>;

const MoveBeforeLimitResultSchema = z.object({
  /**
   * `moved`: now on the account. `already`: was there. `waiting`: unchanged, a turn or background work
   * runs (`waitingFor`); ask again later. `pending`: reload outlasted the answer; `subscriptions.state` and the
   * timeline say where it lands. `refused`: not moved (`reason`). Releases before `reason` answered
   * `waiting` for a move they queued instead.
   */
  outcome: z.enum(["moved", "waiting", "already", "refused", "pending"]),
  /** Machine-readable cause for `waiting` and `refused`; null otherwise. */
  reason: MoveBeforeLimitReasonSchema.nullable().default(null),
  /** Asking again as is can succeed later (see `reason`). */
  retryable: z.boolean().default(false),
  /** The account the agent's live session runs on when Paseo Subscriptions answered, or null if it has none. */
  accountId: z.string().nullable().default(null),
  /** Display text; not for matching. */
  detail: z.string().nullable(),
  /** For `waiting`: a running `turn` or `background` work. Null otherwise. */
  waitingFor: z.enum(["turn", "background"]).nullable().default(null),
  /** For `waiting` on background work: the jobs still running. */
  backgroundWork: z.array(BackgroundJobSchema).default([]),
  /** Background work ended: on `moved`/`pending`, stops plus what the reload ended; otherwise only Paseo-confirmed stops, which stay stopped. */
  stopped: z.array(BackgroundJobSchema).default([]),
});
export type MoveBeforeLimitResult = z.infer<typeof MoveBeforeLimitResultSchema>;

/**
 * Moves one agent between turns to the named account before its own hits its limit. For plugins that
 * stop a session at their own threshold below 100% (no limit yet for Paseo Subscriptions), to move it
 * to an account with room instead of holding it. Handled as an automatic move: not pinned, every
 * guard applies. See README, Plugin contracts.
 */
export const moveBeforeLimit = defineRpc({
  name: "subscriptions.agents.move_before_limit",
  input: z.object({
    agentId: z.string(),
    accountId: z.string(),
    /**
     * Move despite background work: stop what Paseo can, then reopen (ending the rest). Off by default
     * (`waiting` while it runs). Daemon-owned work (heartbeats, its jobs) survives a reopen and never blocks one.
     */
    stopBackgroundWork: z.boolean().optional(),
  }),
  output: MoveBeforeLimitResultSchema,
});

export const setAgentAccount = defineRpc({
  name: "subscriptions.agents.account",
  input: z.object({
    agentId: z.string(),
    /** `null` makes the agent follow the default account again. */
    accountId: z.string().nullable(),
    /** Keep the agent on `accountId` past its limit (extra usage). Needs an account; signed-out and disabled ones still swap. */
    allowLimited: z.boolean().optional(),
  }),
  output: ReopenSummarySchema,
});
