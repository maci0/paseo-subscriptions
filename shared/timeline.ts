import { z } from "zod";
import { FamilySchema } from "./model";

export const SWITCH_ROW_KIND = "zerosub-switch";
export const SWITCH_ROW_VERSION = 1;

export const SwitchRowSchema = z.object({
  family: FamilySchema,
  from: z.string().nullable(),
  to: z.string(),
  reason: z.enum([
    /** `from` hit its usage limit. */
    "limit",
    /** `from` is no longer signed in. */
    "signed_out",
    /** The user picked another account for this agent. */
    "manual",
    /** The default account changed and this agent follows it. */
    "default",
    /** `from` was removed. */
    "removed",
    /** `from` was disabled for a while. */
    "disabled",
    /** `to` was enabled again, and this agent returns to it. */
    "enabled",
    /** Every account of this provider is at its limit; nothing to switch to. */
    "exhausted",
    /** Moved automatically onto a paid API account; a subscription has room again. */
    "room",
    /** `from` still works but is projected past the 5-hour pacing gate; a cold idle agent moved off it. */
    "pacing",
    /** `from` is nearly at its limit, and another plugin asked to move the agent before it gets there. */
    "near_limit",
  ]),
  /** When the exhausted account frees up again, if known. */
  resetsAt: z.string().nullable(),
  /** A follow-up was sent so the interrupted turn continues. */
  continued: z.boolean(),
  /** The conversation could not move in place and continues in this new agent. */
  continuedIn: z.object({ agentId: z.string(), title: z.string() }).nullable().default(null),
  /** Set when `continuedIn` runs on the other provider (a fork from Claude to ChatGPT, or back). */
  toFamily: FamilySchema.nullable().default(null),
  /** Set for a non-family fork destination (e.g. OpenCode); it has no account. */
  toProvider: z.string().nullable().default(null),
  /** switched / pending (next session) / continued / stayed / reset outcome. */
  outcome: z.enum(["switched", "pending", "continued", "stayed", "reset"]).default("switched"),
  /** Delivery state for a fork row; undefined keeps the pre-delivery-status rendering. */
  delivery: z.enum(["sent", "up-to-date", "found", "uncertain"]).optional(),
  /** Kept this conversation on `to`; absent on older rows and new-tab handoffs. */
  sameConversation: z.boolean().optional(),
  /** On a stayed limit row: agent pinned to `from` with `allowLimited`. */
  allowLimited: z.literal(true).optional(),
  detail: z.string().nullable().default(null),
  at: z.string(),
});
export type SwitchRow = z.infer<typeof SwitchRowSchema>;
