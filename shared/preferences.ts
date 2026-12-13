import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** The prompt must suit both switches and resets. */
export const DEFAULT_CONTINUE_PROMPT =
  "You were interrupted by a usage limit; that has been sorted out. Continue exactly where you left off.";

export const MAX_FAILOVER_RETRIES = 3;

export const preferences = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Move agents that hit usage limits to another account of the same provider. */
    autoSwitch: z.boolean().default(true),
    modelFallback: z
      .object({
        provider: z.enum(["claude", "codex", "antigravity"]),
        from: z.string().trim().min(1).max(200),
        to: z.string().trim().min(1).max(200),
      })
      .nullable()
      .default(null),
    failoverRetries: z.number().int().min(0).max(MAX_FAILOVER_RETRIES).default(MAX_FAILOVER_RETRIES),
    /** Send a follow-up after automatic switching to resume the interrupted turn. */
    autoContinue: z.boolean().default(true),
    continuePrompt: z.string().trim().min(1).max(500).default(DEFAULT_CONTINUE_PROMPT),
    /** Move open agents following the default when it changes; off pins them while usable. */
    moveAgentsOnDefaultChange: z.boolean().default(true),
    /** Route new agents by usage, overriding the default. */
    balanceNewAgents: z.boolean().default(false),
    routingStrategy: z.enum(["usage", "soonest", "weighted"]).default("usage"),
    /** Spend a banked reset if all accounts for the provider are limited. */
    autoRedeem: z.boolean().default(false),
    /** Keep limited ChatGPT accounts in use while credits remain; mid-turn limits still apply. */
    useCredits: z.boolean().default(false),
    /** When all a provider's accounts are limited, continue in a new agent on the other provider (or OpenCode for Claude). */
    forkOtherProvider: z.boolean().default(false),
    /** Destination for a stopped Claude chat when forking is enabled. */
    claudeForkDestination: z.enum(["codex", "opencode"]).default("codex"),
    /** OpenCode model for that fork, from this host's catalog. Empty uses the host's default. */
    forkOpenCodeModel: z.string().default(""),
    /** Thinking option from the host catalog for that model. Empty uses the model default. */
    forkOpenCodeThinking: z.string().default(""),
    /** Reload the same Codex agent on another ChatGPT account in the workspace at a limit. */
    codexSameConversation: z.boolean().default(false),
    /** Per-use API fallback when all subscriptions are out. Off: API accounts need explicit selection/default. */
    paidApiFallback: z.boolean().default(false),
    /** Copy each MCP server's newest OAuth sign-in to all signed-in Claude stores. Off stops copying. */
    shareMcpSignIns: z.boolean().default(false),
    /** Show the account pill in the composer of Claude and Codex agents. */
    showComposerPill: z.boolean().default(true),
    /** Show the pill for running agents when the Account control is off-screen. */
    keepComposerPill: z.boolean().default(true),
  }),
});

export type Preferences = z.output<typeof preferences.schema>;

/** Defaults before settings are first read, derived from the schema so they cannot drift from it. */
export const DEFAULT_PREFERENCES: Preferences = preferences.schema.parse({});
