import type { PluginClientContext, PluginComposerPillItemContribution } from "@getpaseo/plugin/client";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountView, StateView } from "../../shared/model";
import type { StoreSnapshot, ZeroSubStore } from "../store";
import type { MenuEntry } from "./account-menu";
import { forgetControlsShown, setControlShown } from "./control-visibility";
import { contributePills } from "./pills";

const app = vi.hoisted(() => ({
  agents: new Map<string, { provider: string }>(),
  ComposerPill: "ComposerPill" as unknown,
  useAgent: undefined as unknown,
}));

vi.mock("@getpaseo/plugin/client", () => ({
  get useAgent() {
    return app.useAgent;
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  get ComposerPill() {
    return app.ComposerPill;
  },
  ProviderIcon: "ProviderIcon",
}));
vi.mock("react-native", () => ({ View: "View" }));

const hookState = vi.hoisted(() => ({
  cleanups: [] as (() => void)[],
  effectDeps: new Map<number, readonly unknown[]>(),
  cursor: 0,
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (effect: () => undefined | (() => void), deps?: readonly unknown[]) => {
    const slot = hookState.cursor++;
    const prev = hookState.effectDeps.get(slot);
    const changed = !prev || !deps || prev.length !== deps.length || deps.some((v, i) => !Object.is(v, prev[i]));
    if (changed) {
      if (deps) hookState.effectDeps.set(slot, deps);
      const cleanup = effect();
      if (cleanup) hookState.cleanups.push(cleanup);
    }
  },
  useState: <T>(initial: T) => [initial, () => undefined],
  useMemo: <T>(make: () => T) => make(),
  useRef: <T>(initial: T) => ({ current: initial }),
  useSyncExternalStore: <T>(_subscribe: unknown, read: () => T) => read(),
}));
vi.mock("../minute", () => ({ useMinute: () => 0, everyMinute: () => () => undefined }));
vi.mock("./account-menu", () => ({
  MENU_PADDING: 8,
  accountMenu: (_store: unknown, entriesOf: (state: StateView) => readonly MenuEntry[]) =>
    Object.assign(() => null, { entriesOf }),
}));
vi.mock("../reset-confirm", () => ({ resetPopover: vi.fn(() => () => null) }));
vi.mock("./fork-confirm", () => ({
  forkPopover: vi.fn(() => () => null),
  openCodeForkPopover: vi.fn(() => () => null),
}));

const AGENT_1 = "agent-1";
const AGENT_2 = "agent-2";

function account(id: string, overrides: Partial<AccountView> = {}): AccountView {
  return {
    id,
    family: "claude",
    label: id,
    kind: "managed",
    auth: "subscription",
    api: null,
    apiEditable: false,
    email: null,
    plan: null,
    organization: null,
    status: "ready",
    disabled: false,
    isDefault: false,
    limitedUntil: null,
    usage: null,
    agentCount: 0,
    home: null,
    externalHome: false,
    sessionsShared: null,
    proxy: null,
    proxyEditable: false,
    inheritedProxy: null,
    proxyBlocked: null,
    proxyFile: null,
    proxyFollowers: [],
    launcher: null,
    egress: null,
    moving: null,
    pace: null,
    azure: null,
    bedrock: null,
    apiError: null,
    ...overrides,
  };
}

function view(accounts: AccountView[], routed = true): StateView {
  const first = accounts[0];
  return {
    version: 1,
    accounts,
    agents:
      routed && first
        ? [
            {
              agentId: AGENT_1,
              family: "claude",
              accountId: first.id,
              pinned: false,
              pendingAccountId: null,
              waiting: null,
              movable: true,
            },
          ]
        : [],
    logins: [],
    providers: { claude: "claude" },
    canReopen: true,
    browserSignIn: true,
    showComposerPill: true,
    keepComposerPill: true,
    openCodeAvailable: false,
    autoSwitch: true,
    autoContinue: true,
    warnings: [],
    launchers: null,
    piLaunchers: null,
    claudeHomes: null,
    piHomes: null,
  };
}

function makeStore(state: StateView) {
  const snapshot: StoreSnapshot = { state, error: null, updatedAt: Date.now() };
  const refresh = vi.fn(async () => undefined);
  const store = {
    get current() {
      return snapshot;
    },
    start: () => undefined,
    stop: () => undefined,
    rpc: vi.fn(),
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    watch: () => () => undefined,
    watchClosely: () => () => undefined,
    refresh,
  } as unknown as ZeroSubStore;
  return { store, refresh };
}

beforeEach(() => {
  vi.useFakeTimers();
  app.agents.clear();
  app.useAgent = (id: string, select: (agent: { provider: string }) => string) => {
    const found = app.agents.get(id);
    return found ? select(found) : null;
  };
  hookState.cleanups.length = 0;
  hookState.effectDeps.clear();
  hookState.cursor = 0;
  forgetControlsShown();
});

afterEach(() => {
  for (const cleanup of hookState.cleanups) cleanup();
  forgetControlsShown();
  vi.useRealTimers();
});

describe("composer pill item", () => {
  it("renders via addComposerPillItem without listing all agents and yields to the Account control", () => {
    const list = vi.fn();
    let registered: PluginComposerPillItemContribution | null = null;
    const client = {
      addComposerPillItem: vi.fn((item: PluginComposerPillItemContribution) => {
        registered = item;
        return () => undefined;
      }),
      paseo: { agents: { list } },
    } as unknown as PluginClientContext;

    app.agents.set(AGENT_1, { provider: "claude" });
    const { store } = makeStore(view([account("work", { isDefault: true }), account("home")]));
    const stop = contributePills(client, store, true);

    expect(list).not.toHaveBeenCalled();
    expect(registered).not.toBeNull();
    const Pill = (registered as unknown as PluginComposerPillItemContribution).Component as unknown as (
      props: Record<string, unknown>,
    ) => ReactElement<Record<string, unknown>> | null;
    const render = (agentId: string) => {
      hookState.cursor = 0;
      const wrapper = Pill({
        agentId,
        workspaceId: "ws-1",
        host: { id: "h", label: "Host" },
        openPopover: vi.fn(),
      });
      if (!wrapper) return null;
      const Component = wrapper.type as (
        props: Record<string, unknown>,
      ) => ReactElement<Record<string, unknown>> | null;
      return Component(wrapper.props);
    };

    const element = render(AGENT_1);
    expect(element?.type).toBe("ComposerPill");
    expect(element?.props.label).toBe("work");

    setControlShown(AGENT_1, {}, true);
    expect(render(AGENT_1)).toBeNull();
    stop();
  });

  it("refreshes again when switching from one unrouted agent to another unrouted agent", () => {
    let registered: PluginComposerPillItemContribution | null = null;
    const client = {
      addComposerPillItem: vi.fn((item: PluginComposerPillItemContribution) => {
        registered = item;
        return () => undefined;
      }),
      paseo: { agents: { list: vi.fn() } },
    } as unknown as PluginClientContext;

    app.agents.set(AGENT_1, { provider: "claude" });
    app.agents.set(AGENT_2, { provider: "claude" });
    const { store, refresh } = makeStore(view([account("work", { isDefault: true })], false));
    const stop = contributePills(client, store, false);
    const Pill = (registered as unknown as PluginComposerPillItemContribution).Component as unknown as (
      props: Record<string, unknown>,
    ) => ReactElement<Record<string, unknown>>;

    const render = (agentId: string) => {
      hookState.cursor = 0;
      const wrapper = Pill({
        agentId,
        workspaceId: "ws-1",
        host: { id: "h", label: "Host" },
        openPopover: vi.fn(),
      });
      const Component = wrapper.type as (
        props: Record<string, unknown>,
      ) => ReactElement<Record<string, unknown>> | null;
      return Component(wrapper.props);
    };

    render(AGENT_1);
    expect(refresh).toHaveBeenCalledTimes(1);
    // Same component instance switches to a different unrouted agent: must refresh again.
    render(AGENT_2);
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
  });
});
