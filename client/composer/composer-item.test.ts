import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_METADATA_KEY,
  type AccountView,
  AGENT_METADATA_KEY,
  type AgentRoute,
  type PaceView,
  type StateView,
} from "../../shared/model";
import { required } from "../../shared/required.test-support";
import { setAgentAccount } from "../../shared/rpc";
import type { ZeroSubStore } from "../store";
import { accountChoices, type ComboboxEntry, contributeComposerItem, FOLLOW, MANAGE, matching } from "./composer-item";

const app = vi.hoisted(() => ({ useComposer: (): unknown => ({}), compact: true, platform: "web" }));
const useMinute = vi.hoisted(() => vi.fn());
vi.mock("../minute", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../minute")>()),
  useMinute,
}));
vi.mock("@getpaseo/plugin/client", () => ({ useComposer: () => app.useComposer() }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Action: "Action",
  Icon: "Icon",
  Select: "Select",
  Combobox: "Combobox",
}));
// Drawn with React Native's own views; here it's the element the control comes down to.
vi.mock("./account-pill-button", () => ({ AccountPillButton: "AccountPillButton" }));
// A running agent's control sits in a view that checks whether it's on screen; called here as a plain
// function, hooks do nothing, and `render` below unwraps it to the Select.
vi.mock("react-native", () => ({ Platform: { OS: "web" }, View: "View" }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useRef: () => ({ current: null }),
  useEffect: () => undefined,
  useState: <T>(initial: T) => [initial, () => undefined],
  useMemo: <T>(make: () => T) => make(),
  useCallback: <T>(callback: T) => callback,
}));
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  useStore: (store: { state: StateView | null }) => ({ state: store.state }),
}));

function account(id: string, fields: Partial<AccountView> = {}): AccountView {
  return {
    id,
    family: "claude",
    label: id,
    kind: "managed",
    email: null,
    plan: null,
    organization: null,
    status: "ready",
    disabled: false,
    sessionsShared: null,
    isDefault: false,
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
    moving: null,
    pace: null,
    azure: null,
    bedrock: null,
    apiError: null,
    ...fields,
  };
}

const used = (usedPercent: number): AccountView["usage"] => ({
  fetchedAt: "2026-11-09T12:00:00Z",
  windows: [{ id: "five_hour", label: "5-hour", usedPercent, resetsAt: null }],
  error: null,
  cached: false,
  resets: null,
  credits: null,
});

function view(accounts: AccountView[], fields: Partial<StateView> = {}): StateView {
  return {
    version: 1,
    accounts,
    agents: [],
    logins: [],
    providers: { claude: "claude", "claude-team": "claude", codex: "codex" },
    browserSignIn: true,
    launchers: null,
    piLaunchers: null,
    piHomes: null,
    claudeHomes: null,
    showComposerPill: true,
    keepComposerPill: true,
    openCodeAvailable: false,
    autoSwitch: true,
    autoContinue: true,
    warnings: [],
    ...fields,
  };
}

const paced = (fields: Partial<PaceView>): PaceView => ({
  fiveHourUsed: 0,
  fiveHourProjected: 0,
  pendingFiveHour: 0,
  weeklyUsed: 0,
  pendingWeekly: 0,
  weekElapsed: 50,
  pending: 0,
  gated: false,
  ...fields,
});

const main = account("main", { isDefault: true, usage: used(42) });
const work = account("work", { usage: used(7) });
const home = account("home");

describe("the accounts a composer without an agent offers", () => {
  it("lists automatic routing first, then every eligible account", () => {
    expect(accountChoices(view([work, main, home]), "claude", undefined)).toEqual({
      icon: "CircleUserRound",
      title: "Claude account",
      value: FOLLOW,
      options: [
        { value: FOLLOW, label: "Automatic", description: "Default account · next: main" },
        { value: "work", label: "work", description: "7% used" },
        { value: "main", label: "main", description: "42% used" },
        { value: "home", label: "home", description: undefined },
      ],
    });
  });

  it("shows the account that was chosen, also for a profile of the provider", () => {
    expect(accountChoices(view([main, work]), "claude", "work")?.value).toBe("work");
    expect(accountChoices(view([main, work]), "claude-team", "work")?.value).toBe("work");
  });

  it("reads a choice it doesn't offer as none", () => {
    const state = view([main, work, account("chatgpt", { family: "codex" }), account("out", { status: "signed_out" })]);
    for (const chosen of ["gone", "chatgpt", "out", "", 7, null, { id: "work" }]) {
      expect(accountChoices(state, "claude", chosen)?.value, String(chosen)).toBe(FOLLOW);
    }
  });

  it("offers nothing without a second account, with the account button off, or for a provider Paseo Subscriptions doesn't route", () => {
    expect(accountChoices(view([main]), "claude", undefined)).toBeNull();
    expect(accountChoices(view([main, account("chatgpt", { family: "codex" })]), "claude", undefined)).toBeNull();
    expect(accountChoices(view([main, work], { showComposerPill: false }), "claude", undefined)).toBeNull();
    expect(accountChoices(view([main, work]), "opencode", undefined)).toBeNull();
    expect(accountChoices(view([main, work]), null, undefined)).toBeNull();
  });

  it("leaves out accounts that can't take a new agent", () => {
    const state = view([
      main,
      work,
      account("out", { status: "signed_out" }),
      account("off", { status: "disabled" }),
      account("full", { status: "limited" }),
      account("capped", { status: "limited", ceilingHit: true }),
    ]);
    expect(accountChoices(state, "claude", undefined)?.options.map((option) => option.value)).toEqual([
      FOLLOW,
      "main",
      "work",
    ]);
    // With automatic switching off, an agent may start on an account at its limit.
    const manual = accountChoices({ ...state, autoSwitch: false }, "claude", "full");
    expect(manual?.value).toBe("full");
    expect(manual?.options.at(-1)).toEqual({ value: "full", label: "full", description: "Limit reached" });
  });

  it("counts a window as empty once it has reset, as the pill does, and leaves one model's window out", () => {
    vi.useFakeTimers({ now: Date.parse("2026-11-09T15:00:00Z") });
    const resetAt = (hour: number, percent: number): AccountView["usage"] => ({
      ...required(used(percent)),
      windows: [
        { id: "five_hour", label: "5-hour", usedPercent: percent, resetsAt: `2026-11-09T${hour}:00:00Z` },
        { id: "seven_day", label: "Weekly", usedPercent: 12, resetsAt: "2026-11-12T00:00:00Z" },
        { id: "seven_day_opus", label: "Weekly · Opus", usedPercent: 100, resetsAt: "2026-11-12T00:00:00Z" },
      ],
    });
    try {
      const state = view([
        account("main", { isDefault: true, usage: resetAt(14, 100) }),
        account("work", { usage: resetAt(16, 60) }),
      ]);
      expect(accountChoices(state, "claude", undefined)?.options.map((option) => option.description)).toEqual([
        "Default account · next: main",
        "12% used",
        "60% used",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says Automatic when new agents are spread, or the default can't take one, and lists every account", () => {
    const automatic = { value: FOLLOW, label: "Automatic", description: "Available quota" };
    expect(accountChoices(view([main, work], { balanceNewAgents: true }), "claude", undefined)?.options).toEqual([
      automatic,
      { value: "main", label: "main", description: "42% used" },
      { value: "work", label: "work", description: "7% used" },
    ]);
    const full = account("main", { isDefault: true, status: "limited" });
    const state = view([full, work, home], { nextAccount: { claude: "work" } });
    expect(accountChoices(state, "claude", undefined)?.options).toEqual([
      { value: FOLLOW, label: "Automatic", description: "Default unavailable · next: work" },
      { value: "work", label: "work", description: "7% used" },
      { value: "home", label: "home", description: undefined },
    ]);
  });

  it.each([
    ["usage", "Available quota"],
    ["weighted", "Weighted rotation"],
    ["soonest", "Soonest reset"],
  ] as const)("names the %s routing strategy and its predicted account", (routingStrategy, label) => {
    const state = view([main, work], {
      balanceNewAgents: true,
      routingStrategy,
      pacedNext: { claude: "main" },
      nextAccount: { claude: "work" },
    });
    expect(accountChoices(state, "claude", undefined)?.options[0]?.description).toBe(`${label} · next: work`);
  });

  it("puts the next-new-agent pick first, ahead of spreading and the default", () => {
    const picked = account("work", { nextAgentUntil: "2026-11-09T12:10:00Z", usage: used(7) });
    for (const balanceNewAgents of [false, true]) {
      const choices = accountChoices(view([main, picked], { balanceNewAgents }), "claude", "work");
      expect(choices?.value).toBe("work");
      expect(choices?.options).toEqual([
        { value: FOLLOW, label: "Automatic", description: "One-time pick: work" },
        { value: "main", label: "main", description: "42% used" },
        { value: "work", label: "work", description: "7% used" },
      ]);
    }
  });
});

const pacedMain = account("main", {
  isDefault: true,
  usage: used(72),
  pace: paced({
    fiveHourUsed: 72,
    fiveHourProjected: 91,
    weeklyUsed: 60,
    pending: 1,
    pendingFiveHour: 10,
    gated: true,
  }),
});
const pacedWork = account("work", {
  usage: used(7),
  pace: paced({ fiveHourUsed: 7, fiveHourProjected: 12, weeklyUsed: 20 }),
});

describe("pacing in the menu", () => {
  const spreading = (accounts: AccountView[], fields: Partial<StateView> = {}) =>
    view(accounts, { balanceNewAgents: true, pacedNext: { claude: "work" }, ...fields });

  it("shows pacing on each account while spreading", () => {
    expect(accountChoices(spreading([pacedMain, pacedWork]), "claude", undefined)?.options).toEqual([
      { value: FOLLOW, label: "Automatic", description: "Available quota · next: work" },
      { value: "main", label: "main", description: "Held back: busy hour" },
      { value: "work", label: "work", description: "Picks next" },
    ]);
  });

  it("says Limit reached for a limited account even while spreading", () => {
    const full = account("work", { status: "limited" });
    expect(
      accountChoices(spreading([pacedMain, full], { autoSwitch: false }), "claude", undefined)?.options.at(-1)
        ?.description,
    ).toBe("Limit reached");
  });

  it("keeps Automatic's usual text when the paced account isn't offered", () => {
    const out = account("work", { status: "signed_out" });
    const third = account("home");
    expect(accountChoices(spreading([pacedMain, out, third]), "claude", undefined)?.options[0]?.description).toBe(
      "Available quota",
    );
  });

  it("keeps the one-time pick first, as the pick, and doesn't say Picks next on another account", () => {
    const picked = account("main", {
      isDefault: true,
      nextAgentUntil: "2026-11-09T12:10:00Z",
      pace: paced({ fiveHourUsed: 5, fiveHourProjected: 6 }),
    });
    const options = accountChoices(spreading([picked, pacedWork]), "claude", undefined)?.options;
    expect(options?.[0]).toMatchObject({ label: "Automatic", description: "One-time pick: main" });
    expect(options?.[2]?.description).toBe("Room to spare");
  });
});

interface Item {
  id: string;
  Component: (props: unknown) => ReactElement<Record<string, unknown>> | null;
}

/** The app as `contributeComposerItem` sees it, and the composer its item sits in. */
function setUp(
  state: StateView | null,
  composer: { context: string; provider?: string | null; metadata?: Record<string, unknown> },
) {
  const items: Item[] = [];
  const removed: string[] = [];
  const setMetadata = vi.fn(async (_patch: Record<string, string | null>) => undefined);
  const setModel = vi.fn(async (_id: string) => undefined);
  const moved = { reopened: ["agent-1"], deferred: [], failed: [], pending: [], continuedIn: null };
  const rpc = vi.fn(async (_contract: unknown, _input: unknown): Promise<unknown> => moved);
  const openScreen = vi.fn();
  app.useComposer = () => ({
    context: composer.context,
    agent: { provider: composer.provider ?? "claude", metadata: composer.metadata ?? {} },
    setModel,
    setMetadata,
  });
  const client = {
    openScreen,
    addComposerItem(item: Item) {
      items.push(item);
      return () => removed.push(item.id);
    },
  } as unknown as PluginClientContext;
  const control = contributeComposerItem(client, { state, rpc } as unknown as ZeroSubStore);
  return {
    items,
    removed,
    setModel,
    setMetadata,
    rpc,
    openScreen,
    control,
    render: () => unwrap(required(items[0]).Component(host())),
  };
}

/** What Paseo hands a composer item: a phone's composer is compact. */
function host() {
  return { theme: {}, host: { id: "local", label: "local" }, layout: { compact: app.compact, platform: app.platform } };
}

/** The Select a rendered control comes down to, past the components and the view around it. */
function unwrap(element: ReactElement<Record<string, unknown>> | null): ReactElement<Record<string, unknown>> | null {
  let current = element;
  while (current && typeof current.type === "function")
    current = (current.type as (props: unknown) => typeof current)(current.props);
  if (current?.type === "View") current = [current.props.children].flat().find(Boolean) as typeof current;
  return current;
}

describe("the account control for an agent that doesn't exist yet", () => {
  it("redraws every minute, so its times keep up while the state stays the same", () => {
    useMinute.mockClear();
    setUp(view([main, work]), { context: "draft" }).render();
    expect(useMinute).toHaveBeenCalled();
  });

  it("is added once and removed with the plugin", () => {
    const { items, removed, control } = setUp(view([main, work]), { context: "draft" });
    expect(items.map((item) => item.id)).toEqual(["account"]);
    expect(control.added).toBe(true);
    control.stop();
    expect(removed).toEqual(["account"]);
  });

  it("carries on without it when the app refuses the item", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = {
      addComposerItem() {
        throw new Error("Duplicate composer item");
      },
    } as unknown as PluginClientContext;
    const control = contributeComposerItem(client, { state: null } as unknown as ZeroSubStore);
    expect(control.added).toBe(false);
    expect(() => control.stop()).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("shows in a new agent's tab and on the New workspace screen, and for a running agent only once it knows which", () => {
    for (const context of ["draft", "new-workspace"]) {
      const element = setUp(view([main, work]), { context, metadata: { [ACCOUNT_METADATA_KEY]: "work" } }).render();
      expect(element?.type, context).toBe("Select");
      expect(element?.props, context).toMatchObject({
        title: "Claude account",
        icon: "CircleUserRound",
        value: "work",
      });
      expect(
        (required(element).props.options as { value: string }[]).map((option) => option.value),
        context,
      ).toEqual([FOLLOW, "main", "work"]);
    }
    expect(setUp(view([main, work]), { context: "agent" }).render()).toBeNull();
  });

  it("is named for the provider whose accounts it lists, a profile of it included", () => {
    const state = view([
      main,
      work,
      account("a", { family: "codex", isDefault: true }),
      account("b", { family: "codex" }),
    ]);
    expect(setUp(state, { context: "draft", provider: "codex" }).render()?.props.title).toBe("ChatGPT account");
    expect(setUp(state, { context: "new-workspace", provider: "claude-team" }).render()?.props.title).toBe(
      "Claude account",
    );
  });

  it("shows nothing until the accounts are known, or when there's nothing to choose", () => {
    expect(setUp(null, { context: "draft" }).render()).toBeNull();
    expect(setUp(view([main]), { context: "draft" }).render()).toBeNull();
    expect(setUp(view([main, work]), { context: "draft", provider: "opencode" }).render()).toBeNull();
  });

  it("names the chosen account in the new agent's metadata, and takes it out again for the first choice", async () => {
    const { render, setMetadata } = setUp(view([main, work]), { context: "draft" });
    const change = required(render()).props.onValueChange as (event: { value: string }) => Promise<void>;
    await change({ value: "work" });
    expect(setMetadata).toHaveBeenLastCalledWith({ [ACCOUNT_METADATA_KEY]: "work" });
    await change({ value: FOLLOW });
    expect(setMetadata).toHaveBeenLastCalledWith({ [ACCOUNT_METADATA_KEY]: null });
  });

  it("makes a Vertex model missing from the catalog selectable only on the opted-in providers", async () => {
    const vertex = { project: "example-project", region: "global", openCode: true, model: "gemini-test" };
    const profile = account("vertex", { family: "pi", vertex, auth: "api" });
    const state = view([profile], { providers: { pi: "pi", customPi: "pi" } });
    const pi = setUp(state, { context: "draft", provider: "pi" });
    const select = required(pi.render()).props.onValueChange as (event: { value: string }) => Promise<void>;
    await select({ value: "vertex" });
    expect(pi.setModel).toHaveBeenCalledWith("google-vertex/gemini-test");
    expect(pi.setMetadata).toHaveBeenCalledWith({ [ACCOUNT_METADATA_KEY]: "vertex" });
    const custom = setUp(state, { context: "draft", provider: "customPi" });
    await (required(custom.render()).props.onValueChange as typeof select)({ value: "vertex" });
    expect(custom.setModel).toHaveBeenCalledWith("google-vertex/gemini-test");
    const oc = setUp(state, { context: "draft", provider: "opencode" });
    await (required(oc.render()).props.onPress as () => Promise<void>)();
    expect(oc.setModel).toHaveBeenCalledWith("google-vertex/gemini-test");
    expect(oc.setMetadata).not.toHaveBeenCalled();
    const claudeProfile = {
      ...profile,
      family: "claude" as const,
      vertex: { ...vertex, model: "claude-sonnet-4-6@default" },
    };
    const claudeShortcut = setUp(view([claudeProfile]), { context: "draft", provider: "opencode" });
    await (required(claudeShortcut.render()).props.onPress as () => Promise<void>)();
    expect(claudeShortcut.setModel).toHaveBeenCalledWith("google-vertex/claude-sonnet-4-6@default");
    for (const inactive of [
      { ...profile, disabled: true },
      { ...profile, vertex: { ...vertex, openCode: false } },
    ])
      expect(setUp(view([inactive]), { context: "draft", provider: "opencode" }).render()).toBeNull();
  });
});

const route = (fields: Partial<AgentRoute> = {}): AgentRoute => ({
  agentId: "agent-1",
  family: "claude",
  accountId: "main",
  pinned: false,
  pendingAccountId: null,
  waiting: null,
  movable: true,
  inComposer: true,
  ...fields,
});
const running = (accounts: AccountView[], fields: Partial<AgentRoute> = {}, more: Partial<StateView> = {}) =>
  view(accounts, { agents: [route(fields)], ...more });

/** What the plain Select offers for `agentId`; null when the control shows nothing. */
function agentChoices(state: StateView, agentId: string) {
  const composer = { context: "agent", metadata: { [AGENT_METADATA_KEY]: agentId } };
  const element = setUp({ ...state, keepComposerPill: false }, composer).render();
  if (!element) return null;
  const { icon, title, value, options } = element.props;
  return { icon, title, value, options } as NonNullable<ReturnType<typeof accountChoices>>;
}

describe("the accounts a running agent's composer offers", () => {
  it("lists the agent's account first, then the others, and the Accounts screen", () => {
    expect(agentChoices(running([work, main, home]), "agent-1")).toEqual({
      icon: "CircleUserRound",
      title: "Claude account",
      value: "main",
      options: [
        { value: "main", label: "main", description: "42% used" },
        { value: "work", label: "work", description: "7% used" },
        { value: "home", label: "home", description: undefined },
        { value: MANAGE, label: "Manage accounts…" },
      ],
    });
  });

  it("says by the agent's account when the agent started there because its weekly reset was near", () => {
    const near = required(agentChoices(running([main, work], { selectionReason: "weekly_reset" }), "agent-1"));
    expect(near.options[0]).toEqual({ value: "main", label: "main", description: "Weekly reset was near · 42% used" });
    // Only by its own account, and with no usage reading the note stands alone.
    expect(required(near.options[1]).description).toBe("7% used");
    const unread = required(
      agentChoices(running([home, work], { accountId: "home", selectionReason: "weekly_reset" }), "agent-1"),
    );
    expect(required(unread.options[0]).description).toBe("Weekly reset was near");
    expect(required(agentChoices(running([main, work]), "agent-1")?.options[0]).description).toBe("42% used");
  });

  it("says by the agent's account when the agent started there because its week would reset unused", () => {
    const room = required(agentChoices(running([main, work], { selectionReason: "weekly_room" }), "agent-1"));
    expect(room.options[0]).toEqual({
      value: "main",
      label: "main",
      description: "Week would reset unused · 42% used",
    });
    expect(required(room.options[1]).description).toBe("7% used");
  });

  it("says the weekly-reset note on the agent's own account while spreading, and pacing's verdict on the others", () => {
    const spreading = { balanceNewAgents: true, pacedNext: { claude: "work" } };
    const options = required(
      agentChoices(running([pacedMain, pacedWork], { selectionReason: "weekly_reset" }, spreading), "agent-1"),
    ).options;
    expect(options.map((option) => option.description)).toEqual(["Weekly reset was near", "Picks next", undefined]);
    // On another account than the one it started on, the agent's account has pacing's verdict like the rest.
    const moved = required(
      agentChoices(running([pacedMain, pacedWork], { accountId: "work" }, spreading), "agent-1"),
    ).options;
    expect(moved.map((option) => option.description)).toEqual(["Picks next", "Held back: busy hour", undefined]);
  });

  it("shows pacing's verdict on each account while spreading, as the account button does", () => {
    const options = required(
      agentChoices(
        running([pacedMain, pacedWork], {}, { balanceNewAgents: true, pacedNext: { claude: "work" } }),
        "agent-1",
      ),
    ).options;
    expect(options.map((option) => option.description)).toEqual(["Held back: busy hour", "Picks next", undefined]);
  });

  it("offers the way back to the default to an agent that was given an account", () => {
    const options = required(
      agentChoices(running([main, work], { accountId: "work", pinned: true }), "agent-1"),
    ).options;
    expect(options.map((option) => option.label)).toEqual([
      "work",
      "main",
      "Follow default (main)",
      "Manage accounts…",
    ]);
    expect(required(options[2]).value).toBe(FOLLOW);
  });

  it("names both accounts while a move is under way, as the account button does", () => {
    const moving = required(
      agentChoices(
        running([main, work], { accountId: "work", pinned: true, pendingAccountId: "main", waiting: "turn" }),
        "agent-1",
      ),
    );
    expect(moving.value).toBe("work");
    expect(required(moving.options[0]).label).toBe("main → work");
  });

  it("leaves out accounts the agent can't move to, and marks its own at a limit", () => {
    const full = account("main", { isDefault: true, status: "limited" });
    const state = running([
      full,
      work,
      account("out", { status: "signed_out" }),
      account("off", { status: "disabled" }),
      account("spent", { status: "limited" }),
      account("capped", { status: "limited", ceilingHit: true }),
    ]);
    const choices = required(agentChoices(state, "agent-1"));
    expect(choices.icon).toBe("CircleAlert");
    expect(choices.options.map((option) => option.value)).toEqual(["main", "work", MANAGE]);
    expect(required(choices.options[0]).description).toBe("Limit reached");
    // With automatic switching off, an agent can be put on an account at its limit.
    expect(
      required(agentChoices({ ...state, autoSwitch: false }, "agent-1")).options.map((option) => option.value),
    ).toEqual(["main", "work", "spent", MANAGE]);
  });

  it("offers a ChatGPT thread its continuation on another account, and a Grok conversation no other", () => {
    const chatgpt = [account("a", { family: "codex", isDefault: true }), account("b", { family: "codex" })];
    const thread = required(
      agentChoices(running(chatgpt, { family: "codex", accountId: "a", movable: false, pinned: true }), "agent-1"),
    );
    expect(thread.options.map((option) => option.label)).toEqual(["a", "Continue on b", "Manage accounts…"]);
    const grok = [account("x", { family: "grok", isDefault: true }), account("y", { family: "grok" })];
    const conversation = required(
      agentChoices(running(grok, { family: "grok", accountId: "x", movable: false }), "agent-1"),
    );
    expect(conversation.options.map((option) => option.label)).toEqual(["x", "Manage accounts…"]);
  });

  it("offers nothing for an agent it can't place, with one account, or with the account button off", () => {
    expect(agentChoices(running([main, work]), "another-agent")).toBeNull();
    expect(agentChoices(running([main, work], { inComposer: false }), "agent-1")).toBeNull();
    expect(agentChoices(running([main, work], { accountId: "gone" }), "agent-1")).toBeNull();
    expect(agentChoices(running([main]), "agent-1")).toBeNull();
    expect(agentChoices(running([main, work], {}, { showComposerPill: false }), "agent-1")).toBeNull();
  });
});

describe("the account control of a running agent", () => {
  const named = { [AGENT_METADATA_KEY]: "agent-1" };
  /** With keepComposerPill off, the control is a plain Select. */
  const running = (accounts: AccountView[], fields: Partial<AgentRoute> = {}) =>
    view(accounts, { agents: [route(fields)], keepComposerPill: false });

  it("shows the agent's account once the agent's metadata says which agent it is", () => {
    const element = setUp(running([main, work]), { context: "agent", metadata: named }).render();
    expect(element?.type).toBe("Select");
    expect(element?.props).toMatchObject({ title: "Claude account", icon: "CircleUserRound", value: "main" });
    // Until the daemon has written the ID there, and for an agent it doesn't route, nothing shows.
    expect(setUp(running([main, work]), { context: "agent" }).render()).toBeNull();
    expect(
      setUp(running([main, work]), { context: "agent", metadata: { [AGENT_METADATA_KEY]: "another-agent" } }).render(),
    ).toBeNull();
    expect(
      setUp(running([main, work]), { context: "agent", metadata: { [AGENT_METADATA_KEY]: 7 } }).render(),
    ).toBeNull();
  });

  it("moves the agent to the chosen account, and back to the default", async () => {
    const { render, rpc, setMetadata } = setUp(running([main, work], { accountId: "work", pinned: true }), {
      context: "agent",
      metadata: named,
    });
    const change = required(render()).props.onValueChange as (event: { value: string }) => Promise<void> | void;
    await change({ value: "main" });
    expect(rpc).toHaveBeenLastCalledWith(setAgentAccount, { agentId: "agent-1", accountId: "main" });
    await change({ value: FOLLOW });
    expect(rpc).toHaveBeenLastCalledWith(setAgentAccount, { agentId: "agent-1", accountId: null });
    expect(rpc).toHaveBeenCalledTimes(2);
    // The account it's on already is no move, and a running agent's choice isn't kept in its metadata.
    await change({ value: "work" });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(setMetadata).not.toHaveBeenCalled();
  });

  it("opens the Accounts screen from its last choice", async () => {
    const { render, rpc, openScreen } = setUp(running([main, work]), { context: "agent", metadata: named });
    await (required(render()).props.onValueChange as (event: { value: string }) => Promise<void> | void)({
      value: MANAGE,
    });
    expect(openScreen).toHaveBeenCalledWith({ screenId: "accounts" });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("hands Paseo a move that didn't work, to show", async () => {
    const { render, rpc } = setUp(running([main, work]), { context: "agent", metadata: named });
    rpc.mockResolvedValueOnce({
      reopened: [],
      deferred: [],
      failed: [{ agentId: "agent-1", error: "no session" }],
      pending: [],
      continuedIn: null,
    });
    const change = required(render()).props.onValueChange as (event: { value: string }) => Promise<void>;
    await expect(change({ value: "work" })).rejects.toThrow(/work/);
  });
});

// With keepComposerPill on, a running agent's control reads as its account button does.
describe("a running agent's control, as the account button shows it", () => {
  beforeEach(() => {
    // A phone's composer, unless a test says otherwise: there the control is Paseo's own.
    app.compact = true;
    app.platform = "web";
  });
  const named = { [AGENT_METADATA_KEY]: "agent-1" };

  async function combo(state: StateView) {
    const element = required(setUp(state, { context: "agent", metadata: named }).render());
    expect(element.type).toBe("Combobox");
    const search = element.props.search as (input: { query: string }) => Promise<ComboboxEntry[]>;
    return { value: element.props.value as { id: string; label: string }, entries: await search({ query: "" }) };
  }

  it("is the account button itself off a phone: the usage on a pill that opens the button's own menu", () => {
    app.compact = false;
    const element = required(setUp(running([main, work]), { context: "agent", metadata: named }).render());
    expect(element.type).toBe("AccountPillButton");
    expect(element.props).toMatchObject({ agentId: "agent-1", label: "main · 42%", icon: "CircleUserRound" });
    // Its tooltip is the account button's: the account, then a line for each window
    expect((element.props.title as string).split("\n").slice(0, 2)).toEqual([
      "Claude account: main",
      "5-hour: 42% used",
    ]);
    expect(typeof element.props.Menu).toBe("function");
    // On a phone the control is only ever in the composer's sheet: a list there, not a menu over it.
    app.compact = true;
    expect(setUp(running([main, work]), { context: "agent", metadata: named }).render()?.type).toBe("Combobox");
  });

  it("checks whether it's on screen whenever its view is laid out, as when its tab comes into view", () => {
    for (const compact of [false, true]) {
      app.compact = compact;
      const { items } = setUp(running([main, work]), { context: "agent", metadata: named });
      let element = required(items[0]).Component(host());
      while (element && typeof element.type === "function")
        element = (element.type as (props: unknown) => typeof element)(element.props);
      expect(element?.type).toBe("View");
      expect(typeof element?.props.onLayout).toBe("function");
    }
  });

  it("is Paseo's own control in the native apps, also where the composer isn't compact (a tablet, a phone on its side)", () => {
    // The pill's menu is placed with `position: fixed`, which only React Native for the web has.
    app.compact = false;
    app.platform = "ios";
    const tablet = required(setUp(running([main, work]), { context: "agent", metadata: named }).render());
    expect(tablet.type).toBe("Combobox");
    // Shows the account name and peak usage percentage.
    expect(tablet.props.value).toEqual({ id: "main", label: "main · 42%" });
    app.platform = "android";
    expect(setUp(running([main, work]), { context: "agent", metadata: named }).render()?.type).toBe("Combobox");
  });

  it("says the account's usage on the control, and each account's name and usage in the list", async () => {
    const face = await combo(running([main, work, home]));
    expect(face.value).toEqual({ id: "main", label: "main · 42%" });
    expect(face.entries).toEqual([
      { id: "main", label: "main", description: "5-hour\u00a042%" },
      { id: "work", label: "work", description: "5-hour\u00a07%" },
      { id: "home", label: "home", description: "No\u00a0usage\u00a0data" },
      { id: MANAGE, label: "Manage accounts…" },
    ]);
    // Nothing where the plain control has nothing.
    expect(
      setUp(running([main, work]), { context: "agent", metadata: { [AGENT_METADATA_KEY]: "another-agent" } }).render(),
    ).toBeNull();
  });

  it("gives only full windows their reset on a phone's one-line rows", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-09-23T08:00:00Z") });
    try {
      const usage = (weekly: number): AccountView["usage"] => ({
        fetchedAt: "2026-09-23T08:00:00Z",
        error: null,
        cached: false,
        resets: null,
        credits: null,
        windows: [
          { id: "five_hour", label: "5-hour", usedPercent: 42, resetsAt: "2026-09-23T10:13:00Z" },
          { id: "seven_day", label: "Weekly", usedPercent: weekly, resetsAt: "2026-09-26T11:00:00Z" },
        ],
      });
      const accounts = [account("main", { isDefault: true, usage: usage(38) }), account("work", { usage: usage(100) })];
      const listed = async () => (await combo(running(accounts))).entries.map((entry) => entry.description);
      expect((await listed()).slice(0, 2)).toEqual([
        "5-hour\u00a042% · Weekly\u00a038%",
        "5-hour\u00a042% · Weekly\u00a0100%\u00a0(resets\u00a0in\u00a03d\u00a03h)",
      ]);
      // A tablet has room for both.
      app.compact = false;
      app.platform = "ios";
      expect((await listed())[0]).toBe(
        "5-hour\u00a042%\u00a0(resets\u00a0in\u00a02h\u00a013m) · Weekly\u00a038%\u00a0(resets\u00a0in\u00a03d\u00a03h)",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the start reason in the usage list", async () => {
    const face = await combo(running([main, work], { selectionReason: "weekly_reset" }));
    expect(face.entries.map((entry) => entry.description)).toEqual([
      "Weekly reset was near · 5-hour\u00a042%",
      "5-hour\u00a07%",
      undefined,
    ]);
  });

  it("names both accounts while a move is under way, and says why an account can't be used", async () => {
    const moving = await combo(
      running([main, work], { accountId: "work", pinned: true, pendingAccountId: "main", waiting: "turn" }),
    );
    expect(moving.value.label).toBe("main → work");
    expect(moving.entries[0]).toEqual({ id: "work", label: "main → work" });
    const full = account("main", { isDefault: true, status: "limited", usage: used(100) });
    const out = await combo(running([full, work], {}, { autoSwitch: false }));
    expect(out.value.label).toBe("main · 100%");
    expect(out.entries[0]).toEqual({ id: "main", label: "main", description: "5-hour\u00a0100%" });
    const capped = await combo(running([{ ...full, ceilingHit: true, usage: used(80) }, work]));
    expect(capped.entries[0]).toEqual({
      id: "main",
      label: "main (quota maximum reached)",
      description: "5-hour\u00a080%",
    });
  });

  it("offers a ChatGPT thread its continuation by name", async () => {
    const chatgpt = [account("a", { family: "codex", isDefault: true }), account("b", { family: "codex" })];
    const thread = await combo(running(chatgpt, { family: "codex", accountId: "a", movable: false, pinned: true }));
    expect(thread.entries.map((entry) => entry.label)).toEqual(["a", "Continue on b", "Manage accounts…"]);
    const agy = running([account("a", { family: "antigravity" }), account("b", { family: "antigravity" })], {
      family: "antigravity",
      accountId: "a",
      movable: false,
    });
    expect(agentChoices(agy, "agent-1")?.options.map((option) => option.label)).toContain("Switch to b");
    expect((await combo(agy)).entries.map((entry) => entry.label)).toContain("Switch to b");
  });

  it("names a ChatGPT agent's provider in the pill's tooltip and on the list, as the account button does", () => {
    app.compact = false;
    const state = running([account("a", { family: "codex", isDefault: true }), account("b", { family: "codex" })], {
      family: "codex",
      accountId: "a",
    });
    const pill = required(setUp(state, { context: "agent", provider: "codex", metadata: named }).render());
    expect(pill.type).toBe("AccountPillButton");
    // Its tooltip, also what a screen reader reads out for it.
    expect(pill.props).toMatchObject({ title: "ChatGPT account: a", icon: "CircleUserRound" });
    app.compact = true;
    expect(setUp(state, { context: "agent", provider: "codex", metadata: named }).render()?.props).toMatchObject({
      title: "ChatGPT account",
    });
  });

  it("shows as a list that can say the usage on the control, and moves the agent from it", async () => {
    const { render, rpc, openScreen } = setUp(running([main, work]), { context: "agent", metadata: named });
    const element = required(render());
    expect(element.type).toBe("Combobox");
    expect(element.props).toMatchObject({
      title: "Claude account",
      icon: "CircleUserRound",
      value: { id: "main", label: "main · 42%" },
    });
    const search = element.props.search as (input: { query: string }) => Promise<{ id: string }[]>;
    expect((await search({ query: "" })).map((entry) => entry.id)).toEqual(["main", "work", MANAGE]);
    expect((await search({ query: "WOR" })).map((entry) => entry.id)).toEqual(["work"]);
    const select = element.props.onSelect as (input: { item: { id: string } }) => Promise<void> | void;
    await select({ item: { id: "work" } });
    expect(rpc).toHaveBeenLastCalledWith(setAgentAccount, { agentId: "agent-1", accountId: "work" });
    await select({ item: { id: MANAGE } });
    expect(openScreen).toHaveBeenCalledWith({ screenId: "accounts" });
  });

  it("stays a plain Select with the preference off", () => {
    expect(
      setUp(running([main, work], {}, { keepComposerPill: false }), { context: "agent", metadata: named }).render()
        ?.type,
    ).toBe("Select");
  });

  it("matches a search against the name and the usage", () => {
    const entries = [
      { id: "a", label: "work", description: "5h\u00a07%" },
      { id: "b", label: "home" },
    ];
    expect(matching(entries, "  ")).toEqual(entries);
    expect(matching(entries, "HOME").map((entry) => entry.id)).toEqual(["b"]);
    expect(matching(entries, "7%").map((entry) => entry.id)).toEqual(["a"]);
    // NFD label found by an NFC query, and the reverse.
    expect(matching([{ id: "c", label: "zoe\u0308 work" }], "zo\u00eb").map((e) => e.id)).toEqual(["c"]);
    expect(matching([{ id: "d", label: "zo\u00eb work" }], "zoe\u0308").map((e) => e.id)).toEqual(["d"]);
  });
});
