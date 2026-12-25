import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { IdSchema } from "../shared/model";

/**
 * `moveBeforeLimit` is called by other plugins, never by this client, so its contract lives
 * server-side only: keeping it in `shared/rpc.ts` would ship its schemas in every client bundle.
 */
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
  /** The agent's conversation can't change accounts in place (Codex, Grok, Antigravity). */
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
 * guard applies. See docs/contracts.md.
 */
export const moveBeforeLimit = defineRpc({
  name: "subscriptions.agents.move_before_limit",
  input: z.strictObject({
    agentId: IdSchema,
    accountId: IdSchema,
    /**
     * Move despite background work: stop what Paseo can, then reopen (ending the rest). Off by default
     * (`waiting` while it runs). Daemon-owned work (heartbeats, its jobs) survives a reopen and never blocks one.
     */
    stopBackgroundWork: z.boolean().optional(),
  }),
  output: MoveBeforeLimitResultSchema,
});
