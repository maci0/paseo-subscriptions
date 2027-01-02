import type { PluginHookContext } from "@getpaseo/plugin/server";
import { AGENT_METADATA_KEY, CODEX_FAST_METADATA_KEY, FAMILY_LABEL, type Family, HAND_OFF } from "../../shared/model";
import type { BackgroundJob } from "../rpc-move";
import { log } from "../runtime/service-log";
import type { StoredAccount } from "../storage/state";
import { continuedFrom, PARENT_LABEL } from "./handoff";

export type PaseoApi = PluginHookContext["paseo"];

export const PROVIDER_NAME: Record<Family, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  grok: "Grok Build",
  antigravity: "Antigravity",
  muse: "Muse Code",
};
/** Turn-end timeout for Paseo timeline paging. The SDK waits 60 s. */
export const TURN_READ_MS = 10_000;

export interface AgentInfo {
  id: string;
  provider: string;
  workspaceId: string | null;
  status: string;
  /** A turn is running now. Unlike `hasPendingTurn`, not one still queued. */
  inTurn: boolean;
  hasPendingTurn: boolean;
  archived: boolean;
  /** Conversation started, so Codex reasoning is already account-bound. */
  hasHistory: boolean;
  title: string | null;
  parentId: string | null;
  asking: boolean;
  /** When the user last sent it a message (ms), or 0. */
  lastMessageAt: number;
  /** When Paseo last changed the agent (ms), or 0. */
  updatedAt: number;
  /** Shells and monitors left running after the turn. Reload cancels them. */
  backgroundWork: number;
  waitingOn: number;
  /** Metadata includes the agent's ID (see `AGENT_METADATA_KEY`). */
  named: boolean;
  /** Model reported by Paseo, if available, for model-specific window limits. */
  model: string | null;
  managedFast: boolean;
}

/** Background-work count off a Paseo snapshot: finite and floored, else 0. Feeds the placeholder fill in `describeWork`. */
function backgroundWorkCount(agent: unknown): number {
  const count = (agent as { backgroundWork?: { count?: unknown } } | null)?.backgroundWork?.count;
  return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

/** Most unnamed placeholders `describeWork` fills in for a host reporting an implausible count. */
const MAX_BACKGROUND_WORK_PLACEHOLDERS = 100;
/** Longest title, and most agents, a removal refusal names. */
const AGENT_TITLE_MAX = 80;
const AGENT_LINES_MAX = 10;
/** An agent on a line of its own: its title on one line, bounded (or as untitled), and its full ID. */
const agentLine = (agent: Pick<AgentInfo, "id" | "title">): string => {
  const title = agent.title?.replace(/\s+/g, " ").trim() ?? "";
  const shown = title.length > AGENT_TITLE_MAX ? `${title.slice(0, AGENT_TITLE_MAX - 1).trimEnd()}…` : title;
  return `• ${shown ? `“${shown}”` : "Untitled agent"} (${agent.id})`;
};
export const agentLines = (agents: readonly Pick<AgentInfo, "id" | "title">[]): string => {
  const lines = agents.slice(0, AGENT_LINES_MAX).map(agentLine);
  if (agents.length > AGENT_LINES_MAX) lines.push(`• and ${agents.length - AGENT_LINES_MAX} more`);
  return lines.join("\n");
};

export function atWork(agent: AgentInfo): string | null {
  if (busy(agent)) return "it's working right now";
  if (agent.asking) return "it's waiting for your permission";
  if (hasBackgroundWork(agent)) return "it has background work still running";
  if (agent.waitingOn > 0) return "it's waiting on agents it started or follows";
  return null;
}
export const SUBAGENTS_OPEN = "its sub-agents are still open, and Paseo would archive them with it";

export function heldRefusal(
  account: StoredAccount,
  held: readonly AgentInfo[],
  archived = 0,
  leftAlone: ReadonlyMap<string, string> = new Map(),
): string {
  const one = held.length === 1;
  const done = archived > 0 ? `Archived ${archived} conversation${archived === 1 ? "" : "s"}. ` : "";
  const shown = held
    .slice(0, AGENT_LINES_MAX)
    .map((agent) => `${agentLine(agent)}${leftAlone.has(agent.id) ? `: ${leftAlone.get(agent.id)}` : ""}`);
  if (held.length > AGENT_LINES_MAX) shown.push(`• and ${held.length - AGENT_LINES_MAX} more`);
  const elsewhere = HAND_OFF[account.family]
    ? ` To keep working on ${one ? "it" : "one"}, pick another account from its account button first: it carries on in a new tab there, and its old tab still needs archiving.`
    : "";
  return `${done}${held.length} ${FAMILY_LABEL[account.family]} conversation${one ? "" : "s"} still ${one ? "runs" : "run"} on ${account.label} and can't move to another account:\n${shown.join("\n")}\nArchive ${
    one ? "it" : "them"
  } (the work stays in your files), then remove ${account.label}.${elsewhere}`;
}

/**
 * Whether the agent has a session open. One whose last turn failed ("error": an API key out of
 * credit, say) still does, and its next message goes to that session as it is, so it's moved like an
 * idle one: by a reload.
 */
export function isLive(status: string): boolean {
  return status === "idle" || status === "error" || status === "running" || status === "initializing";
}

/** Open and between turns: idle, or stopped by a failed turn. */
export function settled(status: string): boolean {
  return status === "idle" || status === "error";
}

/** In a turn (or starting one), which a reload would cancel. Every move waits for it. */
export function busy(agent: AgentInfo): boolean {
  return agent.hasPendingTurn || agent.status === "running" || agent.status === "initializing";
}

/**
 * Between turns with background work still running (shells or monitors left after a turn), which a
 * reload would also cancel. Only moves nobody asked for wait for it: a dev server can run for hours,
 * so failover at a limit and switches the user makes go ahead.
 */
export function hasBackgroundWork(agent: AgentInfo): boolean {
  return agent.backgroundWork > 0;
}

type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
/** One item of Paseo's background-work list. */
export type ListedWork = Awaited<ReturnType<AgentHandle["backgroundWork"]["list"]>>[number];

/**
 * Work the daemon itself runs for an agent, by the id prefix Paseo gives it: its own jobs (`daemon:`)
 * and heartbeats (`heartbeat:`). It outlives a reopen.
 */
const DAEMON_WORK_PREFIXES = ["daemon:", "heartbeat:"];

function daemonOwned(item: ListedWork): boolean {
  return DAEMON_WORK_PREFIXES.some((prefix) => item.id.startsWith(prefix));
}

/** Background work lost on reopen, excluding daemon jobs. Null if Paseo cannot list it. */
export async function workAReopenEnds(paseo: PaseoApi, agentId: string): Promise<ListedWork[] | null> {
  try {
    const items = await paseo.agents.ref(agentId).backgroundWork.list({ timeout: 5_000 });
    return items.filter((item) => !daemonOwned(item));
  } catch (error) {
    // Null here means "couldn't tell", and the caller still warns about background work; log why
    // so the two are distinguishable in the daemon log.
    log(`could not list background work for ${agentId}`, error);
    return null;
  }
}

/** The jobs as the caller reads them; unnamed ones fill up to the count Paseo reported. */
export function describeWork(listed: ListedWork[] | null, count: number): BackgroundJob[] {
  const jobs: BackgroundJob[] = (listed ?? []).map(describeJob);
  // Bounded: `count` is sanitized at the snapshot boundary (`backgroundWorkCount`), and the cap
  // keeps a host that reports an implausible count from padding an unbounded placeholder list.
  const placeholders = Math.min(count, MAX_BACKGROUND_WORK_PLACEHOLDERS) - jobs.length;
  for (let index = 0; listed === null && index < placeholders; index += 1)
    jobs.push({ kind: "other", description: null, command: null });
  return jobs;
}

export function describeJob(item: ListedWork): BackgroundJob {
  return { kind: item.kind, description: item.description, command: item.command ?? null };
}

type AgentSnapshot = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

export function toAgentInfo(agent: AgentSnapshot): AgentInfo {
  const { metadata } = agent;
  return {
    id: agent.id,
    provider: agent.provider,
    workspaceId: agent.workspaceId ?? null,
    status: agent.status,
    inTurn: Boolean(agent.activeTurn),
    hasPendingTurn: Boolean(agent.activeTurn || agent.nextTurnPending || agent.pendingPermissions?.length),
    archived: Boolean(agent.archivedAt),
    hasHistory: Boolean(agent.lastUserMessageAt),
    title: agent.title ?? null,
    parentId: agent.labels?.[PARENT_LABEL]?.trim() || null,
    asking: (agent.pendingPermissions?.length ?? 0) > 0,
    lastMessageAt: Date.parse(agent.lastUserMessageAt ?? "") || 0,
    updatedAt: Date.parse(agent.updatedAt) || 0,
    backgroundWork: backgroundWorkCount(agent),
    waitingOn: (agent as { waitingOn?: number | null }).waitingOn ?? 0,
    named: metadata?.[AGENT_METADATA_KEY] === agent.id,
    model: agent.model ?? agent.runtimeInfo?.model ?? null,
    managedFast: metadata?.[CODEX_FAST_METADATA_KEY] === true,
  };
}

/** The agent, or null once Paseo says it doesn't know it. A lookup that fails throws. */
export async function lookUpAgent(paseo: PaseoApi, agentId: string): Promise<AgentInfo | null> {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  return agent ? toAgentInfo(agent) : null;
}

/** The agent, or null if it's gone or can't be looked up: for callers that then leave it alone. */
export async function agentInfo(paseo: PaseoApi, agentId: string): Promise<AgentInfo | null> {
  return lookUpAgent(paseo, agentId).catch(() => null);
}

/** The agent; null once Paseo says it has no such agent or it's a hidden helper; undefined while Paseo can't say. */
export async function findAgent(paseo: PaseoApi, agentId: string): Promise<AgentInfo | null | undefined> {
  const agent = await paseo.agents
    .ref(agentId)
    .refresh()
    .then(
      (result) => result?.agent ?? null,
      () => undefined,
    );
  if (agent === undefined) return undefined;
  return agent && !(agent as { internal?: boolean }).internal ? toAgentInfo(agent) : null;
}

const MAX_PAGES = 100;

export const INCOMPLETE_AGENTS = "Paseo returned an incomplete agent list. Check the host before retrying.";

/** Open tabs that carry on `source`'s work, itself or through another tab, archived or not. Last used first. */
export async function continuationTabs(paseo: PaseoApi, source: string): Promise<AgentInfo[]> {
  const tabs = new Map<string, { info: AgentInfo; from: string }>();
  const complete = await scanAgents(paseo, { includeArchived: true, includeBackground: true }, (agent) => {
    const from = continuedFrom(agent.labels);
    if (from) tabs.set(agent.id, { info: toAgentInfo(agent), from });
  });
  if (!complete) throw new Error(INCOMPLETE_AGENTS);
  // A Set visits what's added to it on the way.
  const work = new Set([source]);
  for (const id of work) for (const [tab, { from }] of tabs) if (from === id) work.add(tab);
  return [...tabs.values()]
    .flatMap(({ info }) => (info.id !== source && work.has(info.id) && !info.archived ? [info] : []))
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
}

export async function matchingAgents(
  paseo: PaseoApi,
  matches: (agent: AgentSnapshot) => boolean,
): Promise<AgentInfo[]> {
  const agents: AgentInfo[] = [];
  const complete = await scanAgents(paseo, { includeBackground: true }, (agent) => {
    if (matches(agent)) agents.push(toAgentInfo(agent));
  });
  if (!complete) throw new Error(INCOMPLETE_AGENTS);
  return agents;
}

export async function scanAgents(
  paseo: PaseoApi,
  filter: { includeArchived?: boolean; includeBackground?: boolean } | undefined,
  visit: (agent: AgentSnapshot) => void,
): Promise<boolean> {
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await paseo.agents.list({
      ...(filter ? { filter } : {}),
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent } of result.entries) visit(agent);
    if (!result.pageInfo.hasMore) return true;
    const next = result.pageInfo.nextCursor;
    if (!next || next === cursor) return false;
    cursor = next;
  }
  return false;
}
