import { modelsError } from "../../shared/format";
import { OPENCODE_LABEL, OPENCODE_PROVIDER } from "../../shared/model";
import type { Preferences } from "../../shared/preferences";
import type { AgentTimelineItem } from "../providers/adapter";
import {
  type Agent,
  type CodexContinuations,
  fitInstructions,
  MESSAGE_PREFIX,
  matchesTransfer,
  ready,
  sentDigestOf,
  snapshot,
  transferMarker,
  waitForCreated,
  waitForSource,
} from "./continuations";
import {
  buildTranscript,
  continuationPrompt,
  continuedFrom,
  continuedTitle,
  continueInNewAgent,
  PARENT_LABEL,
  promptInstruction,
  updatePrompt,
} from "./handoff";
import { equivalentMode, withinMode } from "./modes";
import { readUpdates, UnresolvableEpochError } from "./timeline";
import { deadline } from "../runtime/deadline";
import { ALL_SOURCES, type OpenCodeFork, type StateStore, type TimelineMark } from "../storage/state";
import {
  type PaseoApi,
  PROVIDER_NAME,
  TURN_READ_MS,
  type AgentInfo,
  continuationTabs,
  scanAgents,
} from "./agent-snapshots";
import {
  type ForkOutcome,
  alreadyContinued,
  MOVED_REFUSAL,
  MODE_REFUSAL,
  HOLD_REFUSAL,
  SOURCE_BUSY_REFUSAL,
  IN_USE_REFUSAL,
  NEWER_REFUSAL,
  meaningful,
  modesOf,
  noModeDetail,
  forkRef,
} from "./fork-policy";
import { log } from "../runtime/service-log";

type OpenCodeCreateConfig = NonNullable<NonNullable<OpenCodeFork["pending"]>["config"]>;

const UP_TO_DATE_DETAIL = "No update was sent: the OpenCode continuation already has everything from this agent.";
/** Canonical pages one receipt search may read before it stops, uncertain. */
const RECEIPT_PAGES = 10;
const FOUND_DETAIL =
  "Found the existing OpenCode continuation, but couldn't tell what it has already received. Nothing was sent; open that chat to inspect it against this agent's latest instructions.";
const HISTORY_GAP_DETAIL =
  "Paseo Subscriptions couldn't read this agent's handoff history, so it can't prove what the continuation has. Nothing was sent; check both chats.";
const uncertainDetail = (title: string, messageId: string): string =>
  `The last handoff to “${title}” couldn't be confirmed (transfer ${messageId}). Open that chat before retrying; Paseo Subscriptions won't send it a second copy. To continue in a new chat instead, archive that one.`;

/** Compare OpenCode create requests to Paseo ignoring only the prompt's reason. */
function sameCreate(reserved: OpenCodeCreateConfig | undefined, next: OpenCodeCreateConfig): boolean {
  const keys = ["provider", "modeId", "thinkingOptionId", "workspaceId", "cwd", "parentId", "title"] as const;
  return reserved !== undefined && keys.every((key) => (reserved[key] ?? null) === (next[key] ?? null));
}

/**
 * The same place for a fork on another provider: the same workspace, or the same directory when
 * neither sits in one. (`samePlace` also demands the same provider, which a fork never shares.)
 */
function sameForkPlace(left: Agent, right: Agent): boolean {
  if (left.workspaceId !== right.workspaceId) return false;
  return Boolean(left.workspaceId) || left.cwd === right.cwd;
}

export class OpenCodeForks {
  constructor(
    private readonly store: StateStore,
    private readonly continuations: CodexContinuations,
    private readonly nextId: () => string,
    private readonly preferences: () => Preferences,
    private readonly untouchedSince: (paseo: PaseoApi, agentId: string, turn: number) => Promise<Agent | undefined>,
  ) {}

  /**
   * Carries a stopped Claude chat on in a new agent on this host's OpenCode, when that's the chosen
   * destination and every Claude account is out. OpenCode is an agent program, not an account provider, so
   * the new agent gets no account binding. Its model, thinking option, and mode all come from this
   * host's catalog. The mode is Plan or Build under the host's own permission policy, which can
   * allow more than Claude does. Anything else refuses the fork. The caller holds the agent's claim,
   * so one hand-off runs at a time. The SDK has no compare-and-send: that and the checks before each
   * send are all that keeps two copies from starting. `endedAt`: the turn that hit the limit, for an
   * automatic fork, which is dropped once the agent was used or archived since.
   */
  async fork(paseo: PaseoApi, agentId: string, source: "auto" | "user", endedAt?: number): Promise<ForkOutcome> {
    const available = (await paseo.providers.listAvailable()).providers?.some(
      (entry) => entry.provider === OPENCODE_PROVIDER && entry.available,
    );
    if (!available) return { skipped: `${OPENCODE_LABEL} isn't available in Paseo on this host.` };

    const first = await (endedAt === undefined
      ? snapshot(paseo, agentId)
      : this.untouchedSince(paseo, agentId, endedAt));
    if (!first && endedAt !== undefined) return { skipped: IN_USE_REFUSAL };
    if (!first) throw new Error("That agent is no longer available.");
    // turn_ended can arrive just before the source reports idle: an automatic fork waits a moment,
    // refusing if a newer message arrives meanwhile.
    const original = source === "auto" ? await waitForSource(paseo, first, "auto").catch(() => undefined) : first;
    if (!original || !ready(original)) return { skipped: SOURCE_BUSY_REFUSAL };

    const create = (retry?: NonNullable<OpenCodeFork["pending"]>, copies?: AgentInfo[]) =>
      this.createOpenCodeFork(paseo, agentId, original, source, endedAt, retry, copies);

    await this.settleGlobalHold(paseo);
    const recordRead = await this.store.read();
    let record = recordRead.opencodeForks[agentId];
    // Recovery lost what was sent for this source. A missing, archived or unlisted fork proves
    // nothing, so nothing is forked or sent on its own; a person asked once may start a new one.
    if (!record && (recordRead.opencodeHolds[agentId] ?? recordRead.opencodeHolds[ALL_SOURCES])) {
      const refusal = await this.askBeforeUnproven(agentId, source);
      if (refusal) return refusal;
    }
    // Prompting the original again while it's still out must reuse its fork, not start a second one.
    const copies = record?.forkAgentId ? undefined : await continuationTabs(paseo, agentId);
    const forkId = record?.forkAgentId ?? copies?.find((agent) => agent.provider === OPENCODE_PROVIDER)?.id;
    if (!forkId) return create(undefined, copies);

    let fork = await snapshot(paseo, forkId);
    // Reconcile a reservation an earlier call left behind, before anything else happens.
    if (record?.pending) {
      const pending = record.pending;
      if (pending.stage === "creating") {
        if (fork && !fork.archivedAt && !fork.lastUserMessageAt) {
          // Created but never prompted: deliver the reserved initial handoff under its reserved ID.
          return this.deliverReservedOpenCode(paseo, agentId, fork);
        }
        if (!fork) {
          // The create never landed, so nothing was sent. A create seen to fail is built again from
          // today's settings and source; one whose outcome is unknown is sent again unchanged.
          return create(pending);
        }
        if (fork.archivedAt) {
          // Nothing was sent, so dropping the reservation cannot duplicate work.
          await this.store.update((draft) => {
            delete draft.opencodeForks[agentId];
          });
          return create();
        }
        return {
          skipped: `The unstarted OpenCode fork “${fork.title ?? OPENCODE_LABEL}” received another message. Check it and archive it before retrying.`,
        };
      }
      if (!fork || fork.archivedAt) {
        // The fork of an unconfirmed send was archived or is gone: whatever it received stays there,
        // and nothing more can reach it, so the reservation goes and the work continues in a new fork.
        await this.store.update((draft) => {
          if (draft.opencodeForks[agentId]?.pending?.messageId === pending.messageId)
            delete draft.opencodeForks[agentId];
        });
        return create();
      }
      if (
        pending.sentDigest !== undefined &&
        (await this.hasReceipt(paseo, forkId, pending.messageId, pending.sentDigest))
      ) {
        await this.settleOpenCode(agentId, pending.messageId);
        fork = await snapshot(paseo, forkId);
        record = (await this.store.read()).opencodeForks[agentId];
      } else {
        return this.openCodeUncertain(forkId, fork.title, pending.messageId);
      }
    }

    if (!fork || fork.archivedAt) {
      // A new fork may replace a missing or archived settled fork. Without a checkpoint,
      // nothing proves what it received, so it's treated like a lost record.
      if (!record?.seen) {
        const refusal = await this.askBeforeUnproven(agentId, source);
        if (refusal) return refusal;
      }
      return create();
    }
    if (!record?.seen) {
      // A fork from an earlier release, or one without a checkpoint: what it has can't be proven,
      // so nothing is sent and nothing is adopted silently.
      return this.openCodeFound(fork);
    }
    // Fresh checks before sending: same place, same parent, not working, nobody waiting on it.
    const checked = await this.freshOpenCodeTarget(paseo, agentId, fork.id);
    if ("refused" in checked) return { skipped: checked.refused };
    if (endedAt !== undefined && !(await this.untouchedSince(paseo, agentId, endedAt)))
      return { skipped: IN_USE_REFUSAL };
    return this.updateOpenCodeFork(paseo, agentId, checked.fork, record.seen, checked.original.lastUserMessageAt);
  }

  /**
   * Settles the hold recovery put on every source when it couldn't read the fork records at all.
   * Only a source with an OpenCode continuation (archived ones included) can have lost a record, so
   * each such source gets its own hold and the global hold goes: agents without one, and agents
   * created later, can fork again. It stays while Paseo's agent list can't be read whole.
   */
  private async settleGlobalHold(paseo: PaseoApi): Promise<void> {
    if (!(await this.store.read()).opencodeHolds[ALL_SOURCES]) return;
    const sources = new Set<string>();
    const complete = await scanAgents(paseo, { includeArchived: true, includeBackground: true }, (agent) => {
      const source = continuedFrom(agent.labels);
      if (source && agent.provider === OPENCODE_PROVIDER) sources.add(source);
    });
    if (!complete) return;
    await this.store.update((draft) => {
      const hold = draft.opencodeHolds[ALL_SOURCES];
      if (!hold) return;
      for (const source of sources) if (!draft.opencodeForks[source]) draft.opencodeHolds[source] ??= { at: hold.at };
      delete draft.opencodeHolds[ALL_SOURCES];
    });
  }

  /**
   * Nothing proves what this source's OpenCode fork already received. An automatic fork never goes
   * ahead; a person is told once, and the next manual request may start a new fork. The hold is
   * cleared when that fork's reservation is written.
   */
  private async askBeforeUnproven(agentId: string, source: "auto" | "user"): Promise<ForkOutcome | undefined> {
    if (source === "user" && (await this.store.read()).opencodeHolds[agentId]?.told) return undefined;
    const at = new Date().toISOString();
    await this.store.update((draft) => {
      const hold = draft.opencodeHolds[agentId] ?? { at };
      draft.opencodeHolds[agentId] = source === "user" ? { at: hold.at, told: true } : hold;
    });
    return { skipped: HOLD_REFUSAL };
  }

  private async openCodeSource(
    paseo: PaseoApi,
    agentId: string,
    config?: OpenCodeCreateConfig,
  ): Promise<{ original: Agent; parentId: string | undefined } | undefined> {
    const original = await snapshot(paseo, agentId);
    if (!original || !ready(original)) return undefined;
    const parentId = await this.continuations.parentFor(paseo, agentId);
    if (config) {
      if (
        config.workspaceId === undefined ||
        config.cwd === undefined ||
        config.parentId === undefined ||
        config.title === undefined
      )
        return undefined;
      if ((original.workspaceId ?? null) !== config.workspaceId || (original.cwd ?? null) !== config.cwd)
        return undefined;
      if ((parentId ?? null) !== config.parentId) return undefined;
      if (continuedTitle(original.title, "Task", OPENCODE_LABEL) !== config.title) return undefined;
    }
    return { original, parentId };
  }

  /**
   * The checks run before a reservation is written and again right before its send: the source has
   * nothing newer than `mark` and is ready and in place; the target is ready, in place, under the same
   * parent, and in a mode whose Paseo tier is no higher than the source's current one (tiers only, not
   * OpenCode's permission policy). A reserved creation first waits for its new target to finish
   * initializing, and the target must still be the promptless agent it reserved. The snapshots are
   * read last, after every timeline read, so the comparison sees the modes as of the send. The SDK has
   * no compare-and-send: a change after these reads and before the send is still possible.
   */
  private async freshOpenCodeTarget(
    paseo: PaseoApi,
    agentId: string,
    forkId: string,
    mark?: TimelineMark,
    config?: OpenCodeCreateConfig,
  ): Promise<{ original: Agent; fork: Agent } | { refused: string; unreadable?: true }> {
    if (config) await waitForCreated(paseo, forkId);
    if (mark) {
      const since = await this.sourceSince(paseo, agentId, mark);
      if (since === "newer") return { refused: NEWER_REFUSAL };
      // Unreadable history proves no newer message either: the caller reports it as an inspection.
      if (since !== "same") return { refused: since === "epoch" ? FOUND_DETAIL : HISTORY_GAP_DETAIL, unreadable: true };
    }
    const source = await this.openCodeSource(paseo, agentId, config);
    if (!source) return { refused: MOVED_REFUSAL };
    const [sourceModes, targetModes] = await modesOf(paseo, source.original.provider, OPENCODE_PROVIDER);
    // The parent is resolved again after the catalog reads, then the snapshots come last.
    const parentId = await this.continuations.parentFor(paseo, agentId);
    const [original, fork] = await Promise.all([snapshot(paseo, agentId), snapshot(paseo, forkId)]);
    if (!original || !ready(original)) return { refused: MOVED_REFUSAL };
    if (original.lastUserMessageAt !== source.original.lastUserMessageAt) return { refused: NEWER_REFUSAL };
    const expectedParent = config ? (config.parentId ?? undefined) : source.parentId;
    if (parentId !== expectedParent || original.labels?.[PARENT_LABEL] !== source.original.labels?.[PARENT_LABEL])
      return { refused: MOVED_REFUSAL };
    // A reserved creation's source must still be where it was reserved; the fork moving with it isn't enough.
    if (config && ((original.workspaceId ?? null) !== config.workspaceId || (original.cwd ?? null) !== config.cwd))
      return { refused: MOVED_REFUSAL };
    if (
      !fork ||
      !ready(fork) ||
      fork.provider !== OPENCODE_PROVIDER ||
      continuedFrom(fork.labels) !== agentId ||
      !sameForkPlace(original, fork) ||
      fork.labels?.[PARENT_LABEL]?.trim() !== expectedParent
    )
      return { refused: MOVED_REFUSAL };
    if (config && (fork.lastUserMessageAt || fork.title !== config.title)) return { refused: MOVED_REFUSAL };
    if (!withinMode(sourceModes, original.currentModeId, targetModes, fork.currentModeId))
      return { refused: MODE_REFUSAL };
    return { original, fork };
  }

  /** What the source gained after `mark`: proven newer conversation, nothing, or unreadable history. */
  private async sourceSince(
    paseo: PaseoApi,
    agentId: string,
    mark: TimelineMark,
  ): Promise<"newer" | "same" | "epoch" | "gap"> {
    try {
      const { entries } = await readUpdates(paseo, agentId, mark, undefined, { onEpochReset: "unresolvable" });
      return meaningful(entries).length > 0 ? "newer" : "same";
    } catch (error) {
      return error instanceof UnresolvableEpochError ? "epoch" : "gap";
    }
  }

  /** A found fork with no provable checkpoint, or history that can't be read: link it, send nothing. */
  private openCodeFound(fork: { id: string; title?: string | null }, detail = FOUND_DETAIL): ForkOutcome {
    return {
      fork: { agentId: fork.id, title: forkRef(fork) },
      to: OPENCODE_LABEL,
      toFamily: null,
      toProvider: OPENCODE_PROVIDER,
      delivery: "found",
      detail,
    };
  }

  /** An unconfirmed handoff: the reservation stays, the row links the fork, nothing is claimed. */
  private openCodeUncertain(forkId: string, title: string | null | undefined, messageId: string): ForkOutcome {
    const ref = forkRef({ id: forkId, title });
    return {
      fork: { agentId: forkId, title: ref },
      to: OPENCODE_LABEL,
      toFamily: null,
      toProvider: OPENCODE_PROVIDER,
      delivery: "uncertain",
      detail: uncertainDetail(ref, messageId),
    };
  }

  /** Whether the fork's timeline proves this exact message arrived, by ID or by marker plus digest. */
  private async hasReceipt(paseo: PaseoApi, forkId: string, messageId: string, digest: string): Promise<boolean> {
    // An incomplete or failed scan proves nothing: the caller keeps the reservation, never resends.
    try {
      const timeline = paseo.agents.ref(forkId).timeline;
      let page = await deadline(
        timeline.refetch({ direction: "tail", limit: 500 }),
        TURN_READ_MS,
        "Paseo didn't send the fork's timeline in time",
      );
      for (let pages = 1; ; pages += 1) {
        if (page.entries.some((entry) => matchesTransfer(entry, messageId, digest))) return true;
        if (!page.hasOlder || page.gap || page.staleCursor || pages >= RECEIPT_PAGES || !page.startCursor) return false;
        page = await deadline(
          timeline.refetch({ direction: "before", cursor: page.startCursor, limit: 500 }),
          TURN_READ_MS,
          "Paseo didn't send the fork's timeline in time",
        );
        if (page.gap || page.staleCursor) return false;
      }
    } catch (error) {
      log(`could not scan ${forkId}'s timeline for a transfer receipt`, error);
      return false;
    }
  }

  /** Records what the fork has seen once its receipt matched, clearing the reservation. */
  private async settleOpenCode(agentId: string, messageId: string): Promise<void> {
    await this.store.update((draft) => {
      const record = draft.opencodeForks[agentId];
      if (record?.pending?.messageId === messageId) {
        record.seen = record.pending.seen;
        delete record.pending;
      }
    });
  }

  /**
   * Sends the source's newest instructions to an existing OpenCode fork, once, under one message ID.
   * `sourceAt` is the source's last user message time as checked before its history was read.
   */
  private async updateOpenCodeFork(
    paseo: PaseoApi,
    agentId: string,
    fork: Agent,
    seen: TimelineMark,
    sourceAt: string | null | undefined,
  ): Promise<ForkOutcome> {
    let delta: Awaited<ReturnType<typeof readUpdates>>;
    try {
      delta = await readUpdates(paseo, agentId, seen, undefined, { onEpochReset: "unresolvable" });
    } catch (error) {
      // A gap or new epoch means what the fork has can't be proven: refuse.
      return this.openCodeFound(fork, error instanceof UnresolvableEpochError ? FOUND_DETAIL : HISTORY_GAP_DETAIL);
    }
    // Only meaningful conversation advances a turn. Plugin rows, Paseo Subscriptions' notes included, do not.
    const items = meaningful(delta.entries).map((entry) => entry.item);
    if (!items.length) {
      await this.store.update((draft) => {
        const record = draft.opencodeForks[agentId];
        if (record) record.seen = delta.mark;
      });
      // Input can land while the watermark is saved. The mark stays where it was inspected, and
      // "up to date" holds only if the source still has nothing newer and is still stopped.
      const since = await this.sourceSince(paseo, agentId, delta.mark);
      if (since === "newer") return { skipped: NEWER_REFUSAL };
      if (since !== "same") return this.openCodeFound(fork, since === "epoch" ? FOUND_DETAIL : HISTORY_GAP_DETAIL);
      const now = await snapshot(paseo, agentId);
      if (!now || !ready(now)) return { skipped: SOURCE_BUSY_REFUSAL };
      // A message that landed after the history read shows only in the source's own timestamp.
      if (now.lastUserMessageAt !== sourceAt) return { skipped: NEWER_REFUSAL };
      return {
        fork: { agentId: fork.id, title: forkRef(fork) },
        to: OPENCODE_LABEL,
        toFamily: null,
        toProvider: OPENCODE_PROVIDER,
        delivery: "up-to-date",
        detail: UP_TO_DATE_DETAIL,
      };
    }
    // Instructions are prompts from a human, another agent or a schedule, as in a Codex continuation.
    const instructions = fitInstructions(
      items.flatMap((item) => {
        const text = promptInstruction(item);
        return text?.trim() ? [text] : [];
      }),
    );
    const progress = buildTranscript(items.filter((item) => promptInstruction(item) === null));
    const messageId = `${MESSAGE_PREFIX}${this.nextId()}`;
    const prompt = updatePrompt(instructions, progress, PROVIDER_NAME.claude, transferMarker(messageId));
    const checked = await this.freshOpenCodeTarget(paseo, agentId, fork.id, delta.mark);
    if ("refused" in checked)
      return checked.unreadable ? this.openCodeFound(fork, checked.refused) : { skipped: checked.refused };
    // Reserved before any send: an uncertain dispatch must never send a second copy.
    await this.store.update((draft) => {
      const record = draft.opencodeForks[agentId] ?? { forkAgentId: fork.id };
      record.pending = {
        stage: "sending",
        targetId: fork.id,
        messageId,
        seen: delta.mark,
        sentDigest: sentDigestOf(prompt),
      };
      draft.opencodeForks[agentId] = record;
    });
    // Again after the write: input or modes can change while it commits. Nothing is sent yet, so a
    // refusal here drops the reservation instead of leaving it uncertain.
    const recheck = await this.freshOpenCodeTarget(paseo, agentId, fork.id, delta.mark);
    if ("refused" in recheck) {
      await this.store.update((draft) => {
        const record = draft.opencodeForks[agentId];
        if (record?.pending?.messageId === messageId) delete record.pending;
      });
      return recheck.unreadable ? this.openCodeFound(fork, recheck.refused) : { skipped: recheck.refused };
    }
    return this.sendReserved(paseo, agentId, recheck.fork, prompt, messageId);
  }

  /**
   * Starts a fresh OpenCode fork: reserve the target and its create request, create promptless, then
   * deliver the initial handoff under the reserved message ID. `retry` is a reservation whose create
   * never landed: its target ID, message ID and reason are kept, and the rest is read afresh.
   */
  private async createOpenCodeFork(
    paseo: PaseoApi,
    agentId: string,
    original: Agent,
    source: "auto" | "user",
    endedAt?: number,
    retry?: NonNullable<OpenCodeFork["pending"]>,
    copies?: AgentInfo[],
  ): Promise<ForkOutcome> {
    const chatGptCopy = (copies ?? (await continuationTabs(paseo, agentId))).find(
      (agent) => agent.provider !== OPENCODE_PROVIDER,
    );
    if (chatGptCopy)
      return { skipped: alreadyContinued(chatGptCopy.title ?? `${PROVIDER_NAME.codex} agent ${chatGptCopy.id}`) };
    // A create whose outcome was never seen may be in Paseo under its key, which stays tied to its
    // first request: only that exact request may be sent again.
    if (retry && !retry.createFailed) {
      const reserved = retry.config;
      // A reservation saved before the request was frozen whole can't be repeated exactly.
      if (
        !reserved?.title ||
        reserved.workspaceId === undefined ||
        reserved.cwd === undefined ||
        reserved.parentId === undefined
      ) {
        return this.openCodeUncertain(retry.targetId, null, retry.messageId);
      }
      return this.sendReservedCreate(
        paseo,
        agentId,
        retry.targetId,
        retry.messageId,
        { ...reserved, title: reserved.title },
        true,
      );
    }
    const { models, error } = await paseo.providers.listModels(OPENCODE_PROVIDER);
    if (error) {
      log(`could not list ${OPENCODE_LABEL} models to continue ${agentId}`, error);
      return { skipped: modelsError(`Couldn't read this host's ${OPENCODE_LABEL} models`, error) };
    }
    const savedModel = this.preferences().forkOpenCodeModel;
    const model = savedModel
      ? models?.find((entry) => entry.id === savedModel)
      : models?.find((entry) => entry.isDefault);
    if (savedModel && !model) {
      return {
        skipped:
          "The saved OpenCode model is no longer in this host's catalog. Pick one in Paseo Subscriptions' settings.",
      };
    }
    if (!model)
      return {
        skipped: `No OpenCode model is marked default on this host. Pick one in Paseo Subscriptions' settings.`,
      };
    // A "default" saved from Paseo's own Default option sends no variant, as the model default does.
    const thinking =
      this.preferences().forkOpenCodeThinking === "default" ? "" : this.preferences().forkOpenCodeThinking;
    if (thinking && !model.thinkingOptions?.some((option) => option.id === thinking)) {
      return {
        skipped: `“${model.label}” no longer offers the saved thinking option. Pick one in Paseo Subscriptions' settings.`,
      };
    }

    const [sourceModes, targetModes] = await modesOf(paseo, original.provider, OPENCODE_PROVIDER);
    const modeId = equivalentMode(sourceModes, original.currentModeId, targetModes);
    if (!modeId) return { skipped: noModeDetail(OPENCODE_LABEL, sourceModes, original.currentModeId) };

    let delta: Awaited<ReturnType<typeof readUpdates>>;
    try {
      delta = await readUpdates(paseo, agentId);
    } catch (error) {
      log(`could not read ${agentId}'s handoff history for an OpenCode continuation`, error);
      return { skipped: HISTORY_GAP_DETAIL };
    }

    const parentId = await this.continuations.parentFor(paseo, agentId);
    const config = {
      provider: `${OPENCODE_PROVIDER}/${model.id}`,
      modeId,
      ...(thinking ? { thinkingOptionId: thinking } : {}),
      workspaceId: original.workspaceId ?? null,
      cwd: original.cwd ?? null,
      parentId: parentId ?? null,
      title: continuedTitle(original.title, "Task", OPENCODE_LABEL),
    };
    // Paseo keeps a failed create's request under its key: the same request may use that key again,
    // and any other request needs new IDs. The failed one can't land later, so this can't double.
    // A key Paseo answers with outcome unknown stays failed for good, so it's never reused.
    const reuse = retry !== undefined && !retry.createOutcomeUnknown && sameCreate(retry.config, config);
    const targetId = reuse ? retry.targetId : this.nextId();
    const messageId = reuse ? retry.messageId : `${MESSAGE_PREFIX}${this.nextId()}`;
    const why =
      (reuse ? retry.config?.why : undefined) ??
      (source === "auto" ? "every Claude account reached its usage limit" : "the work was moved to OpenCode");
    const prompt = [
      continuationPrompt(buildTranscript(delta.entries.map((entry) => entry.item)), why, PROVIDER_NAME.claude),
      transferMarker(messageId),
    ].join("\n");
    if (endedAt !== undefined && !(await this.untouchedSince(paseo, agentId, endedAt)))
      return { skipped: IN_USE_REFUSAL };
    await this.store.update((draft) => {
      // A new reservation is this source's journal again; a hold it was told about is spent.
      delete draft.opencodeHolds[agentId];
      draft.opencodeForks[agentId] = {
        forkAgentId: targetId,
        pending: {
          stage: "creating",
          targetId,
          messageId,
          seen: delta.mark,
          config: { ...config, why },
          sentDigest: sentDigestOf(prompt),
        },
      };
    });
    return this.sendReservedCreate(paseo, agentId, targetId, messageId, config, false);
  }

  /**
   * Sends a reserved promptless create, then its reserved handoff once the fork exists.
   * `outcomeUnknown`: Paseo may hold this key's request with no answer seen, so a refusal keeps it.
   */
  private async sendReservedCreate(
    paseo: PaseoApi,
    agentId: string,
    targetId: string,
    messageId: string,
    config: OpenCodeCreateConfig & { title: string },
    outcomeUnknown: boolean,
  ): Promise<ForkOutcome> {
    const markFailed = (keyLost = false) =>
      this.store.update((draft) => {
        const pending = draft.opencodeForks[agentId]?.pending;
        if (pending?.messageId !== messageId) return;
        pending.createFailed = true;
        if (keyLost) pending.createOutcomeUnknown = true;
      });
    let sending = false;
    try {
      await continueInNewAgent({
        paseo,
        sourceAgentId: agentId,
        previous: PROVIDER_NAME.claude,
        nextId: this.nextId,
        agentId: targetId, // also the create's idempotency key, so a retried create can't double it
        deferPrompt: true,
        target: {
          provider: OPENCODE_PROVIDER,
          label: OPENCODE_LABEL,
          modeId: config.modeId,
          model: config.provider.slice(`${OPENCODE_PROVIDER}/`.length),
          ...(config.thinkingOptionId ? { thinkingOptionId: config.thinkingOptionId } : {}),
        },
        parentId: config.parentId ?? undefined,
        reserved: { title: config.title, workspaceId: config.workspaceId ?? null, cwd: config.cwd ?? null },
        // OpenCode is an agent program, not an account provider: no binding to record. Binding is the
        // helper's last step before it sends the create.
        bind: async () => {
          sending = true;
        },
        onCreateRejected: markFailed,
      });
    } catch (error) {
      // Refused before the create was sent: Paseo has no record under this key, or only a failed one.
      if (!sending && !outcomeUnknown) await markFailed();
      throw error;
    }
    const fork = await waitForCreated(paseo, targetId);
    if (!fork) return this.openCodeUncertain(targetId, null, messageId);
    return this.deliverReservedOpenCode(paseo, agentId, fork);
  }

  /** Sends the reserved initial handoff to a created promptless fork, under its reserved message ID. */
  private async deliverReservedOpenCode(paseo: PaseoApi, agentId: string, fork: Agent): Promise<ForkOutcome> {
    const pending = (await this.store.read()).opencodeForks[agentId]?.pending;
    if (pending?.stage !== "creating") {
      throw new Error("The OpenCode fork's reservation changed during the handoff. Check the fork's chat and retry.");
    }
    const config = pending.config;
    // The prompt is rebuilt from the reason frozen with the reservation: a retry's own trigger must
    // not change it, and a reservation old enough to lack the reason can't be reconstructed safely.
    if (!config?.why || !pending.sentDigest) return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    let delta: Awaited<ReturnType<typeof readUpdates>>;
    try {
      delta = await readUpdates(paseo, agentId, undefined, undefined, { onEpochReset: "unresolvable" });
    } catch (error) {
      log(
        `could not rebuild the reserved OpenCode handoff for ${agentId} to fork ${fork.id}; the reservation stays and nothing was sent`,
        error,
      );
      return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    }
    if (delta.mark.epoch !== pending.seen.epoch) return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    const why = config.why;
    const compose = (items: AgentTimelineItem[], legacyBudget = false) =>
      [
        continuationPrompt(buildTranscript(items, undefined, legacyBudget), why, PROVIDER_NAME.claude),
        transferMarker(pending.messageId),
      ].join("\n");
    // The reserved prompt must still rebuild to its digest before anything is sent or rebuilt.
    const reservedItems = delta.entries.filter((entry) => entry.seqEnd <= pending.seen.seq).map((entry) => entry.item);
    const reserved = compose(reservedItems);
    // Earlier versions could exceed the transcript cap. Require their exact digest before replacing it.
    if (
      sentDigestOf(reserved) !== pending.sentDigest &&
      sentDigestOf(compose(reservedItems, true)) !== pending.sentDigest
    ) {
      return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    }
    // Nothing has been sent yet (the target is checked promptless below), so source instructions newer
    // than the reservation are folded in by rebuilding it, never left behind an older request.
    const newer = meaningful(delta.entries.filter((entry) => entry.seqEnd > pending.seen.seq)).length > 0;
    const prompt = newer ? compose(delta.entries.map((entry) => entry.item)) : reserved;
    const checked = await this.freshOpenCodeTarget(paseo, agentId, fork.id, delta.mark, config);
    if ("refused" in checked) return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    await this.store.update((draft) => {
      const record = draft.opencodeForks[agentId];
      if (record?.pending?.messageId === pending.messageId) {
        record.pending.stage = "sending";
        record.pending.seen = newer ? delta.mark : pending.seen;
        record.pending.sentDigest = sentDigestOf(prompt);
      }
    });
    // Again after the write. Nothing is sent yet, so a refusal returns the reservation to the
    // promptless state it was frozen in, for the next call to rebuild.
    const recheck = await this.freshOpenCodeTarget(paseo, agentId, fork.id, delta.mark, config);
    if ("refused" in recheck) {
      await this.store.update((draft) => {
        const record = draft.opencodeForks[agentId];
        if (record?.pending?.messageId === pending.messageId) record.pending = pending;
      });
      return recheck.unreadable
        ? this.openCodeUncertain(fork.id, fork.title, pending.messageId)
        : { skipped: recheck.refused };
    }
    return this.sendReserved(paseo, agentId, recheck.fork, prompt, pending.messageId);
  }

  /**
   * Sends a reserved prompt. A send can fail after the daemon took it, so a throw proves nothing:
   * the receipt decides, and without one the reservation stays and the result is uncertain.
   */
  private async sendReserved(
    paseo: PaseoApi,
    agentId: string,
    fork: Agent,
    prompt: string,
    messageId: string,
  ): Promise<ForkOutcome> {
    try {
      await paseo.agents.ref(fork.id).send(prompt, { messageId });
    } catch (error) {
      // Possibly delivered: the receipt decides. Logged so an operator can tell a failed send
      // (left uncertain, retried under the same message id) from one the receipt never confirmed.
      log(`sending the reserved OpenCode handoff to fork ${fork.id} failed; checking for its receipt`, error);
    }
    return this.confirmOpenCode(paseo, agentId, fork, messageId);
  }

  /** Checks the fork's timeline for the reserved message; a match settles, anything else stays reserved. */
  private async confirmOpenCode(
    paseo: PaseoApi,
    agentId: string,
    fork: { id: string; title?: string | null },
    messageId: string,
  ): Promise<ForkOutcome> {
    const pending = (await this.store.read()).opencodeForks[agentId]?.pending;
    if (
      pending?.stage === "sending" &&
      pending.messageId === messageId &&
      pending.sentDigest !== undefined &&
      (await this.hasReceipt(paseo, fork.id, messageId, pending.sentDigest))
    ) {
      await this.settleOpenCode(agentId, messageId);
      return {
        fork: { agentId: fork.id, title: forkRef(fork) },
        to: OPENCODE_LABEL,
        toFamily: null,
        toProvider: OPENCODE_PROVIDER,
        delivery: "sent",
      };
    }
    return this.openCodeUncertain(fork.id, fork.title, messageId);
  }
}
