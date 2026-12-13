import { type PluginClientContext, type PluginHostProps, useComposer } from "@getpaseo/plugin/client";
import { Action, Combobox, type ComboboxItem, Select, type SelectProps } from "@getpaseo/plugin/client/ui";
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  type AccountView,
  AGENT_METADATA_KEY,
  HAND_OFF,
  OPENCODE_PROVIDER,
  type StateView,
} from "../../shared/model";
import { setAgentAccount } from "../../shared/rpc";
import { fold } from "../../shared/text";
import { describe, finishAccountMove, useStore, type ZeroSubStore } from "../store";
import { AccountPillButton } from "./account-pill-button";
import { watchControl } from "./control-visibility";
import { accountName, agentMenu, pillFace, usageLine } from "./pills";

export type ComboboxEntry = ComboboxItem;
type AccountOption = SelectProps["options"][number];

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

/** A lone Pi account can also supply a model missing from the host catalog. */
export function accountChoices(state: StateView, provider: string | null, chosen: unknown): AccountChoices | null {
  if (!state.showComposerPill || state.agentMetadata !== true || !provider) return null;
  const family = state.providers[provider];
  if (!family) return null;
  const accounts = state.accounts.filter((account) => account.family === family);
  if (accounts.length < 2 && !(family === "pi" && accounts[0]?.vertex?.model && takesAgents(state, accounts[0])))
    return null;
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
      description:
        (family === "pi" && account.vertex?.model) ||
        detail(account, Boolean(state.balanceNewAgents && !picked && predicted === account)),
    });
  }
  // A choice no longer offered (the provider changed, or its account can't take agents now) reads as none.
  const value = options.some((option) => option.value === chosen) ? (chosen as string) : FOLLOW;
  return { value, options, icon: "CircleUserRound", title: accountTitle(family) };
}

/** Current account first, then switch destinations; null for unrouted/single-account agents. */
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

/** A provider limit allows picks with automatic switching off. A quota maximum still blocks them. */
function takesAgents(state: StateView, account: AccountView): boolean {
  return (
    account.status !== "signed_out" &&
    !isDisabled(account) &&
    !account.ceilingHit &&
    !(state.autoSwitch && account.status === "limited")
  );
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

/** The Account control for every composer; nothing until the daemon writes the agent ID. */
export function contributeComposerItem(
  client: PluginClientContext,
  store: ZeroSubStore,
): { added: boolean; stop(): void } {
  const none = { added: false, stop() {} };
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
    const { provider, model, metadata } = composer.agent;
    if (provider === OPENCODE_PROVIDER && state.showComposerPill) {
      const profile = state.accounts.find(
        (a) => a.vertex?.openCode && a.vertex.model && a.status !== "limited" && takesAgents(state, a),
      );
      const shortcut = profile?.vertex?.model;
      if (!profile || !shortcut) return null;
      const id = `google-vertex/${shortcut}`;
      return (
        <Action
          icon="Cloud"
          title={`${profile.label} · ${shortcut}`}
          disabled={model === id}
          onPress={() => composer.setModel(id)}
        />
      );
    }
    const choices = accountChoices(state, provider, metadata[ACCOUNT_METADATA_KEY]);
    if (!choices) return null;
    return (
      <Select
        title={choices.title}
        icon={choices.icon}
        value={choices.value}
        options={choices.options}
        onValueChange={async ({ value }) => {
          const shortcut =
            provider && state.providers[provider] === "pi" && state.accounts.find((a) => a.id === value)?.vertex?.model;
          if (shortcut) await composer.setModel(`google-vertex/${shortcut}`);
          await composer.setMetadata({ [ACCOUNT_METADATA_KEY]: value === FOLLOW ? null : value });
        }}
      />
    );
  };

  try {
    return { added: true, stop: client.addComposerItem({ id: "account", Component: AccountItem }) };
  } catch (error) {
    console.warn("[Paseo Subscriptions] could not add the account control to composers", describe(error));
    return none;
  }
}

/** How often a mounted control checks whether it's on screen: Paseo moves it without telling. */
const VISIBILITY_CHECK_MS = 500;

/**
 * Report visibility and sheet placement for this mount (control-visibility.ts). Narrow composers
 * hide the toolbar control into the sheet; show the account button only where it is hidden.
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
