import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { CodexFastUntilSchema, CodexFastZoneSchema } from "./codex-fast-date";
import {
  ActivityEventSchema,
  ApiKeyKindSchema,
  ApiPriceSchema,
  BackupSummarySchema,
  BedrockSourceSchema,
  CloudProjectSchema,
  ExcludedModelsSchema,
  FamilySchema,
  IdSchema,
  LoginMethodSchema,
  LoginViewSchema,
  NfcStringSchema,
  ReopenSummarySchema,
  StateViewSchema,
  TrafficSwitchesSchema,
  VertexFamilySchema,
  VertexPathSchema,
  VertexSchema,
} from "./model";
import { hasControlCharacter, hasLoneSurrogate } from "./text";
import { ForkDeliverySchema } from "./timeline";

/** User label: NFC before the 40-unit limit (NFC/NFD count alike); no control characters. */
export const LabelSchema = NfcStringSchema.pipe(
  z
    .string()
    .trim()
    .min(1)
    .max(40)
    .refine((value) => !hasControlCharacter(value), "no control characters")
    .refine((value) => !hasLoneSurrogate(value), "no lone surrogates"),
);

const OkSchema = z.object({ ok: z.literal(true) });
const AccountIdSchema = z.object({ accountId: z.string() });

export const saveVertex = defineRpc({
  name: "subscriptions.accounts.vertex.save",
  input: VertexSchema.extend({
    family: VertexFamilySchema,
    accountId: IdSchema.min(1).optional(),
    label: LabelSchema,
    credentialsPath: VertexPathSchema.optional(),
    project: CloudProjectSchema.optional(),
  }),
  output: AccountIdSchema,
});

export const getState = defineRpc({
  name: "subscriptions.state",
  input: z.strictObject({
    refreshUsage: z.boolean().optional(),
    /** With `refreshUsage`, only this account's usage is read. */
    accountId: IdSchema.optional(),
    /** With `refreshUsage`, only this provider family's usage is read. */
    family: FamilySchema.optional(),
    /** Cursor from the previous state's `agentsSince`; returns only changed agent rows. */
    agentsSince: z.string().max(100).optional(),
  }),
  output: StateViewSchema,
});

export const getActivity = defineRpc({
  name: "subscriptions.activity",
  input: z.strictObject({ limit: z.number().int().min(1).max(100).optional() }),
  output: z.object({ events: z.array(ActivityEventSchema) }),
});

export const familyAction = defineRpc({
  name: "subscriptions.accounts.family_action",
  input: z.strictObject({
    family: FamilySchema,
    action: z.enum(["clear_limits", "enable_all", "pause_non_default"]),
  }),
  output: z.object({ ok: z.literal(true), changed: z.number(), moves: ReopenSummarySchema }),
});

export const listBackups = defineRpc({
  name: "subscriptions.backups.list",
  input: z.strictObject({}),
  output: z.object({ backups: z.array(BackupSummarySchema) }),
});

export const restoreBackup = defineRpc({
  name: "subscriptions.backups.restore",
  input: z.strictObject({
    name: z
      .string()
      .regex(/^[a-zA-Z0-9._-]+\.json$/)
      .max(120),
  }),
  output: z.object({ ok: z.literal(true), accounts: z.number() }),
});

export const previewRoute = defineRpc({
  name: "subscriptions.preview",
  input: z.strictObject({
    family: FamilySchema,
    model: NfcStringSchema.pipe(z.string().trim().max(200)),
    unavailable: IdSchema.optional(),
  }),
  output: z.object({
    selected: z.string().nullable(),
    reasons: z.array(z.object({ label: z.string(), reason: z.string() })),
  }),
});

export const startLogin = defineRpc({
  name: "subscriptions.login.start",
  input: z.strictObject({
    family: FamilySchema,
    /** Re-authenticate an existing account. */
    accountId: IdSchema.optional(),
    method: LoginMethodSchema.default("browser"),
    /** Set the new account's proxy before CLI sign-in to route sign-in through it. */
    proxy: z.string().trim().max(2048).optional(),
    /** New Claude accounts: default sessions folder `~/.claude/sessions`. */
    shareSessions: z.boolean().optional(),
    /** With `accountId`, sign that Claude account in for this provider-owned config folder (`scopeHomes`). */
    scope: z.string().min(1).max(4096).optional(),
    /** Opt-in: prepare an isolated in-app browser profile (requires experimental.isolatedBrowserProfiles). */
    useInAppBrowser: z.boolean().optional(),
  }),
  output: LoginViewSchema,
});

export const submitLoginCode = defineRpc({
  name: "subscriptions.login.code",
  input: z.strictObject({ loginId: IdSchema, code: z.string().trim().min(1).max(4096) }),
  output: LoginViewSchema,
});

export const cancelLogin = defineRpc({
  name: "subscriptions.login.cancel",
  input: z.strictObject({ loginId: IdSchema }),
  output: LoginViewSchema.nullable(),
});

export const setQuotaCeiling = defineRpc({
  name: "subscriptions.accounts.quota-ceiling",
  input: z.strictObject({
    accountId: IdSchema,
    windowId: NfcStringSchema.pipe(
      z
        .string()
        .min(1)
        .max(128)
        .refine((value) => !hasLoneSurrogate(value), "no lone surrogates"),
    ),
    percent: z.number().int().min(1).max(100),
  }),
  output: OkSchema,
});

export const setAccountPriority = defineRpc({
  name: "subscriptions.accounts.priority",
  input: z.strictObject({
    accountId: IdSchema,
    priority: z.number().int().min(1).max(9).nullable().optional(),
    weight: z.number().int().min(1).max(9).optional(),
    excludedModels: ExcludedModelsSchema.optional(),
  }),
  output: OkSchema,
});

export const setCodexFastUntil = defineRpc({
  name: "subscriptions.accounts.codex-fast-until",
  input: z.strictObject({ accountId: IdSchema, until: CodexFastUntilSchema, zone: CodexFastZoneSchema }),
  output: OkSchema,
});

export const renameAccount = defineRpc({
  name: "subscriptions.accounts.rename",
  input: z.strictObject({ accountId: IdSchema, label: LabelSchema }),
  output: OkSchema,
});

// Strict so a request can't smuggle privileged account fields (kind, home, signedIn, …) past the schema.
const ApiFieldsSchema = z.strictObject({
  ...TrafficSwitchesSchema.shape,
  /** Omit for Pi, which accepts only API keys. */
  keyKind: ApiKeyKindSchema.optional(),
  /** Empty or omitted on edit keeps the current key. */
  key: z.string().trim().max(4096).optional(),
  /** Empty for Anthropic's API. */
  baseUrl: z.string().trim().max(2048).optional(),
});

/**
 * Adds an API key/token account, not a subscription: Claude or Pi (Anthropic key, optional base URL
 * and proxy), ChatGPT (OpenAI key, `family: "codex"`, no base URL/proxy), or an Antigravity gateway
 * (key, required Gemini-compatible base URL, optional proxy).
 */
export const addApiAccount = defineRpc({
  name: "subscriptions.accounts.api.add",
  input: ApiFieldsSchema.extend({
    /** Left out, it's a Claude one when `keyKind` is given and a Pi one otherwise. */
    family: z.enum(["claude", "codex", "pi", "antigravity"]).optional(),
    label: LabelSchema,
    key: z.string().trim().min(1).max(4096),
    proxy: z.string().trim().max(2048).optional(),
    /** New Claude accounts: default sessions folder `~/.claude/sessions`. */
    shareSessions: z.boolean().optional(),
  }),
  output: AccountIdSchema,
});

/** Changes an API account's key (empty/omitted keeps it), base URL or traffic switches; Pi's own login's too. */
export const updateApiAccount = defineRpc({
  name: "subscriptions.accounts.api.update",
  input: ApiFieldsSchema.extend({ accountId: IdSchema }),
  output: OkSchema,
});

/** Adds an Azure account (endpoint, API key) under ChatGPT (Codex). A refused key isn't saved; `warning` when unchecked. */
export const addAzureAccount = defineRpc({
  name: "subscriptions.accounts.azure.add",
  input: z.strictObject({
    label: LabelSchema,
    /** `https://<resource>.openai.azure.com/openai/v1`; a bare resource URL gains `/openai/v1`. */
    endpoint: z.string().trim().min(1).max(2048),
    key: z.string().trim().min(1).max(4096),
  }),
  output: z.object({ accountId: z.string(), warning: z.string().nullable() }),
});

/** Changes an Azure account's endpoint, key (empty/omitted keeps it) or price table (USD per million tokens, by model). */
export const updateAzureAccount = defineRpc({
  name: "subscriptions.accounts.azure.update",
  input: z.strictObject({
    accountId: IdSchema,
    endpoint: z.string().trim().max(2048).optional(),
    key: z.string().trim().max(4096).optional(),
    prices: z.record(NfcStringSchema.pipe(z.string().trim().max(200)), ApiPriceSchema).optional(),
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
  /** For `keys`: secret/token stored in home, never returned. */
  accessKeyId: z.string().trim().max(128).optional(),
  secretAccessKey: z.string().trim().max(1024).optional(),
  sessionToken: z.string().trim().max(4096).optional(),
  /** Model IDs for the model and family defaults; empty keeps Claude Code's. */
  models: z
    .strictObject({
      model: z.string().trim().max(200).optional(),
      opus: z.string().trim().max(200).optional(),
      sonnet: z.string().trim().max(200).optional(),
      haiku: z.string().trim().max(200).optional(),
    })
    .optional(),
};

/** Adds a Bedrock account under Claude. Credentials checked via the host `aws` CLI if present; refused ones aren't saved; `warning` when unchecked. */
export const addBedrockAccount = defineRpc({
  name: "subscriptions.accounts.bedrock.add",
  input: z.strictObject({
    label: LabelSchema,
    ...BedrockFields,
    /** New Claude accounts: default sessions folder `~/.claude/sessions`. */
    shareSessions: z.boolean().optional(),
  }),
  output: z.object({ accountId: z.string(), warning: z.string().nullable() }),
});

/** Changes a Bedrock account's region, credentials (empty secret keeps it), models or prices. */
export const updateBedrockAccount = defineRpc({
  name: "subscriptions.accounts.bedrock.update",
  input: z.strictObject({
    accountId: IdSchema,
    ...BedrockFields,
    region: BedrockFields.region.optional(),
    source: BedrockFields.source.optional(),
    prices: z.record(NfcStringSchema.pipe(z.string().trim().max(200)), ApiPriceSchema).optional(),
  }),
  output: z.object({ ok: z.literal(true), warning: z.string().nullable() }),
});

/** Host AWS region (env, ~/.aws/config, EC2 instance) to prefill the Bedrock form; asked only on open, answers in seconds, null when none. */
export const detectBedrockRegion = defineRpc({
  name: "subscriptions.accounts.bedrock.region",
  input: z.strictObject({}),
  output: z.object({ region: z.string().nullable(), source: z.enum(["environment", "config", "instance"]).nullable() }),
});

/** Sets a Claude, Pi or Antigravity gateway account's proxy (Claude's and Pi's CLI logins' included); empty clears it. */
export const setAccountProxy = defineRpc({
  name: "subscriptions.accounts.proxy",
  input: z.strictObject({ accountId: IdSchema, proxy: z.string().trim().max(2048) }),
  output: z.object({ ok: z.literal(true), proxy: z.string().nullable() }),
});

/** Shares an added Claude account's sessions folder with the CLI's own, or gives it its own again. */
export const setAccountSessionsShared = defineRpc({
  name: "subscriptions.accounts.sessions",
  input: z.strictObject({ accountId: IdSchema, shared: z.boolean() }),
  output: z.object({ ok: z.literal(true), shared: z.boolean() }),
});

/** Returns (and optionally initializes) an account's isolated browser profile metadata for client launch. */
export const openBrowserProfile = defineRpc({
  name: "subscriptions.accounts.browser_profile.open",
  input: z.strictObject({
    accountId: IdSchema,
    create: z.boolean().optional(),
  }),
  output: z.object({
    accountId: z.string(),
    provider: FamilySchema,
    profileDir: z.string(),
    exists: z.boolean(),
    enabled: z.boolean(),
    createdAt: z.string().nullable(),
    lastUsedAt: z.string().nullable(),
  }),
});

/** Clears an account's isolated browser profile directory and metadata. */
export const resetBrowserProfile = defineRpc({
  name: "subscriptions.accounts.browser_profile.reset",
  input: z.strictObject({ accountId: IdSchema }),
  output: z.object({ ok: z.literal(true), accountId: z.string(), removed: z.boolean() }),
});

export const migrateClaudeLaunchers = defineRpc({
  name: "subscriptions.accounts.migrate-launchers",
  input: z.strictObject({}),
  output: OkSchema,
});

/** Changes the added-Claude-homes folder (empty: default `~/.claude-config`); existing homes move there. `moving`: how many are due. */
export const setClaudeHomesDir = defineRpc({
  name: "subscriptions.accounts.homes",
  input: z.strictObject({ dir: z.string().trim().max(1024) }),
  output: z.object({ ok: z.literal(true), dir: z.string(), moving: z.number() }),
});

/** Add an existing signed-in Claude Code folder in place as a Claude account. */
export const importAccount = defineRpc({
  name: "subscriptions.accounts.import",
  input: z.strictObject({ path: z.string().trim().min(1).max(1024) }),
  output: AccountIdSchema,
});

/** Changes the added-Pi-homes folder (empty: default `~/.pi-config`); existing homes move there. `moving`: how many are due. */
export const setPiHomesDir = defineRpc({
  name: "subscriptions.accounts.pi.homes",
  input: z.strictObject({ dir: z.string().trim().max(1024) }),
  output: z.object({ ok: z.literal(true), dir: z.string(), moving: z.number() }),
});

/** Adds back a Pi account from the folder Paseo Subscriptions kept when it was removed. */
export const importPiAccount = defineRpc({
  name: "subscriptions.accounts.pi.import",
  input: z.strictObject({ path: z.string().trim().min(1).max(1024) }),
  output: AccountIdSchema,
});

export type { ReopenSummary } from "./model";

/** `movedAgents`: agents that ran on the account. `moves`: how moving them went. `archived`: held chats archived first. */
export const removeAccount = defineRpc({
  name: "subscriptions.accounts.remove",
  input: z.strictObject({
    accountId: IdSchema,
    /** Also sign out an account whose folder stays. */
    signOut: z.boolean().optional(),
    /** Held conversations (see `heldConversations`) to archive before removing. */
    archive: z.array(IdSchema).max(20_000).optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    movedAgents: z.number(),
    moves: ReopenSummarySchema,
    archived: z.number().optional(),
  }),
});

/** Started conversations on non-portable providers that keep an account from being removed. */
export const heldConversations = defineRpc({
  name: "subscriptions.accounts.held_conversations",
  input: z.strictObject({ accountId: IdSchema }),
  output: z.object({ conversations: z.array(z.object({ agentId: z.string(), title: z.string().nullable() })) }),
});

export const clearAccountLimit = defineRpc({
  name: "subscriptions.accounts.available",
  input: z.strictObject({ accountId: IdSchema }),
  output: OkSchema,
});

/**
 * - `reset`: limits were refilled.
 * - `not_limited`: the provider kept the reset because the account isn't at a limit.
 * - `none`: no banked reset to use.
 * - `already_used`: a reset was used just before, or an earlier request may have gone through; no other was spent.
 * - `cooldown`: resets are cooling down; try later.
 * - `unavailable`: the provider won't let this account use a reset right now.
 * - `error`: the request failed or its result is unknown.
 * - `pending`: still running when answered; usage shows the result.
 */
const RedeemOutcomeSchema = z.enum([
  "reset",
  "not_limited",
  "none",
  "already_used",
  "cooldown",
  "unavailable",
  "error",
  "pending",
]);
export type RedeemOutcome = z.infer<typeof RedeemOutcomeSchema>;

const RedeemResultSchema = z.object({
  outcome: RedeemOutcomeSchema,
  message: z.string(),
  /** Resets left afterward, when the provider says. */
  left: z.number().nullable(),
  /** The agent the reset was used for, if any, was told to carry on. */
  continued: z.boolean(),
});
export type RedeemResult = z.infer<typeof RedeemResultSchema>;

export const redeemReset = defineRpc({
  name: "subscriptions.accounts.redeem",
  input: z.strictObject({
    accountId: IdSchema,
    /** An agent stopped by this account's limit; it continues after a successful reset. */
    agentId: IdSchema.optional(),
  }),
  output: RedeemResultSchema,
});

export const setNextAgentAccount = defineRpc({
  name: "subscriptions.accounts.next_agent",
  input: z.strictObject({ accountId: IdSchema, enabled: z.boolean() }),
  output: z.object({ until: z.string().nullable() }),
});

export const setDefaultAccount = defineRpc({
  name: "subscriptions.accounts.default",
  input: z.strictObject({ accountId: IdSchema }),
  output: ReopenSummarySchema,
});

export const setCliLoginsHidden = defineRpc({
  name: "subscriptions.accounts.hide-cli-logins",
  input: z.strictObject({ hidden: z.boolean() }),
  output: ReopenSummarySchema,
});

/** Sets an account aside for a while (nothing is routed to it) or brings it back. */
export const setAccountEnabled = defineRpc({
  name: "subscriptions.accounts.enabled",
  input: z.strictObject({ accountId: IdSchema, enabled: z.boolean() }),
  output: ReopenSummarySchema.extend({
    /** ChatGPT conversations staying on the disabled account (they can't change accounts). */
    stayed: z.number(),
  }),
});

/** Carries an agent's work on in a new agent on the other provider (Claude ↔ ChatGPT) or this host's OpenCode. */
export const forkAgent = defineRpc({
  name: "subscriptions.agents.fork",
  input: z.strictObject({ agentId: IdSchema, destination: z.enum(["other", "opencode"]).default("other") }),
  output: z.object({
    agentId: z.string(),
    title: z.string(),
    /** Delivery: sent / up-to-date / found / uncertain. */
    delivery: ForkDeliverySchema.default("sent"),
  }),
});

export const setAgentAccount = defineRpc({
  name: "subscriptions.agents.account",
  input: z.strictObject({
    agentId: IdSchema,
    /** `null` makes the agent follow the default account again. */
    accountId: IdSchema.nullable(),
    /** Keep the agent on `accountId` past its limit. */
    allowLimited: z.boolean().optional(),
  }),
  output: ReopenSummarySchema,
});

export const openAccountBrowser = {
  ...defineRpc({
    name: "subscriptions.accounts.browser.open",
    input: z.strictObject({ accountId: IdSchema, url: z.string().max(2048).optional() }),
    output: z.object({
      url: z.string(),
      opened: z.boolean(),
      diagnostic: z.enum([
        "browser_unavailable",
        "display_unavailable",
        "proxy_unsupported",
        "launch_failed",
        "launched",
      ]),
    }),
  }),
  permissions: "daemon.manage" as const,
};

export const importLocalAuth = {
  ...defineRpc({
    name: "subscriptions.accounts.import_local",
    input: z.strictObject({}),
    output: AccountIdSchema,
  }),
  permissions: "daemon.manage" as const,
};
