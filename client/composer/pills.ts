import {
  type PluginButton,
  type PluginButtonContentProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  useAgent,
} from "@getpaseo/plugin/client";
import { ComposerPill, type PluginIconProps, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import {
  accountTitle,
  canStandIn,
  capsAccount,
  egressText,
  formatCountdown,
  formatCredits,
  formatPercent,
  formatResetAt,
  formatResetIn,
  isDisabled,
  paceVerdict,
  pillText,
  reportsUsage,
  selectionNote,
  shortLabel,
  shortWindowLabel,
} from "../../shared/format";
import {
  type AccountView,
  FAMILY_LABEL,
  type Family,
  HAND_OFF,
  OTHER_FAMILY,
  type StateView,
} from "../../shared/model";
import { setAgentAccount } from "../../shared/rpc";
import { lowerFirst } from "../../shared/text";
import { routeOf } from "../agent-routes";
import { everyMinute, useMinute } from "../minute";
import { resetPopover } from "../reset-confirm";
import { describe, finishAccountMove, useStore, type ZeroSubStore } from "../store";
import { accountMenu, MENU_PADDING, type MenuEntry } from "./account-menu";
import { controlShown, subscribeControlShown } from "./control-visibility";
import { forkPopover, openCodeForkPopover } from "./fork-confirm";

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
  /** "Continue on OpenCode" manually: a Claude agent on a host that has OpenCode. */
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
 * Show the running agent's account and open its provider menu. Yield to the Account control except
 * for confirmations. With `keepComposerPill`, yield only to visible controls.
 */
export function contributePills(client: PluginClientContext, store: ZeroSubStore, inComposer = false): () => void {
  return contributePillItem(client, store, inComposer) ?? contributeListedPills(client, store, inComposer);
}

function AccountPill({
  client,
  store,
  inComposer,
  workspaceId,
  agentId,
  openPopover,
}: PluginComposerPillItemProps & { client: PluginClientContext; store: ZeroSubStore; inComposer: boolean }) {
  const provider = useAgent(agentId, (agent) => agent.provider);
  const { state } = useStore(store);
  useMinute();
  useSyncExternalStore(
    subscribeControlShown,
    () => controlShown(agentId),
    () => controlShown(agentId),
  );
  const [moving, setMoving] = useState<Move | null>(null);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const Menu = useMemo(() => {
    if (!provider) return null;
    const moveStarted: MoveStarted = (move, answer) => {
      setMoving(move);
      void answer
        .catch(() => undefined)
        .then(() => store.refresh())
        .finally(() => {
          if (mounted.current) setMoving((current) => (current === move ? null : current));
        });
    };
    const Content = pillMenu(client, store, { id: agentId, workspaceId, provider }, moveStarted, inComposer);
    // Paseo pads the popover of `addComposerPill`, but not this one.
    return (props: PluginComposerPillPopoverProps) =>
      createElement(
        View,
        { style: { padding: MENU_PADDING } },
        createElement(Content, { ...props, context: "agent" } as PluginButtonContentProps),
      );
  }, [client, store, workspaceId, agentId, provider, inComposer]);
  const family = provider ? state?.providers[provider] : undefined;
  const Mark = useMemo(
    () => (props: PluginIconProps) => createElement(ProviderIcon, { ...props, provider: family ?? "" }),
    [family],
  );
  const unroutedAgent = state && provider && state.providers[provider] && !routeOf(state, agentId) ? agentId : null;
  useEffect(() => {
    if (!unroutedAgent) return;
    void store.refresh({ fresh: true });
    const again = setTimeout(() => void store.refresh({ fresh: true }), AGENT_LIST_SETTLE_MS);
    return () => clearTimeout(again);
  }, [unroutedAgent, store]);

  if (!state || !provider || !Menu) return null;
  const standing = standingOf(state, { id: agentId, workspaceId, provider }, inComposer);
  if (!standing) return null;
  const running = standing.route?.pendingAccountId
    ? state.accounts.find((account) => account.id === standing.route?.pendingAccountId)
    : undefined;
  const face = faceFor(standing, moving ?? undefined, running, Date.now());
  return createElement(ComposerPill, {
    icon: standing.current.status === "limited" ? "CircleAlert" : Mark,
    // Paseo cuts a pill at 160px, too narrow for the provider's name beside two windows.
    label: (face.label ?? "").slice(`${FAMILY_LABEL[standing.family]} · `.length),
    title: face.title,
    onPress: () => openPopover(Menu),
  });
}

/**
 * Registers the account button as a composer pill item using `useAgent` so opening the app never
 * lists all agents. Returns null on older apps without `addComposerPillItem`.
 */
function contributePillItem(
  client: PluginClientContext,
  store: ZeroSubStore,
  inComposer: boolean,
): (() => void) | null {
  if (typeof client.addComposerPillItem !== "function" || typeof useAgent !== "function" || !ComposerPill) return null;
  return client.addComposerPillItem({
    id: "account",
    title: "Account",
    Component: (props) => createElement(AccountPill, { ...props, client, store, inComposer }),
  });
}

function contributeListedPills(client: PluginClientContext, store: ZeroSubStore, inComposer = false): () => void {
  const agents = new Map<string, TrackedAgent>();
  /** Agents Paseo reported removed while the daemon's rows may still list them. */
  const removed = new Set<string>();
  /**
   * Paseo updates `face` (label, tooltip and icon) in place. Register the store-backed menu once
   * (see `accountMenu`) because replacing it closes it.
   */
  const pills = new Map<string, { agent: TrackedAgent; registration: PluginButtonRegistration; face: PillFace }>();
  /** Moves asked for from a menu and not answered yet, by agent. */
  const moves = new Map<string, Move>();
  const lifetime = new AbortController();
  let stopped = false;
  let lookAgain: ReturnType<typeof setTimeout> | null = null;
  let release: (() => Promise<void>) | undefined;
  let stopClock: (() => void) | null = null;
  let indexedState: StateView | null = null;
  const index: StateIndex = { routes: new Map(), byFamily: new Map(), byId: new Map() };
  const { routes, byFamily, byId } = index;
  // Live changes since the snapshot the in-flight paging started from; ids only. Each paging
  // run reads this generation's set, so a run superseded by a newer snapshot never applies
  // over newer live changes; the sets merge across snapshots until every run has settled.
  const updatedDuringPaging = new Map<number, Set<string>>();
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

  function trackedAgent(state: StateView | null, agentId: string): TrackedAgent | undefined {
    const listed = agents.get(agentId);
    if (listed) return listed;
    if (removed.has(agentId) || !state) return undefined;
    const route = indexState() ? routes.get(agentId) : routeOf(state, agentId);
    if (!route?.workspaceId) return undefined;
    return { id: route.agentId, workspaceId: route.workspaceId, provider: route.provider ?? route.family };
  }

  function everyAgentId(state: StateView | null): Set<string> {
    const ids = new Set<string>(agents.keys());
    for (const route of state?.agents ?? []) {
      if (route.workspaceId && !removed.has(route.agentId)) ids.add(route.agentId);
    }
    for (const agentId of pills.keys()) ids.add(agentId);
    return ids;
  }

  /** Keeps countdowns moving while the state stays the same; no timer while no pill shows. */
  function syncClock(): void {
    if (pills.size > 0) stopClock ??= everyMinute(() => syncAgents(everyAgentId(store.current.state)));
    else {
      stopClock?.();
      stopClock = null;
    }
  }

  function syncAgent(agentId: string, now = Date.now(), unmoving?: Map<AccountView, PillFace>): void {
    if (stopped) return;
    const state = indexState();
    const agent = trackedAgent(state, agentId);
    const standing = state && agent ? standingOf(state, agent, inComposer, index) : null;
    let existing = pills.get(agentId);
    if (
      existing &&
      (!standing ||
        !agent ||
        existing.agent.workspaceId !== agent.workspaceId ||
        existing.agent.provider !== agent.provider)
    ) {
      existing.registration.remove();
      pills.delete(agentId);
      syncClock();
      existing = undefined;
    }
    if (!state || !agent || !standing) return;
    const running = standing.route?.pendingAccountId ? byId.get(standing.route.pendingAccountId) : undefined;
    const moving = moves.get(agentId);
    const shared = !running && !moving ? unmoving : undefined;
    const face = shared?.get(standing.current) ?? faceFor(standing, moving, running, now);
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
        button: {
          ...face,
          behavior: { kind: "popover", Content: pillMenu(client, store, agent, moveStarted(agentId), inComposer) },
        },
      });
      pills.set(agentId, { agent, registration, face });
      syncClock();
    } catch (error) {
      console.warn("[Paseo Subscriptions] could not add account pill", describe(error));
    }
  }

  function syncAgents(ids: Iterable<string>): void {
    const now = Date.now();
    const unmoving = new Map<AccountView, PillFace>();
    for (const agentId of ids) syncAgent(agentId, now, unmoving);
  }

  let older: { cursor: string; generation: number; superseded: Set<string>[] } | null = null;
  function findOlder(): void {
    const state = store.current.state;
    if (!older || !state) return;
    const { cursor, generation, superseded } = older;
    older = null;
    if (state.agentsSince !== undefined) return;
    const updated = new Set(superseded.flatMap((set) => [...set]));
    updatedDuringPaging.set(generation, updated);
    void loadOlder(cursor, generation).catch((error: unknown) => {
      if (!stopped) console.warn("[Paseo Subscriptions] could not list older agents", describe(error));
    });
  }

  const unsubscribeStore = store.subscribe(() => {
    const state = store.current.state;
    if (state) for (const agentId of removed) if (!routeOf(state, agentId)) removed.delete(agentId);
    syncAgents(everyAgentId(state));
    findOlder();
  });
  // A control coming on screen or going off it changes which agents get the button.
  const unsubscribeControls = subscribeControlShown(syncAgent);

  const track = (agent: { id: string; workspaceId?: string | null; provider: string }) => {
    const old = agents.get(agent.id);
    if (!agent.workspaceId) return agents.delete(agent.id);
    removed.delete(agent.id);
    if (old?.workspaceId === agent.workspaceId && old.provider === agent.provider) return false;
    agents.set(agent.id, { id: agent.id, workspaceId: agent.workspaceId, provider: agent.provider });
    return true;
  };

  // The subscription covers the newest page and every later change. Older agents come from the
  // remaining pages, so an agent idle for a while still gets its pill.
  const newestFirst = () => [{ key: "updated_at" as const, direction: "desc" as const }];
  async function loadOlder(cursor: string, generation: number): Promise<void> {
    try {
      let next: string | null = cursor;
      for (let page = 1; next && page < MAX_PAGES; page += 1) {
        const cursor: string = next;
        const result = await client.paseo.agents.list({
          signal: lifetime.signal,
          sort: newestFirst(),
          page: { limit: PAGE_SIZE, cursor },
        });
        if (stopped || generation !== snapshots) return;
        const updated = updatedDuringPaging.get(generation);
        const added: string[] = [];
        for (const { agent } of result.entries) {
          if (!agents.has(agent.id) && !updated?.has(agent.id) && track(agent)) added.push(agent.id);
        }
        syncAgents(added);
        next = result.pageInfo.hasMore ? (result.pageInfo.nextCursor ?? null) : null;
      }
    } finally {
      updatedDuringPaging.delete(generation);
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
          // The live changes of a paging run superseded by this snapshot still describe what
          // happened after it started, so they carry into this snapshot's run.
          const superseded = [...updatedDuringPaging.values()];
          updatedDuringPaging.clear();
          const next = pageInfo.hasMore ? pageInfo.nextCursor : null;
          older = next ? { cursor: next, generation, superseded } : null;
          findOlder();
        },
        update: (message) => {
          if (stopped || message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") {
            for (const updated of updatedDuringPaging.values()) updated.add(update.agentId);
            agents.delete(update.agentId);
            removed.add(update.agentId);
            syncAgent(update.agentId);
          } else {
            for (const updated of updatedDuringPaging.values()) updated.add(update.agent.id);
            const state = store.current.state;
            const known =
              agents.has(update.agent.id) || (state !== null && routeOf(state, update.agent.id) !== undefined);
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
      if (!stopped) console.error("[Paseo Subscriptions] agent observation failed", describe(error));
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
    syncClock();
    agents.clear();
    moves.clear();
    updatedDuringPaging.clear();
    indexedState = null;
    routes.clear();
    byFamily.clear();
    byId.clear();
  };
}

/**
 * Build `agent`'s menu outside the `sync` loop. Phone Hermes function-scopes `let` and `const`, so
 * loop closures would capture the last agent.
 */
function pillMenu(
  client: PluginClientContext,
  store: ZeroSubStore,
  agent: TrackedAgent,
  moveStarted: MoveStarted,
  inComposer: boolean,
) {
  return accountMenu(store, (state) => {
    const standing = standingOf(state, agent, inComposer);
    return standing ? menuEntries(client, store, state, standing, agent, moveStarted) : [];
  });
}

/**
 * Let the Account control open the full `agent` account button menu when replacing that button (see
 * composer-item.tsx). Suppress no entries here.
 */
export function agentMenu(client: PluginClientContext, store: ZeroSubStore, agent: { id: string; provider: string }) {
  const tracked: TrackedAgent = { id: agent.id, workspaceId: "", provider: agent.provider };
  // The control reads a move under way from the state, so only that needs refreshing.
  const moveStarted: MoveStarted = (_move, answer) => void answer.catch(() => undefined).then(() => store.refresh());
  return pillMenu(client, store, tracked, moveStarted, false);
}

/** Where `agent` stands, or null if it gets no pill; `inComposer` as for `contributePills`. */
function standingOf(state: StateView, agent: TrackedAgent, inComposer: boolean, index?: StateIndex): Standing | null {
  if (!state.showComposerPill) return null;
  const family = state.providers[agent.provider];
  if (!family) return null;
  const accounts = index ? index.byFamily.get(family) : state.accounts.filter((account) => account.family === family);
  const first = accounts?.[0];
  if (!accounts || !first) return null;
  const route = index ? index.routes.get(agent.id) : routeOf(state, agent.id);
  const routed =
    index && route ? index.byId.get(route.accountId) : accounts.find((account) => account.id === route?.accountId);
  const current =
    (routed?.family === family ? routed : undefined) ?? accounts.find((account) => account.isDefault) ?? first;
  // A banked reset is worth offering where the agent stopped, even with a single account. A
  // signed-out account can't spend one (the server refuses), though its usage still lists them.
  const resets = current.usage?.resets ?? null;
  const offerReset =
    !current.ceilingHit &&
    resets !== null &&
    current.status !== "signed_out" &&
    (current.status === "limited" || resets.usableNow);
  // With no account of this provider to move to, work can carry on with the other provider on an
  // account the server picks. API accounts count only when they may stand in: otherwise the server
  // never moves work onto one.
  const other = OTHER_FAMILY[family];
  const standsIn = (account: AccountView) => canStandIn(account, state.paidApiFallback ?? false);
  const offerFork =
    other !== null &&
    current.status === "limited" &&
    !accounts.some(standsIn) &&
    (index
      ? index.byFamily.get(other)?.some(standsIn) === true
      : state.accounts.some((account) => account.family === other && standsIn(account)));
  // OpenCode is another agent program, not an account: once this host has it, any Claude agent can continue there
  // manually, regardless of account state or automatic forking. Even a single ready account gets the
  // pill for that entry; Codex still needs two accounts or a way out of a limit.
  const offerOpenCode = family === "claude" && state.openCodeAvailable;
  if (accounts.length < 2 && !(offerOpenCode || (current.status === "limited" && (offerReset || offerFork))))
    return null;
  // Where the composer has the Account control (see composer-item.tsx), a running agent's account
  // stays there. The button then offers only what needs confirmation (continuing on OpenCode, the
  // way out of a limit), or stands in for an agent the control can't show. With `keepComposerPill`
  // on, it steps back only while the control is on screen, so the account shows once either way,
  // and entirely while that control opens this button's own menu.
  const control = inComposer && routed?.family === family && route?.inComposer !== false;
  const visible = controlShown(agent.id);
  if (control && state.keepComposerPill && visible === "menu") return null;
  const stepsBack = control && (!state.keepComposerPill || visible !== null);
  if (stepsBack && !(offerOpenCode || (current.status === "limited" && (offerReset || offerFork)))) return null;

  return {
    family,
    accounts,
    route,
    current,
    offerReset,
    other,
    offerFork,
    offerOpenCode,
    autoSwitch: state.autoSwitch,
  };
}

/** Pill fits usage alone; tooltip names provider/account, per-window countdowns and source address. */
function faceFor(
  { family, accounts, route, current }: Standing,
  moving: Move | undefined,
  running: AccountView | undefined,
  now: number,
): PillFace {
  const icon = current.status === "limited" ? "CircleAlert" : "CircleUserRound";
  const target = moving && (moving.accountId ?? accounts.find((account) => account.isDefault)?.id);
  if (moving && target !== current.id && !route?.pendingAccountId) {
    return {
      label: `${FAMILY_LABEL[family]} · ${shortLabel(current, 12)} → ${shortLabel(moving, 12)}`,
      title: `${accountTitle(family)}: moving to ${moving.label}…`,
      icon,
    };
  }
  return { ...pillFace(current, running, route?.waiting ?? "idle", now), icon };
}

/**
 * Show usage without percent signs (`5h 17 · 7d 37`), falling back to the account name. Show both
 * names during moves. The running agent's Account control matches (see composer-item.tsx).
 */
export function pillFace(
  current: AccountView,
  running: AccountView | undefined,
  waiting: StateView["agents"][number]["waiting"],
  now: number,
): { label: string; title: string } {
  const text = pillText(current, running ?? null, waiting);
  const windows = running ? [] : shownWindows(current, now);
  const label =
    windows.length > 0
      ? windows.map(({ name, percent }) => `${name} ${formatPercent(percent).slice(0, -1)}`).join(" · ")
      : text.label;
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
    return `${name} ${formatPercent(percent)}${at ? ` · resets ${formatResetIn(resetsAt, now)} (${at})` : ""}`;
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
    title:
      account.id === current.id || movable || stays
        ? accountName(state, account, now)
        : family === "antigravity"
          ? `Switch to ${account.label}`
          : `Continue on ${account.label}`,
    detail: usageLine(account, now),
    icon: account.id === current.id ? "CircleCheck" : movable || stays ? "Circle" : "ArrowRightLeft",
    disabled:
      stays ||
      account.status === "signed_out" ||
      isDisabled(account) ||
      account.ceilingHit ||
      (autoSwitch && account.status === "limited") ||
      account.id === current.id,
    current: account.id === current.id,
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
      icon: "GitFork",
      behavior: { kind: "popover", Content: openCodeForkPopover(store, agent.id) },
    });
  }
  const note = selectionNote(route?.selectionReason);
  if (note) {
    items.push({
      kind: "item",
      id: "selection-reason",
      title: `Started here: ${note.toLowerCase()}`,
      icon: "Info",
      disabled: true,
      behavior: { kind: "action", onPress() {} },
    });
  }
  if (stays) {
    items.push({
      kind: "item",
      id: "stays",
      title: `${FAMILY_LABEL[family]} conversations stay on their account; new agents follow your pick`,
      icon: "Info",
      disabled: true,
      behavior: { kind: "action", onPress() {} },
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
 * Menu usage lines; empty windows kept for alignment, none for accounts without usage reports. A
 * phone's list cuts a row to one line: `narrow` leaves out resets a day or more away of windows with room.
 */
export function usageLine(account: AccountView, now: number, narrow = false): string | null {
  const windows = shownWindows(account, now);
  const credits = account.status === "signed_out" ? null : (account.usage?.credits ?? null);
  const creditsText = credits ? ` · ${formatCredits(credits)}` : "";
  if (windows.length === 0) return reportsUsage(account) ? `5h – · 7d –${creditsText}` : null;
  return (
    windows
      .map(({ name, percent, resetsAt }) => {
        const left = formatCountdown(resetsAt, now);
        return `${name} ${formatPercent(percent)}${left && !(narrow && percent < 100 && left.includes("d")) ? ` ↻${left}` : ""}`;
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
    // A full window already indicates this.
    if (windows.some((usageWindow) => usageWindow.percent >= 100)) return account.label;
    // With no reading to say when, the limit's own end does.
    const until = windows.length > 0 ? null : formatCountdown(account.limitedUntil, now);
    return `${account.label} (limit reached${until ? ` ↻${until}` : ""})`;
  }
  // While new agents are spread by pace: how this account stands for the next one.
  if (account.pace) {
    const verdict = paceVerdict(account.pace, (state.nextAccount ?? state.pacedNext)?.[account.family] === account.id);
    return `${account.label} (${lowerFirst(verdict)})`;
  }
  return account.label;
}

/**
 * Account-wide limiting windows at `now`, excluding model limits like "Weekly · Opus". Omit
 * signed-out accounts' potentially stale readings. Past its reset, a window starts again from
 * nothing until the next reading.
 */
export function shownWindows(
  account: AccountView,
  now: number,
): { name: string; percent: number; resetsAt: string | null }[] {
  if (account.status === "signed_out" || !account.usage) return [];
  return account.usage.windows.filter(capsAccount).map((usageWindow) => ({
    name: shortWindowLabel(usageWindow.label),
    percent: usageWindow.resetsAt && Date.parse(usageWindow.resetsAt) <= now ? 0 : usageWindow.usedPercent,
    resetsAt: usageWindow.resetsAt,
  }));
}
