import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { FamilySchema, ModelFallbackFamilySchema, RoutingStrategySchema, withoutCursorKey } from "./model";
import { hasLoneSurrogate, nfc } from "./text";

/** How new agents are spread over accounts, as the app names it. */
export const STRATEGY_LABEL: Record<z.infer<typeof RoutingStrategySchema>, string> = {
  usage: "Available quota",
  soonest: "Soonest reset",
  weighted: "Weighted rotation",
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

export const preferences = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.strictObject({
    /** Move agents that hit usage limits to another account of the same provider. */
    autoSwitch: z.boolean().default(true),
    modelFallback: z
      .object({
        provider: ModelFallbackFamilySchema,
        from: nfcText(200),
        to: nfcText(200),
      })
      .nullable()
      .default(null)
      .superRefine((rule, ctx) => {
        // The service treats these as never-applies (modelOnCreate: to===model/to==="default"):
        // accept-and-ignore would save a dead rule the user believes is active.
        if (rule && rule.from === rule.to)
          ctx.addIssue({ code: "custom", message: "modelFallback from and to must differ", path: ["to"] });
        if (rule && rule.to === "default")
          ctx.addIssue({ code: "custom", message: 'modelFallback to must not be "default"', path: ["to"] });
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
  }),
});

export type Preferences = z.output<typeof preferences.schema>;

/** Defaults before first read, derived from the schema so they cannot drift from it. */
export const DEFAULT_PREFERENCES: Preferences = preferences.schema.parse({});
