import { z } from "zod";
import { FamilySchema, SavedFamilySchema } from "./model";

export const SWITCH_ROW_KIND = "zerosub-switch";
export const SWITCH_ROW_VERSION = 1;

/** Whether a fork's conversation was delivered: `sent` (confirmed on the fork's timeline),
 * `up-to-date` (nothing new), `found` (existing fork, no provable checkpoint), or `uncertain`. */
export const ForkDeliverySchema = z.enum(["sent", "up-to-date", "found", "uncertain"]);
export type ForkDelivery = z.infer<typeof ForkDeliverySchema>;

/**
 * Why an agent left `from`:
 * - `limit`, `signed_out`, `disabled`, `removed`: what happened to `from`.
 * - `manual`: the user picked another account for this agent.
 * - `default`: the default account changed and this agent follows it.
 * - `enabled`: `to` was enabled again, and this agent returns to it.
 * - `exhausted`: every account of this provider is at its limit; nothing to switch to.
 * - `room`: moved automatically onto a paid API account; a subscription has room again.
 * - `pacing`: `from` works but projected past the pacing gate; cold idle agent moved off it.
 * - `near_limit`: `from` near limit; another plugin asked for pre-limit move.
 */
const SwitchReasonSchema = z.enum([
  "limit",
  "signed_out",
  "manual",
  "default",
  "removed",
  "disabled",
  "enabled",
  "exhausted",
  "room",
  "pacing",
  "near_limit",
]);

export const SwitchRowSchema = z.object({
  family: SavedFamilySchema,
  from: z.string().nullable(),
  to: z.string(),
  reason: SwitchReasonSchema,
  /** When the exhausted account frees up again, if known. */
  resetsAt: z.string().nullable(),
  /** A follow-up was sent so the interrupted turn continues. */
  continued: z.boolean(),
  /** The conversation could not move in place and continues in this new agent. */
  continuedIn: z.object({ agentId: z.string(), title: z.string() }).nullable().default(null),
  /** Set when `continuedIn` is cross-provider (Claude→ChatGPT or back). */
  toFamily: FamilySchema.nullable().default(null),
  /** Set for a non-family fork destination (e.g. OpenCode); it has no account. */
  toProvider: z.string().nullable().default(null),
  /** switched / pending (next session) / continued / stayed / reset outcome. */
  outcome: z.enum(["switched", "pending", "continued", "stayed", "reset"]).default("switched"),
  /** Delivery state for a fork row; undefined keeps the pre-delivery-status rendering. */
  delivery: ForkDeliverySchema.optional(),
  /** Kept this conversation on `to`; absent on older rows and new-tab handoffs. */
  sameConversation: z.boolean().optional(),
  /** On a stayed limit row: agent pinned to `from` with `allowLimited`. */
  allowLimited: z.literal(true).optional(),
  detail: z.string().nullable().default(null),
  at: z.string(),
});
export type SwitchRow = z.infer<typeof SwitchRowSchema>;
