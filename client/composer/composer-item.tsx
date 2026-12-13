import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import * as paseoClient from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { View } from "react-native";
import {
  accountPeak,
  accountTitle,
  formatCredits,
  formatPercent,
  isDisabled,
  paceVerdict,
  pillText,
  selectionNote,
} from "../../shared/format";
import {
  ACCOUNT_METADATA_KEY,
  AGENT_METADATA_KEY,
  HAND_OFF,
  type AccountView,
  type StateView,
} from "../../shared/model";
import { fold } from "../../shared/text";
import { setAgentAccount } from "../../shared/rpc";
import { AccountPillButton } from "./account-pill-button";
import { watchControl } from "./control-visibility";
import { accountName, agentMenu, pillFace, usageLine } from "./pills";
import { finishAccountMove, useStore, type ZeroSubStore } from "../store";

export type ComboboxEntry = paseoUi.ComboboxItem;
type AccountOption = paseoUi.SelectProps["options"][number];

interface AccountChoices {
  value: string;
  options: AccountOption[];
  icon: string;
  /** The control's name Paseo shows as its label and tooltip and heads its list with: "Claude account". */
  title: string;
}

/** Route automatically for a draft, or follow the default for a running agent. */
export const FOLLOW = "follow";
/** The option that opens the Accounts screen. */
export const MANAGE = "manage";

/**
 * Before creation, offer accounts eligible for new agents. The first option leaves the choice open
 * and shows the resulting route. Return null for fewer than two accounts, a disabled account button,
 * unrouted providers or hosts lacking agent metadata support (a 0.16 app would fail to create the
 * agent on an older host).
 */
export function accountChoices(state: StateView, provider: string | null, chosen: unknown): AccountChoices | null {
  if (!state.showComposerPill || state.agentMetadata !== true || !provider) return null;
  const family = state.providers[provider];
  if (!family) return null;
  const accounts = state.accounts.filter((account) => account.family === family);
  if (accounts.length < 2) return null;
  const offered = accounts.filter((account) => takesAgents(state, account));

  const predicted = state.nextAccount
    ? accounts.find((account) => account.id === state.nextAccount?.[family])
    : (offered.find((account) => account.nextAgentUntil) ??
      offered.find((account) =>
        state.balanceNewAgents ? account.id === state.pacedNext?.[family] : account.isDefault,
      ));
  const picked = predicted?.nextAgentUntil && takesAgents(state, predicted);
  const strategy = !state.balanceNewAgents
    ? predicted && !predicted.isDefault
      ? "Default unavailable"
      : "Default account"
    : state.routingStrategy === "weighted"
      ? "Weighted rotation"
      : state.routingStrategy === "soonest"
        ? "Soonest reset"
        : "Available quota";
  const description = picked
    ? `One-time pick: ${predicted.label}`
    : predicted
      ? `${strategy} · Next: ${predicted.label}`
      : strategy;
  const options: AccountOption[] = [{ value: FOLLOW, label: "Automatic", description }];
  for (const account of offered) {
    options.push({
      value: account.id,
      label: account.label,
      description: detail(account, Boolean(state.balanceNewAgents && !picked && predicted === account)),
    });
  }
  // A choice no longer offered (the provider changed, or its account can't take agents now) reads as none.
  const value = options.some((option) => option.value === chosen) ? (chosen as string) : FOLLOW;
  return { value, options, icon: "CircleUserRound", title: accountTitle(family) };
}

/**
 * List the current account first, including the source during moves as on the account button. Note
 * starts due to a near weekly reset. Then list destinations, return to default and Accounts. Return
 * null for unrouted agents or single-account providers. Confirmations (banked reset, cross-provider
 * fork) keep the account button visible and remain there (see pills.ts).
 */
export function agentChoices(state: StateView, agentId: string): AccountChoices | null {
  const context = agentContext(state, agentId);
  return context ? choicesForAgent(state, context) : null;
}

function agentContext(state: StateView, agentId: string) {
  if (!state.showComposerPill) return null;
  const route = state.agents.find((entry) => entry.agentId === agentId);
  if (!route || route.inComposer === false) return null;
  const accounts = state.accounts.filter((account) => account.family === route.family);
  const current = accounts.find((account) => account.id === route.accountId);
  if (!current || accounts.length < 2) return null;
  const running = route.pendingAccountId
    ? state.accounts.find((account) => account.id === route.pendingAccountId)
    : undefined;
  const waiting = route.waiting ?? (state.canReopen ? "idle" : "restart");
  return { route, accounts, current, running, waiting } as const;
}

type AgentContext = NonNullable<ReturnType<typeof agentContext>>;

function choicesForAgent(
  state: StateView,
  { route, accounts, current, running, waiting }: AgentContext,
): AccountChoices {
  const { label } = pillText(current, running ?? null, waiting);
  const next = (account: AccountView) => (state.nextAccount ?? state.pacedNext)?.[account.family] === account.id;
  // Why the agent is on this account, as the button's menu says ("Started here: weekly reset was
  // near"), since with the control the button doesn't show for an agent not at a limit. Short: a
  // list cuts descriptions to one line. Replaces pacing's verdict on this account only; without
  // pacing the usage follows it.
  const options: AccountOption[] = [
    { value: current.id, label, description: detail(current, next(current), selectionNote(route.selectionReason)) },
  ];
  // Codex threads can't change accounts in place and continue in the task's tab for the account;
  // Grok conversations stay on theirs, so the others aren't offered.
  const stays = !route.movable && !HAND_OFF[route.family];
  for (const account of accounts) {
    if (stays || account === current || !takesAgents(state, account)) continue;
    options.push({
      value: account.id,
      label: route.movable
        ? account.label
        : route.family === "antigravity"
          ? `Switch to ${account.label}`
          : `Continue on ${account.label}`,
      description: detail(account, next(account)),
    });
  }
  if (route.pinned && route.movable) {
    const fallback = accounts.find((account) => account.isDefault);
    options.push({ value: FOLLOW, label: fallback ? `Follow default (${fallback.label})` : "Follow default" });
  }
  options.push({ value: MANAGE, label: "Manage accounts…" });
  return {
    value: current.id,
    options,
    icon: current.status === "limited" ? "CircleAlert" : "CircleUserRound",
    title: accountTitle(route.family),
  };
}

/** Usage and reset times for the combobox, in the same order as the plain Select. */
function entriesForAgent(state: StateView, context: AgentContext, now: number, inSheet: boolean): ComboboxEntry[] {
  const { accounts, current, route } = context;
  const choices = choicesForAgent(state, context);
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const entries: ComboboxEntry[] = [];
  for (const option of choices.options) {
    if (inSheet && option.value === MANAGE) continue;
    const account = byId.get(option.value);
    // The way back to the default and the Accounts screen, and the agent's own while moving,
    // naming both accounts as the button does.
    if (!account || (account === current && route.pendingAccountId)) {
      entries.push({ id: option.value, label: option.label });
      continue;
    }
    const name = accountName(state, account, now);
    const reason = account === current ? selectionNote(route.selectionReason) : undefined;
    const description = [reason, usageLine(account, now)].filter(Boolean).join(" · ");
    entries.push({
      id: option.value,
      label:
        account === current || route.movable
          ? name
          : route.family === "antigravity"
            ? `Switch to ${name}`
            : `Continue on ${name}`,
      ...(description ? { description } : {}),
    });
  }
  return entries;
}

/** As routing takes them: an account at its limit only with automatic switching off. */
function takesAgents(state: StateView, account: AccountView): boolean {
  return account.status !== "signed_out" && !isDisabled(account) && !(state.autoSwitch && account.status === "limited");
}

function detail(account: AccountView, next: boolean, lead?: string): string | undefined {
  // The one-time pick or start reason takes precedence over pacing.
  if (account.pace && account.status !== "limited") return lead ?? paceVerdict(account.pace, next);
  const parts = lead ? [lead] : [];
  if (account.status === "limited") parts.push(account.ceilingHit ? "Quota maximum reached" : "Limit reached");
  else {
    // A full window of one model only (Claude's "Weekly · Opus") isn't the account's room.
    const peak = account.usage ? accountPeak(account.usage.windows) : null;
    if (peak) parts.push(`${formatPercent(peak.usedPercent)} used`);
    const credits = account.usage?.credits;
    if (peak && credits) parts.push(formatCredits(credits));
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Every composer uses this Account control. New tabs and New workspace pass the starting account to
 * routing via creation metadata. After the first message the same control shows and moves the
 * account. Paseo identifies running agents only by metadata, so show nothing until the daemon writes
 * the agent ID (see `AGENT_METADATA_KEY`).
 *
 * `added` tells the account button when to yield (see pills.ts). With `keepComposerPill`, yield only
 * while a running agent's control reports visible (see `useControlShown`).
 */
export function contributeComposerItem(
  client: PluginClientContext,
  store: ZeroSubStore,
): { added: boolean; stop(): void } {
  const none = { added: false, stop() {} };
  const { useComposer } = paseoClient;
  const { Select, Combobox } = paseoUi;
  if (typeof client.addComposerItem !== "function" || typeof useComposer !== "function" || !Select) return none;

  const move = (state: StateView, agentId: string, current: string, value: string): void | Promise<void> => {
    if (value === MANAGE) return client.openScreen({ screenId: "accounts" });
    if (value === current) return;
    const accountId = value === FOLLOW ? null : value;
    const family = state.agents.find((entry) => entry.agentId === agentId)?.family;
    const to = state.accounts.find((account) =>
      accountId ? account.id === accountId : account.family === family && account.isDefault,
    );
    return finishAccountMove(store.rpc(setAgentAccount, { agentId, accountId }), to?.label ?? "the default account");
  };

  // biome-ignore lint/correctness/noComponentHookFactories: Registration creates this control once per plugin activation.
  const AgentControl = ({
    state,
    context,
    provider,
    host,
  }: {
    state: StateView;
    context: AgentContext;
    provider: string | null;
    host: PluginHostProps;
  }) => {
    const { route, current, running, waiting } = context;
    const agentId = route.agentId;
    const web = host.layout.platform === "web";
    const { ref, inSheet, onLayout } = useControlShown(agentId, web);
    const customPill = state.keepComposerPill && web && !host.layout.compact && !inSheet;
    const Menu = useMemo(
      () => (customPill && provider ? agentMenu(client, store, { id: agentId, provider }) : null),
      [agentId, provider, customPill],
    );
    // As the account button shows it. On the web off a phone: the button itself, a usage pill opening
    // the button's menu above it (Paseo's lists allow one line per entry). On a phone, where the
    // control is only in the composer's sheet: a usage list, not a menu over the sheet. Native apps
    // get the list even when not compact (tablet, landscape phone): the pill's menu needs
    // `position: fixed`, which only React Native for the web has.
    const icon = current.status === "limited" ? "CircleAlert" : "CircleUserRound";
    let control: ReactElement;
    // In the composer's sheet (a dialog of Paseo's), the list below too: see `inDialog`.
    if (Menu) {
      const face = pillFace(current, running, waiting, Date.now());
      control = (
        <AccountPillButton
          host={host}
          agentId={agentId}
          title={face.title}
          icon={icon}
          label={face.label}
          Menu={Menu}
        />
      );
    } else if (state.keepComposerPill && Combobox) {
      const now = Date.now();
      const { label } = pillFace(current, running, waiting, now);
      let entries: ComboboxEntry[] | undefined;
      control = (
        <Combobox
          title={accountTitle(route.family)}
          icon={icon}
          value={{ id: current.id, label }}
          search={async ({ query }) => {
            entries ??= entriesForAgent(state, context, now, inSheet);
            return matching(entries, query);
          }}
          onSelect={({ item }) => move(state, agentId, current.id, item.id)}
        />
      );
    } else {
      const choices = choicesForAgent(state, context);
      control = (
        <Select
          title={choices.title}
          icon={choices.icon}
          value={choices.value}
          options={inSheet ? choices.options.filter((item) => item.value !== MANAGE) : choices.options}
          onValueChange={({ value }) => move(state, agentId, current.id, value)}
        />
      );
    }
    return (
      <View ref={web ? ref : undefined} collapsable={!web} onLayout={web ? onLayout : undefined}>
        {control}
      </View>
    );
  };

  // biome-ignore lint/correctness/noComponentHookFactories: The host registers this component once per plugin activation.
  const AccountItem = (host: PluginHostProps) => {
    const composer = useComposer();
    const { state } = useStore(store);
    if (!state) return null;
    if (composer.context === "agent") {
      const agentId = composer.agent.metadata[AGENT_METADATA_KEY];
      const context = typeof agentId === "string" ? agentContext(state, agentId) : null;
      if (!context) return null;
      return <AgentControl state={state} context={context} provider={composer.agent.provider} host={host} />;
    }
    const choices = accountChoices(state, composer.agent.provider, composer.agent.metadata[ACCOUNT_METADATA_KEY]);
    if (!choices) return null;
    return (
      <Select
        title={choices.title}
        icon={choices.icon}
        value={choices.value}
        options={choices.options}
        onValueChange={({ value }) => composer.setMetadata({ [ACCOUNT_METADATA_KEY]: value === FOLLOW ? null : value })}
      />
    );
  };

  try {
    return { added: true, stop: client.addComposerItem({ id: "account", Component: AccountItem }) };
  } catch (error) {
    console.warn("[Paseo Subscriptions] could not add the account control to composers", error);
    return none;
  }
}

/** How often a mounted control checks whether it's on screen: Paseo moves it without telling. */
const VISIBILITY_CHECK_MS = 500;

/**
 * Report visibility and sheet placement for this mount of `agentId`'s control (see
 * control-visibility.ts). Narrow composers hide the toolbar control and move it to the sheet. Show
 * the account button only where the control is hidden.
 */
function useControlShown(agentId: string, web: boolean) {
  const ref = useRef<View>(null);
  const watch = useRef<{ check(): void } | null>(null);
  const [inSheet, setInSheet] = useState(false);
  useEffect(() => {
    if (!web) return;
    const watcher = watchControl(agentId, () => ref.current, setInSheet, VISIBILITY_CHECK_MS);
    watch.current = watcher;
    return () => {
      watch.current = null;
      watcher.stop();
    };
  }, [agentId, web]);
  // Laid out again as its tab comes into view or leaves it: checked then, not only on the timer.
  const onLayout = useCallback(() => watch.current?.check(), []);
  return { ref, inSheet, onLayout };
}

/** Remaining entries for `query` (NFC-folded, so NFD typing finds NFC labels and reverse), all for none. */
export function matching(entries: readonly ComboboxEntry[], query: string): ComboboxEntry[] {
  const wanted = fold(query.trim());
  if (!wanted) return [...entries];
  return entries.filter((entry) => fold(`${entry.label} ${entry.description ?? ""}`).includes(wanted));
}
