import type { PluginButton, PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import {
  accountTitle,
  canStandIn,
  capsAccount,
  egressText,
  formatCountdown,
  formatCredits,
  formatPercent,
  formatResetAt,
  isDisabled,
  paceVerdict,
  pillText,
  reportsUsage,
  selectionNote,
  shortLabel,
  shortWindowLabel,
} from "../../shared/format";
import { FAMILY_LABEL, HAND_OFF, OTHER_FAMILY, type AccountView, type Family, type StateView } from "../../shared/model";
import { setAgentAccount } from "../../shared/rpc";
import { accountMenu, type MenuEntry } from "./account-menu";
import { forkPopover, openCodeForkPopover } from "./fork-confirm";
import { resetPopover } from "../reset-confirm";
import { finishAccountMove, type ZeroSubStore } from "../store";
import { controlShown, subscribeControlShown } from "./control-visibility";

/** The most agents Paseo returns per page. */
const PAGE_SIZE = 200;
const MAX_PAGES = 10;

/** A little longer than the daemon keeps its agent list (`AGENT_LIST_MS` in server/service.ts). */
const AGENT_LIST_SETTLE_MS = 3_500;

interface TrackedAgent {
  id: string;
  workspaceId: string;
  provider: string;
}

type PillFace = Pick<PluginButton, "label" | "title" | "icon">;

interface StateIndex {
  routes: Map<string, StateView["agents"][number]>;
  byFamily: Map<Family, AccountView[]>;
  byId: Map<string, AccountView>;
}

/** Where an agent stands, as its pill and its menu both read it. */
interface Standing {
  family: Family;
  accounts: AccountView[];
  route: StateView["agents"][number] | undefined;
  current: AccountView;
  offerReset: boolean;
  /** The provider a stopped chat can carry on with; null for Pi. */
  other: Family | null;
  offerFork: boolean;
  /** "Continue on OpenCode" by hand: a Claude agent on a host that has OpenCode. */
  offerOpenCode: boolean;
  /** Accounts at their limit can't be picked. */
  autoSwitch: boolean;
}

/** A move asked for from the menu: to an account, or (`null`) back to following the default. */
interface Move {
  accountId: string | null;
  label: string;
}

/** Says `move` is under way until `answer` settles. */
type MoveStarted = (move: Move, answer: Promise<unknown>) => void;

/**
 * Shows a running agent's account and opens its provider's account menu. With the Account
 * control available, the pill yields to it, except for actions requiring confirmation. With
 * `keepComposerPill` on, the pill yields only while the control is visible.
 */
export function contributePills(client: PluginClientContext, store: ZeroSubStore, inComposer = false): () => void {
  const agents = new Map<string, TrackedAgent>();
  /**
   * `face` is the pill's label, tooltip and icon, which Paseo updates in place. The menu reads the
   * store itself (see `accountMenu`), so Paseo gets it once: a new one would close it.
   */
  const pills = new Map<string, { agent: TrackedAgent; registration: PluginButtonRegistration; face: PillFace }>();
  /** Moves asked for from a menu and not answered yet, by agent. */
  const moves = new Map<string, Move>();
  const lifetime = new AbortController();
  let stopped = false;
  let lookAgain: ReturnType<typeof setTimeout> | null = null;
  let release: (() => Promise<void>) | undefined;
  let indexedState: StateView | null = null;
  const index: StateIndex = { routes: new Map(), byFamily: new Map(), byId: new Map() };
  const { routes, byFamily, byId } = index;
  let updatedDuringPaging: Set<string> | null = null;
  let snapshots = 0;

  const moveStarted =
    (agentId: string): MoveStarted =>
    (move, answer) => {
      if (stopped) return;
      moves.set(agentId, move);
      syncAgent(agentId);
      // Until the state after it is in, so the pill doesn't show the old account again for a moment.
      void answer
        .catch(() => undefined)
        .then(() => store.refresh())
        .finally(() => {
          if (moves.get(agentId) === move) moves.delete(agentId);
          syncAgent(agentId);
        });
    };

  function indexState(): StateView | null {
    const state = store.current.state;
    if (state === indexedState) return state;
    indexedState = state;
    routes.clear();
    byFamily.clear();
    byId.clear();
    if (!state?.showComposerPill) return state;
    for (const route of state.agents) routes.set(route.agentId, route);
    for (const account of state.accounts) {
      byId.set(account.id, account);
      const accounts = byFamily.get(account.family);
      if (accounts) accounts.push(account);
      else byFamily.set(account.family, [account]);
    }
    return state;
  }

  function syncAgent(agentId: string, now = Date.now(), unmoving?: Map<AccountView, PillFace>): void {
    if (stopped) return;
    const state = indexState();
    const agent = agents.get(agentId);
    const standing = state && agent ? standingOf(state, agent, inComposer, index) : null;
    let existing = pills.get(agentId);
    if (existing && (!standing || existing.agent !== agent)) {
      existing.registration.remove();
      pills.delete(agentId);
      existing = undefined;
    }
    if (!state || !agent || !standing) return;
    const running = standing.route?.pendingAccountId ? byId.get(standing.route.pendingAccountId) : undefined;
    const moving = moves.get(agentId);
    const shared = !running && !moving ? unmoving : undefined;
    const face = shared?.get(standing.current) ?? faceFor(state, standing, moving, running, now);
    shared?.set(standing.current, face);
    if (existing) {
      const before = existing.face;
      if (before.label !== face.label || before.title !== face.title || before.icon !== face.icon) {
        // No behavior, so Paseo leaves an open menu open.
        existing.registration.update(face);
        existing.face = face;
      }
      return;
    }
    try {
      const registration = client.addComposerPill({
        id: "account",
        workspaceId: agent.workspaceId,
        agentId,
        button: { ...face, behavior: { kind: "popover", Content: pillMenu(client, store, agent, moveStarted(agentId), inComposer) } },
      });
      pills.set(agentId, { agent, registration, face });
    } catch (error) {
      console.warn("[Paseo Subscriptions] could not add account pill", error);
    }
  }

  function syncAgents(ids: Iterable<string>): void {
    const now = Date.now();
    const unmoving = new Map<AccountView, PillFace>();
    for (const agentId of ids) syncAgent(agentId, now, unmoving);
  }

  const unsubscribeStore = store.subscribe(() => syncAgents(agents.keys()));
  // A control coming on screen or going off it changes which agents get the button.
  const unsubscribeControls = subscribeControlShown(syncAgent);

  const track = (agent: { id: string; workspaceId?: string | null; provider: string }) => {
    const old = agents.get(agent.id);
    if (!agent.workspaceId) return agents.delete(agent.id);
    if (old?.workspaceId === agent.workspaceId && old.provider === agent.provider) return false;
    agents.set(agent.id, { id: agent.id, workspaceId: agent.workspaceId, provider: agent.provider });
    return true;
  };

  // The subscription covers the newest page and every later change. Older agents come from the
  // remaining pages, so an agent idle for a while still gets its pill.
  const newestFirst = () => [{ key: "updated_at" as const, direction: "desc" as const }];
  async function loadOlder(cursor: string, generation: number, updated: Set<string>): Promise<void> {
    let next: string | null = cursor;
    for (let page = 1; next && page < MAX_PAGES; page += 1) {
      const cursor: string = next;
      const result = await client.paseo.agents.list({
        signal: lifetime.signal,
        sort: newestFirst(),
        page: { limit: PAGE_SIZE, cursor },
      });
      if (stopped || generation !== snapshots) return;
      const added: string[] = [];
      for (const { agent } of result.entries) {
        if (!agents.has(agent.id) && !updated.has(agent.id) && track(agent)) added.push(agent.id);
      }
      syncAgents(added);
      next = result.pageInfo.hasMore ? (result.pageInfo.nextCursor ?? null) : null;
    }
  }

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal, sort: newestFirst(), page: { limit: PAGE_SIZE } })
    .then(({ subscription }) => {
      if (stopped) return subscription.release();
      release = () => subscription.release();
      subscription.subscribe({
        snapshot: ({ entries, pageInfo }) => {
          if (stopped) return;
          const generation = ++snapshots;
          const current = new Set(entries.map(({ agent }) => agent.id));
          for (const agentId of agents.keys()) {
            if (current.has(agentId)) continue;
            agents.delete(agentId);
            syncAgent(agentId);
          }
          for (const { agent } of entries) track(agent);
          syncAgents(current);
          updatedDuringPaging = null;
          const next = pageInfo.hasMore ? pageInfo.nextCursor : null;
          if (next) {
            const updated = new Set<string>();
            updatedDuringPaging = updated;
            void loadOlder(next, generation, updated).catch((error: unknown) => {
              if (!stopped) console.warn("[Paseo Subscriptions] could not list older agents", error);
            }).finally(() => {
              if (updatedDuringPaging === updated) updatedDuringPaging = null;
            });
          }
        },
        update: (message) => {
          if (stopped || message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") {
            updatedDuringPaging?.add(update.agentId);
            if (agents.delete(update.agentId)) syncAgent(update.agentId);
          } else {
            updatedDuringPaging?.add(update.agent.id);
            const known = agents.has(update.agent.id);
            if (!track(update.agent)) return;
            syncAgent(update.agent.id);
            if (!known && update.agent.workspaceId) {
              // A new agent may have been routed by the daemon a moment ago; fetch its account. The
              // daemon's agent list can be a few seconds old, so look again once it's renewed.
              void store.refresh({ fresh: true });
              lookAgain ??= setTimeout(() => {
                lookAgain = null;
                if (!stopped) void store.refresh({ fresh: true });
              }, AGENT_LIST_SETTLE_MS);
            }
          }
        },
      });
      return undefined;
    })
    .catch((error: unknown) => {
      if (!stopped) console.error("[Paseo Subscriptions] agent observation failed", error);
    });

  return () => {
    if (stopped) return;
    stopped = true;
    if (lookAgain) clearTimeout(lookAgain);
    lifetime.abort();
    void release?.().catch(() => undefined);
    unsubscribeStore();
    unsubscribeControls();
    for (const pill of pills.values()) pill.registration.remove();
    pills.clear();
    agents.clear();
    moves.clear();
    indexedState = null;
    routes.clear();
    byFamily.clear();
    byId.clear();
  };
}

/**
 * `agent`'s menu. Made here rather than in `sync`'s loop: Hermes on the phone scopes `let` and
 * `const` to the function, not the block, so a closure made in a loop sees the loop's last agent.
 */
function pillMenu(client: PluginClientContext, store: ZeroSubStore, agent: TrackedAgent, moveStarted: MoveStarted, inComposer: boolean) {
  return accountMenu(store, (state) => {
    const standing = standingOf(state, agent, inComposer);
    return standing ? menuEntries(client, store, state, standing, agent, moveStarted) : [];
  });
}

/**
 * The account button's menu for `agent`, for the Account control to open where the control shows
 * instead of the button (see composer-item.tsx). The menu is whole there: nothing steps back for
 * the control it opens from.
 */
export function agentMenu(client: PluginClientContext, store: ZeroSubStore, agent: { id: string; provider: string }) {
  const tracked: TrackedAgent = { id: agent.id, workspaceId: "", provider: agent.provider };
  // The control reads a move under way from the state, so only that needs refreshing.
  const moveStarted: MoveStarted = (_move, answer) => void answer.catch(() => undefined).then(() => store.refresh());
  return pillMenu(client, store, tracked, moveStarted, false);
}

/** Where `agent` stands, or null when it gets no pill; `inComposer` as for `contributePills`. */
function standingOf(state: StateView, agent: TrackedAgent, inComposer: boolean, index?: StateIndex): Standing | null {
  if (!state.showComposerPill) return null;
  const family = state.providers[agent.provider];
  if (!family) return null;
  const accounts = index ? index.byFamily.get(family) : state.accounts.filter((account) => account.family === family);
  if (!accounts?.length) return null;
  const route = index ? index.routes.get(agent.id) : state.agents.find((entry) => entry.agentId === agent.id);
  const routed = index && route ? index.byId.get(route.accountId) : accounts.find((account) => account.id === route?.accountId);
  const current = (routed?.family === family ? routed : undefined) ?? accounts.find((account) => account.isDefault) ?? accounts[0]!;
  // A banked reset is worth offering where the agent stopped, even with a single account. A
  // signed-out account can't spend one (the server refuses), though its usage still lists them.
  const resets = current.usage?.resets ?? null;
  const offerReset = !current.ceilingHit && resets !== null && current.status !== "signed_out" && (current.status === "limited" || resets.usableNow);
  // With no account of this provider to move to, work can carry on with the other provider on an
  // account the server picks. API accounts count only when they may stand in: otherwise the server
  // never moves work onto one.
  const other = OTHER_FAMILY[family];
  const standsIn = (account: AccountView) => canStandIn(account, state.paidApiFallback ?? false);
  const offerFork =
    other !== null &&
    current.status === "limited" &&
    !accounts.some(standsIn) &&
    (index ? index.byFamily.get(other)?.some(standsIn) === true : state.accounts.some((account) => account.family === other && standsIn(account)));
  // OpenCode is a harness, not an account: once this host has it, any Claude agent can continue there
  // by hand, regardless of account state or automatic forking. Even a single ready account gets the
  // pill for that entry; Codex still needs two accounts or a way out of a limit.
  const offerOpenCode = family === "claude" && state.openCodeAvailable;
  if (accounts.length < 2 && !(offerOpenCode || (current.status === "limited" && (offerReset || offerFork)))) return null;
  // Where the composer has the Account control (see composer-item.tsx), a running agent's account
  // stays there. The button then offers only what needs confirmation (continuing on OpenCode, the
  // way out of a limit), or stands in for an agent the control can't show. With `keepComposerPill`
  // on, it steps back only while the control is on screen, so the account shows once either way.
  const control = inComposer && state.agentMetadata && route?.inComposer !== false;
  const stepsBack = control && (!state.keepComposerPill || controlShown(agent.id));
  if (stepsBack && !(offerOpenCode || (current.status === "limited" && (offerReset || offerFork)))) return null;

  return { family, accounts, route, current, offerReset, other, offerFork, offerOpenCode, autoSwitch: state.autoSwitch };
}

/**
 * The pill's label, tooltip and icon. The pill is at most 160 points wide: room for the usage
 * without percent signs (`5h 17 · 7d 37`; with them the second window is cut off), not the account.
 * The tooltip has both: provider and account first (`Claude account: work`; on a phone Paseo heads
 * the menu with only this line), then one countdown line per window as in the menu, and the address
 * Anthropic currently sees the agent's requests from, as Claude Code's status line shows it. Paseo
 * updates them in place as the store polls. During a move, from here (`moving`) or on the daemon,
 * the pill names both accounts. The icon is the same for every provider (see `accountTitle`).
 */
function faceFor(state: StateView, { family, accounts, route, current }: Standing, moving: Move | undefined, running: AccountView | undefined, now: number): PillFace {
  const icon = current.status === "limited" ? "CircleAlert" : "CircleUserRound";
  const target = moving && (moving.accountId ?? accounts.find((account) => account.isDefault)?.id);
  if (moving && target !== current.id && !route?.pendingAccountId) {
    return { label: `${FAMILY_LABEL[family]} · ${shortLabel(current, 12)} → ${shortLabel(moving, 12)}`, title: `${accountTitle(family)}: moving to ${moving.label}…`, icon };
  }
  return { ...pillFace(current, running, route?.waiting ?? (state.canReopen ? "idle" : "restart"), now), icon };
}

/**
 * What the account button says: the account's usage without percent signs (`5h 17 · 7d 37`), else
 * its name, or both accounts while a move is under way. The Account control says the same
 * for a running agent (see composer-item.tsx).
 */
export function pillFace(current: AccountView, running: AccountView | undefined, waiting: StateView["agents"][number]["waiting"], now: number): { label: string; title: string } {
  const text = pillText(current, running ?? null, waiting);
  const windows = running ? [] : shownWindows(current, now);
  const label = windows.length > 0 ? windows.map(({ name, percent }) => `${name} ${formatPercent(percent).slice(0, -1)}`).join(" · ") : text.label;
  return {
    label: `${FAMILY_LABEL[current.family]} · ${label}`,
    get title() {
      return titleFor(text.title, windows, running ?? current, now);
    },
  };
}

/** The button's tooltip: the account, a line per window, and the address Anthropic sees. */
function titleFor(first: string, windows: ReturnType<typeof shownWindows>, account: AccountView, now: number): string {
  const details = windows.map(({ name, percent, resetsAt }) => {
    const at = formatResetAt(resetsAt, now);
    return `${name} ${formatPercent(percent)}${at ? ` · resets in ${formatCountdown(resetsAt, now)} (${at})` : ""}`;
  });
  const ip = egressText(account.egress, now);
  return [first, ...details, ...(ip ? [ip] : [])].join("\n");
}

/** The agent's menu: the provider's accounts, a way out when it's stuck on a limit, and the rest. */
function menuEntries(
  client: PluginClientContext,
  store: ZeroSubStore,
  state: StateView,
  { family, accounts, route, current, offerReset, other, offerFork, offerOpenCode, autoSwitch }: Standing,
  agent: TrackedAgent,
  moveStarted: MoveStarted,
): MenuEntry[] {
  const choose = (accountId: string | null, to: string) => async () => {
    const answer = store.rpc(setAgentAccount, { agentId: agent.id, accountId });
    moveStarted({ accountId, label: to }, answer);
    return finishAccountMove(answer, to);
  };

  // Codex threads can't change accounts in place; continue in this task's tab for that account.
  const movable = route?.movable ?? true;
  // Grok conversations stay on their account: the others are listed, not offered.
  const stays = !movable && !HAND_OFF[family];
  const now = Date.now();
  const items: MenuEntry[] = accounts.map((account, index) => ({
    kind: "item",
    id: `account-${index}`,
    title: account.id === current.id || movable || stays ? accountName(state, account, now) : family === "antigravity" ? `Switch to ${account.label}` : `Continue on ${account.label}`,
    detail: usageLine(account, now),
    icon: account.id === current.id ? "CircleCheck" : movable || stays ? "Circle" : "ArrowRightLeft",
    // With automatic switching on, an account at its limit would only pass the agent on (the server refuses it too).
    disabled:
      stays ||
      account.status === "signed_out" ||
      isDisabled(account) ||
      (autoSwitch && account.status === "limited") ||
      account.id === current.id,
    behavior: { kind: "action", onPress: choose(account.id, account.label) },
  }));
  // When the agent is stuck on a limit, a way out is the most useful thing in the menu.
  const wayOut: MenuEntry[] = [];
  const resets = current.usage?.resets ?? null;
  if (offerReset && resets) {
    const entry: MenuEntry = {
      kind: "item",
      id: "use-reset",
      title: `Use a banked reset on ${current.label} (${resets.available} left)…`,
      icon: "TimerReset",
      behavior: { kind: "popover", Content: resetPopover(store, current.id, agent.id) },
    };
    if (current.status === "limited") wayOut.push(entry);
    else items.push(entry);
  }
  if (offerFork && other) {
    wayOut.push({
      kind: "item",
      id: "fork-other",
      title: `Continue on ${FAMILY_LABEL[other]} (new agent)…`,
      icon: "GitFork",
      behavior: { kind: "popover", Content: forkPopover(store, agent.id, family, other) },
    });
  }
  if (wayOut.length > 0) items.unshift(...wayOut, { kind: "separator", id: "way-out-divider" });
  if (offerOpenCode) {
    items.push({
      kind: "item",
      id: "fork-opencode",
      title: "Continue on OpenCode (new agent)…",
      icon: "Bot",
      behavior: { kind: "popover", Content: openCodeForkPopover(store, agent.id) },
    });
  }
  const note = selectionNote(route?.selectionReason);
  if (note) {
    items.push({
      kind: "item", id: "selection-reason",
      title: `Started here: ${note.toLowerCase()}`,
      icon: "Info", disabled: true, behavior: { kind: "action", onPress() {} },
    });
  }
  if (stays) {
    items.push({
      kind: "item", id: "stays",
      title: `${FAMILY_LABEL[family]} conversations stay on their account; new agents follow your pick`,
      icon: "Info", disabled: true, behavior: { kind: "action", onPress() {} },
    });
  }
  items.push({ kind: "separator", id: "manage-divider" });
  if (route?.pinned && movable) {
    const fallback = accounts.find((account) => account.isDefault);
    items.push({
      kind: "item",
      id: "follow-default",
      title: fallback ? `Follow default (${fallback.label})` : "Follow default",
      icon: "Undo2",
      behavior: { kind: "action", onPress: choose(null, fallback?.label ?? "the default account") },
    });
  }
  items.push({
    kind: "item",
    id: "manage",
    title: "Manage accounts…",
    icon: "Users",
    behavior: {
      kind: "action",
      onPress() {
        client.openScreen({ screenId: "accounts" });
      },
    },
  });
  return items;
}

/**
 * An account's usage, under its name in the menu: "5h 4% ↻2h40m · 7d 24% ↻1d17h", for each window
 * that stops the whole account and how long until it resets, then any ChatGPT credits. With no
 * reading (it failed, or none yet) the windows are there, empty, so every entry reads alike;
 * an account the provider reports no usage for (an API account, a Grok or Cursor account, any Pi
 * account; see `reportsUsage`) has none.
 */
export function usageLine(account: AccountView, now: number): string | null {
  const windows = shownWindows(account, now);
  const credits = account.status === "signed_out" ? null : (account.usage?.credits ?? null);
  const creditsText = credits ? ` · ${formatCredits(credits)}` : "";
  if (windows.length === 0) return reportsUsage(account) ? `5h – · 7d –${creditsText}` : null;
  return (
    windows
      .map(({ name, percent, resetsAt }) => {
        const left = formatCountdown(resetsAt, now);
        return `${name} ${formatPercent(percent)}${left ? ` ↻${left}` : ""}`;
      })
      .join(" · ") + creditsText
  );
}

/** The account, and why it can't be used, if it can't. */
export function accountName(state: StateView, account: AccountView, now: number): string {
  if (account.status === "signed_out") return `${account.label} (signed out${account.disabled ? ", disabled" : ""})`;
  if (isDisabled(account)) return `${account.label} (disabled)`;
  if (account.status === "limited") {
    if (account.ceilingHit) {
      const until = formatCountdown(account.limitedUntil, now);
      return `${account.label} (quota maximum reached${until ? ` ↻${until}` : ""})`;
    }
    const windows = shownWindows(account, now);
    // A full window says it already.
    if (windows.some((usageWindow) => usageWindow.percent >= 100)) return account.label;
    // With no reading to say when, the limit's own end does.
    const until = windows.length > 0 ? null : formatCountdown(account.limitedUntil, now);
    return `${account.label} (limit reached${until ? ` ↻${until}` : ""})`;
  }
  // While new agents are spread by pace: how this account stands for the next one.
  if (account.pace) {
    const verdict = paceVerdict(account.pace, (state.nextAccount ?? state.pacedNext)?.[account.family] === account.id);
    return `${account.label} (${verdict.charAt(0).toLowerCase()}${verdict.slice(1)})`;
  }
  return account.label;
}

/**
 * The windows that stop the whole account, as a full "Weekly · Opus" doesn't, as they stand at
 * `now`. None for a signed-out account, whose last reading may be long gone.
 */
function shownWindows(account: AccountView, now: number): { name: string; percent: number; resetsAt: string | null }[] {
  if (account.status === "signed_out" || !account.usage) return [];
  return account.usage.windows.filter(capsAccount).map((usageWindow) => ({
    name: shortWindowLabel(usageWindow.label),
    // Past its reset, a window starts again from nothing; the next reading says how much since.
    percent: usageWindow.resetsAt && Date.parse(usageWindow.resetsAt) <= now ? 0 : usageWindow.usedPercent,
    resetsAt: usageWindow.resetsAt,
  }));
}
