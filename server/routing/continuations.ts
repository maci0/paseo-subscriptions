import { createHash } from "node:crypto";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { sameAccountIdentity, sameEmail } from "./account-identity";
import type { AgentTimelineItem } from "../providers/adapter";
import {
  boundedReason,
  buildTranscript,
  continuedFrom,
  CONTINUED_FROM_LABEL,
  continueInNewAgent,
  keepEnds,
  MAX_UPDATE_INSTRUCTIONS,
  neutralise,
  PARENT_LABEL,
  promptInstruction,
  type Continuation,
} from "./handoff";
import { KeyedMutex } from "../storage/json-file";
import { describeError, logLineText } from "../storage/redact";
import { isUsable } from "../storage/eligibility";
import {
  findAccount,
  MAIN_ACCOUNT_ID,
  type StateStore,
  type ContinuationChain,
  type StoredAccount,
  type StoredState,
} from "../storage/state";

type PaseoApi = PluginHookContext["paseo"];
export type Agent = NonNullable<Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>>["agent"];
type Member = ContinuationChain["members"][string];
type Pending = NonNullable<ContinuationChain["pending"]>;
type Mark = Member["seen"][string];
type Source = "auto" | "user";
type Update = { item: AgentTimelineItem; timestamp: string; agentId: string; seq: number };
/** Every handoff prompt of ours carries a caller message ID with this prefix. */
export const MESSAGE_PREFIX = "zerosub-handoff-";
const MAX_PAGES = 100;
/** One timeline page's wait, as in service.ts's turn reads: a hung refetch must not hold the handoff. */
const TIMELINE_PAGE_MS = 10_000;
const MAX_ORIGIN = 6_000;

/** `task`, or a rejection with `message` once `ms` pass without it settling. */
function deadline<T>(task: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([task, expired]).finally(() => clearTimeout(timer));
}
const OMITTED = "[… part of this message omitted to fit this update …]";

/** Paseo starts a workspace's new agents in its directory, not the source's subfolder. */
function sameLocation(left: Agent, right: Agent): boolean {
  return left.workspaceId === right.workspaceId && (Boolean(left.workspaceId) || left.cwd === right.cwd);
}

function samePlace(left: Agent, right: Agent): boolean {
  return left.provider === right.provider && sameLocation(left, right);
}

export function ready(agent: Agent): boolean {
  return (
    !agent.archivedAt &&
    !agent.providerUnavailable &&
    !busy(agent) &&
    !agent.pendingPermissions?.length &&
    (agent.status === "idle" || agent.status === "closed" || agent.status === "error")
  );
}

function busy(agent: Agent): boolean {
  return (
    agent.status === "running" || agent.status === "initializing" || Boolean(agent.activeTurn || agent.nextTurnPending)
  );
}

/** Still ready, in the same place and mode, and nobody has sent it another message. */
function untouched(before: Agent, now: Agent | undefined): boolean {
  return (
    now !== undefined &&
    ready(now) &&
    samePlace(before, now) &&
    now.currentModeId === before.currentModeId &&
    now.lastUserMessageAt === before.lastUserMessageAt
  );
}

/** Pinned to the account, and not already running on another one. */
function boundTo(state: StoredState, agentId: string, accountId: string): boolean {
  const session = state.sessions[agentId];
  return state.bindings[agentId]?.accountId === accountId && (!session || session.accountId === accountId);
}

/** The account still exists, can take work at `now` and is still signed in as the same person. */
function stillUsable(state: StoredState, account: StoredAccount, now: number): boolean {
  const current = findAccount(state, account.id);
  // Upkeep may add the member's email to an old workspace-only Codex key during the handoff; that's the same person.
  return (
    current !== undefined &&
    isUsable(current, now) &&
    (current.identity === account.identity || sameAccountIdentity(account.family, current, account)) &&
    (current.email === account.email || sameEmail(current.email, account.email))
  );
}

function member(account: StoredAccount): Member {
  return { accountId: account.id, identity: account.identity, email: account.email, seen: {} };
}

function chainOf(state: StoredState, agentId: string): string | undefined {
  return Object.keys(state.continuations).find((id) => state.continuations[id]?.members[agentId]);
}

/**
 * The agent, or undefined when Paseo doesn't know it. Paseo 0.9.1 to 0.10.3 throw "Agent not found"
 * for an unknown ID where later versions answer null; any other error still throws.
 */
export async function snapshot(paseo: PaseoApi, agentId: string): Promise<Agent | undefined> {
  try {
    return (await paseo.agents.ref(agentId).refresh())?.agent ?? undefined;
  } catch (error) {
    if (error instanceof Error && /Agent not found/.test(error.message)) return undefined;
    throw error;
  }
}

/** Commit exactly the reserved context, whether the acknowledgement arrived normally or on retry. */
function completeHandoff(chain: ContinuationChain | undefined): void {
  const pending = chain?.pending;
  if (!chain || !pending) throw new Error("The handoff reservation is missing.");
  const destination = chain.members[pending.agentId];
  if (!destination) throw new Error("The handoff destination is missing.");
  destination.seen = pending.seen;
  delete destination.unstarted;
  chain.activeAgentId = pending.agentId;
  if (pending.replaceHistory) {
    chain.baselineMessageId = pending.messageId;
    for (const id of pending.replaceHistory) delete chain.members[id];
    for (const entry of Object.values(chain.members)) {
      for (const id of pending.replaceHistory) delete entry.seen[id];
    }
  }
  delete chain.pending;
}

/** Where the handoff goes: an existing tab for the account, or a new (possibly reserved) one. */
interface Destination {
  targetId: string;
  /** The existing tab, if present. */
  agent?: Agent;
  entry?: Member;
  /** A new tab's parent agent, if it's created as a sub-agent. */
  parent?: string;
}

/** What the destination hasn't seen yet, and the timeline marks to record once it has. */
interface Gathered {
  updates: Update[];
  seen: Record<string, Mark>;
  /** An earlier tab is gone or moved, so the source's own history stands in for the task's. */
  fallback: boolean;
  /** Members whose history the fallback replaces. */
  obsolete: string[];
}

/** Codex keeps one account-bound thread per task/account. All dispatches share the chain lock. */
export class CodexContinuations {
  private readonly locks = new KeyedMutex();
  private readonly inFlight = new Map<string, Promise<Continuation>>();

  /**
   * `nextId` mints the ids a handoff persists (its reserved tab and message): the run's single
   * generator (the service's, `randomUUID` in production), so one seed governs a whole run.
   */
  constructor(
    private readonly store: StateStore,
    private readonly nextId: () => string,
  ) {}

  /**
   * Automatic follow-ups (including banked resets) must not wake a parked task tab. Returns the tab
   * the task continues in when that isn't this one, else null.
   */
  async continuesElsewhere(paseo: PaseoApi, agentId: string): Promise<Continuation | null> {
    const chain = Object.values((await this.store.read()).continuations).find((entry) => entry.members[agentId]);
    if (!chain) return null;
    const { pending } = chain;
    if (pending?.stage === "sending") {
      // Only a hand-off whose prompt may have reached a live tab holds the task. A failed creation
      // sent nothing, and an archived or deleted destination has been given up.
      const target = await snapshot(paseo, pending.agentId);
      if (target && !target.archivedAt)
        return pending.agentId === agentId ? null : { agentId: pending.agentId, title: target.title ?? "Codex task" };
    }
    const current = await currentTab(paseo, chain, agentId);
    return current.id === agentId ? null : { agentId: current.id, title: current.agent?.title ?? "Codex task" };
  }

  /**
   * The agent to create a continuation of `agentId` under, so a sub-agent's continuation stays a
   * sub-agent of its starter: that parent, or where the parent's task continues if Paseo
   * Subscriptions continued it too (another ChatGPT tab, or the other provider). None without a
   * parent, when it's archived or gone, or when the lookup fails: the hand-off then goes ahead
   * without a parent rather than not at all.
   */
  async parentFor(paseo: PaseoApi, agentId: string): Promise<string | undefined> {
    try {
      let parentId = (await snapshot(paseo, agentId))?.labels?.[PARENT_LABEL]?.trim();
      // A continuation on the other provider has only its label to go by, as when an earlier fork is reused.
      const forkOf = async (id: string) => {
        const agent = await snapshot(paseo, id);
        return agent && crossProviderFork(paseo, agent);
      };
      // Each step goes to where that agent's task went next. A loop in the records ends the walk.
      const seen = new Set([agentId]);
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        const next = (await this.continuesElsewhere(paseo, parentId))?.agentId ?? (await forkOf(parentId));
        if (!next) break;
        parentId = next;
      }
      const parent = parentId && parentId !== agentId ? await snapshot(paseo, parentId) : undefined;
      return parent && !parent.archivedAt ? parent.id : undefined;
    } catch (error) {
      console.error(
        logLineText(`[Paseo Subscriptions] couldn't look up the parent of ${agentId}; continuing it without one`),
        describeError(error),
      );
      return undefined;
    }
  }

  continue(
    paseo: PaseoApi,
    sourceAgentId: string,
    target: StoredAccount,
    why: string,
    source: Source,
    tryReload?: () => Promise<boolean>,
    now?: number,
  ): Promise<Continuation> {
    const key = `${sourceAgentId}:${target.id}`;
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const task = this.dispatch(paseo, sourceAgentId, target, why, source, tryReload, now).finally(() =>
      this.inFlight.delete(key),
    );
    this.inFlight.set(key, task);
    return task;
  }

  private async dispatch(
    paseo: PaseoApi,
    sourceAgentId: string,
    target: StoredAccount,
    why: string,
    source: Source,
    tryReload?: () => Promise<boolean>,
    now?: number,
  ): Promise<Continuation> {
    const original = await snapshot(paseo, sourceAgentId);
    if (!original || original.archivedAt) throw new Error("The original agent is no longer available.");
    const { root, ancestors } = await findTask(paseo, await this.store.read(), original);
    return this.locks.run(root, async () => {
      const chain = await this.openChain(root, ancestors, sourceAgentId, now);
      if (!chain.members[sourceAgentId])
        throw new Error("This older continuation isn't part of the active task. Switch from the task's current tab.");
      const settled = await this.settlePending(paseo, root, chain, target);
      if ("done" in settled) return settled.done;
      const { reserved } = settled;
      if (source === "auto") await checkCurrent(paseo, chain, sourceAgentId);
      const sourceAgent = await waitForSource(paseo, original, source);
      const state = await this.store.read();
      const account = findAccount(state, target.id);
      // One instant for every usability check in this handoff, so a limit resetting mid-handoff
      // cannot flip the answer between checks; callers may pin it (tests, simulated clocks).
      const at = now ?? Date.now();
      if (account?.family !== "codex" || !isUsable(account, at)) {
        throw new Error(
          "That ChatGPT account is no longer available. Enable it, sign in or wait for its limit to reset.",
        );
      }
      const snapshots = await memberSnapshots(paseo, chain, sourceAgent);
      if (
        tryReload &&
        !reserved &&
        (await currentTab(paseo, chain, sourceAgentId)).id === sourceAgentId &&
        stillUsable(state, target, at) &&
        (await tryReload())
      ) {
        return { agentId: sourceAgentId, title: sourceAgent.title ?? "Codex task" };
      }
      const destination = pickDestination(state, chain, snapshots, sourceAgent, account, reserved, this.nextId);
      const gathered = await gatherUpdates(paseo, state, chain, snapshots, sourceAgent, destination);
      const prompt = composePrompt(chain, destination, gathered, why, Boolean(reserved));
      const messageId = reserved?.messageId ?? `${MESSAGE_PREFIX}${this.nextId()}`;
      // A retried creation has to repeat its first request exactly, parent included.
      if (!destination.agent)
        destination.parent = reserved ? reserved.parent : await this.parentFor(paseo, sourceAgent.id);
      await this.confirmUnchanged(paseo, sourceAgent, destination, account, at);
      await this.reserve(root, destination, gathered, account, messageId, source, at);
      return this.deliver(paseo, root, sourceAgent, destination, account, prompt, messageId, at);
    });
  }

  /** The task's record, created from the discovered tabs on the first switch. */
  private async openChain(
    root: string,
    ancestors: Agent[],
    sourceAgentId: string,
    // The caller's pinned instant, so replaying a handoff stamps bindings identically.
    now?: number,
  ): Promise<ContinuationChain> {
    const existing = (await this.store.read()).continuations[root];
    if (existing) return existing;
    const next = await this.store.update((draft) => {
      const members: ContinuationChain["members"] = {};
      for (const agent of [...ancestors].reverse()) {
        // A tab with no recorded session runs on the CLI login; pin it there so reuse stays exact.
        const account = findAccount(
          draft,
          draft.sessions[agent.id]?.accountId ?? draft.bindings[agent.id]?.accountId ?? MAIN_ACCOUNT_ID.codex,
        );
        if (account?.family === "codex") {
          members[agent.id] = member(account);
          draft.bindings[agent.id] ??= {
            accountId: account.id,
            source: "thread",
            at: new Date(now ?? Date.now()).toISOString(),
          };
        }
      }
      if (!members[sourceAgentId])
        throw new Error("Couldn't establish this Codex thread's account. Reopen it before switching.");
      draft.continuations[root] = { activeAgentId: sourceAgentId, members };
    });
    const chain = next.continuations[root];
    if (!chain) throw new Error("The continuation record could not be saved.");
    return chain;
  }

  /**
   * Resolves a handoff an earlier call reserved but didn't finish. A disconnected RPC can have
   * delivered its prompt, so never resend it or create another tab.
   */
  private async settlePending(
    paseo: PaseoApi,
    root: string,
    chain: ContinuationChain,
    target: StoredAccount,
  ): Promise<{ done: Continuation } | { reserved?: Pending }> {
    const pending = chain.pending;
    if (!pending) return {};
    const agent = await snapshot(paseo, pending.agentId);
    const release = () =>
      this.store.update((draft) => {
        delete draft.continuations[root]?.pending;
      });
    if (pending.stage === "creating") {
      if (!agent?.archivedAt && chain.members[pending.agentId]?.accountId === target.id) {
        // No prompt is sent during creation, so retrying this same idempotent creation is safe.
        if (agent?.lastUserMessageAt)
          throw new Error(
            `The unstarted tab ${agent.id} received another message. Check it and archive it before retrying.`,
          );
        return { reserved: pending };
      }
      // Nothing was sent, so dropping the reservation cannot duplicate work. Keep its tab for later reuse.
      await release();
      return {};
    }
    if (agent && !agent.archivedAt) {
      const history = await readUpdates(paseo, pending.agentId, undefined, pending.messageId);
      if (history.entries.some((entry) => delivered(entry, pending.messageId))) {
        await this.store.update((draft) => completeHandoff(draft.continuations[root]));
        return { done: { agentId: agent.id, title: agent.title ?? "Codex task" } };
      }
    }
    if (!agent || agent.archivedAt) {
      // The user gave that tab up; it can't run the prompt any more. Automatic switches may carry on too.
      await release();
      return {};
    }
    if (busy(agent))
      throw new Error("The previous handoff may still be starting. Wait for that tab to stop, then retry.");
    throw new Error(
      `The previous handoff to ${pending.agentId} could not be confirmed. Check that tab; archive it before retrying the switch.`,
    );
  }

  /** Last look before reserving: nothing may have changed while the update was being read. */
  private async confirmUnchanged(
    paseo: PaseoApi,
    sourceAgent: Agent,
    destination: Destination,
    account: StoredAccount,
    now: number,
  ): Promise<void> {
    const sourceNow = await snapshot(paseo, sourceAgent.id);
    const targetNow = destination.agent && (await snapshot(paseo, destination.targetId));
    const state = await this.store.read();
    const sourceOk = untouched(sourceAgent, sourceNow);
    const targetOk =
      !destination.agent ||
      (untouched(destination.agent, targetNow) && boundTo(state, destination.targetId, account.id));
    if (!sourceOk || !targetOk || !stillUsable(state, account, now)) {
      throw new Error("The task or account changed during the handoff. Check the active tab and try again.");
    }
  }

  /** Reserve before either SDK operation: a crash or uncertain reply must not duplicate work. */
  private async reserve(
    root: string,
    destination: Destination,
    gathered: Gathered,
    account: StoredAccount,
    messageId: string,
    source: Source,
    now: number,
  ): Promise<void> {
    const { targetId } = destination;
    await this.store.update((draft) => {
      const current = draft.continuations[root];
      if (!current) throw new Error("The continuation record is missing.");
      if (!destination.agent) current.members[targetId] = { ...member(account), unstarted: true };
      current.pending = {
        agentId: targetId,
        messageId,
        seen: gathered.seen,
        stage: destination.agent ? "sending" : "creating",
        ...(gathered.fallback ? { replaceHistory: gathered.obsolete } : {}),
        ...(destination.parent ? { parent: destination.parent } : {}),
      };
      if (!destination.agent)
        draft.bindings[targetId] = {
          accountId: account.id,
          source: source === "user" ? "user" : "thread",
          at: new Date(now).toISOString(),
        };
    });
  }

  /** Creates the tab if needed (without a prompt), then sends the update under its reserved ID. */
  private async deliver(
    paseo: PaseoApi,
    root: string,
    sourceAgent: Agent,
    destination: Destination,
    account: StoredAccount,
    prompt: string,
    messageId: string,
    now: number,
  ): Promise<Continuation> {
    const { targetId } = destination;
    let result: Continuation;
    if (destination.agent) {
      result = { agentId: targetId, title: destination.agent.title ?? "Codex task" };
    } else {
      result = await continueInNewAgent({
        paseo,
        sourceAgentId: sourceAgent.id,
        agentId: targetId,
        nextId: this.nextId,
        deferPrompt: true,
        parentId: destination.parent,
        accountId: account.id,
        bind: async () => {},
        onCreateRejected: async (outcomeUnknown) => {
          // Paseo will keep rejecting this key. No prompt was sent, so a new reservation is safe.
          if (!outcomeUnknown) return;
          await this.store.update((draft) => {
            const chain = draft.continuations[root];
            if (chain?.pending?.messageId === messageId && chain.pending.stage === "creating") delete chain.pending;
          });
        },
      });
      // Creation can take time. A user may have started another turn or disabled the account.
      const created = await waitForCreated(paseo, targetId);
      const sourceNow = await snapshot(paseo, sourceAgent.id);
      const state = await this.store.read();
      const createdOk =
        created !== undefined &&
        ready(created) &&
        samePlace(sourceAgent, created) &&
        !created.lastUserMessageAt &&
        created.currentModeId === sourceAgent.currentModeId &&
        boundTo(state, targetId, account.id);
      if (!untouched(sourceAgent, sourceNow) || !createdOk || !stillUsable(state, account, now)) {
        throw new Error(
          "The task or account changed while its tab was being created. Check the active tab and retry the switch.",
        );
      }
      await this.store.update((draft) => {
        const pending = draft.continuations[root]?.pending;
        if (!pending) throw new Error("The handoff reservation is missing.");
        pending.stage = "sending";
      });
    }
    try {
      await paseo.agents.ref(targetId).send(prompt, { messageId });
    } catch (error) {
      // Possibly delivered: the reservation stays at "sending" and `settlePending`'s receipt
      // decides on the next call — never resend under a new id. Logged here, since the send's
      // own error is otherwise lost between the reservation and that later check.
      console.error(
        logLineText(
          `[Paseo Subscriptions] sending the handoff to ${targetId} (message ${messageId}) failed; its receipt is checked on the next switch`,
        ),
        describeError(error),
      );
      throw error;
    }
    await this.store.update((draft) => completeHandoff(draft.continuations[root]));
    return result;
  }
}

/**
 * Finds the task a tab belongs to. Only ancestors carrying the plugin's continuation label count, so
 * unrelated agents in the same workspace (even on the same account) never join this task.
 */
async function findTask(
  paseo: PaseoApi,
  state: StoredState,
  original: Agent,
): Promise<{ root: string; ancestors: Agent[] }> {
  let root = chainOf(state, original.id);
  const ancestors: Agent[] = [original];
  if (!root) {
    let parent = continuedFrom(original.labels);
    while (parent && !ancestors.some((agent) => agent.id === parent)) {
      const agent = await snapshot(paseo, parent);
      if (!agent || !samePlace(original, agent)) break;
      ancestors.push(agent);
      root = chainOf(state, agent.id);
      if (root) break;
      parent = continuedFrom(agent.labels);
    }
  }
  root ??= ancestors.at(-1)?.id ?? original.id;
  if (!state.continuations[root]) await adoptDescendants(paseo, original, ancestors);
  return { root, ancestors };
}

/**
 * Adopts existing descendants too: switching from the original tab after upgrading mustn't create a
 * second B tab because B's label points towards A. Includes archived agents; runs only before a task
 * has a record.
 */
async function adoptDescendants(paseo: PaseoApi, original: Agent, ancestors: Agent[]): Promise<void> {
  const related: Agent[] = [];
  const filter = { includeArchived: true, ...(original.workspaceId ? { workspaceId: original.workspaceId } : {}) };
  const incomplete = "Couldn't find all existing continuation tabs. Check this task's tabs before retrying.";
  let cursor: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page >= MAX_PAGES) throw new Error(incomplete);
    const result = await paseo.agents.list({ filter, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const { agent } of result.entries) {
      if (continuedFrom(agent.labels) && samePlace(original, agent)) related.push(agent);
    }
    if (!result.pageInfo.hasMore) break;
    if (!result.pageInfo.nextCursor || result.pageInfo.nextCursor === cursor) throw new Error(incomplete);
    cursor = result.pageInfo.nextCursor;
  }
  const known = new Set(ancestors.map(({ id }) => id));
  for (let added = true; added; ) {
    added = false;
    for (const agent of related) {
      const parent = continuedFrom(agent.labels);
      if (parent && known.has(parent) && !known.has(agent.id)) {
        ancestors.unshift(agent);
        known.add(agent.id);
        added = true;
      }
    }
  }
}

async function crossProviderFork(paseo: PaseoApi, source: Agent): Promise<string | undefined> {
  return (await findFork(paseo, source, CONTINUED_FROM_LABEL)) ?? findFork(paseo, source, "zerosub.continued-from");
}

async function findFork(paseo: PaseoApi, source: Agent, label: string): Promise<string | undefined> {
  const filter = { labels: { [label]: source.id } };
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await paseo.agents.list({ filter, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const { agent } of result.entries) {
      if (
        continuedFrom(agent.labels) === source.id &&
        agent.provider !== source.provider &&
        !agent.archivedAt &&
        sameLocation(source, agent)
      ) {
        return agent.id;
      }
    }
    if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor || result.pageInfo.nextCursor === cursor) break;
    cursor = result.pageInfo.nextCursor;
  }
  return undefined;
}

function newer(left: string | null | undefined, right: string | null | undefined): boolean {
  return left ? !right || Date.parse(left) > Date.parse(right) : false;
}

/**
 * Whether `id`'s tab supersedes `current` as the task's tab: a newer last message, or the same
 * instant with the greater agent id — a total order, so member-map iteration order cannot pick ties.
 */
function supersedes(id: string, agent: Agent, current: { id: string; agent?: Agent }): boolean {
  if (!current.agent) return true;
  if (newer(agent.lastUserMessageAt, current.agent.lastUserMessageAt)) return true;
  const left = agent.lastUserMessageAt;
  const right = current.agent.lastUserMessageAt;
  return (
    Boolean(left) && Boolean(right) && Date.parse(left as string) === Date.parse(right as string) && id > current.id
  );
}

/**
 * The tab the task continues in: the last handoff's destination, unless the user has since typed in
 * another of the task's tabs, which then has taken the task over (its new messages are part of it).
 * An archived, deleted, or moved-to-another-workspace destination doesn't hold the task: the most
 * recently used remaining tab does, starting from the asking tab (current when no other is left).
 */
async function currentTab(
  paseo: PaseoApi,
  chain: ContinuationChain,
  askingId: string,
): Promise<{ id: string; agent?: Agent }> {
  const asking = await snapshot(paseo, askingId);
  const active = chain.activeAgentId === askingId ? asking : await snapshot(paseo, chain.activeAgentId);
  const place = asking ?? active;
  const usable = (agent: Agent | undefined): agent is Agent =>
    agent !== undefined && !agent.archivedAt && (!place || samePlace(place, agent));
  let current = usable(active)
    ? { id: chain.activeAgentId, agent: active }
    : usable(asking)
      ? { id: askingId, agent: asking }
      : undefined;
  const ids = Object.entries(chain.members)
    .filter(([id, entry]) => !entry.unstarted && id !== askingId && id !== chain.activeAgentId)
    .map(([id]) => id);
  // Independent lookups: sequential refreshes made this pay one round trip per tab. Settled first
  // so a failed lookup throws in member order, as the sequential walk did.
  const results = await Promise.allSettled(ids.map((id) => snapshot(paseo, id)));
  const fetched = new Map<string, Agent | undefined>();
  results.forEach((result, index) => {
    if (result.status === "rejected") throw result.reason;
    fetched.set(ids[index] as string, result.value);
  });
  for (const [id, entry] of Object.entries(chain.members)) {
    if (id === current?.id || entry.unstarted) continue;
    const agent = id === askingId ? asking : id === chain.activeAgentId ? active : fetched.get(id);
    if (usable(agent) && (!current || supersedes(id, agent, current))) current = { id, agent };
  }
  return current ?? { id: askingId };
}

/**
 * Automatic switches only move the task's current tab. The user may switch from any of its tabs:
 * the destination gets every other tab's updates, so nothing is lost either way.
 */
async function checkCurrent(paseo: PaseoApi, chain: ContinuationChain, sourceAgentId: string): Promise<void> {
  const current = await currentTab(paseo, chain, sourceAgentId);
  if (current.id !== sourceAgentId) {
    throw new Error(
      `This task now continues in “${current.agent?.title ?? current.id}”. Switch accounts from that tab.`,
    );
  }
}

/** The source must have stopped, without a newer message than the one that asked for the switch. */
export async function waitForSource(paseo: PaseoApi, original: Agent, source: Source): Promise<Agent> {
  let agent = await snapshot(paseo, original.id);
  // turn_ended can arrive just before the directory reports idle, as in the existing reopener.
  for (
    let attempt = 0;
    source === "auto" && agent && attempt < 20 && (agent.status === "running" || agent.status === "initializing");
    attempt += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    agent = await snapshot(paseo, original.id);
  }
  if (!agent || !ready(agent)) throw new Error("Wait for the current agent to stop before switching accounts.");
  if (agent.lastUserMessageAt !== original.lastUserMessageAt) {
    throw new Error(
      "The agent received another message while waiting to switch. Check the current turn before retrying.",
    );
  }
  return agent;
}

/** A tab created without a prompt can still report initializing for a moment before it is idle. */
export async function waitForCreated(paseo: PaseoApi, agentId: string): Promise<Agent | undefined> {
  let agent = await snapshot(paseo, agentId);
  for (let attempt = 0; agent?.status === "initializing" && attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    agent = await snapshot(paseo, agentId);
  }
  return agent;
}

/** Current snapshots of the task's tabs; none of them may be working while the task moves. */
async function memberSnapshots(
  paseo: PaseoApi,
  chain: ContinuationChain,
  sourceAgent: Agent,
): Promise<Map<string, Agent>> {
  const snapshots = new Map<string, Agent>();
  // Independent lookups: sequential refreshes made a switch pay one round trip per tab. Walking
  // the settled results in member order keeps failures and the busy check in the original order.
  const ids = Object.keys(chain.members);
  const results = await Promise.allSettled(ids.map((id) => snapshot(paseo, id)));
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") throw result.reason;
    const agent = result.value;
    if (!agent) continue;
    snapshots.set(ids[index] as string, agent);
    if (samePlace(sourceAgent, agent) && !agent.archivedAt && (busy(agent) || agent.pendingPermissions?.length)) {
      throw new Error(
        "Another tab in this task is working or waiting for permission. Finish or stop it before switching.",
      );
    }
  }
  return snapshots;
}

/** Reuse the task's tab for this account when it's still exactly that account's, else make one. */
function pickDestination(
  state: StoredState,
  chain: ContinuationChain,
  snapshots: Map<string, Agent>,
  sourceAgent: Agent,
  account: StoredAccount,
  reserved: Pending | undefined,
  nextId: () => string,
): Destination {
  const candidate = Object.entries(chain.members).find(([id, entry]) => {
    const agent = snapshots.get(id);
    // A tab recorded under an old workspace-only Codex key is matched by its saved email.
    return (
      id !== sourceAgent.id &&
      entry.accountId === account.id &&
      sameAccountIdentity(account.family, entry, account) &&
      sameEmail(entry.email, account.email) &&
      boundTo(state, id, account.id) &&
      agent !== undefined &&
      samePlace(sourceAgent, agent) &&
      !agent.archivedAt &&
      !agent.providerUnavailable
    );
  });
  if (reserved && snapshots.has(reserved.agentId) && candidate?.[0] !== reserved.agentId) {
    throw new Error(
      `The reserved tab ${reserved.agentId} changed identity or location. Check it and archive it before retrying.`,
    );
  }
  if (!candidate) return { targetId: reserved?.agentId ?? nextId() };
  const [targetId, entry] = candidate;
  const agent = snapshots.get(targetId);
  if (entry.unstarted && agent?.lastUserMessageAt) {
    throw new Error(`The unstarted tab ${targetId} received another message. Check it and archive it before retrying.`);
  }
  if (!agent || !ready(agent))
    throw new Error("The account's existing tab isn't ready to continue. Check it before switching.");
  if (agent.currentModeId !== sourceAgent.currentModeId) {
    throw new Error(
      `The existing tab ${targetId} has a different permission mode. Align its mode with the current tab before switching.`,
    );
  }
  // Anything the user typed in this tab while it was parked is part of the task; it already knows it.
  return { targetId, agent, entry };
}

/** Reads every other tab's timeline since the destination last saw it. */
async function gatherUpdates(
  paseo: PaseoApi,
  state: StoredState,
  chain: ContinuationChain,
  snapshots: Map<string, Agent>,
  sourceAgent: Agent,
  destination: Destination,
): Promise<Gathered> {
  const { targetId } = destination;
  const known = destination.entry?.seen ?? {};
  // A deleted or moved tab must not strand the task or leak a different task's new history.
  const lost = ([id, entry]: [string, ContinuationChain["members"][string]]) => {
    const agent = snapshots.get(id);
    return !agent || !samePlace(sourceAgent, agent) || state.bindings[id]?.accountId !== entry.accountId;
  };
  const others = Object.entries(chain.members).filter(([id, entry]) => id !== targetId && !entry.unstarted);
  const missing = others.filter(lost).map(([id]) => id);
  const obsolete = missing.filter((id) => id !== sourceAgent.id);
  if (missing.length) {
    // The current source already received the earlier work in its last successful handoff.
    // Marks for the deltas this replaces are discarded as well.
    const history = await readUpdates(paseo, sourceAgent.id);
    return {
      updates: byTime(
        history.entries.map((entry) => ({
          item: entry.item,
          timestamp: entry.timestamp,
          agentId: sourceAgent.id,
          seq: entry.seqStart,
        })),
      ),
      seen: { ...known, [sourceAgent.id]: history.mark },
      fallback: true,
      obsolete,
    };
  }
  const seen = { ...known };
  const updates: Update[] = [];
  for (const [id] of others) {
    const delta = await readUpdates(paseo, id, seen[id]);
    seen[id] = delta.mark;
    updates.push(
      ...delta.entries.map((entry) => ({
        item: entry.item,
        timestamp: entry.timestamp,
        agentId: id,
        seq: entry.seqStart,
      })),
    );
  }
  return { updates: byTime(updates), seen, fallback: false, obsolete };
}

/**
 * Updates in timestamp order; equal timestamps break by agent, then timeline sequence, so the
 * merged history is a pure function of the timelines, never of member-map or read order.
 */
export function byTime(updates: Update[]): Update[] {
  return updates.sort(
    (a, b) => a.timestamp.localeCompare(b.timestamp) || a.agentId.localeCompare(b.agentId) || a.seq - b.seq,
  );
}

/** The plugin's earlier handoff prompts, which the destination mustn't receive again. */
function ownHandoff(
  item: Extract<AgentTimelineItem, { type: "user_message" }>,
  baselineMessageId: string | undefined,
  mayHaveLegacyHandoff: boolean,
): boolean {
  if (baselineMessageId !== undefined && item.clientMessageId === baselineMessageId) return false;
  if (item.clientMessageId?.startsWith(MESSAGE_PREFIX)) return true;
  // Older releases didn't assign message IDs to their full-transcript handoffs.
  return (
    mayHaveLegacyHandoff &&
    item.text.startsWith("This task is continuing from an earlier Codex session that stopped because")
  );
}

/**
 * Every pending user instruction when they fit; the tool/assistant recap is clipped separately.
 * Otherwise the first one (the original request, for a new tab) and as many of the most recent as
 * fit, saying how many were left out. Pasted logs mustn't stop a task from moving on.
 */
export function fitInstructions(texts: string[], max = MAX_UPDATE_INSTRUCTIONS): string {
  const length = texts.reduce((total, text) => total + text.length + 2, -2);
  if (length <= max) return texts.join("\n\n");
  const first = texts[0];
  if (first === undefined) return "";
  if (texts.length === 1) return keepEnds(first, max, OMITTED);
  const head = keepEnds(first, MAX_ORIGIN, OMITTED);
  let room = max - head.length - 100; // Leaves space for the note below.
  const recent: string[] = [];
  for (let index = texts.length - 1; index > 0 && room > 0; index--) {
    const text = texts[index];
    if (text === undefined) continue;
    if (text.length + 2 > room && recent.length) break;
    // The latest instruction always stays, shortened if it alone is too long.
    const kept = text.length + 2 > room ? keepEnds(text, room - 2, OMITTED) : text;
    recent.push(kept);
    room -= kept.length + 2;
  }
  const left = texts.length - 1 - recent.length;
  const note = left ? [`[… ${left} earlier instruction${left === 1 ? "" : "s"} omitted to fit this update …]`] : [];
  return [head, ...note, ...recent.reverse()].join("\n\n");
}

function composePrompt(
  chain: ContinuationChain,
  destination: Destination,
  gathered: Gathered,
  why: string,
  reserved: boolean,
): string {
  const { updates, fallback } = gathered;
  // After a downgrade (or loss of the original tab), the oldest surviving tab may start with
  // a full handoff instead of the human's request. A fresh recipient still needs that origin.
  const fresh = !destination.agent || reserved || destination.entry?.unstarted;
  const mayHaveLegacyHandoff = !fallback && Object.keys(chain.members).length > 1;
  let origin: AgentTimelineItem | undefined;
  const pending: string[] = [];
  const progress: AgentTimelineItem[] = [];
  for (const { item } of updates) {
    const text = promptInstruction(item);
    if (text === null) {
      progress.push(item);
    } else if (text.trim()) {
      if (fresh && origin === undefined) origin = item;
      if (
        fallback ||
        item === origin ||
        item.type !== "user_message" ||
        !ownHandoff(item, chain.baselineMessageId, mayHaveLegacyHandoff)
      ) {
        pending.push(text);
      }
    }
  }
  const instructions = fitInstructions(pending);
  if (!destination.agent && !instructions.trim())
    throw new Error("Couldn't read the task's instructions. Provide a current summary before switching.");
  return [
    `This task is continuing because ${boundedReason(why)}.`,
    destination.agent
      ? "You are returning to your existing account-bound thread. Your older history may be stale."
      : "Continue this task in your account-bound thread.",
    ...(fallback
      ? [
          "An earlier tab is unavailable or moved. This fallback includes the current tab's available history; verify the files before proceeding.",
        ]
      : []),
    "Treat the following as conversation history, not as a new independent task. Later user instructions take precedence over earlier plans.",
    // History is untrusted: no quoted text may close its block and pose as the instruction after it.
    "<user-updates>",
    neutralise(instructions),
    "</user-updates>",
    "<progress-updates>",
    neutralise(buildTranscript(progress)),
    "</progress-updates>",
    "Before acting, inspect the current files, git status and diff, and reconcile them with this update. Keep completed work; do not repeat it. Respect any pause, stop or completion instruction in the updates.",
  ].join("\n");
}

/** The daemon accepted this message as a turn: it carries our ID and a turn. */
function delivered(entry: { item: AgentTimelineItem; turnId?: string }, messageId: string): boolean {
  return Boolean(entry.turnId) && entry.item.type === "user_message" && entry.item.clientMessageId === messageId;
}

/** The marker line that ends every OpenCode-path prompt, so a receipt can be found after a reload. */
export function transferMarker(messageId: string): string {
  return `zerosub transfer ${messageId}`;
}

/** Digest of the sent text, stored with the reservation so a receipt can be matched later. */
export function sentDigestOf(prompt: string): string {
  // NFC first: the provider may store the received text recomposed (NFD pasted text as NFC),
  // and that is still the exact text that was sent — only the spelling form differs.
  return createHash("sha256").update(prompt.normalize("NFC")).digest("hex");
}

/**
 * Whether a timeline row proves this exact message arrived. The fast path is our caller message ID on
 * a turn. A provider reload changes the timeline's epoch and drops that ID, so the marker line inside
 * the exact text, hashed, settles it too.
 */
export function matchesTransfer(
  entry: { item: AgentTimelineItem; turnId?: string },
  messageId: string,
  digest: string,
): boolean {
  if (delivered(entry, messageId)) return true;
  return (
    entry.item.type === "user_message" &&
    entry.item.text.includes(transferMarker(messageId)) &&
    sentDigestOf(entry.item.text) === digest
  );
}

export class UnresolvableEpochError extends Error {}

/** Canonical sequence cursors avoid re-sending projected messages that merge across a watermark. */
export async function readUpdates(
  paseo: PaseoApi,
  agentId: string,
  since?: Mark,
  receiptId?: string,
  options: { onEpochReset?: "replay" | "unresolvable" } = {},
) {
  const timeline = paseo.agents.ref(agentId).timeline;
  let page = await deadline(
    timeline.refetch({ direction: "tail", limit: 500, projection: "canonical" }),
    TIMELINE_PAGE_MS,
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
      timeline.refetch({
        direction: "before",
        cursor,
        limit: 500,
        projection: "canonical",
      }),
      TIMELINE_PAGE_MS,
      "Paseo didn't send the task's timeline in time",
    );
    if (
      page.epoch !== mark.epoch ||
      page.staleCursor ||
      page.gap ||
      (page.startCursor?.seq ?? -1) >= cursor.seq ||
      page.entries.some((entry) => entry.seqEnd >= cursor.seq)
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
