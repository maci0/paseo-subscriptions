import { required } from "../shared/required.test-support";
import { describe, expect, it, vi } from "vitest";
import type { AccountView, StateView } from "../shared/model";
import { setNextAgentAccount } from "../shared/rpc";
import { contributeCommands } from "./commands";

function account(status: AccountView["status"], nextAgentUntil: string | null): AccountView {
  return {
    id: "claude-hello",
    family: "claude",
    label: "hello",
    kind: "managed",
    email: null,
    plan: null,
    organization: null,
    status,
    disabled: status === "disabled",
    isDefault: false,
    nextAgentUntil,
    limitedUntil: null,
    usage: null,
    agentCount: 0,
    home: null,
    auth: "subscription",
    api: null,
    apiEditable: false,
    proxy: null,
    proxyEditable: false,
    proxyBlocked: null,
    inheritedProxy: null,
    proxyFile: null,
    proxyFollowers: [],
    launcher: null,
    egress: null,
    externalHome: false,
    sessionsShared: null,
    moving: null,
    pace: null,
    azure: null,
    bedrock: null,
    apiError: null,
  };
}

/** Command Center entries for these accounts and their RPCs. */
function commandCenter(accounts: AccountView[]) {
  const items: Array<{ title: string; onSelect(): unknown }> = [];
  const client = {
    addCommandCenterItem: (item: (typeof items)[number]) => {
      items.push(item);
      return () => void items.splice(items.indexOf(item), 1);
    },
    addSlashCommand: () => () => undefined,
  };
  const state: StateView = {
    version: 1,
    accounts,
    agents: [],
    logins: [],
    providers: {},
    canReopen: false,
    browserSignIn: true,
    showComposerPill: false,
    keepComposerPill: true,
    openCodeAvailable: false,
    autoSwitch: true,
    autoContinue: true,
    warnings: [],
    launchers: null,
    piLaunchers: null,
    piHomes: null,
    claudeHomes: null,
  };
  const rpc = vi.fn(async () => ({ until: null }));
  let sync!: () => void;
  const store = {
    current: { state, error: null, updatedAt: 0 },
    subscribe: (listener: () => void) => {
      sync = listener;
      return () => undefined;
    },
    rpc,
    refresh: async () => undefined,
  };
  contributeCommands(client as never, store as never);
  return { items, rpc, sync };
}

describe("next new agent commands", () => {
  it("keeps commands through usage changes and updates them on rename or removal", () => {
    const accounts = [account("ready", null)];
    const { items, sync } = commandCenter(accounts);
    const pick = items[1];
    accounts[0] = { ...account("limited", null), agentCount: 2 };
    sync();
    expect(items[1]).toBe(pick);
    accounts[0].label = "work";
    sync();
    expect(items[1]?.title).toContain("use work");
    accounts.pop();
    sync();
    expect(items).toHaveLength(1);
  });

  it("keep the cancel entry of a waiting pick, whatever has become of its account", async () => {
    for (const status of ["ready", "limited", "signed_out", "disabled"] as const) {
      const { items, rpc } = commandCenter([account(status, "2026-11-13T12:10:00.000Z")]);
      const cancel = items.filter((item) => item.title === "Cancel: next new Claude agent on hello");
      expect(cancel, status).toHaveLength(1);
      await required(cancel[0]).onSelect();
      expect(rpc, status).toHaveBeenCalledWith(setNextAgentAccount, { accountId: "claude-hello", enabled: false });
    }
  });

  it("offer a pick only on accounts that can take agents", () => {
    const titles = (status: AccountView["status"]) =>
      commandCenter([account(status, null)]).items.map((item) => item.title);
    expect(titles("ready")).toContain("Next new Claude agent: use hello");
    expect(titles("limited")).toContain("Next new Claude agent: use hello");
    for (const status of ["signed_out", "disabled"] as const) {
      expect(
        titles(status).filter((title) => title.includes("next new") || title.startsWith("Next new")),
        status,
      ).toEqual([]);
    }
  });
});
