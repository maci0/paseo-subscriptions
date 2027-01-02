import { z } from "zod";
import { namedZone } from "./codex-fast-date";
import { nfc } from "./text";

/** User text (labels, names) stored and compared in NFC (one value per NFC/NFD spelling). */
export const NfcStringSchema = z.string().transform((value) => nfc(value));

/** The ID of an account, agent or sign-in in an RPC input. */
export const IdSchema = z.string().max(256);

/** How moving live sessions onto an account went (see `rpc.ts` outputs using it). */
export const ReopenSummarySchema = z.object({
  reopened: z.array(z.string()),
  /** Busy agents move after their current turn. */
  deferred: z.array(z.string()),
  failed: z.array(z.object({ agentId: z.string(), error: z.string() })),
  /** Move continues after the response. Each agent's timeline records its outcome. */
  pending: z.array(z.string()).default([]),
  /** Conversation can't move in place; continues in this agent. */
  continuedIn: z.object({ agentId: z.string(), title: z.string() }).nullable().default(null),
});
export type ReopenSummary = z.infer<typeof ReopenSummarySchema>;

/**
 * Provider families: subscription CLIs (Claude, Codex, Grok, Antigravity) and Pi (added accounts are
 * Anthropic API keys). Custom profiles map onto one. Cursor's agent is the same CLI as Grok Build
 * since grok 2.0 ("[unified]"), so it runs as Grok.
 */
export const FamilySchema = z.enum(["claude", "codex", "pi", "grok", "antigravity", "muse"]);
export type Family = z.infer<typeof FamilySchema>;
export const FAMILIES: readonly Family[] = FamilySchema.options;

/** `family` in records saved before Cursor merged into Grok: `cursor` reads as `grok`. */
export const SavedFamilySchema = z.preprocess((v) => (v === "cursor" ? "grok" : v), FamilySchema);

/** A family-keyed record saved before the merge: a `cursor` entry is kept as `grok` unless that is already set. */
export function withoutCursorKey(value: unknown): unknown {
  const { cursor, ...rest } = (value ?? {}) as Record<string, unknown>;
  return cursor === undefined ? value : { grok: cursor, ...rest };
}

export const FAMILY_LABEL: Record<Family, string> = {
  claude: "Claude",
  codex: "ChatGPT",
  pi: "Pi",
  grok: "Grok Build",
  antigravity: "Antigravity",
  muse: "Muse Code",
};

/** Paseo's OpenCode provider (runs on the host; a fork to it uses no account). */
export const OPENCODE_PROVIDER = "opencode";
export const OPENCODE_LABEL = "OpenCode";
/** Provider a stopped chat can continue on when all its own are out (Claude ↔ ChatGPT); null for Pi and non-forking families. */
export const OTHER_FAMILY: Record<Family, Family | null> = {
  claude: "codex",
  codex: "claude",
  pi: null,
  grok: null,
  antigravity: null,
  muse: null,
};

/** Optional families: shown once a CLI login is registered or an account added. */
export const OPTIONAL: Record<Family, boolean> = {
  claude: false,
  codex: false,
  pi: true,
  grok: true,
  antigravity: true,
  muse: true,
};

/** Families the Accounts screen shows, given the accounts (registered CLI logins included). */
export function shownFamilies(accounts: readonly { family: Family }[]): Family[] {
  return FAMILIES.filter((family) => !OPTIONAL[family] || accounts.some((account) => account.family === family));
}

/** True where history continues in a new agent on the picked account; false (Grok) keeps the current account. */
export const HAND_OFF: Record<Family, boolean> = {
  claude: true,
  codex: true,
  pi: true,
  grok: false,
  antigravity: true,
  muse: false,
};

/** Families whose new agents may fall back to a saved model pair (see `modelFallback` in preferences). */
export const MODEL_FALLBACK_FAMILIES = ["claude", "codex", "antigravity"] as const;
export const ModelFallbackFamilySchema = z.enum(MODEL_FALLBACK_FAMILIES);

/** Replaces a proxy's password (or a user name with none) wherever the proxy is shown. */
export const HIDDEN = "•••";

export const UsageWindowSchema = z.object({
  /** Stable key (`five_hour`, `seven_day`, …). */
  id: z.string(),
  label: z.string(),
  /** 0–100. */
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.string().nullable(),
  /** Window length in minutes; Codex only. */
  minutes: z.number().finite().positive().nullable().optional(),
  burnPerHour: z.number().finite().nonnegative().optional(),
  runsOutAt: z.string().nullable().optional(),
});
export type UsageWindow = z.infer<typeof UsageWindowSchema>;

/** Banked limit resets granted to this account (Claude "limit reset", Codex reset credits). */
const ResetOfferSchema = z.object({
  /** Resets left to use. */
  available: z.number().int().nonnegative(),
  /** The provider will accept a redeem right now. */
  usableNow: z.boolean(),
  /** Why it can't be used yet, in plain words. */
  blockedReason: z.string().nullable(),
  /** Use-by date of the next reset, if it expires. */
  expiresAt: z.string().nullable(),
  /** Limits a reset refills; empty when unspecified. */
  refills: z.array(z.string()),
  /** The provider's own name for the reset, if it gives one. */
  label: z.string().nullable(),
});
export type ResetOffer = z.infer<typeof ResetOfferSchema>;

/** Prepaid credits keeping an account going once windows run out (ChatGPT credits for Codex). */
const CreditsSchema = z.object({
  /** Credits left; `null` when the provider doesn't say how many. */
  balance: z.number().finite().nonnegative().nullable(),
  unlimited: z.boolean(),
});
export type Credits = z.infer<typeof CreditsSchema>;

/** Claude extra usage: `used_credits`/`monthly_limit` in minor currency units, or null when absent. */
const ExtraUsageSchema = z.object({
  enabled: z.boolean(),
  spend: z.number().finite().nonnegative().nullable().default(null),
  limit: z.number().finite().nonnegative().nullable().default(null),
  currency: z.string().nullable().default(null),
});
export type ExtraUsage = z.infer<typeof ExtraUsageSchema>;

export const UsageSchema = z.object({
  fetchedAt: z.string(),
  windows: z.array(UsageWindowSchema),
  /** Why usage could not be read. Old windows may still be shown. */
  error: z.string().nullable(),
  /** Read from the CLI's cache, not the provider, so possibly stale. */
  cached: z.boolean().default(false),
  /** Banked resets, when the provider reports any. */
  resets: ResetOfferSchema.nullable().default(null),
  checkResetsInClaude: z.boolean().optional(),
  fableResets: z.number().int().nonnegative().optional(),
  /** Credits the account can spend past full windows, when the provider reports any. */
  credits: CreditsSchema.nullable().default(null),
  agyCredits: z.number().nonnegative().optional(),
  agyCreditsCached: z.boolean().optional(),
  /** Claude extra usage, when the usage response reports it. Shown on the account card. */
  extraUsage: ExtraUsageSchema.nullable().optional(),
});
export type Usage = z.infer<typeof UsageSchema>;

export const AccountKindSchema = z.enum([
  /** The login the CLI uses on its own (`~/.claude`, `~/.codex`). */
  "main",
  /** Created here: isolated credential home sharing everything else with main. */
  "managed",
]);

export const AuthKindSchema = z.enum([
  /** Claude/ChatGPT subscription sign-in (Pi login: whatever Pi holds). */
  "subscription",
  /** Per use. Automatic takeover: Azure/Bedrock/eligible keys with fallback on only. */
  "api",
]);

/** Marker set when adding Azure OpenAI or Bedrock; plain API keys and tokens have none. */
export const ApiProviderSchema = /* @__PURE__ */ z.enum([
  /** An Azure OpenAI resource, under ChatGPT (Codex). */
  "azure",
  /** Amazon Bedrock with AWS credentials, under Claude. */
  "bedrock",
]);
type ApiProvider = z.infer<typeof ApiProviderSchema>;

/** Azure OpenAI account: a ChatGPT (Codex) account added as one (`provider: "azure"`). */
export function isAzureAccount(account: { family: Family; provider?: ApiProvider }): boolean {
  return account.family === "codex" && account.provider === "azure";
}

/** Bedrock account: a Claude account added as one (`provider: "bedrock"`). Unmarked Claude
 * API-key/token accounts (#65's) never are. */
export function isBedrockAccount(account: { family: Family; provider?: ApiProvider }): boolean {
  return account.family === "claude" && account.provider === "bedrock";
}

export const CloudProjectSchema = z
  .string()
  .trim()
  .regex(/^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|\d{6,20})$/);
export const CloudRegionSchema = z
  .string()
  .trim()
  .regex(/^[a-z]+-[a-z]+\d{1,2}$/);
export const VertexModelSchema = z
  .string()
  .max(128)
  .regex(/^(?:gemini|claude)-[a-z0-9][a-z0-9@._-]*$/);
export const VertexSchema = z.strictObject({
  project: CloudProjectSchema,
  region: z.union([CloudRegionSchema, z.enum(["global", "us", "eu"])]),
  openCode: z.boolean(),
  model: VertexModelSchema.optional(),
});
export const VertexPathSchema = z
  .string()
  .trim()
  .max(4096)
  .regex(/^(?:~?\/|[A-Za-z]:[\\/])[^\0\r\n{}]+\.json$/i);
export const VertexFamilySchema = z.enum(["claude", "antigravity", "pi"]);
export type VertexFamily = z.infer<typeof VertexFamilySchema>;

export const ApiKeyKindSchema = z.enum([
  /** `ANTHROPIC_API_KEY`, sent as `x-api-key`. */
  "api_key",
  /** `ANTHROPIC_AUTH_TOKEN`, sent as `Authorization: Bearer`. */
  "auth_token",
]);
export type ApiKeyKind = z.infer<typeof ApiKeyKindSchema>;

/** Claude Code switches for a Claude API account; each off unless the user turns it on. */
export const TrafficSwitchesSchema = z.object({
  /** `DISABLE_TELEMETRY`. */
  disableTelemetry: z.boolean().default(false),
  /** `DISABLE_ERROR_REPORTING`. */
  disableErrorReporting: z.boolean().default(false),
  /** `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` (model traffic only). */
  disableNonessentialTraffic: z.boolean().default(false),
});
export type TrafficSwitches = z.infer<typeof TrafficSwitchesSchema>;

/** Anthropic's API (default for Claude API keys). */
export const ANTHROPIC_API = "https://api.anthropic.com";

/** How long the 5-hour and weekly usage windows are, in minutes, as providers report them. */
export const FIVE_HOUR_MINUTES = 300;
export const WEEK_MINUTES = 10_080;

/** ChatGPT (Codex) API-key identity start: `api|openai|<hash>` (key always goes to OpenAI). */
export const OPENAI_API_IDENTITY = "api|openai";

/** True when the base URL is empty or Anthropic's; only then does the key qualify as a paid stand-in. */
export function onAnthropicApi(baseUrl: string | null | undefined): boolean {
  const url = baseUrl?.trim().replace(/\/+$/, "").toLowerCase();
  return !url || url === ANTHROPIC_API;
}

/** An API key's settings as shown in the app; the key itself never leaves the host. */
export const ApiSummarySchema = TrafficSwitchesSchema.extend({
  /** Left out by providers whose accounts only take an API key (Pi's). */
  keyKind: ApiKeyKindSchema.default("api_key"),
  /** Last four key characters, or empty if too short to expose. */
  keyHint: z.string(),
  /** Where Anthropic's requests go, or null for Anthropic's API. */
  baseUrl: z.string().nullable(),
});
/** As an adapter gives it (kind/switches may be omitted; filled in for the client). */
export type ApiSummary = z.input<typeof ApiSummarySchema>;

/** Rates can overflow to Infinity times token counts; cap far above any real price. */
const priceRate = z.number().finite().nonnegative().max(1e9);

/** USD per million tokens, one model, paid API account; null where left empty. */
export const ApiPriceSchema = z.object({
  input: priceRate.nullable().default(null),
  /** Cached input (OpenAI), or cache reads (Anthropic). */
  cachedInput: priceRate.nullable().default(null),
  /** Cache writes; empty counts at the input rate. Only the Bedrock form asks for it. */
  cacheWrite: priceRate.nullable().default(null),
  output: priceRate.nullable().default(null),
});
export type ApiPrice = z.infer<typeof ApiPriceSchema>;

/** Tokens per model; `input` includes cached ones. */
const tokenCountField = z.number().finite().nonnegative().default(0);

export const TokenCountSchema = z.object({
  input: tokenCountField,
  cachedInput: tokenCountField,
  cacheWrite: tokenCountField,
  output: tokenCountField,
});
export type TokenCount = z.infer<typeof TokenCountSchema>;

/** A paid API account's tokens this month (UTC), by model. */
export const ApiMonthSchema = z.object({
  /** `YYYY-MM`, UTC. */
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  models: z.record(z.string(), TokenCountSchema).default({}),
  /** Ended turns without a token count. */
  uncounted: z.number().int().nonnegative().default(0),
  updatedAt: z.string().nullable().default(null),
});
export type ApiMonth = z.infer<typeof ApiMonthSchema>;

/** Month key (`YYYY-MM`, UTC) API token totals are kept under. */
export function usageMonth(at: number | Date = Date.now()): string {
  return new Date(at).toISOString().slice(0, 7);
}

/** Estimated month cost at `prices`. `complete` false when a used model lacks a needed price. */
export function estimateApiCost(
  month: ApiMonth | null,
  prices: Readonly<Record<string, ApiPrice>>,
): { usd: number | null; complete: boolean } {
  if (!month) return { usd: null, complete: true };
  let usd: number | null = null;
  let complete = true;
  function add(tokens: number, perMillion: number | null | undefined): void {
    if (tokens === 0) return;
    if (perMillion == null) complete = false;
    else usd = (usd ?? 0) + (tokens / 1_000_000) * perMillion;
  }
  for (const [model, count] of Object.entries(month.models)) {
    const key = nfc(model);
    const price = Object.hasOwn(prices, key) ? prices[key] : undefined;
    const input = price?.input;
    add(Math.max(0, count.input - count.cachedInput - count.cacheWrite), input);
    // Unpriced cache reads and writes use the input rate.
    add(count.cachedInput, price?.cachedInput ?? input);
    add(count.cacheWrite, price?.cacheWrite ?? input);
    add(count.output, price?.output);
  }
  // Overflowed or NaN totals (unvalidated prices/tokens) read as unknown, not a number.
  return usd !== null && Number.isFinite(usd) ? { usd, complete } : { usd: null, complete: false };
}

/** A month's tokens over every model. Sums saturate at the largest finite double: two models at
 * 1e308 would otherwise overflow to Infinity, which `formatTokens` reads as 0. */
export function totalTokens(month: ApiMonth | null): TokenCount {
  const sat = (a: number, b: number) => Math.min(Number.MAX_VALUE, a + b);
  const total = { input: 0, cachedInput: 0, cacheWrite: 0, output: 0 };
  for (const count of Object.values(month?.models ?? {})) {
    total.input = sat(total.input, count.input);
    total.cachedInput = sat(total.cachedInput, count.cachedInput);
    total.cacheWrite = sat(total.cacheWrite, count.cacheWrite);
    total.output = sat(total.output, count.output);
  }
  return total;
}

/** Azure OpenAI account as shown; the key never leaves the host. */
const AzureSummarySchema = z.object({
  /** Base URL, e.g. `https://<resource>.openai.azure.com/openai/v1`. */
  endpoint: z.string(),
  host: z.string(),
  /** Last four key characters, or empty if too short to expose. */
  keyHint: z.string(),
  /** USD per million tokens, by model (deployment name). */
  prices: z.record(z.string(), ApiPriceSchema).default({}),
  /** This month's tokens; null before the first counted turn. */
  usage: ApiMonthSchema.nullable().default(null),
});
export type AzureSummary = z.infer<typeof AzureSummarySchema>;

/**
 * Where an AWS Bedrock account's AWS credentials come from: the `host`'s AWS default chain (nothing
 * stored), a named `profile` in its ~/.aws config (only the name is stored), or access `keys` (secret,
 * optional session token) kept in the account's home.
 */
export const BedrockSourceSchema = z.enum(["host", "profile", "keys"]);
export type BedrockSource = z.infer<typeof BedrockSourceSchema>;

/** Bedrock model overrides (model/inference-profile IDs); empty keeps Claude Code's own. */
export const BedrockModelsSchema = z.object({
  /** `ANTHROPIC_MODEL`. */
  model: z.string().default(""),
  /** `ANTHROPIC_DEFAULT_OPUS_MODEL`. */
  opus: z.string().default(""),
  /** `ANTHROPIC_DEFAULT_SONNET_MODEL`. */
  sonnet: z.string().default(""),
  /** `ANTHROPIC_DEFAULT_HAIKU_MODEL`. */
  haiku: z.string().default(""),
});
export type BedrockModels = z.infer<typeof BedrockModelsSchema>;

/** Bedrock account as shown; secrets never leave the host. */
const BedrockSummarySchema = z.object({
  region: z.string(),
  source: BedrockSourceSchema,
  /** The profile's name, for `profile`. */
  profile: z.string().nullable(),
  /** The access key ID's last four characters, for `keys`. */
  keyHint: z.string().nullable(),
  /** Whether a session token is kept with the access key. */
  sessionToken: z.boolean().default(false),
  models: BedrockModelsSchema,
  /** USD per million tokens, by model as Claude Code names it. */
  prices: z.record(z.string(), ApiPriceSchema).default({}),
  /** This month's tokens; null before the first counted turn. */
  usage: ApiMonthSchema.nullable().default(null),
});
export type BedrockSummary = z.infer<typeof BedrockSummarySchema>;

/** The address an account's requests come from, as the provider's edge sees it. */
const EgressSchema = z.object({
  /** From the last check that worked. */
  ip: z.string().nullable(),
  /** The country the edge places it in, like "US". */
  country: z.string().nullable(),
  /** When that check was. */
  checkedAt: z.string().nullable(),
  /** Why the latest check failed, when it did. */
  error: z.string().nullable(),
});
export type Egress = z.infer<typeof EgressSchema>;

/** `disabled`: set aside by the user, or paused for the other entry of its subscription; signed in, unrouted. `checking` is wire-compat only; never sent. */
const AccountStatusSchema = z.enum(["ready", "signed_out", "limited", "checking", "disabled"]);

/** Projected (or already) at this share of its 5-hour window, an account is held back when spreading. */
export const PACE_GATE_PERCENT = 80;
/** Weekly use at which an account counts as nearly used up; pacing holds it back. */
export const WEEK_NEARLY_USED_PERCENT = 90;

/** How pacing reads an account (`paceScore`, server/routing/selection.ts). Sent only while spreading. */
const PaceViewSchema = z.object({
  /** Latest 5-hour use; 0 after reset, null with no reading. */
  fiveHourUsed: z.number().nullable(),
  /** `paceScore(...).fiveHour`: projected an hour ahead, pending agents included. */
  fiveHourProjected: z.number(),
  /** The part of `fiveHourProjected` charged for pending agents. */
  pendingFiveHour: z.number(),
  /** Latest weekly use; 0 post-reset; null without weekly reading. */
  weeklyUsed: z.number().nullable(),
  /** Weekly percent charged for pending agents. */
  pendingWeekly: z.number(),
  /** Percent of week gone; null when reset unknown/passed. */
  weekElapsed: z.number().nullable(),
  /** Agents placed here in the last `PENDING_MS` that the reading may not show. */
  pending: z.number(),
  /** `paceScore(...).gated`: new agents go to accounts under the gate first. */
  gated: z.boolean(),
});
export type PaceView = z.infer<typeof PaceViewSchema>;

export const PlanSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("renewal"), date: z.iso.date(), estimated: z.boolean() }),
  z.object({
    // Capped to keep `tokens * rate` in the ledger finite.
    kind: z.literal("budget"),
    usd: z.number().finite().positive().max(1e12),
    day: z.number().int().min(1).max(31),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    zone: z.string().trim().min(1).max(80).refine(namedZone, "use a time zone name, not a fixed offset"),
    input: z.number().finite().nonnegative().max(1e9),
    output: z.number().finite().nonnegative().max(1e9),
    cachedInput: z.number().finite().nonnegative().max(1e9),
    cacheWrite: z.number().finite().nonnegative().max(1e9),
  }),
]);
export type Plan = z.infer<typeof PlanSchema>;
export type Budget = Extract<Plan, { kind: "budget" }>;

export const ExcludedModelsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[a-z0-9][a-z0-9._:/+-]*$/i),
  )
  .max(32);

const BillingSchema = z.object({
  date: z.iso.date(),
  estimated: z.boolean(),
  title: z.enum(["Subscription ends", "Plan change"]).optional(),
  note: z.string().max(80).optional(),
});
export type Billing = z.infer<typeof BillingSchema>;

export const BrowserProfileSchema = z.object({
  enabled: z.boolean().default(false),
  profileDir: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable().default(null),
});
export type BrowserProfile = z.infer<typeof BrowserProfileSchema>;

const AccountViewSchema = z.object({
  portals: z.array(z.tuple([z.string(), z.string()])).optional(),
  planSettings: PlanSchema.optional(),
  billing: BillingSchema.optional(),
  // Finite, or the dashboard would show "$Infinity".
  spent: z.number().finite().nullable().optional(),
  uncounted: z.number().optional(),
  ceilingHit: z.boolean().optional(),
  excludedModels: ExcludedModelsSchema.optional(),
  quotaCeilings: z.record(z.string(), z.number().int().min(1).max(99)).optional(),
  /** User's order among the family's accounts; missing when unset. */
  priority: z.number().int().min(1).max(9).optional(),
  weight: z.number().int().min(1).max(9).optional(),
  codexFastUntil: z.iso.date().optional(),
  /** Zone `codexFastUntil` was picked in; absent on older servers (read as UTC). */
  codexFastZone: z.string().trim().min(1).max(80).optional(),
  id: z.string(),
  family: FamilySchema,
  label: z.string(),
  kind: AccountKindSchema,
  email: z.string().nullable(),
  plan: z.string().nullable(),
  organization: z.string().nullable(),
  status: AccountStatusSchema,
  /** Set aside by the user, or paused for the other entry of its subscription (also when signed out). */
  disabled: z.boolean().default(false),
  isDefault: z.boolean(),
  /** The next new agent of this family starts on this account (one-time pick). */
  nextAgentUntil: z.string().nullable().optional(),
  limitedUntil: z.string().nullable(),
  usage: UsageSchema.nullable(),
  agentCount: z.number(),
  home: z.string().nullable(),
  /** Claude account homes in routed provider-owned config folders (`routeClaudeConfigDirs`, Linux only). */
  scopeHomes: z.array(z.object({ folder: z.string(), signedIn: z.boolean() })).optional(),
  auth: AuthKindSchema.default("subscription"),
  /** An API account's key hint and base URL; also Pi's own login while it holds an Anthropic key. */
  api: ApiSummarySchema.nullable().default(null),
  /** Stored identity permits automatic fallback. */
  fallbackEligible: z.boolean().optional(),
  /** Key and base URL changeable from its card (API accounts, Pi's own login). */
  apiEditable: z.boolean().default(false),
  /** Account proxy with password masked as `HIDDEN`. Null to inherit. */
  proxy: z.string().nullable().default(null),
  /** A proxy can be set here. */
  proxyEditable: z.boolean().default(false),
  /** Why no proxy can be set now; null when one can. */
  proxyBlocked: z.string().nullable().default(null),
  /** Inherited proxy (password hidden) and where it is set. */
  inheritedProxy: z.object({ proxy: z.string(), from: z.string() }).nullable().default(null),
  /** File holding its own proxy (Pi login settings; Claude main `settings.json` env). */
  proxyFile: z.string().nullable().default(null),
  /** Added accounts sharing this proxy via `proxyFile`. */
  proxyFollowers: z.array(z.string()).default([]),
  /** Script starting the CLI on this account. */
  launcher: z.string().nullable().default(null),
  /** Requests' origin as Anthropic sees it; null otherwise. */
  egress: EgressSchema.nullable().default(null),
  /** Home outside `homes/`: removal only unregisters it; folder, key and script stay. */
  externalHome: z.boolean().default(false),
  /** Set for Azure accounts only. */
  azure: AzureSummarySchema.nullable().default(null),
  vertex: VertexSchema.optional(),
  /** Set for a Bedrock account (Claude on AWS); null otherwise. */
  bedrock: BedrockSummarySchema.nullable().default(null),
  /** Azure/Bedrock refusal, or a sign-in note. */
  apiError: z.string().nullable().default(null),
  /** True when sharing the CLI's sessions folder; null where no such choice exists. */
  sessionsShared: z.boolean().nullable().default(null),
  /** Pending home move to `to`: what it waits for, what went wrong, or why it stays. */
  moving: z
    .object({
      to: z.string(),
      waiting: z.string().nullable(),
      error: z.string().nullable(),
      stays: z.string().nullable().default(null),
    })
    .nullable()
    .default(null),
  /** Pacing view; null unless spreading is on with 2+ stand-in accounts. */
  pace: PaceViewSchema.nullable().default(null),
  /** Isolated in-app browser profile metadata, when enabled for this account. */
  browserProfile: BrowserProfileSchema.optional(),
});
export type AccountView = z.infer<typeof AccountViewSchema>;

export const SelectionReasonSchema = z.enum(["weekly_reset", "weekly_room", "headroom"]);

export const RoutingStrategySchema = z.enum(["usage", "soonest", "weighted", "fill_first"]);

export const ActivityKindSchema = z.enum(["route", "switch", "limit", "reset", "fallback"]);
export type ActivityKind = z.infer<typeof ActivityKindSchema>;

export const ActivityEventSchema = z.object({
  id: z.string(),
  at: z.string(),
  kind: ActivityKindSchema,
  family: FamilySchema,
  accountLabel: z.string(),
  fromLabel: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  reason: z.string(),
});
export type ActivityEvent = z.infer<typeof ActivityEventSchema>;

export const BackupSummarySchema = z.object({
  name: z.string(),
  at: z.string().nullable(),
  accountCount: z.number().int().nonnegative(),
  labels: z.array(z.string()),
  addedLabels: z.array(z.string()),
  removedLabels: z.array(z.string()),
});
export type BackupSummary = z.infer<typeof BackupSummarySchema>;

export const AgentRouteSchema = z.object({
  agentId: z.string(),
  family: FamilySchema,
  /** Account the agent uses now, or at reopen. */
  accountId: z.string(),
  /** Explicitly chosen for this agent, not following the default. */
  pinned: z.boolean(),
  /** Live session still on another account, waiting to reopen. */
  pendingAccountId: z.string().nullable(),
  /** When the session moves while pending: idle, turn end, background stop, or next restart. */
  waiting: z.enum(["idle", "turn", "background", "restart"]).nullable().default(null),
  /** False for Codex, Antigravity and Grok with history: `HAND_OFF` says whether switching continues in a new agent. */
  movable: z.boolean(),
  /** Pinned with `allowLimited`: a provider limit there doesn't move it. */
  allowLimited: z.boolean().optional(),
  /** Why it started here. The service leaves out `headroom`, which nothing shows. */
  selectionReason: SelectionReasonSchema.optional(),
  /** Account control can show here; false when the account button stands in. */
  inComposer: z.boolean().optional(),
  /** Workspace where the agent's account button belongs. */
  workspaceId: z.string().optional(),
  /** Paseo provider ID when it differs from `family`. */
  provider: z.string().optional(),
});
export type AgentRoute = z.infer<typeof AgentRouteSchema>;

const LoginStepSchema = z.enum([
  "starting",
  /** Waiting for the user on the sign-in page (paste a code too, if `codeUrl`). */
  "waiting",
  "verifying",
  "done",
  "failed",
  "canceled",
]);
export type LoginStep = z.infer<typeof LoginStepSchema>;

export const LoginMethodSchema = z.enum([
  /** Finishes by itself when the link is opened on the daemon machine. */
  "browser",
  /** Any-device sign-in: paste code back (Claude) or type on page (ChatGPT). */
  "code",
]);
export type LoginMethod = z.infer<typeof LoginMethodSchema>;

export const LoginViewSchema = z.object({
  id: z.string(),
  family: FamilySchema,
  method: LoginMethodSchema,
  /** Set once the account exists (at once when re-signing an existing account). */
  accountId: z.string().nullable(),
  /** Signing a Claude account in for this provider-owned config folder (`AccountView.scopeHomes`). */
  scope: z.string().optional(),
  step: LoginStepSchema,
  /** Link that completes by itself (browser callback) or the device-code page. */
  url: z.string().nullable(),
  /** Link to the code to paste back. Works from any device. */
  codeUrl: z.string().nullable(),
  /** Device code the user types on the sign-in page (ChatGPT device flow). */
  userCode: z.string().nullable(),
  message: z.string().nullable(),
  browserDiagnostic: z.string().optional(),
  startedAt: z.string(),
  /** Provider family alias on isolated in-app browser sign-ins. */
  provider: FamilySchema.optional(),
  /** Pre-created isolated browser profile directory (0700), omitted when disabled. */
  browserProfileDir: z.string().optional(),
  /** True when clients should open the sign-in URL in the in-app browser bound to `browserProfileDir`. */
  useInAppBrowser: z.literal(true).optional(),
});
export type LoginView = z.infer<typeof LoginViewSchema>;

/** Agent metadata naming a new agent's starting account; routing reads it once at creation. */
export const ACCOUNT_METADATA_KEY = "accounts.account";

/** Metadata marking a Fast speed set by Accounts (only that speed is undone). */
export const CODEX_FAST_METADATA_KEY = "accounts.codex-fast";

/** Hand-off create metadata naming the bound account; the create hook removes it. */
export const HANDOFF_ACCOUNT_METADATA_KEY = "accounts.handoff-account";

/** Agent metadata holding the agent's ID, written by the daemon for the Account control. */
export const AGENT_METADATA_KEY = "accounts.agent";

export const StateViewSchema = z.object({
  importableAuth: z
    .array(z.object({ family: z.literal("claude"), label: z.string(), plan: z.string().nullable() }))
    .optional(),
  /** Accounts 1.30.0 and earlier omit the version but use the same v1 shape. */
  version: z.literal(1).default(1),
  accounts: z.array(AccountViewSchema),
  hideCliLogins: z.boolean().optional(),
  agents: z.array(AgentRouteSchema),
  /** Cursor for this agent list; echoed as `agentsSince` to receive only changes. */
  agentsSince: z.string().optional(),
  /** Present on delta responses: agent IDs removed since `agentsSince`. */
  agentsGone: z.array(z.string()).optional(),
  logins: z.array(LoginViewSchema),
  /** Paseo provider IDs (including custom profiles) that route through each family. */
  providers: z.record(z.string(), FamilySchema),
  /** Always true. Clients up to 2.27 refuse a state without it. */
  canReopen: z.boolean().optional(),
  /** Browser sign-in possible here; false on servers/containers/SSH, code sign-in only. */
  browserSignIn: z.boolean().default(true),
  /** Claude providers with a config folder of their own can be routed here (`routeClaudeConfigDirs`, Linux only). */
  claudeConfigDirs: z.boolean().optional(),
  /** Dir of `claude-<account>.sh` per added Claude account, for `PATH`. */
  launchers: z.string().nullable().default(null),
  launcherMigration: z.string().optional(),
  /** Dir of `pi-<account>.sh` per added Pi account, for `PATH`. */
  piLaunchers: z.string().nullable().default(null),
  /** Folder of added Pi homes, and whether it's the default. */
  piHomes: z.object({ dir: z.string(), isDefault: z.boolean() }).nullable().default(null),
  /** Folder of added Claude homes, and whether it's the default. */
  claudeHomes: z.object({ dir: z.string(), isDefault: z.boolean() }).nullable().default(null),
  showComposerPill: z.boolean(),
  /** Pill shows on a running agent while its Account control is off-screen. */
  keepComposerPill: z.boolean().default(true),
  /** This host's Paseo lists OpenCode, so "Continue on OpenCode" can work. */
  openCodeAvailable: z.boolean().default(false),
  /** Limited accounts are skipped (manual moves too). */
  autoSwitch: z.boolean().default(true),
  /** Unpicked new agents start where weekly room is greatest. */
  balanceNewAgents: z.boolean().optional(),
  routingStrategy: RoutingStrategySchema.optional(),
  nextAccount: z.record(z.string(), z.string()).optional(),
  unclaimedHomes: z.array(z.string()).optional(),
  /** Spreading on: each family's start account for unpicked new agents. */
  pacedNext: z.record(z.string(), z.string()).optional(),
  /** Always true. Clients up to 2.27 hide the Account control without it. */
  agentMetadata: z.boolean().optional(),
  /** Paid accounts (see `paidStandIn`) may take over once subscriptions are exhausted. */
  paidApiFallback: z.boolean().optional(),
  /** "Keep going after a switch": follow-up goes out after a switch or banked reset. */
  autoContinue: z.boolean().default(true),
  /** Experimental: isolate per-account in-app browser profiles during sign-in. */
  isolatedBrowserProfiles: z.boolean().optional(),
  warnings: z.array(z.string()),
});
export type StateView = z.infer<typeof StateViewSchema>;
