import type { PluginClientContext } from "@getpaseo/plugin/client";
import { describe, expect, it, vi } from "vitest";
import type { AccountView, StateView } from "../shared/model";
import { required } from "../shared/required.test-support";
import { setNextAgentAccount } from "../shared/rpc";
import { contributeCommands, findAccount } from "./commands";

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
  const addSlashCommand = vi.fn<PluginClientContext["addSlashCommand"]>(() => () => undefined);
  const client = {
    addCommandCenterItem: (item: (typeof items)[number]) => {
      items.push(item);
      return () => void items.splice(items.indexOf(item), 1);
    },
    addSlashCommand,
  };
  const state: StateView = {
    version: 1,
    accounts,
    agents: [],
    logins: [],
    providers: { claude: "claude" },
    canReopen: false,
    browserSignIn: true,
    showComposerPill: false,
    keepComposerPill: true,
    openCodeAvailable: false,
    autoSwitch: false,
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
  return { items, rpc, sync, slash: required(addSlashCommand.mock.calls[0]?.[0]) };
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

  it("hides picks and default changes at a quota maximum, but keeps cancellation", () => {
    const limited = { ...account("limited", null), ceilingHit: true };
    expect(commandCenter([limited]).items).toHaveLength(1);
    const pending = { ...limited, nextAgentUntil: "2026-11-13T12:10:00.000Z" };
    expect(
      commandCenter([pending])
        .items.map((item) => item.title)
        .slice(1),
    ).toEqual(["Cancel: next new Claude agent on hello"]);
  });
});

describe("/account matching", () => {
  it("prioritizes exact names and requires an email to identify a single account", () => {
    const email = "team@example.test";
    const work = { ...account("ready", null), email, label: "Work" };
    const named = { ...account("ready", null), label: email };
    expect(findAccount([work, named], email)).toBe(named);
    expect(findAccount([work], email)).toBe(work);
    expect(findAccount([work, { ...work, label: "Home" }], email)).toBeUndefined();
    expect(findAccount([work, { ...work, label: "WORK" }], "work")).toBeUndefined();
    expect(findAccount([named], "\u200b")).toBeUndefined();
  });

  it("refuses a quota maximum with automatic switching off", async () => {
    const { slash, rpc } = commandCenter([{ ...account("limited", null), ceilingHit: true }]);
    await expect(
      slash.onSubmit({ args: "hello", agent: { id: "agent", provider: "claude" } } as never),
    ).rejects.toThrow("hello reached its quota maximum");
    expect(rpc).not.toHaveBeenCalled();
  });
});
