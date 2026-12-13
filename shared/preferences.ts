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
    /**
     * Move open agents following the default when it changes. Off, pin them to their current
     * account across reopens while usable. New and currently closed agents use the new default.
     * Codex threads never move either way.
     */
    moveAgentsOnDefaultChange: z.boolean().default(true),
    /** Route new agents by usage, overriding the default. */
    balanceNewAgents: z.boolean().default(false),
    routingStrategy: z.enum(["usage", "soonest", "weighted"]).default("usage"),
    /** Spend a banked reset if all accounts for the provider are limited. */
    autoRedeem: z.boolean().default(false),
    /**
     * Keep limited ChatGPT accounts in use while credits remain. New agents may spend credits
     * while another account has room. Limits hit during a turn still apply.
     */
    useCredits: z.boolean().default(false),
    /**
     * When every account of a provider is limited, continue the chat in a new agent on the other
     * provider (Claude ↔ ChatGPT) or, for Claude, OpenCode. ChatGPT gets a mode no looser than the
     * original's; OpenCode runs the host's policy.
     */
    forkOtherProvider: z.boolean().default(false),
    /** Destination for a stopped Claude chat when forking is enabled. */
    claudeForkDestination: z.enum(["codex", "opencode"]).default("codex"),
    /** OpenCode model for that fork, from this host's catalog. Empty uses the host's default. */
    forkOpenCodeModel: z.string().default(""),
    /** Thinking option from the host catalog for that model. Empty uses the model default. */
    forkOpenCodeThinking: z.string().default(""),
    /**
     * Opt in to reloading the same Codex agent on another ChatGPT account in the same workspace
     * at a limit. Other cases, including workspace credit exhaustion, open a new tab. Failed
     * resume restores the previous account and opens that tab.
     */
    codexSameConversation: z.boolean().default(false),
    /**
     * Opt in to per-use API fallback when every subscription for the provider is limited, signed
     * out or disabled. Eligible accounts are Azure OpenAI or OpenAI API keys for ChatGPT, and
     * AWS Bedrock or Anthropic API keys/tokens for Claude. With `autoRedeem`, banked resets go first.
     * With fallback off, API accounts require an explicit agent selection or default, as do keys for custom
     * endpoints regardless of this setting. Pi accounts never stand in.
     */
    paidApiFallback: z.boolean().default(false),
    /**
     * Opt in to copying each MCP server's newest OAuth sign-in (Linear, Notion, …) to all signed-in
     * Claude credential stores, including the CLI login. Never copy the Claude sign-in. Turning
     * sharing off stops copying and preserves previously copied sign-ins.
     */
    shareMcpSignIns: z.boolean().default(false),
    /** Show the account pill in the composer of Claude and Codex agents. */
    showComposerPill: z.boolean().default(true),
    /**
     * On by default. In Paseo 0.16+ composers with an Account control, show the pill for running
     * agents when the control is off-screen (narrow composer). Off: hide the pill whenever the
     * control exists, even if hidden.
     */
    keepComposerPill: z.boolean().default(true),
  }),
});

export type Preferences =
  z.output<typeof preferences.schema>;

/** Defaults before settings are first read, derived from the schema so they cannot drift from it. */
export const DEFAULT_PREFERENCES: Preferences = preferences.schema.parse({});
