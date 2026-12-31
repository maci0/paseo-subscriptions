import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { FamilySchema, ModelFallbackFamilySchema, RoutingStrategySchema, withoutCursorKey } from "./model";
import { hasLoneSurrogate, nfc } from "./text";

/** How new agents are spread over accounts, as the app names it. */
export const STRATEGY_LABEL: Record<z.infer<typeof RoutingStrategySchema>, string> = {
  usage: "Available quota",
  soonest: "Soonest reset",
  weighted: "Weighted rotation",
  fill_first: "Fill first",
};

/**
 * Free text saved as-is and compared/echoed later: NFC so the same prompt or model id spelled
 * NFD (macOS, paste) stores and matches as one value, and no lone surrogates, which JSON/UTF-8
 * cannot carry. Length is then counted on the normalized text, so NFC and NFD spellings of the
 * same words are accepted alike (composing pairs shrink; astral characters still count 2 units).
 */
const nfcText = (max: number) =>
  z
    .string()
    .transform((value) => nfc(value).trim())
    .pipe(
      z
        .string()
        .min(1)
        .max(max)
        .refine((value) => !hasLoneSurrogate(value), "no lone surrogates"),
    );

/** The prompt must suit both switches and resets. */
export const DEFAULT_CONTINUE_PROMPT = "Continue exactly where you left off.";

export const MAX_FAILOVER_RETRIES = 3;

const DEFAULT_USAGE_ALERT = 85;

export const tileOrder = defineSettings({
  id: "tile-order",
  scope: "host",
  version: 1,
  schema: z.preprocess(withoutCursorKey, z.partialRecord(FamilySchema, z.array(z.string()))),
});

export const MAX_MODEL_FALLBACKS = 16;

const ModelFallbackRuleSchema = z
  .object({
    provider: ModelFallbackFamilySchema,
    from: nfcText(200),
    to: nfcText(200),
  })
  .superRefine((rule, ctx) => {
    if (rule.from === rule.to)
      ctx.addIssue({ code: "custom", message: "modelFallback from and to must differ", path: ["to"] });
    if (rule.to === "default")
      ctx.addIssue({ code: "custom", message: 'modelFallback to must not be "default"', path: ["to"] });
  });
export type ModelFallbackRule = z.output<typeof ModelFallbackRuleSchema>;

export const preferences = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.strictObject({
    /** Move agents that hit usage limits to another account of the same provider. */
    autoSwitch: z.boolean().default(true),
    /** Legacy single model fallback rule (merged with `modelFallbacks` via `effectiveModelFallbacks`). */
    modelFallback: ModelFallbackRuleSchema.nullable().default(null),
    /** Ordered per-provider model fallback rules for new agents when a model is unavailable. */
    modelFallbacks: z
      .array(ModelFallbackRuleSchema)
      .max(MAX_MODEL_FALLBACKS)
      .default([])
      .superRefine((rules, ctx) => {
        const seen = new Set<string>();
        rules.forEach((rule, index) => {
          const key = `${rule.provider}:${rule.from}`;
          if (seen.has(key))
            ctx.addIssue({ code: "custom", message: "duplicate model fallback rule", path: [index, "from"] });
          seen.add(key);
        });
      }),
    failoverRetries: z.number().int().min(0).max(MAX_FAILOVER_RETRIES).default(MAX_FAILOVER_RETRIES),
    /** Send a follow-up after a switch to resume the interrupted turn. */
    autoContinue: z.boolean().default(true),
    autoResumeAfterLimit: z.boolean().default(false),
    continuePrompt: nfcText(500).default(DEFAULT_CONTINUE_PROMPT),
    /** Move open agents following the default when it changes; off pins them while usable. */
    moveAgentsOnDefaultChange: z.boolean().default(true),
    /** Route new agents by usage, overriding the default. */
    balanceNewAgents: z.boolean().default(false),
    routingStrategy: RoutingStrategySchema.default("usage"),
    /** Spend a banked reset if all accounts for the provider are limited. */
    autoRedeem: z.boolean().default(false),
    /** Keep limited ChatGPT accounts in use while credits remain. */
    useCredits: z.boolean().default(false),
    /** With every account limited, continue in a new agent on the other provider or OpenCode. */
    forkOtherProvider: z.boolean().default(false),
    /** Destination for a stopped Claude chat when forking is enabled. */
    claudeForkDestination: z.enum(["codex", "opencode"]).default("codex"),
    /** OpenCode fork model (host catalog); empty = host default. Bounded like other catalog ids. */
    forkOpenCodeModel: z
      .string()
      .transform((value) => nfc(value))
      .pipe(z.string().max(200))
      .default(""),
    /** Thinking option from the host catalog for that model. Empty uses the model default. */
    forkOpenCodeThinking: z
      .string()
      .transform((value) => nfc(value))
      .pipe(z.string().max(200))
      .default(""),
    /** Reload the same Codex agent on another ChatGPT account in the workspace at a limit. */
    codexSameConversation: z.boolean().default(false),
    /** Use API accounts when all subscriptions are out. Off: only when picked or the default. */
    paidApiFallback: z.boolean().default(false),
    /** Copy each MCP server's newest OAuth sign-in to all signed-in Claude stores. Off stops copying. */
    shareMcpSignIns: z.boolean().default(false),
    /** Route Claude providers with their own `CLAUDE_CONFIG_DIR` over managed accounts (Linux only). */
    routeClaudeConfigDirs: z.boolean().default(false),
    /** Show the account pill in the composer of agents on managed accounts. */
    showComposerPill: z.boolean().default(true),
    /** Show the pill for running agents when the Account control is off-screen. */
    keepComposerPill: z.boolean().default(true),
    /** Notify once per usage window at this percent used; 0 is off. */
    usageAlert: z.number().int().min(0).max(100).default(DEFAULT_USAGE_ALERT),
    /** Per-account `usageAlert` overrides by account id; 0 is off. */
    usageAlerts: z.record(z.string().max(200), z.number().int().min(0).max(100)).default({}),
    /** Notify once when a banked reset expires within a day or a renewal is tomorrow. */
    reminderAlerts: z.boolean().default(true),
    /** Experimental opt-in features (all off by default). */
    experimental: z
      .strictObject({
        /** Prepare a per-account isolated in-app browser profile for sign-ins. */
        isolatedBrowserProfiles: z.boolean().default(false),
      })
      .default({ isolatedBrowserProfiles: false }),
  }),
});

export type Preferences = z.output<typeof preferences.schema>;

/** Merged fallback rules: `modelFallbacks` plus legacy `modelFallback` when not already listed. */
export function effectiveModelFallbacks(
  prefs: Pick<Preferences, "modelFallback" | "modelFallbacks">,
): ModelFallbackRule[] {
  const list = [...(prefs.modelFallbacks ?? [])];
  const legacy = prefs.modelFallback;
  if (legacy && !list.some((rule) => rule.provider === legacy.provider && rule.from === legacy.from)) {
    list.push(legacy);
  }
  return list;
}

/** Defaults before first read, derived from the schema so they cannot drift from it. */
export const DEFAULT_PREFERENCES: Preferences = preferences.schema.parse({});
