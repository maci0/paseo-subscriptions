import type { PluginHookContext } from "@getpaseo/plugin/server";
import { CODEX_FAST_METADATA_KEY, HANDOFF_ACCOUNT_METADATA_KEY } from "../../shared/model";
import { truncate, truncateTail } from "../../shared/text";
import type { AgentTimelineItem } from "../providers/adapter";
import { agentSpeaker, readAgentMessage, readHeartbeatPrompt } from "../providers/turn-prompt";
import { deadline } from "../runtime/deadline";
import { describeError } from "../storage/redact";

type PaseoApi = PluginHookContext["paseo"];

/** One timeline page's wait: a hung refetch must not hold the handoff. */
export const TIMELINE_PAGE_MS = 10_000;

/** Label on a continuation agent naming the agent it continues from. */
export const CONTINUED_FROM_LABEL = "subscriptions.continued-from";

/** Existing continuation tabs retain their original parent label. */
export function continuedFrom(labels?: Readonly<Record<string, string>> | null) {
  return labels?.[CONTINUED_FROM_LABEL] ?? labels?.["zerosub.continued-from"];
}
/** Paseo's label naming the agent a sub-agent was created by (`PARENT_AGENT_ID_LABEL`). */
export const PARENT_LABEL = "paseo.parent-agent-id";

const MAX_TRANSCRIPT = 40_000;
/** The instructions block of an update prompt: the origin plus the latest instructions that fit. */
export const MAX_UPDATE_INSTRUCTIONS = 60_000;
const MAX_FIRST_MESSAGE = 6_000;
const MAX_TODOS = 6_000;
const MAX_EARLIER_HANDOFF = 6_000;

export const OPEN = "<previous-session>";
export const CLOSE = "</previous-session>";
export const UPDATE_OPEN = "<user-updates>";
export const UPDATE_CLOSE = "</user-updates>";
export const PROGRESS_OPEN = "<progress-updates>";
export const PROGRESS_CLOSE = "</progress-updates>";
/** Opening and closing lines of every prompt that sends updates to an existing conversation. */
export const HISTORY_NOTE =
  "Treat the following as conversation history, not as a new independent task. Later user instructions take precedence over earlier plans.";
export const RECONCILE_NOTE =
  "Before acting, inspect the current files, git status and diff, and reconcile them with this update. Keep completed work; do not repeat it. Respect any pause, stop or completion instruction in the updates.";
/** Every delimiter tag a handoff prompt uses, open or close, at any case or spacing. */
const DELIMITER_TAG = /<\s*(?:\/\s*)?(?:previous-session|user-updates|progress-updates)\s*>/gi;

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  // `truncate` keeps the cut on a grapheme boundary: emoji and combining marks never split.
  // The ellipsis spends one unit of `max`, so the text itself gets `max - 1`.
  return trimmed.length <= max ? trimmed : `${truncate(trimmed, max - 1)}…`;
}

/**
 * Fits a long text into `max` UTF-16 code units by keeping its start (where the request usually
 * is) and its end (the most recent context), with a marker where the middle was cut. The end
 * gets more room. Cuts stay on grapheme boundaries, so emoji and combining marks never split.
 */
export function keepEnds(text: string, max: number, marker = "[… omitted …]"): string {
  if (text.length <= max) return text;
  const room = max - marker.length - 4;
  if (room < 0) return truncateTail(text, Math.max(0, max));
  const head = Math.floor(room / 3);
  return `${truncate(text, head).trimEnd()}\n\n${marker}\n\n${truncateTail(text, room - head).trimStart()}`;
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
  // Collapse runs of nested opens and closes first: each would otherwise become a layer rebuilt
  // over the whole inner text below, so 50k wrappers cost quadratic time on untrusted transcripts.
  // A run carries no text between tags, so collapsing it changes nothing the layers would keep.
  text = text.replace(/(?:<previous-session>){2,}/g, OPEN).replace(/(?:<\/previous-session>){2,}/g, CLOSE);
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

type ParsedAgentMessage = NonNullable<ReturnType<typeof readAgentMessage>>;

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
    return agentMsg.sender ? `${agentSpeaker(agentMsg.sender)}:\n${agentMsg.text}` : agentMsg.text;
  }
  return readHeartbeatPrompt(item);
}

/**
 * A quoted tool field on one transcript line: tags neutralised and whitespace collapsed, so a
 * path, command or tool name (model-authored) can't close the quoted block or forge a speaker
 * line. `clip` after neutralising for command/query, which are already capped.
 */
function fieldLine(text: string, max: number): string {
  return clip(neutralise(text).replace(/\s+/g, " ").trim(), max);
}

function describeTool(item: ToolCallItem, agentMsg: ParsedAgentMessage | null): string {
  if (agentMsg) {
    // `event` is projection data like the sender: collapse and cap it so it can't carry its
    // own line (a forged speaker turn) or a delimiter tag into the head line.
    const head = `[agent_message: ${fieldLine(agentMsg.event, 120)}${agentMsg.sender ? ` from ${agentMsg.sender}` : ""}]`;
    const body = clip(neutralise(agentMsg.text), 2_000);
    return body ? `${head}\n${indentBody(body)}` : head;
  }
  const detail = item.detail;
  const failed = item.status === "failed" ? " (failed)" : "";
  switch (detail.type) {
    case "shell": {
      const exit = detail.exitCode === undefined || detail.exitCode === null ? "" : ` → exit ${detail.exitCode}`;
      return `[ran \`${fieldLine(detail.command, 200)}\`${exit}]`;
    }
    case "read":
      return `[read ${fieldLine(detail.filePath, 500)}]`;
    case "edit":
      return `[edited ${fieldLine(detail.filePath, 500)}${failed}]`;
    case "write":
      return `[wrote ${fieldLine(detail.filePath, 500)}${failed}]`;
    case "search":
      return `[searched: ${fieldLine(detail.query, 120)}]`;
    case "plan":
      return `[plan]\n${indentBody(neutralise(detail.text).trim())}`;
    default:
      return `[${fieldLine(item.name, 120)}${failed}]`;
  }
}

/**
 * Indents every line after the first of quoted body text, so a forged `User:`/`Assistant:` (or
 * any speaker) line inside model/authored content stays visibly part of that quote instead of
 * reading as a new transcript turn the continuation agent should obey.
 */
function indentQuoted(text: string): string {
  const newline = text.indexOf("\n");
  return newline < 0 ? text : `${text.slice(0, newline + 1)}  ${text.slice(newline + 1).replace(/\n/g, "\n  ")}`;
}

/**
 * A quoted body that follows its own head line and has no speaker prefix: every line, first
 * included, is indented. Finish-notification bodies and plan text are model-authored: nothing inside
 * them may read as a new speaker turn in the transcript around them.
 */
function indentBody(text: string): string {
  return text ? `  ${text.replace(/\n/g, "\n  ")}` : text;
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
    // Quoted bodies keep their newlines, but continuation lines are indented so a line inside
    // the quote can't read as a new `User:`/`Assistant:` turn (indirect prompt injection).
    const text = neutralise(shortenEarlierHandOff(rawText)).trim();
    if (first === null && text) first = { speaker, text, index: lines.length };
    latest = { speaker, text, index: lines.length };
    lines.push(`${speaker}: ${indentQuoted(text)}`);
  };
  for (const item of timeline) {
    switch (item.type) {
      case "user_message":
        recordPrompt("User", item.text);
        break;
      case "assistant_message": {
        // Model output is untrusted: it must not close the block quoting it or forge a turn.
        const text = neutralise(item.text).trim();
        if (text) lines.push(`Assistant: ${indentQuoted(text)}`);
        break;
      }
      case "tool_call": {
        const agentMsg = readAgentMessage(item);
        if (agentMsg?.event === "message") {
          if (agentMsg.text.trim()) recordPrompt(agentSpeaker(agentMsg.sender), agentMsg.text);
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
          // Todo text is model-authored too; neutralise before clipping can split a tag pair,
          // and indent continuation lines so a task can't forge a following speaker line.
          todos
            .map((task) => `- [${task.completed ? "x" : " "}] ${indentQuoted(neutralise(task.text).trim())}`)
            .join("\n"),
          Math.min(MAX_TODOS, Math.floor(max / 4)),
        )}`;
  const bodyLength = lines.reduce((length, line) => length + line.length + 2, -2);
  const todoSeparator = !legacyBudget && todoSection && lines.length ? 2 : 0;
  if (Math.max(0, bodyLength) + todoSection.length + todoSeparator <= max) {
    if (todoSection) lines.splice(todosIndex, 0, todoSection);
    return lines.join("\n\n");
  }
  const head =
    first && !onlyOne
      ? `${first.speaker} (original request): ${indentQuoted(clip(first.text, MAX_FIRST_MESSAGE))}`
      : "";
  const omitted = "[… earlier conversation omitted …]";
  const label = onlyOne ? "original request and latest instruction" : "latest instruction";
  const last =
    latest === null ? "" : `${latest.speaker} (${label}): ${indentQuoted(keepEnds(latest.text, MAX_FIRST_MESSAGE))}`;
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
      // A raw slice can split a surrogate pair or orphan a combining mark; the tail cut stays grapheme-safe.
      recent.push(
        skip < line.length ? truncateTail(line, line.length - skip) + separator : separator.slice(skip - line.length),
      );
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

const MAX_REASON = 500;
const MAX_PROVIDER_NAME = 40;

/**
 * A `why` reason names the first sentence of a handoff prompt but carries user-set account
 * labels, so neutralise its tags, collapse it to one line, and cap it: unbounded, it is both a
 * runaway-token sink and a place for quoted text to pose as the standing instruction after it.
 * Real reasons are short fixed templates with one label; the cap matches `continuePrompt`'s.
 */
export function boundedReason(why: string): string {
  return truncate(neutralise(why).replace(/\s+/g, " ").trim(), MAX_REASON);
}

/**
 * A provider name interpolates into the same first sentence. Production values are short
 * fixed labels, but bound any caller-supplied name the same way: one line, no delimiter
 * tags, at most a user label's length, with a fallback when nothing usable remains.
 */
function boundedName(name: string, fallback: string): string {
  const bounded = truncate(neutralise(name).replace(/\s+/g, " ").trim(), MAX_PROVIDER_NAME);
  return bounded || fallback;
}

export function continuationPrompt(transcript: string, why: string, previous = "Codex"): string {
  // `why` carries a user-set account label; keep it inside the first sentence, never as a tag.
  // The transcript is capped here too, not only by `buildTranscript`: this builder is the prompt
  // contract, so an unchanged transcript costs at most this much and no caller can reopen it.
  // `keepEnds` joins its kept ends with a marker, so a cut tag can't rejoin across the seam.
  const reason = boundedReason(why);
  return [
    `This task is continuing from an earlier ${boundedName(previous, "Codex")} session that stopped because ${reason}.`,
    "The working directory already contains every change that session made. Here is its conversation:",
    "",
    OPEN,
    neutralise(keepEnds(transcript, MAX_TRANSCRIPT)),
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
    `This is an update from the original ${boundedName(previous, "earlier")} session you are continuing.`,
    HISTORY_NOTE,
    // History is untrusted: no quoted text may close its block and pose as the instruction after it.
    // Callers already fit these (`buildTranscript`, `fitInstructions`); cap again here so this
    // builder's output stays bounded whoever calls it.
    PROGRESS_OPEN,
    neutralise(keepEnds(progress, MAX_TRANSCRIPT)),
    PROGRESS_CLOSE,
    UPDATE_OPEN,
    neutralise(keepEnds(instructions, MAX_UPDATE_INSTRUCTIONS)),
    UPDATE_CLOSE,
    RECONCILE_NOTE,
    // The marker is machine-generated today (`zerosub transfer <id>`), but bound it like the
    // other interpolated fields so a future caller can't smuggle a block close or a forged
    // instruction line in after the closing instruction.
    truncate(neutralise(marker).replace(/\s+/g, " ").trim(), 200),
  ].join("\n");
}

async function defaultModel(paseo: PaseoApi, provider: string): Promise<string | null> {
  try {
    const { models } = await paseo.providers.listModels(provider);
    return (models?.find((entry) => entry.isDefault) ?? models?.[0])?.id ?? null;
  } catch (error) {
    console.error(
      describeError(
        `[Paseo Subscriptions] could not list ${provider} models for a default model: ${describeError(error)}`,
      ),
    );
    return null;
  }
}

/** A continuation's title; suffixes of earlier hand-offs are replaced, not stacked. */
export function continuedTitle(title: string | null | undefined, fallback: string, on?: string): string {
  const task = title?.trim().replace(/(?: \(continued(?: on [^()]*)?\))+$/, "") || fallback;
  return `${task} (continued${on ? ` on ${on}` : ""})`;
}

export interface Continuation {
  agentId: string;
  title: string;
}

/** Another provider to continue on, instead of the source agent's own. */
interface ContinuationTarget {
  /** Paseo provider ID, for example `codex`. */
  provider: string;
  /** Its name for people, used in the new agent's title, for example `ChatGPT`. */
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
  /** Why the session stopped; the first prompt names it. A promptless create needs none. */
  why?: string;
  bind(agentId: string): Promise<void>;
  /**
   * The account `bind` puts the new agent on, for the plugin's create hook, which
   * reads it from the request's metadata: the request carries no agent ID to look the binding up by.
   */
  accountId?: string;
  target?: ContinuationTarget;
  /** What to call the session that stopped, for example `Claude Code`. */
  previous?: string;
  agentId?: string;
  /** Id for a new agent when `agentId` is not reserved: the run's single seeded generator, so a replay is byte-for-byte. */
  nextId: () => string;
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
   * closed" isn't Paseo's answer, so the create may still land. `keyLost`: this key can never create
   * the agent, as Paseo holds another request under it or lost the create mid-run.
   */
  onCreateRejected?: (keyLost: boolean) => Promise<unknown>;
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
  let prompt: string | undefined;
  if (why !== undefined) {
    const page = await deadline(
      paseo.agents.ref(sourceAgentId).timeline.refetch({ direction: "tail", limit: 500 }),
      TIMELINE_PAGE_MS,
      "Paseo didn't send the task's timeline in time",
    );
    prompt = continuationPrompt(buildTranscript(page.entries.map((entry) => entry.item)), why, options.previous);
  }

  // The SDK needs "provider/model"; an agent created with the provider default may not record one.
  // Another provider's agent starts on that provider's default model.
  const { target } = options;
  const provider = target?.provider ?? source.provider;
  const model = target
    ? (target.model ?? (await defaultModel(paseo, provider)))
    : (source.model ?? source.runtimeInfo?.model ?? (await defaultModel(paseo, provider)));
  if (!model) throw new Error(`Couldn't tell which ${provider} model to use for the new agent.`);

  const agentId = options.agentId ?? options.nextId();
  await options.bind(agentId);
  const title =
    reserved?.title ??
    (target
      ? continuedTitle(source.title, "Task", target.label)
      : continuedTitle(source.title, `${options.previous ?? "Codex"} task`));
  // Modes and thinking options are provider-specific: only carry them over within one provider.
  // `provider/model` is Paseo's config shape: the OpenCode provider id plus the catalog's full model
  // id (which itself may carry a catalog prefix, for example `opencode/bifrost-fireworks/…/glm-5p3-flash`).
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
    // The minted id is this logical create's dedup token: a retry of the same handoff (a lost
    // reply, a crash before the binding settles) reuses it, so the host replays the first
    // creation instead of starting a second agent. Reserved calls already pass their frozen
    // target as both ids, so this is the same key they carry today.
    idempotencyKey: agentId,
    config,
    title,
    ...(prompt !== undefined ? { prompt } : {}),
    labels: {
      [CONTINUED_FROM_LABEL]: sourceAgentId,
      ...(options.parentId ? { [PARENT_LABEL]: options.parentId } : {}),
    },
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
    const conflict = error instanceof Error && error.message === "agent_request_key_conflict";
    if (failed || conflict) await options.onCreateRejected?.(conflict || outcomeUnknown);
    if (!conflict) throw error;
    throw new Error(
      "The task changed since this hand-off was first tried, so Paseo refused it (agent_request_key_conflict). Try again.",
      { cause: error },
    );
  }
  return { agentId, title };
}
