import { type Family, OPENCODE_LABEL } from "../../shared/model";
import type { ForkDelivery } from "../../shared/timeline";
import type { AgentTimelineItem } from "../providers/adapter";
import { MESSAGE_PREFIX } from "./continuations";
import type { Continuation } from "./handoff";
import type { PaseoApi } from "./agent-snapshots";

/** New or existing continuation and destination reported in the row, or `skipped` with the reason nothing started. */
export type ForkOutcome =
  | {
      fork: Continuation;
      to: string;
      toFamily: Family | null;
      toProvider: string | null;
      delivery: ForkDelivery;
      detail?: string;
    }
  | { skipped: string };

export const alreadyContinued = (title: string): string =>
  `This agent was already continued in “${title}”. Nothing was started; carry on in that chat.`;
export const MOVED_REFUSAL =
  "The existing OpenCode continuation moved, is working or is waiting for permission. Check that chat before retrying.";
export const MODE_REFUSAL =
  "This agent's mode changed since the OpenCode continuation was set up. Nothing was sent; check both chats before retrying.";
export const HOLD_REFUSAL =
  "Paseo Subscriptions' record of what it sent to OpenCode for this agent is damaged or incomplete, so it can't tell whether a continuation already has this work. Nothing was sent. Check this agent's OpenCode chats; to start a new continuation anyway, choose Continue on OpenCode again.";
export const SOURCE_BUSY_REFUSAL =
  "This agent is working or waiting for permission. Wait for it to stop, then continue it elsewhere.";
export const IN_USE_REFUSAL = "This agent was used or archived after it hit its limit.";
export const NEWER_REFUSAL =
  "This agent received a newer message while Paseo Subscriptions prepared the handoff. Nothing was sent; try again.";

/** Timeline row types the handoff keeps; a Set so `meaningful` does no per-entry array scan. */
const MEANINGFUL_TYPES = new Set(["user_message", "assistant_message", "tool_call", "todo"]);

/** Handoff conversation excluding plugin rows and Paseo Subscriptions' handoff prompts. */
export function meaningful<T extends { item: AgentTimelineItem }>(entries: readonly T[]): T[] {
  return entries.filter(
    (entry) =>
      MEANINGFUL_TYPES.has(entry.item.type) &&
      !(entry.item.type === "user_message" && entry.item.clientMessageId?.startsWith(MESSAGE_PREFIX)),
  );
}

/** The modes Paseo lists for the source's provider, then for the target's. */
export function modesOf(paseo: PaseoApi, source: string, target: string) {
  const list = async (provider: string) => (await paseo.providers.listModes(provider)).modes ?? [];
  return Promise.all([list(source), list(target)]);
}

export const noModeDetail = (
  target: string,
  modes: ReadonlyArray<{ id: string; label: string }>,
  currentId: string | null | undefined,
): string => {
  const current = modes.find((mode) => mode.id === currentId)?.label;
  return `${target} has no mode as careful as this agent's${current ? ` (“${current}”)` : ""}, so Paseo Subscriptions didn't continue it there.`;
};

/** Human-readable fork reference using the title or, if absent, the known agent ID. */
export const forkRef = (fork: { id: string; title?: string | null }): string =>
  fork.title?.trim() ? fork.title : `${OPENCODE_LABEL} agent ${fork.id}`;
