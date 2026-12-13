import { randomUUID } from "node:crypto";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { AgentTimelineItem } from "../providers/adapter";
import { CODEX_FAST_METADATA_KEY, HANDOFF_ACCOUNT_METADATA_KEY } from "../../shared/model";

type PaseoApi = PluginHookContext["paseo"];

/** Label on a continuation agent naming the agent it continues from. */
export const CONTINUED_FROM_LABEL = "subscriptions.continued-from";

/** Existing continuation tabs retain their original parent label. */
export function continuedFrom(labels?: Readonly<Record<string, string>> | null) {
  return labels?.[CONTINUED_FROM_LABEL] ?? labels?.["zerosub.continued-from"];
}
/** Paseo's label naming the agent a sub-agent was created by (`PARENT_AGENT_ID_LABEL`). */
export const PARENT_LABEL = "paseo.parent-agent-id";

const MAX_TRANSCRIPT = 40_000;
const MAX_FIRST_MESSAGE = 6_000;
const MAX_TODOS = 6_000;
const MAX_EARLIER_HANDOFF = 6_000;

export const OPEN = "<previous-session>";
export const CLOSE = "</previous-session>";
const UPDATE_OPEN = "<user-updates>";
const UPDATE_CLOSE = "</user-updates>";
const PROGRESS_OPEN = "<progress-updates>";
const PROGRESS_CLOSE = "</progress-updates>";
/** Every delimiter tag a handoff prompt uses, open or close, at any case or spacing. */
const DELIMITER_TAG = /<\s*\/?\s*(?:previous-session|user-updates|progress-updates)\s*>/gi;

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

/**
 * Fits a long text into `max` characters by keeping its start (where the request usually is) and
 * its end (the most recent context), with a marker where the middle was cut. The end gets more room.
 */
export function keepEnds(text: string, max: number, marker = "[… omitted …]"): string {
  if (text.length <= max) return text;
  const room = max - marker.length - 4;
  if (room < 0) return text.slice(text.length - Math.max(0, max));
  const head = Math.floor(room / 3);
  return `${text.slice(0, head).trimEnd()}\n\n${marker}\n\n${text.slice(text.length - (room - head)).trimStart()}`;
}

/**
 * Tags become plain words, so quoted history can't open or close the block around it.
 * Case- and spacing-insensitive: `</PREVIOUS-SESSION >` still reads as a close tag to a model.
 */
export function neutralise(text: string): string {
  return text.replace(DELIMITER_TAG, (tag) => (tag.includes("/") ? "]" : "[quoted tag:"));
}

/**
 * A continuation's first message quotes the session before it. Quoting that again would nest every
 * earlier hand-off inside the next, so keep only the start of the earlier session (its original
 * request) and its end (where it left off), and say what was cut. Based on liloli's version in #14.
 */
export function shortenEarlierHandOff(text: string): string {
  let open = text.indexOf(OPEN);
  if (open < 0) return text;
  let start = 0;
  let end = text.length;
  let closed = true;
  const layers: { before: string; after: string }[] = [];
  while (open >= 0 && open + OPEN.length <= end) {
    const close: number = closed ? text.lastIndexOf(CLOSE, end - CLOSE.length) : -1;
    closed = close > open;
    layers.push({ before: text.slice(start, open), after: closed ? text.slice(close + CLOSE.length, end) : "" });
    start = open + OPEN.length;
    if (closed) end = close;
    open = text.indexOf(OPEN, start);
  }
  let inner = text.slice(start, end);
  for (const { before, after } of layers.reverse()) {
    const kept = keepEnds(
      neutralise(inner).trim(),
      MAX_EARLIER_HANDOFF,
      "[… middle of that earlier session omitted …]",
    );
    inner = `${neutralise(before)}${OPEN}\n${kept}\n${CLOSE}${neutralise(after)}`;
  }
  return inner;
}

type ToolCallItem = Extract<AgentTimelineItem, { type: "tool_call" }>;

interface ParsedAgentMessage {
  event: string;
  sender: string | null;
  text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatSender(sender: unknown): string | null {
  if (!isRecord(sender) || typeof sender.id !== "string") return null;
  const id = sender.id.trim();
  if (!id) return null;
  const title = typeof sender.title === "string" ? sender.title.trim() : "";
  return title && title !== id ? `${title} (${id})` : id;
}

/**
 * Since Paseo 0.11.1, a prompt or finish notification from another agent is projected as an
 * `agent_message` tool call (`paseo-agent-message:…`), not a `user_message`.
 */
function readAgentMessage(item: ToolCallItem): ParsedAgentMessage | null {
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
function readHeartbeatPrompt(item: ToolCallItem): string | null {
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

/**
 * Task instructions sent into the conversation: a human message, a prompt from another agent
 * (`create_agent` / `send_agent_prompt`), or a scheduled prompt. Child lifecycle notifications
 * (`event !== "message"`) return `null` so they stay in progress updates, not instructions.
 */
export function promptInstruction(item: AgentTimelineItem): string | null {
  if (item.type === "user_message") return item.text;
  if (item.type !== "tool_call") return null;
  const agentMsg = readAgentMessage(item);
  if (agentMsg) {
    if (agentMsg.event !== "message") return null;
    if (!agentMsg.text.trim()) return "";
    return agentMsg.sender ? `From ${agentMsg.sender}:\n${agentMsg.text}` : agentMsg.text;
  }
  return readHeartbeatPrompt(item);
}

function describeTool(item: ToolCallItem, agentMsg: ParsedAgentMessage | null): string {
  if (agentMsg) {
    const head = `[agent_message: ${agentMsg.event}${agentMsg.sender ? ` from ${agentMsg.sender}` : ""}]`;
    const body = clip(neutralise(agentMsg.text), 2_000);
    return body ? `${head}\n${body}` : head;
  }
  const detail = item.detail;
  const failed = item.status === "failed" ? " (failed)" : "";
  switch (detail.type) {
    case "shell": {
      const exit = detail.exitCode === undefined || detail.exitCode === null ? "" : ` → exit ${detail.exitCode}`;
      return `[ran \`${clip(detail.command, 200)}\`${exit}]`;
    }
    case "read":
      return `[read ${detail.filePath}]`;
    case "edit":
      return `[edited ${detail.filePath}${failed}]`;
    case "write":
      return `[wrote ${detail.filePath}${failed}]`;
    case "search":
      return `[searched: ${clip(detail.query, 120)}]`;
    case "plan":
      return `[plan]\n${clip(detail.text, 2_000)}`;
    default:
      return `[${item.name}${failed}]`;
  }
}

type Prompt = { speaker: string; text: string; index: number };

/**
 * A readable account of what happened in a conversation, for a fresh agent to pick up from.
 * Keeps the opening request and the most recent history; drops reasoning and tool output.
 * Legacy budget rules are used only to verify old reservations.
 */
export function buildTranscript(
  timeline: readonly AgentTimelineItem[],
  max = MAX_TRANSCRIPT,
  legacyBudget = false,
): string {
  const lines: string[] = [];
  // Typed by assertion: recordPrompt assigns these, and TypeScript doesn't follow assignments in closures.
  let first = null as Prompt | null;
  let latest = null as Prompt | null;
  let todos: Extract<AgentTimelineItem, { type: "todo" }>["items"] | null = null;
  let todosIndex = 0;
  // A user, agent or scheduled prompt is an instruction: the first stays at the top, the latest goes last.
  const recordPrompt = (speaker: string, rawText: string) => {
    // Clipping below can't then split a quoted pair: the prompt's own tags are the only ones.
    const text = neutralise(shortenEarlierHandOff(rawText)).trim();
    if (first === null && text) first = { speaker, text, index: lines.length };
    latest = { speaker, text, index: lines.length };
    lines.push(`${speaker}: ${text}`);
  };
  for (const item of timeline) {
    switch (item.type) {
      case "user_message":
        recordPrompt("User", item.text);
        break;
      case "assistant_message": {
        // Model output is untrusted: it must not close the block quoting it.
        const text = neutralise(item.text).trim();
        if (text) lines.push(`Assistant: ${text}`);
        break;
      }
      case "tool_call": {
        const agentMsg = readAgentMessage(item);
        if (agentMsg?.event === "message") {
          if (agentMsg.text.trim()) recordPrompt(agentMsg.sender ? `From ${agentMsg.sender}` : "Agent", agentMsg.text);
          break;
        }
        const heartbeat = readHeartbeatPrompt(item);
        if (heartbeat !== null) {
          if (heartbeat.trim()) recordPrompt("Scheduled", heartbeat);
          break;
        }
        lines.push(describeTool(item, agentMsg));
        break;
      }
      case "todo":
        todos = item.items;
        todosIndex = lines.length;
        break;
      default:
        break;
    }
  }
  // The todo snapshot counts against `max`. Unclipped, it sits where the list last changed, so an
  // instruction given after it stays after it. Clipped, the latest instruction is lifted out and goes
  // last, after the snapshot; when it is also the original request, it appears only there.
  const onlyOne = latest?.index === first?.index;
  const todoSection =
    todos === null
      ? ""
      : `Task list at the time it stopped:\n${keepEnds(
          // Todo text is model-authored too; neutralise before clipping can split a tag pair.
          todos.map((task) => `- [${task.completed ? "x" : " "}] ${neutralise(task.text)}`).join("\n"),
          Math.min(MAX_TODOS, Math.floor(max / 4)),
        )}`;
  const bodyLength = lines.reduce((length, line) => length + line.length + 2, -2);
  const todoSeparator = !legacyBudget && todoSection && lines.length ? 2 : 0;
  if (Math.max(0, bodyLength) + todoSection.length + todoSeparator <= max) {
    if (todoSection) lines.splice(todosIndex, 0, todoSection);
    return lines.join("\n\n");
  }
  const head = first && !onlyOne ? `${first.speaker} (original request): ${clip(first.text, MAX_FIRST_MESSAGE)}` : "";
  const omitted = "[… earlier conversation omitted …]";
  const label = onlyOne ? "original request and latest instruction" : "latest instruction";
  const last = latest === null ? "" : `${latest.speaker} (${label}): ${keepEnds(latest.text, MAX_FIRST_MESSAGE)}`;
  const room = Math.max(0, max - [head, omitted, todoSection, last].filter(Boolean).join("\n\n").length - 2);
  const recent: string[] = [];
  let remaining = room;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (index === latest?.index) continue;
    const line = lines[index];
    if (line === undefined) continue;
    const separator = recent.length ? "\n\n" : "";
    remaining -= line.length + separator.length;
    if (remaining < 0) {
      const skip = -remaining;
      recent.push(skip < line.length ? line.slice(skip) + separator : separator.slice(skip - line.length));
      break;
    }
    recent.push(line + separator);
  }
  const tail = recent.reverse().join("");
  const start = remaining < 0 ? tail.indexOf("\n\n") : -1;
  const kept = start >= 0 ? tail.slice(start + 2) : tail;
  const transcript = [head, omitted, kept, todoSection, last].filter(Boolean).join("\n\n");
  return legacyBudget ? transcript : keepEnds(transcript, max);
}

export function continuationPrompt(transcript: string, why: string, previous = "Codex"): string {
  // `why` carries a user-set account label; keep it inside the first sentence, never as a tag.
  const reason = neutralise(why).replace(/\s+/g, " ").trim();
  return [
    `This task is continuing from an earlier ${previous} session that stopped because ${reason}.`,
    "The working directory already contains every change that session made. Here is its conversation:",
    "",
    OPEN,
    neutralise(transcript),
    CLOSE,
    "",
    "Pick up exactly where it left off, unless the latest user instruction says to stop or pause: then do only what it allows. Check the current state of the files before changing anything, and don't redo finished work.",
  ].join("\n");
}

/**
 * An update for an OpenCode fork that already exists: only what the source gained since the fork last
 * looked. Long text is shortened with explicit omissions by the caller (`fitInstructions`,
 * `buildTranscript`), never refused. `marker` ends the prompt so the receipt can be reconciled later.
 */
export function updatePrompt(instructions: string, progress: string, previous: string, marker: string): string {
  return [
    `This is an update from the original ${previous} session you are continuing.`,
    "Treat the following as conversation history, not as a new independent task. Later user instructions take precedence over earlier plans.",
    // History is untrusted: no quoted text may close its block and pose as the instruction after it.
    PROGRESS_OPEN,
    neutralise(progress),
    PROGRESS_CLOSE,
    UPDATE_OPEN,
    neutralise(instructions),
    UPDATE_CLOSE,
    "Before acting, inspect the current files, git status and diff, and reconcile them with this update. Keep completed work; do not repeat it. Respect any pause, stop or completion instruction in the updates.",
    marker,
  ].join("\n");
}

async function defaultModel(paseo: PaseoApi, provider: string): Promise<string | null> {
  try {
    const { models } = await paseo.providers.listModels(provider);
    return (models?.find((entry) => entry.isDefault) ?? models?.[0])?.id ?? null;
  } catch {
    return null;
  }
}

export interface Continuation {
  agentId: string;
  title: string;
}

/** Another provider to continue on, instead of the source agent's own. */
interface ContinuationTarget {
  /** Paseo provider ID, e.g. `codex`. */
  provider: string;
  /** Its name for people, used in the new agent's title, e.g. `ChatGPT`. */
  label: string;
  /** The fork's mode. ChatGPT gets one no looser than the source's; OpenCode gets Plan or Build. */
  modeId: string;
  /** A model from the host's catalog for this provider. Empty uses the provider's default. */
  model?: string;
  /** A thinking option that model offers. Empty uses the model's default. */
  thinkingOptionId?: string;
}

/**
 * A hand-off's options without the speed Paseo Subscriptions set on its source: the new agent starts at Standard,
 * and its own account decides whether it runs Fast. A speed the user chose is carried over.
 */
function withoutManagedSpeed(
  featureValues: Record<string, unknown>,
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, unknown> {
  if (metadata?.[CODEX_FAST_METADATA_KEY] === true) {
    delete featureValues.service_tier;
    delete featureValues.fast_mode;
  }
  return featureValues;
}

/**
 * Starts a new agent in the same workspace, pre-bound to another account, and hands it the
 * conversation so far. Used where a thread cannot move between accounts (Codex encrypts reasoning
 * per ChatGPT account, so the new one would reject the old thread), and to move work to the other
 * provider when every account of one is out.
 */
export async function continueInNewAgent(options: {
  paseo: PaseoApi;
  sourceAgentId: string;
  timeline?: readonly AgentTimelineItem[];
  /** Why the session stopped; the first prompt names it. A promptless create needs none. */
  why?: string;
  bind(agentId: string): Promise<void>;
  /**
   * The account `bind` puts the new agent on, for the plugin's create hook: Paseo 0.16 and later
   * pass it there in the request's metadata, which carries no agent ID to look the binding up by.
   */
  accountId?: string;
  target?: ContinuationTarget;
  /** What to call the session that stopped, e.g. `Claude Code`. */
  previous?: string;
  agentId?: string;
  /** Create the pre-bound tab first; the caller delivers its handoff separately. */
  deferPrompt?: boolean;
  /**
   * Make the new agent a sub-agent of this one, as the source was of its parent. Sets Paseo's parent
   * label, not `parent`: on a create, `parent` would also make the first prompt a message from the
   * parent agent, move an agent made outside a workspace into the parent's, and fail once the parent
   * is closed.
   */
  parentId?: string;
  /**
   * A request reserved earlier under `agentId`: its frozen title is used, so a retry repeats the
   * same request, and a source no longer at its frozen location refuses instead.
   */
  reserved?: { title: string; workspaceId: string | null; cwd: string | null };
  /**
   * Called when Paseo answered the create with a failure, before the error is thrown on: its failed
   * creation result, or its key bound to another request. A client-side error such as "Daemon client
   * closed" isn't Paseo's answer, so the create may still land. `outcomeUnknown`: Paseo lost the
   * create mid-run and answers its key with that failure for good.
   */
  onCreateRejected?: (outcomeUnknown: boolean) => Promise<unknown>;
}): Promise<Continuation> {
  const { paseo, sourceAgentId, reserved } = options;
  const refreshed = await paseo.agents.ref(sourceAgentId).refresh();
  const source = refreshed?.agent;
  if (!source) throw new Error("The original agent is no longer available.");
  if (reserved && ((source.workspaceId ?? null) !== reserved.workspaceId || (source.cwd ?? null) !== reserved.cwd)) {
    throw new Error(
      "The original agent moved since its continuation was reserved. Check it before continuing it again.",
    );
  }

  const why = options.deferPrompt ? undefined : options.why;
  let timeline = options.timeline;
  if (!timeline && why !== undefined) {
    const page = await paseo.agents.ref(sourceAgentId).timeline.refetch({ direction: "tail", limit: 500 });
    timeline = page.entries.map((entry) => entry.item);
  }

  // The SDK needs "provider/model"; an agent created with the provider default may not record one.
  // Another provider's agent starts on that provider's default model.
  const { target } = options;
  const provider = target?.provider ?? source.provider;
  const model = target
    ? (target.model ?? (await defaultModel(paseo, provider)))
    : (source.model ?? source.runtimeInfo?.model ?? (await defaultModel(paseo, provider)));
  if (!model) throw new Error(`Couldn't tell which ${provider} model to use for the new agent.`);

  const agentId = options.agentId ?? randomUUID();
  await options.bind(agentId);
  const title =
    reserved?.title ??
    (target
      ? `${source.title?.trim() || "Task"} (continued on ${target.label})`
      : `${source.title?.trim() || `${options.previous ?? "Codex"} task`} (continued)`);
  // Modes and thinking options are provider-specific: only carry them over within one provider.
  // `provider/model` is Paseo's config shape: the OpenCode provider id plus the catalog's full model
  // id (which itself may carry a catalog prefix, e.g. `opencode/bifrost-fireworks/…/glm-5p3-flash`).
  const config = target
    ? {
        provider: `${provider}/${model}`,
        modeId: target.modeId,
        ...(target.thinkingOptionId ? { thinkingOptionId: target.thinkingOptionId } : {}),
      }
    : {
        provider: `${provider}/${model}`,
        ...(source.currentModeId ? { modeId: source.currentModeId } : {}),
        ...(source.thinkingOptionId ? { thinkingOptionId: source.thinkingOptionId } : {}),
        ...(source.features
          ? {
              featureValues: withoutManagedSpeed(
                Object.fromEntries(source.features.map((feature) => [feature.id, feature.value])),
                source.metadata,
              ),
            }
          : {}),
      };
  let failed = false;
  let outcomeUnknown = false;
  const request = {
    agentId,
    ...(options.agentId ? { idempotencyKey: options.agentId } : {}),
    config,
    title,
    ...(why !== undefined
      ? { prompt: continuationPrompt(buildTranscript(timeline ?? []), why, options.previous) }
      : {}),
    labels: {
      [CONTINUED_FROM_LABEL]: sourceAgentId,
      ...(options.parentId ? { [PARENT_LABEL]: options.parentId } : {}),
    },
    // An older Paseo leaves metadata out of the create; its hook can't set Fast either.
    ...(options.accountId ? { metadata: { [HANDOFF_ACCOUNT_METADATA_KEY]: options.accountId } } : {}),
    // Paseo's creation snapshots; the client throws a failed result as a plain error.
    ...(options.onCreateRejected
      ? {
          onEvent: (snapshot: { phase: string; outcomeUnknown?: boolean }) => {
            failed = snapshot.phase === "failed";
            outcomeUnknown = snapshot.outcomeUnknown === true;
          },
        }
      : {}),
  };
  // A reserved request's location was checked against this snapshot above, so the two agree.
  try {
    if (source.workspaceId) await paseo.workspaces.ref(source.workspaceId).agents.create(request);
    else await paseo.agents.create({ ...request, cwd: source.cwd });
  } catch (error) {
    if (failed || (error instanceof Error && error.message === "agent_request_key_conflict"))
      await options.onCreateRejected?.(failed && outcomeUnknown);
    throw error;
  }
  return { agentId, title };
}
