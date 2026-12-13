import { isRecord } from "../../shared/record";
import { truncate } from "../../shared/text";
import type { AgentTimelineItem } from "../providers/adapter";

type ToolCallItem = Extract<AgentTimelineItem, { type: "tool_call" }>;

interface ParsedAgentMessage {
  event: string;
  sender: string | null;
  text: string;
}

/**
 * A sender title is untrusted text heading a quoted speaker line: collapse whitespace (above all
 * newlines) so it can't pose as the next `User:` instruction inside the handoff block, drop any
 * quoted-session delimiter tag handoff.ts neutralises, and cap its length.
 */
function senderText(value: string): string {
  const collapsed = value
    .replace(/<\s*\/?\s*(?:previous-session|user-updates|progress-updates)\s*>/gi, "[quoted tag:]")
    .replace(/\s+/g, " ")
    .trim();
  return truncate(collapsed, 200);
}

function formatSender(sender: unknown): string | null {
  if (!isRecord(sender) || typeof sender.id !== "string") return null;
  const id = senderText(sender.id);
  if (!id) return null;
  const title = typeof sender.title === "string" ? senderText(sender.title) : "";
  return title && title !== id ? `${title} (${id})` : id;
}

export function agentSpeaker(sender: string | null): string {
  if (!sender) return "Agent";
  const bounded = senderText(sender);
  return bounded ? `From ${bounded}` : "Agent";
}

/**
 * Since Paseo 0.11.1, a prompt or finish notification from another agent is projected as an
 * `agent_message` tool call (`paseo-agent-message:…`), not a `user_message`.
 */
export function readAgentMessage(item: ToolCallItem): ParsedAgentMessage | null {
  if (
    isRecord(item.agentMessage) &&
    typeof item.agentMessage.event === "string" &&
    typeof item.agentMessage.text === "string"
  ) {
    return {
      event: item.agentMessage.event,
      sender: formatSender(item.agentMessage.sender),
      text: item.agentMessage.text,
    };
  }
  if (
    item.name === "agent_message" &&
    item.callId.startsWith("paseo-agent-message:") &&
    item.detail.type === "plain_text" &&
    typeof item.detail.text === "string"
  ) {
    return { event: "message", sender: null, text: item.detail.text };
  }
  return null;
}

/** Paseo projects a schedule or heartbeat fire (`<paseo-system>…</paseo-system>`) as a `heartbeat` tool call. */
export function readHeartbeatPrompt(item: ToolCallItem): string | null {
  if (
    item.name === "heartbeat" &&
    item.callId.startsWith("paseo-system:") &&
    item.detail.type === "plain_text" &&
    typeof item.detail.text === "string"
  ) {
    return item.detail.text;
  }
  return null;
}

/** Whether `item` is a prompt row that starts or steers a turn (human, another agent, or a schedule). */
export function isTurnPrompt(item: AgentTimelineItem): boolean {
  if (item.type === "user_message") return true;
  if (item.type !== "tool_call") return false;
  return readAgentMessage(item) !== null || readHeartbeatPrompt(item) !== null;
}
