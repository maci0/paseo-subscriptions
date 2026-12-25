import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { AgentTimelineItem } from "../providers/adapter";
import { deadline } from "../runtime/deadline";
import type { ContinuationChain } from "../storage/state";

type PaseoApi = PluginHookContext["paseo"];

/** How far an agent's timeline was read. */
export type TimelineMark = ContinuationChain["members"][string]["seen"][string];

const MAX_PAGES = 100;
/** One page's wait: a hung refetch must not hold the handoff. */
const PAGE_MS = 10_000;

/** The daemon accepted this message as a turn: it carries our ID and a turn. */
export function delivered(entry: { item: AgentTimelineItem; turnId?: string }, messageId: string): boolean {
  return Boolean(entry.turnId) && entry.item.type === "user_message" && entry.item.clientMessageId === messageId;
}

export class UnresolvableEpochError extends Error {}

/**
 * The agent's timeline after `since`, or all of it. Paseo sends each message and tool call as one row
 * spanning the sequence numbers it was written over. Rows can overlap (tools run in parallel), so a
 * row belongs to the page its first number falls in, and is read again if it grew past the mark.
 */
export async function readUpdates(
  paseo: PaseoApi,
  agentId: string,
  since?: TimelineMark,
  receiptId?: string,
  options: { onEpochReset?: "replay" | "unresolvable" } = {},
) {
  const timeline = paseo.agents.ref(agentId).timeline;
  let page = await deadline(
    timeline.refetch({ direction: "tail", limit: 500 }),
    PAGE_MS,
    "Paseo didn't send the task's timeline in time",
  );
  if (page.gap || page.staleCursor)
    throw new Error("The task's handoff history has a gap. Check its timeline before continuing.");
  const mark = { epoch: page.epoch, seq: page.window.maxSeq };
  if (since && since.epoch !== page.epoch && options.onEpochReset === "unresolvable") {
    throw new UnresolvableEpochError("The source timeline epoch changed, so its unread history can't be determined.");
  }
  const after = since?.epoch === page.epoch ? since.seq : -1;
  const changed = "The task's history changed during the handoff. Try again.";
  if (after > mark.seq) throw new Error(changed);
  const batches = [page.entries];
  // Older rows with no cursor to reach them can't be proven read, whatever the watermark says.
  while (
    page.hasOlder &&
    (page.startCursor?.seq ?? Infinity) > after &&
    (receiptId === undefined || !page.entries.some((entry) => delivered(entry, receiptId)))
  ) {
    const cursor = page.startCursor;
    if (batches.length >= MAX_PAGES || !cursor)
      throw new Error("Couldn't read the complete handoff history. Try again after checking the task's timeline.");
    page = await deadline(
      timeline.refetch({ direction: "before", cursor, limit: 500 }),
      PAGE_MS,
      "Paseo didn't send the task's timeline in time",
    );
    if (
      page.epoch !== mark.epoch ||
      page.staleCursor ||
      page.gap ||
      (page.startCursor?.seq ?? -1) >= cursor.seq ||
      page.entries.some((entry) => entry.seqStart >= cursor.seq)
    ) {
      throw new Error(changed);
    }
    batches.push(page.entries);
  }
  const entries: (typeof batches)[number][number][] = [];
  for (const batch of batches.reverse()) {
    for (const entry of batch) if (entry.seqEnd > after) entries.push(entry);
  }
  return { mark, entries };
}
