import type { PluginClientContext } from "@getpaseo/plugin/client";
import { describeReopen, isDisabled, limitedPick } from "../shared/format";
import { FAMILY_LABEL, type AccountView, type StateView } from "../shared/model";
import { setAgentAccount, setDefaultAccount, setNextAgentAccount } from "../shared/rpc";
import { finishAccountMove, stoppedWaiting, type ZeroSubStore } from "./store";
import { fold } from "../shared/text";

/** Command Center entries and the `/account` slash command. */
export function contributeCommands(client: PluginClientContext, store: ZeroSubStore): () => void {
  const removers: Array<() => void> = [];

  removers.push(
    client.addCommandCenterItem({
      id: "open-accounts",
      title: "Manage subscription accounts (Paseo Subscriptions)",
      icon: "Users",
      keywords: [
        "paseo-subscriptions",
        "claude",
        "chatgpt",
        "codex",
        "pi",
        "grok",
        "cursor",
        "account",
        "subscription",
        "login",
        "switch",
      ],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "accounts" });
      },
    }),
  );

  removers.push(
    client.addSlashCommand({
      name: "account",
      description: "Switch the subscription account this agent uses",
      argumentHint: "[name | default]",
      context: "agent",
      async onSubmit({ args, agent, openScreen }) {
        const state = await currentState(store);
        const family = state.providers[agent.provider];
        if (!family)
          throw new Error(`${agent.provider} agents don't use Claude, ChatGPT, Grok or Cursor subscription accounts.`);
        const query = args.trim();
        if (!query) {
          openScreen({ screenId: "accounts" });
          return;
        }
        const accounts = state.accounts.filter((account) => account.family === family);
        const move = (accountId: string | null, to: string) =>
          finishAccountMove(store.rpc(setAgentAccount, { agentId: agent.id, accountId }), to);
        if (/^default$/i.test(query)) {
          await move(null, accounts.find((account) => account.isDefault)?.label ?? "the default account");
          return;
        }
        const match = findAccount(accounts, query);
        if (!match) {
          const names = accounts.map((account) => account.label).join(", ");
          throw new Error(`No ${FAMILY_LABEL[family]} account matches "${query}". Accounts: ${names || "none"}.`);
        }
        if (match.status === "signed_out") {
          throw new Error(
            isDisabled(match)
              ? `${match.label} is disabled and signed out. Enable it and sign it in from Accounts first.`
              : `${match.label} is signed out. Sign it in from Accounts first.`,
          );
        }
        if (isDisabled(match)) throw new Error(`${match.label} is disabled. Enable it in Accounts first.`);
        if (match.status === "limited" && state.autoSwitch) throw new Error(limitedPick(match.label, match.ceilingHit));
        await move(match.id, match.label);
      },
    }),
  );

  // Command callbacks need current account usage, prices and settings.
  const canSelect = (a: AccountView) => a.status !== "signed_out" && !isDisabled(a);
  const fields = (a: AccountView) => ({
    id: a.id,
    family: a.family,
    label: a.label,
    email: a.email,
    isDefault: a.isDefault,
    pending: Boolean(a.nextAgentUntil),
    available: canSelect(a),
  });
  let previous: ReturnType<typeof fields>[] = [];
  const unchanged = (a: AccountView, i: number) => {
    const old = previous[i];
    return (
      old !== undefined &&
      a.id === old.id &&
      a.family === old.family &&
      a.label === old.label &&
      a.email === old.email &&
      a.isDefault === old.isDefault &&
      Boolean(a.nextAgentUntil) === old.pending &&
      canSelect(a) === old.available
    );
  };
  const dynamic: Array<() => void> = [];
  const syncDynamic = () => {
    const accounts = store.current.state?.accounts ?? [];
    if (accounts.length === previous.length && accounts.every(unchanged)) return;
    previous = accounts.map(fields);
    for (const remove of dynamic) remove();
    dynamic.length = 0;
    previous.forEach((account, index) => {
      const { pending, available } = account;
      // Cancel a pending pick regardless of account changes.
      if (pending || available) {
        dynamic.push(
          client.addCommandCenterItem({
            id: `next-agent-${index}`,
            title: pending
              ? `Cancel: next new ${FAMILY_LABEL[account.family]} agent on ${account.label}`
              : `Next new ${FAMILY_LABEL[account.family]} agent: use ${account.label}`,
            icon: pending ? "CircleX" : "SquarePlus",
            keywords: ["account", "next", "new agent", "workspace", account.email ?? "", account.family],
            context: "global",
            async onSelect() {
              await store.rpc(setNextAgentAccount, { accountId: account.id, enabled: !pending });
              await store.refresh();
            },
          }),
        );
      }
      if (account.isDefault || !available) return;
      dynamic.push(
        client.addCommandCenterItem({
          id: `default-${index}`,
          title: `Make ${account.label} the default ${FAMILY_LABEL[account.family]} account`,
          icon: "Star",
          keywords: ["account", "default", "switch", account.email ?? "", account.family],
          context: "global",
          async onSelect() {
            const summary = await store.rpc(setDefaultAccount, { accountId: account.id }).catch((error: unknown) => {
              if (stoppedWaiting(error)) return null;
              throw error;
            });
            if (summary?.failed.length) throw new Error(describeReopen(`${account.label} is now the default`, summary));
          },
        }),
      );
    });
  };
  const unsubscribe = store.subscribe(syncDynamic);
  syncDynamic();

  return () => {
    unsubscribe();
    for (const remove of dynamic) remove();
    for (const remove of removers) remove();
  };
}

async function currentState(store: ZeroSubStore): Promise<StateView> {
  if (!store.current.state) await store.refresh();
  const state = store.current.state;
  if (!state) throw new Error(store.current.error ?? "Accounts are not available yet.");
  return state;
}

export function findAccount(accounts: readonly AccountView[], query: string): AccountView | undefined {
  const needle = fold(query.trim());
  const exact = accounts.find((account) => fold(account.label) === needle || fold(account.email) === needle);
  if (exact) return exact;
  const prefix = accounts.filter(
    (account) => fold(account.label).startsWith(needle) || fold(account.email).startsWith(needle),
  );
  if (prefix.length === 1) return prefix[0];
  const partial = accounts.filter(
    (account) => fold(account.label).includes(needle) || fold(account.email).includes(needle),
  );
  return partial.length === 1 ? partial[0] : undefined;
}
