import { z } from "zod";
import { nfc } from "./text";

/** User text (labels, names) stored and compared in NFC, so NFC/NFD spellings are one value. */
export const NfcStringSchema = z.string().transform((value) => nfc(value));

/** Provider families: subscription CLIs (Claude, Codex, Grok, Cursor, Antigravity) and Pi (added accounts are Anthropic API keys). Custom profiles map onto one. */
export const FamilySchema = z.enum(["claude", "codex", "pi", "grok", "cursor", "antigravity"]);
export type Family = z.infer<typeof FamilySchema>;
export const FAMILIES: readonly Family[] = FamilySchema.options;

export const FAMILY_LABEL: Record<Family, string> = {
  claude: "Claude",
  codex: "ChatGPT",
  pi: "Pi",
  grok: "Grok",
  cursor: "Cursor",
  antigravity: "Antigravity",
};

/** Paseo's OpenCode harness provider. It runs on the host itself, so a fork to it uses no account. */
export const OPENCODE_PROVIDER = "opencode";
export const OPENCODE_LABEL = "OpenCode";
/** Provider a stopped chat can continue on when all its own are out (Claude ↔ ChatGPT); null for Pi and non-forking families. */
export const OTHER_FAMILY: Record<Family, Family | null> = {
  claude: "codex",
  codex: "claude",
  pi: null,
  grok: null,
  cursor: null,
  antigravity: null,
};

/** Optional families: shown once a CLI login is registered or an account added. */
export const OPTIONAL: Record<Family, boolean> = {
  claude: false,
  codex: false,
  pi: true,
  grok: true,
  cursor: true,
  antigravity: true,
};

/** Families the Accounts screen shows, given the accounts (registered CLI logins included). */
export function shownFamilies(accounts: readonly { family: Family }[]): Family[] {
  return FAMILIES.filter((family) => !OPTIONAL[family] || accounts.some((account) => account.family === family));
}

/** True where history continues in a new agent on the picked account; false (Grok, Cursor) keeps the current account. */
export const HAND_OFF: Record<Family, boolean> = {
  claude: true,
  codex: true,
  pi: true,
  grok: false,
  cursor: false,
  antigravity: true,
};

/** Replaces a proxy's password (or a user name with none) wherever the proxy is shown. */
export const HIDDEN = "•••";

const UsageWindowSchema = z.object({
  /** Stable key (`five_hour`, `seven_day`, …). */
  id: z.string(),
  label: z.string(),
  /** 0–100. */
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.string().nullable(),
  /** Window length in minutes; Codex only. */
  minutes: z.number().finite().positive().nullable().optional(),
});
export type UsageWindow = z.infer<typeof UsageWindowSchema>;

/** Banked limit resets the provider has granted this account (Claude "limit reset", Codex reset credits). */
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

/** Prepaid credits that keep an account going once its windows run out (ChatGPT credits for Codex). */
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
  /** Created by this plugin: an isolated credential home that shares everything else with main. */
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

/** An Azure OpenAI account: a ChatGPT (Codex) account added as one, marked `provider: "azure"`. */
export function isAzureAccount(account: { family: Family; provider?: ApiProvider }): boolean {
  return account.family === "codex" && account.provider === "azure";
}

/**
 * An AWS Bedrock account: a Claude account added as one, marked `provider: "bedrock"`. A Claude
 * account on an API key or token without the marker (#65's) is never one.
 */
export function isBedrockAccount(account: { family: Family; provider?: ApiProvider }): boolean {
  return account.family === "claude" && account.provider === "bedrock";
}

export const ApiKeyKindSchema = z.enum([
  /** `ANTHROPIC_API_KEY`, sent as `x-api-key`. */
  "api_key",
  /** `ANTHROPIC_AUTH_TOKEN`, sent as `Authorization: Bearer`. */
  "auth_token",
]);
export type ApiKeyKind = z.infer<typeof ApiKeyKindSchema>;

/** Claude Code's own switches for a Claude API account; each is off unless the user turns it on. */
export const TrafficSwitchesSchema = z.object({
  /** `DISABLE_TELEMETRY`. */
  disableTelemetry: z.boolean().default(false),
  /** `DISABLE_ERROR_REPORTING`. */
  disableErrorReporting: z.boolean().default(false),
  /** `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`: everything not needed to talk to the model. */
  disableNonessentialTraffic: z.boolean().default(false),
});
export type TrafficSwitches = z.infer<typeof TrafficSwitchesSchema>;

/** Anthropic's API (default for Claude API keys). */
export const ANTHROPIC_API = "https://api.anthropic.com";

/** How a ChatGPT (Codex) API-key account's identity starts: `api|openai|<hash>`. Its key always goes to OpenAI's API. */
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
/** As an adapter gives it: the kind and switches may be left out, and are filled in for the client. */
export type ApiSummary = z.input<typeof ApiSummarySchema>;

/** Rates may overflow to Infinity when multiplied by token counts, so cap them far above any real price. */
const priceRate = z.number().finite().nonnegative().max(1e9);

/** USD per million tokens for one model on a paid API account; null where the user left it empty. */
export const ApiPriceSchema = z.object({
  input: priceRate.nullable().default(null),
  /** Cached input (OpenAI), or cache reads (Anthropic). */
  cachedInput: priceRate.nullable().default(null),
  /** Cache writes (Anthropic); Azure OpenAI has none. */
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
  /** Turns that ended on the account whose tokens couldn't be read (no session file found). */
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

/** A month's tokens over every model. */
export function totalTokens(month: ApiMonth | null): TokenCount {
  const total = { input: 0, cachedInput: 0, cacheWrite: 0, output: 0 };
  for (const count of Object.values(month?.models ?? {})) {
    total.input += count.input;
    total.cachedInput += count.cachedInput;
    total.cacheWrite += count.cacheWrite;
    total.output += count.output;
  }
  return total;
}

/** Azure OpenAI account as shown; the key never leaves the host. */
const AzureSummarySchema = z.object({
  /** The endpoint's base URL, for example `https://<resource>.openai.azure.com/openai/v1`. */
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

/** Where an AWS Bedrock account's AWS credentials come from. */
export const BedrockSourceSchema = z.enum([
  /** Host's AWS default chain; nothing stored. */
  "host",
  /** A named profile in the host's ~/.aws config. Only its name is stored. */
  "profile",
  /** An access key (secret, optional session token) kept in the account's home. */
  "keys",
]);
export type BedrockSource = z.infer<typeof BedrockSourceSchema>;

/** Model overrides for a Bedrock account (model or inference-profile IDs); empty keeps Claude Code's own. */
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

/** `disabled`: set aside by the user, signed in, unrouted. `checking` is wire-compat only; never sent. */
const AccountStatusSchema = z.enum(["ready", "signed_out", "limited", "checking", "disabled"]);

/** An account projected to this share of its 5-hour window, or already there, is held back when spreading. */
export const PACE_GATE_PERCENT = 80;
/** Weekly use at which an account counts as nearly used up; pacing holds it back. */
export const WEEK_NEARLY_USED_PERCENT = 90;

/** How pacing reads an account (see `paceScore` in server/routing/selection.ts). Sent only while spreading is on. */
const PaceViewSchema = z.object({
  /** Latest 5-hour use; 0 after reset, null with no reading. */
  fiveHourUsed: z.number().nullable(),
  /** `paceScore(...).fiveHour`: projected an hour ahead, pending agents included. */
  fiveHourProjected: z.number(),
  /** The part of `fiveHourProjected` charged for pending agents. */
  pendingFiveHour: z.number(),
  /** Weekly use in the latest reading; 0 once it has reset; null with no weekly reading. */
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

/** True for a named zone; fixed offsets would freeze across DST. */
function namedZone(zone: string): boolean {
  if (/^[+-]\d{2}(?::?\d{2})?$/.test(zone)) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const PlanSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("renewal"), date: z.iso.date(), estimated: z.boolean() }),
    z.object({
      // Finite caps stop `tokens * rate` in the ledger from overflowing to a non-finite `spent` (which JSON stores as null).
      kind: z.literal("budget"),
      usd: z.number().finite().positive().max(1e12),
      day: z.number().int().min(1).max(31),
      time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      zone: z.string().trim().min(1).max(80),
      input: z.number().finite().nonnegative().max(1e9),
      output: z.number().finite().nonnegative().max(1e9),
      cachedInput: z.number().finite().nonnegative().max(1e9),
      cacheWrite: z.number().finite().nonnegative().max(1e9),
    }),
  ])
  .superRefine((plan, ctx) => {
    if (plan.kind === "budget" && !namedZone(plan.zone))
      ctx.addIssue({ code: "custom", path: ["zone"], message: "use a time zone name, not a fixed offset" });
  });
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

const AccountViewSchema = z.object({
  planSettings: PlanSchema.optional(),
  spent: z.number().nullable().optional(),
  uncounted: z.number().optional(),
  ceilingHit: z.boolean().optional(),
  excludedModels: ExcludedModelsSchema.optional(),
  quotaCeilings: z.record(z.string(), z.number().int().min(1).max(99)).optional(),
  /** User's order among the family's accounts; missing when unset. */
  priority: z.number().int().min(1).max(9).optional(),
  weight: z.number().int().min(1).max(9).optional(),
  codexFastUntil: z.iso.date().optional(),
  id: z.string(),
  family: FamilySchema,
  label: z.string(),
  kind: AccountKindSchema,
  email: z.string().nullable(),
  plan: z.string().nullable(),
  organization: z.string().nullable(),
  status: AccountStatusSchema,
  /** Set aside by the user (a signed-out account may also be disabled). */
  disabled: z.boolean().default(false),
  isDefault: z.boolean(),
  /** The next new agent of this family starts on this account (one-time pick). */
  nextAgentUntil: z.string().nullable().optional(),
  limitedUntil: z.string().nullable(),
  usage: UsageSchema.nullable(),
  agentCount: z.number(),
  home: z.string().nullable(),
  auth: AuthKindSchema.default("subscription"),
  /** Pi key hint + base URL; also Pi's own login while it holds an Anthropic key. */
  api: ApiSummarySchema.nullable().default(null),
  /** Stored identity permits automatic fallback. */
  fallbackEligible: z.boolean().optional(),
  /** Its key and base URL can be changed from its card (API accounts, and Pi's own login). */
  apiEditable: z.boolean().default(false),
  /** Account proxy with password masked as `HIDDEN`. Null to inherit. */
  proxy: z.string().nullable().default(null),
  /** A proxy can be set here. */
  proxyEditable: z.boolean().default(false),
  /** Why no proxy can be set now; null when one can. */
  proxyBlocked: z.string().nullable().default(null),
  /** The proxy it goes through without one of its own, password hidden, and where that's set. */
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
  /** Set for an AWS Bedrock account (a Claude account on AWS); null for any other. */
  bedrock: BedrockSummarySchema.nullable().default(null),
  /** Provider's last refusal reason for an Azure/Bedrock account. */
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
});
export type AccountView = z.infer<typeof AccountViewSchema>;

const AgentRouteSchema = z.object({
  agentId: z.string(),
  family: FamilySchema,
  /** Account the agent uses now, or when its session reopens. */
  accountId: z.string(),
  /** Explicitly chosen for this agent, not following the default. */
  pinned: z.boolean(),
  /** The live session still runs on a different account and is waiting to be reopened. */
  pendingAccountId: z.string().nullable(),
  /** When the session moves while pending: idle, turn end, background stop, or next restart. */
  waiting: z.enum(["idle", "turn", "background", "restart"]).nullable().default(null),
  /** False for Codex with history: switching continues in a new agent. */
  movable: z.boolean(),
  /** Pinned with `allowLimited`: a provider limit there doesn't move it. */
  allowLimited: z.boolean().optional(),
  /** Why it started here: weekly reset near, or most weekly room. */
  selectionReason: z.enum(["weekly_reset", "weekly_room"]).optional(),
  /** Account control can show here; false when the account button stands in. */
  inComposer: z.boolean().optional(),
});
export type AgentRoute = z.infer<typeof AgentRouteSchema>;

const LoginStepSchema = z.enum([
  "starting",
  /** Waiting for the user to finish on the sign-in page (and paste a code, if using `codeUrl`). */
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
  /** Works from any device: paste a code back (Claude) or type a code on the page (ChatGPT). */
  "code",
]);
export type LoginMethod = z.infer<typeof LoginMethodSchema>;

export const LoginViewSchema = z.object({
  id: z.string(),
  family: FamilySchema,
  method: LoginMethodSchema,
  /** Set once the account exists (at once when re-signing an existing account). */
  accountId: z.string().nullable(),
  step: LoginStepSchema,
  /** Link that completes by itself (browser callback) or the device-code page. */
  url: z.string().nullable(),
  /** Link to the code to paste back. Works from any device. */
  codeUrl: z.string().nullable(),
  /** Device code the user types on the sign-in page (ChatGPT device flow). */
  userCode: z.string().nullable(),
  message: z.string().nullable(),
  startedAt: z.string(),
});
export type LoginView = z.infer<typeof LoginViewSchema>;

/** Agent metadata naming a new agent's starting account; routing reads it once at creation. */
export const ACCOUNT_METADATA_KEY = "subscriptions.account";

/** Agent metadata marking a Fast speed Paseo Subscriptions set, so only that speed is undone again. */
export const CODEX_FAST_METADATA_KEY = "subscriptions.codex-fast";

/** Hand-off create metadata naming the bound account; the create hook removes it. */
export const HANDOFF_ACCOUNT_METADATA_KEY = "subscriptions.handoff-account";

/** Agent metadata holding the agent's ID, written by the daemon for the Account control. */
export const AGENT_METADATA_KEY = "subscriptions.agent";

export const StateViewSchema = z.object({
  /** Paseo Subscriptions 1.30.0 and earlier omit the version but use the same v1 shape. */
  version: z.literal(1).default(1),
  accounts: z.array(AccountViewSchema),
  hideCliLogins: z.boolean().optional(),
  agents: z.array(AgentRouteSchema),
  logins: z.array(LoginViewSchema),
  /** Paseo provider IDs (including custom profiles) that route through each family. */
  providers: z.record(z.string(), FamilySchema),
  /** Live sessions reopenable elsewhere without waiting. */
  canReopen: z.boolean(),
  /** Browser sign-in possible here; false on servers/containers/SSH, code sign-in only. */
  browserSignIn: z.boolean().default(true),
  /** Directory with a `claude-<account>.sh` script per added Claude account, to put on `PATH`. */
  launchers: z.string().nullable().default(null),
  launcherMigration: z.string().optional(),
  /** Directory with a `pi-<account>.sh` script per added Pi account, to put on `PATH`. */
  piLaunchers: z.string().nullable().default(null),
  /** Folder of added Pi homes, and whether it's the default. */
  piHomes: z.object({ dir: z.string(), isDefault: z.boolean() }).nullable().default(null),
  /** Folder of added Claude homes, and whether it's the default. */
  claudeHomes: z.object({ dir: z.string(), isDefault: z.boolean() }).nullable().default(null),
  showComposerPill: z.boolean(),
  /** The account pill shows on a running agent while its Account control isn't on screen. */
  keepComposerPill: z.boolean().default(true),
  /** This host's Paseo lists OpenCode, so "Continue on OpenCode" can work. */
  openCodeAvailable: z.boolean().default(false),
  /** Accounts at their limit are skipped, so agents can't be moved onto one manually either. */
  autoSwitch: z.boolean().default(true),
  /** Unpicked new agents start where weekly room is greatest. */
  balanceNewAgents: z.boolean().optional(),
  routingStrategy: z.enum(["usage", "weighted", "soonest"]).optional(),
  nextAccount: z.record(z.string(), z.string()).optional(),
  unclaimedHomes: z.array(z.string()).optional(),
  /** With spreading enabled, each family's starting account for new agents without a pick. */
  pacedNext: z.record(z.string(), z.string()).optional(),
  /** Host keeps agent metadata (0.16+); without it the control hides and the account button stands in. */
  agentMetadata: z.boolean().optional(),
  /** Azure/Bedrock may take over once subscriptions are exhausted. */
  paidApiFallback: z.boolean().optional(),
  /** "Keep going after a switch": the follow-up goes out after a switch or a banked reset. */
  autoContinue: z.boolean().default(true),
  warnings: z.array(z.string()),
});
export type StateView = z.infer<typeof StateViewSchema>;
