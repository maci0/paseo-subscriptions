import { setImmediate as nextTurn } from "node:timers/promises";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountView, StateView } from "../shared/model";
import { discoverVertex } from "../shared/planning";
import { DEFAULT_CONTINUE_PROMPT, type Preferences, preferences, tileOrder } from "../shared/preferences";
import { required } from "../shared/required.test-support";
import {
  importLocalAuth,
  migrateClaudeLaunchers,
  openAccountBrowser,
  openBrowserProfile,
  resetBrowserProfile,
  setAccountPriority,
  setClaudeHomesDir,
  setCliLoginsHidden,
  setCodexFastUntil,
  setQuotaCeiling,
} from "../shared/rpc";
import { AccountsSurface } from "./accounts/accounts-surface";
import { AccountRow } from "./accounts/dashboard";
import { metrics } from "./accounts/metrics";
import { AccountPlan, Planning } from "./accounts/planning";
import { useTileDrag } from "./accounts/tile-drag";
import { accountMenu, type MenuEntry } from "./composer/account-menu";
import { type Element, elements, find, mount, textOf, theme } from "./render.test-support";
import { PreferencesScreen } from "./settings/settings-screen";
import type { StoreSnapshot, ZeroSubStore } from "./store";

const paseo = vi.hoisted(() => ({
  settings: null as unknown,
  toast: {
    show: (() => undefined) as (...args: unknown[]) => void,
    error: (() => undefined) as (...args: unknown[]) => void,
  },
}));

/** Screens are drawn once at a time here; their polling and timers stay off unless a test draws with `on`. */
const effects = vi.hoisted(() => ({ on: false }));
vi.mock("react", async (importOriginal) => {
  const { hooks } = await import("./render.test-support");
  const { useEffect: run } = hooks;
  return {
    ...(await importOriginal<typeof import("react")>()),
    ...hooks,
    useEffect: (...args: Parameters<typeof hooks.useEffect>) => (effects.on ? run(...args) : undefined),
    useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  };
});
const useMinute = vi.hoisted(() => vi.fn());
vi.mock("./minute", () => ({ useMinute }));
vi.mock("react-native", () => ({
  Animated: {
    View: "View",
    ValueXY: class {
      setValue = vi.fn();
      getTranslateTransform = () => [];
    },
  },
  Dimensions: { get: () => ({ width: 1200 }) },
  Platform: { OS: "web" },
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
  Pressable: "Pressable",
  ActivityIndicator: "ActivityIndicator",
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useHosts: () => [{ serverId: "host", status: "online" }],
  useSettings: () => paseo.settings,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsAction: "SettingsAction",
  SettingsCard: "SettingsCard",
  SettingsInput: "SettingsInput",
  SettingsSection: "SettingsSection",
  SettingsSwitch: "SettingsSwitch",
  SettingsSelect: "SettingsSelect",
  copyText: () => undefined,
  Icon: "Icon",
  ProviderIcon: "ProviderIcon",
  Modal: Object.assign(() => null, { Content: "ModalContent" }),
  TextInput: "TextInput",
  useToast: () => paseo.toast,
}));
vi.mock("./ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ui")>()),
  Badge: "Badge",
  Button: "Button",
  ErrorText: "ErrorText",
  Card: "Card",
  Icon: "Icon",
  IconButton: "IconButton",
  UsageBar: "UsageBar",
  AlertText: "Text",
  useText: () => new Proxy({}, { get: () => ({}) }),
}));
vi.mock("./accounts/add-account", () => ({ AddAccountModal: "AddAccountModal" }));
vi.mock("./accounts/api-account", () => ({ ApiAccountModal: "ApiAccountModal" }));

/** A card's button; one a wide card keeps under "…" is found once "…" is opened. Names carry the account (`Remove for home`) so menus of cards stay distinct to AT. */
function cardButton(render: () => ReactNode, label: string): Element | undefined {
  const namedFor = (value: unknown) => typeof value === "string" && (value === label || value.startsWith(`${label}`));
  const look = () =>
    [...elements(render())].find(
      (element) =>
        (element.type === "IconButton" || (element.type === "Button" && element.props.size === "menu")) &&
        namedFor(element.props.label),
    );
  const shown = look();
  if (shown) return shown;
  const more = [...elements(render())].find(
    (element) => element.type === "IconButton" && String(element.props.label).includes("More actions"),
  );
  if (!more) return undefined;
  (more.props.onPress as () => void)();
  return look();
}

const named = (type: string, label?: string) => (element: Element) =>
  element.type === type &&
  (label === undefined ||
    element.props.label === label ||
    (typeof element.props.label === "string" && String(element.props.label).includes(label)));

beforeEach(() => {
  paseo.toast = { show: vi.fn(), error: vi.fn() };
});

it("locks Vertex coordinates during discovery and displays the submitted project and region", async () => {
  let finish!: (rows: unknown[]) => void;
  const rpc = vi.fn(
    () =>
      new Promise<unknown[]>((resolve) => {
        finish = resolve;
      }),
  );
  const draw = mount(Planning, { theme, store: { rpc }, actions: [] } as never);
  const press = (label: string) => (find(draw(), named("Button", label)).props.onPress as () => void)();
  const input = (label: string) =>
    find(draw(), (element) => element.type === "TextInput" && element.props.accessibilityLabel === label);
  const project = "Google Cloud project ID";
  const typeProject = (value: string) => (input(project).props.onChangeText as (value: string) => void)(value);
  const lines = () =>
    [...elements(draw())].filter((element) => element.type === "Text" && element.props.selectable === true).map(textOf);
  press("Discover Vertex AI models");
  typeProject("   ");
  expect(find(draw(), named("Button", "List deployments")).props.disabled).toBe(true);
  typeProject(" my-project ");
  press("List deployments");
  expect(rpc).toHaveBeenCalledWith(discoverVertex, { project: "my-project", region: "us-central1" });
  expect(input(project).props.editable).toBe(false);
  expect(input("Region").props.editable).toBe(false);
  finish([{ name: "Deployed model", endpoint: "Endpoint", traffic: 100 }]);
  await nextTurn();
  expect(lines()).toEqual(["my-project · us-central1", "Deployed model · Endpoint · 100% traffic"]);
  expect(input(project).props.editable).toBe(true);
  press("List deployments");
  expect(lines()).toEqual([]);
  finish([]);
  await nextTurn();
  expect(lines()).toEqual(["my-project · us-central1", "No deployments · publisher models can still be available"]);
});

const Confirm = () => null;

const nothingMoved = { reopened: [], deferred: [], failed: [], pending: [], continuedIn: null };

describe("the preferences screen", () => {
  function setUp(continuePrompt: string, sidebar = false) {
    const settings = {
      status: "ready",
      error: null as string | null,
      values: preferences.schema.parse({ autoContinue: true, continuePrompt }),
      revision: "1",
      saving: false,
      saveError: null as string | null,
      save: vi.fn(async (values: Preferences) => {
        settings.values = values;
        return true;
      }),
      reset: vi.fn(async () => false),
    };
    paseo.settings = settings;
    const store = { subscribe: () => () => undefined, getSnapshot: () => ({ state: null }) };
    const draw = mount(PreferencesScreen, {
      theme,
      host: { label: "This Mac" },
      store,
      onOpenAccounts: sidebar ? undefined : () => undefined,
    } as never);
    // Uncontrolled, as Paseo's is: shows its mount text, then what's typed. A key change between
    // renders (even back to an earlier key), or a render without the box, makes a new box.
    let mounted: { key: unknown; text: string } | null = null;
    const render = () => {
      const tree = draw();
      const input = [...elements(tree)].find(named("SettingsInput"));
      if (!input) mounted = null;
      else if (!mounted || mounted.key !== input.key)
        mounted = { key: input.key, text: String(input.props.initialValue ?? "") };
      return tree;
    };
    /** The box in `tree`, which has to be the latest render. */
    const box = (tree: Element) => {
      const input = find(tree, named("SettingsInput"));
      const shown = required(mounted);
      return {
        input,
        text: shown.text,
        type: (text: string) => {
          shown.text = text;
          (input.props.onChangeText as (text: string) => void)(text);
        },
      };
    };
    const press = (tree: Element, label: string) =>
      (find(tree, named("SettingsAction", label)).props.onPress as () => void)();
    const offers = (tree: Element, label: string) => [...elements(tree)].some(named("SettingsAction", label));
    const offersSave = (tree: Element) => offers(tree, "Save the follow-up message");
    const errorOf = (label: string) => find(render(), named("SettingsAction", label)).props.error;
    return { settings, render, box, press, offers, offersSave, errorOf };
  }

  it("opens on limits, separates paid fallback from switching and preserves drafts between tabs", () => {
    const { settings, render, box } = setUp("Continue", true);
    const select = (name: string) =>
      (find(render(), (e) => e.props.accessibilityRole === "tab" && textOf(e) === name).props.onPress as () => void)();
    const sections = () => [...elements(render())].filter(named("SettingsSection")).map((e) => e.props.title);
    expect(sections()).toEqual(["Automatic switching", "Alerts", "Paid fallback"]);
    const alert = find(render(), named("SettingsSelect", "Usage alert"));
    expect(alert.props.value).toBe("85");
    (alert.props.onValueChange as (value: string) => void)("0");
    expect(settings.values).toMatchObject({ usageAlert: 0 });
    const paid = find(render(), named("SettingsSwitch", "Use paid APIs as a last resort"));
    expect(paid.props.value).toBe(false);
    (paid.props.onValueChange as (value: boolean) => void)(true);
    expect(settings.values).toMatchObject({ paidApiFallback: true, autoSwitch: true, useCredits: false });
    const limits = find(render(), (e) => e.props.accessibilityRole === "tab" && e.props.tabIndex === 0);
    expect(textOf(limits)).toBe("Limits");
    // Native selected state for non-web screen readers; the panel names the tab it shows.
    expect(limits.props.accessibilityState).toEqual({ selected: true });
    expect(find(render(), (e) => e.props.role === "tabpanel")).toMatchObject({ props: { "aria-label": "Limits" } });
    (limits.props.onKeyDown as (event: unknown) => void)({ key: "ArrowRight", preventDefault: vi.fn() });
    expect(textOf(find(render(), (e) => e.props.accessibilityRole === "tab" && e.props.tabIndex === 0))).toBe("Resume");
    box(render()).type("Unsaved");
    select("Handoffs");
    expect(sections()).toEqual(["Continue with another provider", "Continue on OpenCode"]);
    select("Setup");
    expect(sections()).toEqual([
      "New agents",
      "Backup model",
      "Composer",
      "Claude sign-ins",
      "Experimental",
      "Backups",
    ]);
    const experimental = find(render(), named("SettingsSwitch", "Isolated in-app browser profiles (Experimental)"));
    expect(experimental.props.value).toBe(false);
    (experimental.props.onValueChange as (value: boolean) => void)(true);
    expect(settings.values.experimental).toEqual({ isolatedBrowserProfiles: true });
    select("Resume");
    expect(box(render()).text).toBe("Unsaved");
  });

  it("announces a failed save instead of leaving it silent", () => {
    const { settings, render } = setUp("Continue", true);
    settings.saveError = "Could not save: boom";
    expect(
      find(render(), (e) => e.props.accessibilityRole === "alert" && textOf(e) === "Could not save: boom"),
    ).toBeDefined();
  });

  it("keeps nothing typed before a save once the default is restored", async () => {
    const { settings, render, box, press, offers, offersSave } = setUp(DEFAULT_CONTINUE_PROMPT);
    expect(offers(render(), "Restore the default follow-up")).toBe(false);
    box(render()).type("Mine");
    press(render(), "Save the follow-up message");
    expect(settings.values.continuePrompt).toBe("Mine");
    expect(box(render()).text).toBe("Mine");
    expect(offersSave(render())).toBe(false);

    box(render()).type("Unsaved");
    expect(offersSave(render())).toBe(true);
    press(render(), "Restore the default follow-up");
    expect(settings.values.continuePrompt).toBe(DEFAULT_CONTINUE_PROMPT);
    expect(box(render()).text).toBe(DEFAULT_CONTINUE_PROMPT);
    expect(offersSave(render())).toBe(false);
  });

  it("keeps nothing typed while the settings couldn't be shown", () => {
    const { settings, render, box, offersSave, errorOf } = setUp("Keep at it.");
    box(render()).type("Mine");
    expect(offersSave(render())).toBe(true);

    // A refresh fails, and the next works: the box is made again, with the saved message in it.
    Object.assign(settings, { status: "error", error: "Plugin is not available" });
    expect(errorOf("Couldn't load preferences")).toBe("Plugin is not available");
    Object.assign(settings, { status: "ready", error: null });
    expect(box(render()).text).toBe("Keep at it.");
    expect(offersSave(render())).toBe(false);
  });

  it("says why restoring the defaults of damaged settings failed", () => {
    const { settings, render, press, errorOf } = setUp("Keep at it.");
    Object.assign(settings, { status: "invalid", error: "The saved settings aren't valid." });
    expect(errorOf("Couldn't load preferences")).toBe("The saved settings aren't valid.");
    expect(errorOf("Restore defaults")).toBeNull();
    press(render(), "Restore defaults");
    expect(settings.reset).toHaveBeenCalled();
    settings.saveError = "The settings changed elsewhere.";
    expect(errorOf("Restore defaults")).toBe("The settings changed elsewhere.");
  });

  it("shows why a save failed beside what was saved", () => {
    const { settings, render, box, press } = setUp("Keep at it.");
    const toggle = find(render(), named("SettingsSwitch", "Switch at the limit"));
    (toggle.props.onValueChange as (value: boolean) => void)(true);
    settings.saveError = "The settings changed elsewhere.";
    expect(box(render()).input.props.error ?? null).toBeNull();
    expect(textOf(render())).toContain("The settings changed elsewhere.");

    box(render()).type("Go on.");
    press(render(), "Save the follow-up message");
    expect(box(render()).input.props.error).toBe("The settings changed elsewhere.");
  });
});

describe("the accounts screen", () => {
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

  function setUp(overrides: Partial<StateView> = {}) {
    const state: StateView = {
      version: 1,
      accounts: [account("work", { isDefault: true }), account("home")],
      agents: [],
      logins: [],
      providers: { claude: "claude" },
      browserSignIn: true,
      launchers: null,
      claudeHomes: null,
      piLaunchers: null,
      piHomes: null,
      showComposerPill: true,
      keepComposerPill: true,
      openCodeAvailable: false,
      autoSwitch: true,
      autoContinue: true,
      warnings: [],
      ...overrides,
    };
    const snapshot: StoreSnapshot = { state, error: null, updatedAt: 0 };
    const store = {
      subscribe: () => () => undefined,
      getSnapshot: () => snapshot,
      watch: () => () => undefined,
      refresh: vi.fn(async () => undefined),
      rpc: vi.fn(),
    };
    paseo.settings = {
      status: "ready",
      values: {},
      revision: "1",
      saving: false,
      saveError: null,
      save: vi.fn(),
      reload: vi.fn(async () => undefined),
    };
    const surface = mount(AccountsSurface, {
      theme,
      layout: { compact: false },
      host: { id: "host", label: "This Mac" },
      store,
    } as never);
    /** The card of the account called `label`, mounted on its own. */
    const card = (label: string, family = "claude") => {
      const section = find(
        surface(),
        (element) =>
          typeof element.type === "function" &&
          element.type.name === "FamilySection" &&
          element.props.family === family,
      );
      const tree = mount(section.type as (props: unknown) => ReactNode, section.props)();
      const entry = find(
        tree,
        (element) =>
          typeof element.type === "function" && (element.props.account as AccountView | undefined)?.label === label,
      );
      return mount(entry.type as (props: unknown) => ReactNode, entry.props);
    };
    return { surface, card, store: store as typeof store & ZeroSubStore };
  }

  it("redraws every minute, so ages and countdowns keep up while the state stays the same", () => {
    useMinute.mockClear();
    setUp().surface();
    expect(useMinute).toHaveBeenCalledOnce();
  });

  it("discards a drag when the tile order changes before release", () => {
    const first = account("first");
    const second = account("second");
    let accounts = [first, second];
    const save = vi.fn();
    const draw = mount(() => {
      const drag = useTileDrag(accounts, { accent: "#000", foregroundMuted: "#000" }, save);
      for (const { id } of accounts) {
        drag.ref(id)({
          measureInWindow: (measure: (x: number, y: number, w: number, h: number) => void) =>
            measure(id === first.id ? 0 : 100, 0, 100, 100),
        } as never);
      }
      return drag.grip(first, accounts.indexOf(first));
    }, {});
    const gesture = (kind: string, pageX: number) =>
      (draw().props[kind] as (event: unknown) => void)({ nativeEvent: { pageX, pageY: 50 } });

    gesture("onResponderGrant", 50);
    gesture("onResponderRelease", 150);
    expect(save).toHaveBeenCalledExactlyOnceWith([second.id, first.id]);
    save.mockClear();

    gesture("onResponderGrant", 50);
    accounts = [second, first];
    gesture("onResponderRelease", 150);
    expect(save).not.toHaveBeenCalled();
  });

  it("marks a disabled default before its other badges and keeps Enable available", () => {
    const { card } = setUp({ accounts: [account("work", { disabled: true, isDefault: true })] });
    const tree = card("work")();
    expect(find(tree, named("Badge")).props).toMatchObject({ label: "Disabled", tone: "inverse" });
    expect(find(tree, named("Button", "Enable")).props).toMatchObject({ label: "Enable" });
  });

  it("offers host Claude auth import and lets the user dismiss it", async () => {
    const { surface, store } = setUp({
      importableAuth: [{ family: "claude", label: "local@example.com", plan: "pro" }],
    });
    expect(textOf(surface())).toContain("Found existing Claude login (local@example.com)");
    store.rpc.mockResolvedValueOnce({ accountId: "claude-imported" });
    (find(surface(), named("Button", "Import Auth")).props.onPress as () => void)();
    await nextTurn();
    expect(store.rpc).toHaveBeenCalledWith(importLocalAuth, {});
    expect(store.refresh).toHaveBeenCalledOnce();
    (find(surface(), named("Button", "Dismiss")).props.onPress as () => void)();
    expect(textOf(surface())).not.toContain("Found existing Claude login");
  });

  it("opens provider spending controls in the selected account's browser", async () => {
    const { card, store } = setUp({
      accounts: [account("work", { portals: [["Usage and spending limits", "https://claude.ai/settings/usage"]] })],
    });
    const render = card("work");
    (required(cardButton(render, "Show details for work")).props.onPress as () => void)();
    store.rpc.mockResolvedValueOnce({ opened: true, url: "https://claude.ai/settings/usage", diagnostic: "launched" });
    (find(render(), named("Button", "Usage and spending limits")).props.onPress as () => void)();
    await nextTurn();
    expect(store.rpc).toHaveBeenCalledWith(openAccountBrowser, {
      accountId: "work",
      url: "https://claude.ai/settings/usage",
    });
  });

  it("opens a subscription browser without opting into the legacy experiment", async () => {
    const { card, store } = setUp();
    const render = card("work");
    store.rpc.mockResolvedValueOnce({ opened: true, url: "https://claude.ai/", diagnostic: "launched" });
    (required(cardButton(render, "Open Browser")).props.onPress as () => void)();
    await nextTurn();
    expect(store.rpc).toHaveBeenCalledWith(openAccountBrowser, { accountId: "work" });
  });

  it("shows isolated browser profile badge and open/reset actions when experimental flag is enabled", async () => {
    const withProfile = account("work", {
      browserProfile: {
        enabled: true,
        profileDir: "/tmp/paseo/browser-profiles/work",
        createdAt: "2026-12-01T00:00:00.000Z",
        lastUsedAt: null,
      },
    });
    const { card, store } = setUp({ accounts: [withProfile], isolatedBrowserProfiles: true });
    const render = card("work");
    expect(find(render(), named("Badge", "Browser profile")).props.label).toBe("Browser profile");

    store.rpc.mockResolvedValueOnce({
      accountId: "work",
      provider: "claude",
      profileDir: "/tmp/paseo/browser-profiles/work",
      exists: true,
      enabled: true,
      createdAt: "2026-12-01T00:00:00.000Z",
      lastUsedAt: "2026-12-02T00:00:00.000Z",
    });
    (required(cardButton(render, "Open browser profile")).props.onPress as () => void)();
    await nextTurn();
    expect(store.rpc).toHaveBeenCalledWith(openBrowserProfile, { accountId: "work" });

    store.rpc.mockResolvedValueOnce({ ok: true, accountId: "work", removed: true });
    (required(cardButton(render, "Reset browser profile")).props.onPress as () => void)();
    (find(render(), named("Button", "Reset profile")).props.onPress as () => void)();
    await nextTurn();
    expect(store.rpc).toHaveBeenCalledWith(resetBrowserProfile, { accountId: "work" });
  });

  it("says which gateway, key and proxy an expanded Antigravity gateway account uses", () => {
    const api = { keyKind: "api_key", keyHint: "abcd", baseUrl: "https://gw.example.com" } as AccountView["api"];
    const gateway = account("gw", { family: "antigravity", auth: "api", api, proxy: "http://127.0.0.1:7890" });
    const render = setUp({ accounts: [gateway] }).card("gw", "antigravity");
    const details = "Key\u00a0…abcd · https://gw.example.com\u00a0· via\u00a0http://127.0.0.1:7890";
    expect(textOf(render())).not.toContain(details);
    const expand = find(render(), (e) => e.props.expanded === false && !String(e.props.label).includes("More actions"));
    (expand.props.onPress as () => void)();
    expect(textOf(render())).toContain(details);
  });

  it("names in the API settings tooltip only what that provider's form has", () => {
    const families = ["claude", "codex", "pi", "antigravity"] as const;
    const { card } = setUp({
      accounts: families.map((family) => account(family, { family, auth: "api", apiEditable: true })),
    });
    expect(families.map((family) => cardButton(card(family, family), "API settings")?.props.tooltip)).toEqual([
      "Change its key, base URL and traffic switches",
      "Change its key",
      "Change its key and base URL",
      "Change its key and base URL",
    ]);
  });

  it("says on the Remove button what the Remove dialog does", () => {
    const vertex = { project: "example-project", region: "global", openCode: false };
    const bedrock = { source: "profile", region: "us-east-1" } as unknown as AccountView["bedrock"];
    const { card } = setUp({
      accounts: [
        account("vtx", { auth: "api", vertex }),
        account("aws", { auth: "api", bedrock }),
        account("own", { externalHome: true }),
      ],
    });
    const tooltip = (label: string) => cardButton(card(label), "Remove")?.props.tooltip;
    expect(tooltip("vtx")).toBe("Remove it, but not its service account file; its agents move to the default");
    expect(tooltip("aws")).toBe("Remove it and its AWS settings; its agents move to the default");
    expect(tooltip("own")).toBe("Remove it from Accounts only; its agents move to the default");
  });

  it("shows whole AI credits on an Antigravity card", () => {
    const usage = {
      fetchedAt: new Date().toISOString(),
      windows: [],
      error: null,
      cached: false,
      resets: null,
      credits: null,
      agyCredits: 12_345.6,
      agyCreditsCached: true,
    };
    const { card } = setUp({ accounts: [account("home", { family: "antigravity", usage })] });
    expect(textOf(card("home", "antigravity")())).toContain("12,345 AI credits left (last known)");
  });

  it("shows some room as at least 1% in the table, and none as 0%", () => {
    const room = (left: number) =>
      find(
        mount(AccountRow, {
          theme,
          account: account("work"),
          stats: { room: left, reset: null, cost: null, stale: false, forecast: null, waste: null, weekly: null },
        } as unknown as Parameters<typeof AccountRow>[0])(),
        named("Pressable"),
      ).props.accessibilityLabel;
    expect([0, 0.4, 1.4, 60].map(room)).toEqual([
      "work, Ready, 0% left",
      "work, Ready, 1% left",
      "work, Ready, 1% left",
      "work, Ready, 60% left",
    ]);
  });

  it("says in the table that pacing holds a ready account back", () => {
    const row = (next: boolean, status: AccountView["status"] = "ready") =>
      find(
        mount(AccountRow, {
          theme,
          next,
          account: account("work", { status, pace: { gated: true } as AccountView["pace"] }),
          stats: { room: 5, reset: null, cost: null, stale: false, forecast: null, waste: null, weekly: null },
        } as unknown as Parameters<typeof AccountRow>[0])(),
        named("Pressable"),
      ).props.accessibilityLabel;
    expect([row(false), row(true), row(false, "limited")]).toEqual([
      "work, Held back, 5% left",
      "work, Next, 5% left",
      "work, Limited, 5% left",
    ]);
  });

  it("wraps a narrow table row's details between them, not inside one", () => {
    const row = mount(AccountRow, {
      theme,
      compact: true,
      account: account("work"),
      stats: { room: 5, reset: null, cost: 12.34, stale: false, forecast: "5-hour: limit in ~1h", waste: null },
    } as unknown as Parameters<typeof AccountRow>[0]);
    const lines = [...elements(row())].filter(named("Text")).map(textOf);
    expect(lines.slice(-2)).toEqual(["$12.34 spent ·", "5-hour: limit in ~1h"]);
  });

  it("shows the consumer tier on an Antigravity card", () => {
    const { card } = setUp({ accounts: [account("home", { family: "antigravity", plan: "Google AI Ultra" })] });
    expect(find(card("home", "antigravity")(), named("Badge", "Google AI Ultra")).props.label).toBe("Google AI Ultra");
  });

  it("replaces a provider change and price with a manual renewal", () => {
    const work = account("work", {
      billing: { date: "2027-02-02", estimated: false, title: "Plan change", note: "then Plus · €20/mo" },
    });
    const render = mount(AccountPlan, {
      theme,
      store: setUp().store,
      account: work,
      expanded: true,
    } as unknown as Parameters<typeof AccountPlan>[0]);
    expect(textOf(render())).toContain("Plan change · Feb 2 · then Plus · €20/mo");
    work.planSettings = { kind: "renewal", date: "2027-03-03", estimated: true };
    expect(textOf(render())).toContain("Estimated renewal · Mar 3");
    expect(textOf(render())).not.toMatch(/then Plus|EUR|Feb 2|Plan change/);
  });

  it("says agents wait at a switch when they don't keep going by themselves", () => {
    expect(textOf(setUp().surface())).toContain(" ready · auto-switch and resume");
    // Long text inside inherits this; the shorthand textWrap would undo one-line names.
    expect(setUp().surface()).toMatchObject({ props: { style: { textWrapStyle: "pretty" } } });
    expect(textOf(setUp({ autoContinue: false }).surface())).toContain("pause after switching");
    expect(textOf(setUp({ autoSwitch: false }).surface())).toContain("manual switching");
  });

  it("warns when no accounts are ready", () => {
    const tree = setUp({ accounts: [account("work", { status: "limited" })] }).surface();
    expect(textOf(tree)).toContain("0 of 1 ready");
    expect(find(tree, named("Icon")).props.name).toBe("CircleAlert");
  });

  it("shows one weekly peak per reporting account and lets the provider collapse", () => {
    const usage = (values: number[]) => ({
      fetchedAt: new Date().toISOString(),
      cached: false,
      error: null,
      credits: null,
      resets: null,
      windows: values.map((usedPercent, i) => ({
        id: String(i),
        label: i ? "Weekly · Opus" : "5-hour",
        usedPercent,
        resetsAt: null,
      })),
    });
    const resets = { available: 3, usableNow: false, blockedReason: null, expiresAt: null, refills: [], label: null };
    const accounts = [
      account("one", { usage: { ...usage([99, 40, 60]), resets, fableResets: 1 } }),
      account("two", { usage: usage([30, 80]) }),
      account("unknown"),
      account("stale", { usage: { ...usage([20, 10]), cached: true } }),
      account("failed", { usage: { ...usage([20, 5]), error: "Offline" } }),
      account("off", { disabled: true, usage: { ...usage([100, 90]), resets: { ...resets, available: 2 } } }),
    ];
    const section = find(
      setUp({ accounts }).surface(),
      (element) => typeof element.type === "function" && element.type.name === "FamilySection",
    );
    const draw = mount(section.type as (props: unknown) => ReactNode, section.props);
    expect(find(draw(), named("ProviderIcon")).props.provider).toBe("claude");
    expect(textOf(draw())).toContain("Weekly average · 77% used");
    expect(
      [...elements(draw())].find((e) => e.type === "Text" && textOf(e) === "Weekly average · 77% used")?.props.style,
    ).toEqual(expect.arrayContaining([expect.objectContaining({ fontVariant: ["tabular-nums"] })]));
    expect(textOf(draw())).toContain("5 banked resets (1 Fable)");
    (find(draw(), named("Pressable")).props.onPress as () => void)();
    expect([...elements(draw())].some((element) => element.props.account)).toBe(false);
  });

  it("says 100% weekly only once the week is full", () => {
    const weekly = (usedPercent: number) => {
      const usage = {
        fetchedAt: new Date().toISOString(),
        cached: false,
        error: null,
        credits: null,
        resets: null,
        windows: [{ id: "seven_day", label: "Weekly", usedPercent, resetsAt: null }],
      };
      const section = find(
        setUp({ accounts: [account("one", { usage })] }).surface(),
        (element) => typeof element.type === "function" && element.type.name === "FamilySection",
      );
      return textOf(mount(section.type as (props: unknown) => ReactNode, section.props)());
    };
    expect(weekly(99.6)).toContain("Weekly · 99% used");
    expect(weekly(100)).toContain("Weekly · 100% used");
  });

  it("guides first sign-in and hides empty provider groups while filtering", () => {
    const empty = textOf(setUp({ accounts: [] }).surface());
    expect(empty).toContain("connect your first account");
    expect(empty).not.toContain("0 of 0");
    const { surface } = setUp();
    (find(surface(), named("IconButton", "Account display")).props.onPress as () => void)();
    const controls = find(surface(), (e) => typeof e.type === "function" && e.type.name === "DisplayControls");
    (controls.props.change as (value: unknown) => void)({ dense: false, sort: "priority", filter: "limited" });
    expect(textOf(surface())).toContain("None have reached their limit right now.");
    // One way back: the filter's own button is for a list with accounts in it.
    (find(surface(), named("IconButton", "Close display options")).props.onPress as () => void)();
    const back = [...elements(surface())].filter((e) => e.type === "Button" && /show all/i.test(String(e.props.label)));
    expect(back.map((e) => e.props.label)).toEqual(["Show all accounts"]);
    expect([...elements(surface())].some((e) => e.props.family)).toBe(false);
  });

  it("hides only disabled CLI logins and keeps the switch available", async () => {
    const managed = account("work", { disabled: true });
    const only = account("only", { kind: "main", family: "codex" });
    const { surface, store } = setUp({
      hideCliLogins: true,
      accounts: [account("cli", { kind: "main", disabled: true }), managed, only],
    });
    expect(find(surface(), (e) => e.props.family === "claude").props.accounts).toEqual([managed]);
    expect(find(surface(), (e) => e.props.family === "codex").props.accounts).toEqual([only]);
    (find(surface(), named("IconButton", "Account display")).props.onPress as () => void)();
    const controls = find(surface(), (e) => typeof e.type === "function" && e.type.name === "DisplayControls");
    const draw = mount(controls.type as (props: unknown) => ReactNode, controls.props);
    const toggle = find(draw(), named("SettingsSwitch", "Hide and disable CLI logins"));
    expect(toggle.props.value).toBe(true);
    store.rpc.mockResolvedValueOnce({ reopened: [], pending: [], deferred: [], failed: [] });
    await (toggle.props.onValueChange as (hidden: boolean) => Promise<void>)(false);
    expect(store.rpc).toHaveBeenCalledWith(setCliLoginsHidden, { hidden: false });
  });

  it("uses the compact table when the panel is narrower than the host", () => {
    const { surface } = setUp();
    const layout = surface().props.onLayout as (event: unknown) => void;
    const section = () => find(surface(), (e) => e.props.family === "claude");
    layout({ nativeEvent: { layout: { width: 480 } } });
    expect(section().props.compact).toBe(true);
    layout({ nativeEvent: { layout: { width: 900 } } });
    expect(section().props.compact).toBe(false);
  });

  it("keeps one toolbar panel open at a time", () => {
    const { surface } = setUp();
    const click = (label: string) => (find(surface(), named("IconButton", label)).props.onPress as () => void)();
    const labels = () =>
      [...elements(surface())]
        .filter((element) => element.type === "IconButton")
        .map((element) => element.props.label as string);
    click("Account settings");
    expect(labels()).toContain("Close account settings");
    expect(labels()).not.toContain("Account settings");
    expect(labels()).toContain("Account display");
    click("Account display");
    expect(labels()).toContain("Close display options");
    expect(labels()).not.toContain("Close account settings");
    expect(labels()).toContain("Account settings");
    click("Close display options");
    expect(labels()).toContain("Account display");
    expect(labels()).not.toContain("Close display options");
  });

  it("moves visible tiles within a provider without changing routing or hidden slots", async () => {
    const accounts = [
      account("one"),
      account("cli", { kind: "main", disabled: true }),
      account("hidden", { disabled: true }),
      account("two"),
    ];
    const { surface, store } = setUp({ accounts, hideCliLogins: true });
    const settings = paseo.settings as {
      values: unknown;
      save: ReturnType<typeof vi.fn>;
      reload: ReturnType<typeof vi.fn>;
    };
    settings.values = tileOrder.schema.parse({ codex: ["other"] });
    settings.save.mockImplementation(async (values) => {
      settings.values = tileOrder.schema.parse(values);
      return true;
    });
    const draw = () => {
      const section = find(surface(), (e) => e.props.family === "claude");
      return mount(section.type as (props: unknown) => ReactNode, {
        ...section.props,
        display: { ...(section.props.display as object), filter: "ready" },
      })();
    };
    const tree = draw();
    const tiles = [...elements(tree)].filter((e) => e.props.ref);
    expect(tiles).toHaveLength(2);
    tiles.forEach((tile, i) => {
      (tile.props.ref as (node: unknown) => void)({
        measureInWindow: (cb: (...args: number[]) => void) => cb(0, i * 250, 320, 238),
      });
    });
    const grip = find(tree, (e) => !!e.props.grip).props.grip as Element;
    const fire = (name: string, pageY: number) =>
      (grip.props[name] as (e: unknown) => void)({ nativeEvent: { pageX: 20, pageY } });
    fire("onResponderGrant", 20);
    fire("onResponderMove", 270);
    fire("onResponderTerminate", 270);
    fire("onResponderRelease", 270);
    expect(settings.save).not.toHaveBeenCalled();
    fire("onResponderGrant", 20);
    fire("onResponderRelease", 270);
    await nextTurn();
    expect(settings.save).toHaveBeenCalledExactlyOnceWith(
      { claude: ["two", "cli", "hidden", "one"], codex: ["other"] },
      "1",
    );
    const first = () => find(draw(), (e) => !!e.props.grip).props.grip as Element;
    expect(first().props.accessibilityLabel).toBe("Reorder two");
    settings.save.mockResolvedValueOnce(false);
    (first().props.onKeyDown as (e: unknown) => void)({ key: "ArrowDown", preventDefault: vi.fn() });
    expect(first().props.accessibilityLabel).toBe("Reorder one");
    (find(surface(), named("IconButton", "Account display")).props.onPress as () => void)();
    const controls = () => find(surface(), (e) => typeof e.props.change === "function" && !!e.props.display);
    const { change, display } = controls().props;
    (change as (value: unknown) => void)({ ...(display as object), filter: "ready" });
    await nextTurn();
    expect(first().props.accessibilityLabel).toBe("Reorder two");
    expect(controls().props.display).toMatchObject({ filter: "ready" });
    expect(settings.reload).toHaveBeenCalledOnce();
    expect(paseo.toast.error).toHaveBeenCalledOnce();
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("filters table rows and opens only the selected card", () => {
    const accounts = [account("one", { disabled: true, status: "limited" }), account("two", { status: "limited" })];
    const component = (name: string) => (e: Element) => typeof e.type === "function" && e.type.name === name;
    const section = find(setUp({ accounts }).surface(), component("FamilySection"));
    const draw = mount(section.type as (props: unknown) => ReactNode, {
      ...section.props,
      display: { dense: true, sort: "room", filter: "limited" },
    });
    const rows = [...elements(draw())].filter(component("AccountRow"));
    expect(rows.map((row) => row.props.account)).toEqual([accounts[1]]);
    expect([...elements(draw())].some(component("AccountCard"))).toBe(false);
    (required(rows[0]).props.toggle as () => void)();
    expect(find(draw(), component("AccountCard")).props.account).toEqual(accounts[1]);
  });

  it("keeps a card with an open form while the status filter stops matching it", () => {
    const accounts = [account("one", { auth: "api", apiEditable: true, status: "signed_out" })];
    const { surface } = setUp({ accounts });
    const component = (name: string) => (e: Element) => typeof e.type === "function" && e.type.name === name;
    const section = () => [...elements(surface())].find(component("FamilySection"));
    const open = required(section());
    const card = find(
      mount(open.type as (props: unknown) => ReactNode, {
        ...open.props,
        display: { dense: false, sort: "priority", filter: "signed_out" },
      })(),
      component("AccountCard"),
    );
    const draw = mount(card.type as (props: unknown) => ReactNode, card.props);
    const render = () => {
      effects.on = true;
      try {
        return draw();
      } finally {
        effects.on = false;
      }
    };
    expect(open.props.held).toEqual([]);
    (find(render(), named("Button", "Fix key")).props.onPress as () => void)();
    render();
    expect(required(section()).props.held).toEqual(["one"]);
    // Another client's fix, or this form's own save: the card stays until the form closes.
    const shown = mount(open.type as (props: unknown) => ReactNode, {
      ...open.props,
      accounts: [{ ...required(accounts[0]), status: "ready" }, account("two")],
      held: ["one"],
      display: { dense: false, sort: "priority", filter: "signed_out" },
    });
    expect([...elements(shown())].filter(component("AccountCard")).map((e) => e.props.account)).toMatchObject([
      { id: "one" },
    ]);
    (find(render(), named("ApiAccountModal")).props.onClose as () => void)();
    render();
    expect(required(section()).props.held).toEqual([]);
  });

  it("keeps cards with typed text or an open plan form while the filter stops matching them", () => {
    const { surface } = setUp({ accounts: [account("one"), account("two")] });
    const component = (name: string) => (e: Element) => typeof e.type === "function" && e.type.name === name;
    const section = () => required([...elements(surface())].find(component("FamilySection")));
    const open = section();
    const cards = [
      ...elements(
        mount(open.type as (props: unknown) => ReactNode, {
          ...open.props,
          display: { dense: false, sort: "priority", filter: "ready" },
        })(),
      ),
    ].filter(component("AccountCard"));
    const drawCard = (index: number) => {
      const card = required(cards[index]);
      const draw = mount(card.type as (props: unknown) => ReactNode, card.props);
      return () => {
        effects.on = true;
        try {
          return draw();
        } finally {
          effects.on = false;
        }
      };
    };
    const one = drawCard(0);
    (required(cardButton(one, "Show details for one")).props.onPress as () => void)();
    const type = (text: string) =>
      (find(one(), named("SettingsInput", "Skip models")).props.onChangeText as (text: string) => void)(text);
    type("opus");
    one();
    expect(section().props.held).toEqual(["one"]);

    const two = drawCard(1);
    const press = (label: string) => {
      const { type: Plan, props } = find(two(), component("AccountPlan"));
      const plan = mount(Plan as (props: unknown) => ReactNode, props);
      (find(plan(), named("Button", label)).props.onPress as () => void)();
      two();
    };
    (required(cardButton(two, "Show details for two")).props.onPress as () => void)();
    press("Renewal date");
    expect(section().props.held).toEqual(["one", "two"]);
    type("");
    one();
    expect(section().props.held).toEqual(["two"]);
    press("Cancel");
    expect(section().props.held).toEqual([]);
  });

  describe("an open card", () => {
    const component = (name: string) => (e: Element) => typeof e.type === "function" && e.type.name === name;
    const withEffects = (draw: () => Element) => () => {
      effects.on = true;
      try {
        return draw();
      } finally {
        effects.on = false;
      }
    };
    /** Account "one" with its details shown; `saved` changes it as another client's save would. */
    const setUpCard = (view: Partial<AccountView>) => {
      const { surface, store } = setUp({ accounts: [account("one", view), account("two")] });
      const section = () => find(surface(), component("FamilySection"));
      const list = section();
      const entry = find(mount(list.type as (props: unknown) => ReactNode, list.props)(), component("AccountCard"));
      const props = { ...entry.props } as { account: AccountView };
      const render = withEffects(mount(entry.type as (props: unknown) => ReactNode, props));
      const toggle = (label: string) => (required(cardButton(render, label)).props.onPress as () => void)();
      toggle("Show details for one");
      /** The mounted plan section, fed by the card as React would. */
      const openPlan = () => {
        const plan = find(render(), component("AccountPlan"));
        const live = { ...plan.props };
        const draw = withEffects(mount(plan.type as (props: unknown) => ReactNode, live));
        return () => {
          Object.assign(live, find(render(), component("AccountPlan")).props);
          return draw();
        };
      };
      const saved = (next: Partial<AccountView>) => {
        props.account = { ...props.account, ...next };
      };
      return { render, toggle, openPlan, saved, store, held: () => section().props.held };
    };
    const press = (draw: () => Element, label: string) =>
      (find(draw(), named("Button", label)).props.onPress as () => void)();
    const type = (draw: () => Element, label: string, value: string) =>
      (
        find(draw(), (e) => e.type === "TextInput" && e.props.accessibilityLabel === label).props.onChangeText as (
          text: string,
        ) => void
      )(value);

    it("has nothing left to save once a list that reads the same is saved", async () => {
      const { render, store, held } = setUpCard({ excludedModels: ["opus", "gpt-5.4"] });
      store.rpc.mockResolvedValue({});
      const skip = find(render(), named("SettingsInput", "Skip models")).props;
      // Shown on every provider's card, so no provider's model name.
      expect(skip.placeholder).toBe("None");
      (skip.onChangeText as (text: string) => void)("opus,gpt-5.4");
      const save = () => [...elements(render())].find(named("SettingsAction", "Save skipped models"))?.props;
      expect(save()?.disabled).toBe(false);
      (required(save()).onPress as () => void)();
      await nextTurn();
      expect(save()).toBeUndefined();
      expect(held()).toEqual([]);
    });

    it("closes the first renewal form once saved, also with the details hidden by then", async () => {
      const { render, toggle, openPlan, saved, store } = setUpCard({});
      let finish = () => {};
      store.rpc.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      const plan = openPlan();
      press(plan, "Renewal date");
      type(plan, "Renewal (YYYY-MM-DD)", "2027-01-31");
      press(plan, "Save");
      toggle("Hide details for one");
      plan();
      saved({ planSettings: { kind: "renewal", date: "2027-01-31", estimated: false } });
      finish();
      await nextTurn();
      expect(find(render(), component("AccountPlan")).props.values).toBeUndefined();
    });

    it("saves an edited budget with the rates another client saved since", () => {
      const budget = {
        kind: "budget" as const,
        usd: 10,
        day: 1,
        time: "00:00",
        zone: "UTC",
        input: 1,
        output: 2,
        cachedInput: 0,
        cacheWrite: 0,
      };
      const { openPlan, saved, store } = setUpCard({ auth: "api", spent: 1, planSettings: budget });
      store.rpc.mockResolvedValue({});
      const plan = openPlan();
      press(plan, "Budget and billing cycle");
      saved({ planSettings: { ...budget, input: 5, output: 25 } });
      expect(find(plan(), named("Button", "Save")).props.disabled).toBe(true);
      type(plan, "Monthly budget (USD)", "20");
      press(plan, "Save");
      expect(store.rpc.mock.calls.at(-1)?.[1]).toMatchObject({ plan: { ...budget, usd: 20, input: 5, output: 25 } });
    });
  });

  it("doesn't claim to be checking once a reading came back without windows", () => {
    const usage = {
      fetchedAt: new Date().toISOString(),
      cached: false,
      error: null,
      credits: { balance: 120, unlimited: false },
      resets: null,
      windows: [],
    };
    const { card } = setUp({ accounts: [account("biz", { family: "codex", usage })] });
    const shown = textOf(card("biz", "codex")());
    expect(shown).toContain("No usage limits reported.");
    expect(shown).not.toContain("Checking usage");
  });

  describe("a Codex CLI login on an API key", () => {
    const usage = {
      fetchedAt: new Date().toISOString(),
      cached: false,
      error: "Signed in with an API key, not a ChatGPT plan.",
      credits: null,
      resets: null,
      windows: [],
    };
    const cli = { family: "codex", kind: "main", plan: "API key", usage } as const;

    it("says on its card when its limit ends", () => {
      const limitedUntil = new Date(Date.now() + 29.5 * 60_000).toISOString();
      const { card } = setUp({ accounts: [account("key", { ...cli, status: "limited", limitedUntil })] });
      expect(textOf(card("key", "codex")())).toContain("Limit reached · resets in");
    });

    it("offers no place in the routing order and no usage alert on its expanded card", () => {
      const { card } = setUp({ accounts: [account("key", { ...cli, usage: { ...usage, error: null } })] });
      const render = card("key", "codex");
      (find(render(), named("IconButton", "Show details")).props.onPress as () => void)();
      expect([...elements(render())].filter(({ type }) => type === "SettingsSelect")).toEqual([]);
      const plan = mount(AccountPlan as (props: unknown) => ReactNode, {
        theme,
        store: {},
        account: account("key", cli),
        expanded: true,
        values: undefined,
        setValues: () => undefined,
      });
      expect([...elements(plan())].filter(({ type }) => type === "SettingsSelect")).toEqual([]);
    });

    it("reads as ready in the table, not stale", () => {
      // As the Codex adapter reads one (server/providers/codex.ts).
      const ready = account("key", { ...cli, status: "ready", usage: { ...usage, error: null } });
      expect(metrics(ready, Date.now()).stale).toBe(false);
    });
  });

  it("says why a reading failed also on the card of an account at its limit", () => {
    const limitedUntil = new Date(Date.now() + 29.5 * 60_000).toISOString();
    const failed = {
      fetchedAt: limitedUntil,
      windows: [],
      error: "Anthropic didn't answer.",
      cached: false,
      resets: null,
      credits: null,
    };
    const { card } = setUp({ accounts: [account("sub", { status: "limited", limitedUntil, usage: failed })] });
    const shown = textOf(card("sub")());
    expect(shown).toContain("resets in");
    expect(shown).toContain("Anthropic didn't answer.");
  });

  it("says in a toast why a removal was refused once its card is gone", async () => {
    effects.on = true;
    const { card, store } = setUp({ accounts: [account("work", { isDefault: true }), account("home")] });
    let refuse: (error: Error) => void = () => undefined;
    store.rpc.mockImplementation(() => new Promise((_resolve, reject) => (refuse = reject)));
    const render = card("home") as (() => Element) & { unmount(): void };
    (required(cardButton(render, "Remove")).props.onPress as () => void)();
    const danger = find(render(), (element) => element.type === "Button" && element.props.tone === "danger");
    (danger.props.onPress as () => void)();
    expect(store.rpc).toHaveBeenCalledOnce();
    render.unmount();
    refuse(new Error("Archive its conversations first."));
    await nextTurn();
    effects.on = false;
    expect(paseo.toast.error).toHaveBeenCalledWith("Archive its conversations first.");
  });

  it("shows no exclusions once another client cleared the ones typed here", () => {
    const { surface } = setUp({ accounts: [account("home"), account("work")] });
    const component = (name: string) => (e: Element) => typeof e.type === "function" && e.type.name === name;
    const section = find(surface(), component("FamilySection"));
    const entry = find(mount(section.type as (props: unknown) => ReactNode, section.props)(), component("AccountCard"));
    const props = { ...entry.props } as { account: AccountView };
    const render = mount(entry.type as (props: unknown) => ReactNode, props);
    (required(cardButton(render, "Priority and weight")).props.onPress as () => void)();
    const box = () => find(render(), named("SettingsInput", "Skip models")).props;
    (box().onChangeText as (text: string) => void)("opus");
    const saved = props.account;
    props.account = { ...saved, excludedModels: ["opus"] };
    expect(box().initialValue).toBe("opus");
    props.account = { ...saved, excludedModels: [] };
    expect(box().initialValue).toBe("");
  });

  it("opens sign-in for the selected active subscription", () => {
    const { surface, card } = setUp({ accounts: [account("work"), account("home")] });
    (required(cardButton(card("work"), "Sign in again")).props.onPress as () => void)();
    const modal = find(surface(), named("AddAccountModal"));
    expect(modal.props).toMatchObject({ accountId: "work", family: "claude" });
  });

  it("validates model exclusions before saving", async () => {
    const { card, store } = setUp();
    const render = card("home");
    (required(cardButton(render, "Priority and weight")).props.onPress as () => void)();
    const edit = find(render(), named("SettingsInput", "Skip models")).props.onChangeText as (text: string) => void;
    const save = () => find(render(), named("SettingsAction", "Save skipped models")).props;
    edit("*");
    expect(save().disabled).toBe(true);
    edit("opus, claude-fable-5");
    expect(save().disabled).toBe(false);
    (save().onPress as () => void)();
    expect(store.rpc).toHaveBeenCalledWith(setAccountPriority, {
      accountId: "home",
      excludedModels: ["opus", "claude-fable-5"],
    });
  });

  it("edits weight without changing priority", async () => {
    const { card, store } = setUp();
    const render = card("home");
    (required(cardButton(render, "Priority and weight")).props.onPress as () => void)();
    const weight = find(render(), named("SettingsSelect", "Weight"));
    await (weight.props.onValueChange as (value: string) => Promise<void>)("3");
    expect(store.rpc).toHaveBeenCalledWith(setAccountPriority, { accountId: "home", weight: 3 });
  });

  it("says above Pi's accounts what a proxy on them reaches, and only there", () => {
    const sections = (tree: Element) =>
      [...elements(tree)]
        .filter((element) => typeof element.type === "function" && element.type.name === "FamilySection")
        .map((section) => {
          const render = mount(section.type as (props: unknown) => ReactNode, section.props);
          if (section.props.family === "pi")
            (find(render(), named("IconButton", "Provider setup")).props.onPress as () => void)();
          return { family: section.props.family, tree: render() };
        });
    const isPiNote = (element: Element) => typeof element.type === "function" && element.type.name === "PiSectionNotes";
    const withPi = sections(
      setUp({
        accounts: [account("work", { isDefault: true }), account("Pi (CLI login)", { family: "pi", kind: "main" })],
      }).surface(),
    );
    expect(withPi.map((section) => [section.family, [...elements(section.tree)].some(isPiNote)])).toEqual([
      ["claude", false],
      ["codex", false],
      ["pi", true],
    ]);
    // The notes are upstream's own (client/accounts/pi-accounts.tsx), its note about proxies among them.
    const notes = find(required(withPi[2]).tree, isPiNote);
    const note = find(
      mount(notes.type as (props: unknown) => ReactNode, notes.props)(),
      (element) => typeof element.type === "function" && element.type.name === "PiProxyNote",
    );
    const text = textOf(mount(note.type as (props: unknown) => ReactNode, note.props)());
    expect(text).toContain("Running agents switch when they reopen.");
    expect(text).toContain("It's also written as httpProxy in Pi's settings");
    // Hide the Pi section without a Pi account.
    expect(sections(setUp().surface()).map((section) => section.family)).toEqual(["claude", "codex"]);
  });

  describe("proxy box", () => {
    /** The proxy box of the account called `home`, opened from its card. */
    function open(proxy: string | null, overrides: Partial<AccountView> = {}) {
      const { card } = setUp({
        accounts: [account("work", { isDefault: true }), account("home", { proxy, proxyEditable: true, ...overrides })],
      });
      const render = card("home");
      (required(cardButton(render, "Proxy")).props.onPress as () => void)();
      const modal = find(
        render(),
        (element) => typeof element.type === "function" && element.type.name === "ProxyModal",
      );
      const draw = mount(modal.type as (props: unknown) => ReactNode, modal.props);
      const input = (tree: Element) => find(tree, named("TextInput"));
      const saveDisabled = (tree: Element) =>
        find(tree, (element) => element.type === "Button" && element.props.label === "Save").props.disabled;
      const type = (text: string) => (input(draw()).props.onChangeText as (text: string) => void)(text);
      return { draw, input, saveDisabled, type };
    }

    it("opens with the account's proxy in it, saved once it's changed", () => {
      const { draw, input, saveDisabled, type } = open("http://127.0.0.1:2020");
      expect(input(draw()).props.value).toBe("http://127.0.0.1:2020");
      expect(saveDisabled(draw())).toBe(true);
      expect(textOf(draw())).toContain("No changes yet.");
      type("http://127.0.0.1:7890");
      expect(saveDisabled(draw())).toBe(false);
      expect(textOf(draw())).not.toContain("No changes yet.");
    });

    it("shows a proxy's password hidden, and saves a change only with it typed again", () => {
      const { draw, input, saveDisabled, type } = open("http://me:•••@proxy.example:8080");
      expect(input(draw()).props.value).toBe("http://me:•••@proxy.example:8080");
      type("http://me:•••@proxy.example:8443");
      expect(saveDisabled(draw())).toBe(true);
      expect(textOf(draw())).toContain("type it in full");
      expect(textOf(draw())).not.toContain("No changes yet.");
      type("http://me:secret@proxy.example:8443");
      expect(saveDisabled(draw())).toBe(false);
    });

    it("says which proxy an account without its own goes through, and where that's set", () => {
      const inheritedProxy = { proxy: "http://127.0.0.1:1133", from: "~/.claude/settings.json" };
      expect(textOf(open(null, { inheritedProxy }).draw())).toContain(
        "Now: no proxy of its own; it goes through http://127.0.0.1:1133, set in ~/.claude/settings.json.",
      );
      expect(textOf(open("http://127.0.0.1:7890", { inheritedProxy }).draw())).toContain("Now: http://127.0.0.1:7890.");
      // The empty box keeps that proxy, so that's what it shows; an example address would read as one in use.
      const box = open(null, { inheritedProxy });
      expect(box.input(box.draw()).props.placeholder).toBe("http://127.0.0.1:1133");
      const bare = open(null);
      expect(bare.input(bare.draw()).props.placeholder).toBe("http://host:port");
    });

    it("doesn't describe an Antigravity gateway's proxy as Pi's", () => {
      const { card } = setUp({
        accounts: [account("gateway", { family: "antigravity", auth: "api", proxyEditable: true })],
      });
      const render = card("gateway", "antigravity");
      (required(cardButton(render, "Proxy")).props.onPress as () => void)();
      const modal = find(
        render(),
        (element) => typeof element.type === "function" && element.type.name === "ProxyModal",
      );
      const shown = textOf(mount(modal.type as (props: unknown) => ReactNode, modal.props)());
      expect(shown).toContain("Agents started after saving use the new setting");
      expect(shown).not.toContain("httpProxy");
    });

    it("says why the proxy can't be set here, with nothing to type or save", () => {
      const tree = open(null, {
        kind: "main",
        proxyBlocked: "~/.claude/settings.json sets HTTPS_PROXY in its env",
      }).draw();
      expect(textOf(tree)).toContain("~/.claude/settings.json sets HTTPS_PROXY in its env");
      expect(textOf(tree)).not.toContain("Agents started after saving");
      expect(textOf(tree)).not.toContain("No changes yet.");
      const buttons = [...elements(tree)]
        .filter((element) => element.type === "Button")
        .map((element) => element.props.label);
      expect(buttons).toEqual(["Close"]);
      expect([...elements(tree)].some(named("TextInput"))).toBe(false);
    });

    it("changes the CLI login's in ~/.claude/settings.json when it's set there, saying what else goes by it", () => {
      const { draw, input, saveDisabled, type } = open("http://127.0.0.1:1133", {
        kind: "main",
        proxyFile: "~/.claude/settings.json",
        proxyFollowers: ["Work", "Personal"],
        inheritedProxy: { proxy: "http://127.0.0.1:2020", from: "the daemon's environment" },
      });
      const shown = textOf(draw());
      expect(shown).toContain("Now: http://127.0.0.1:1133, set in ~/.claude/settings.json.");
      expect(shown).toContain(
        "Saving changes it there, so plain claude in a terminal uses it too, and so does every added account without a proxy of its own (Work and Personal).",
      );
      expect(shown).toContain(
        "Removing it takes it out of there, and they then go through http://127.0.0.1:2020, set in the daemon's environment.",
      );
      expect(input(draw()).props.value).toBe("http://127.0.0.1:1133");
      const remove = find(draw(), (element) => element.type === "Button" && element.props.label === "Remove proxy");
      expect(remove.props.tooltip).toBe("Take the proxy out of ~/.claude/settings.json");
      type("http://127.0.0.1:7890");
      expect(saveDisabled(draw())).toBe(false);
    });
  });

  describe("fast mode box", () => {
    beforeEach(() => void vi.useFakeTimers({ now: Date.parse("2026-12-20T12:00:00Z"), toFake: ["Date"] }));
    afterEach(() => vi.useRealTimers());

    /** The Fast mode box of the ChatGPT subscription account called `home`, opened from its card. */
    function open(until?: string, zone?: string) {
      const { card, store } = setUp({
        accounts: [
          account("work", { isDefault: true }),
          account("home", { family: "codex", codexFastUntil: until, codexFastZone: zone }),
        ],
      });
      const render = card("home", "codex");
      (required(cardButton(render, "Fast mode")).props.onPress as () => void)();
      const modal = find(
        render(),
        (element) => typeof element.type === "function" && element.type.name === "CodexFastModal",
      );
      const draw = mount(modal.type as (props: unknown) => ReactNode, modal.props);
      const input = (tree: Element) => find(tree, named("TextInput"));
      const saveDisabled = (tree: Element) =>
        find(tree, (element) => element.type === "Button" && element.props.label === "Save").props.disabled;
      const type = (text: string) => (input(draw()).props.onChangeText as (text: string) => void)(text);
      return { draw, input, saveDisabled, type, store };
    }

    it("opens with the account's date in it, saved once it's changed, through the setCodexFastUntil contract", async () => {
      const { draw, input, saveDisabled, type, store } = open("2026-12-31");
      expect(input(draw()).props.value).toBe("2026-12-31");
      expect(saveDisabled(draw())).toBe(true);
      expect(textOf(draw())).toContain("No changes yet.");
      type("2027-01-15");
      expect(saveDisabled(draw())).toBe(false);
      expect(textOf(draw())).not.toContain("No changes yet.");
      (
        find(draw(), (element) => element.type === "Button" && element.props.label === "Save").props
          .onPress as () => void
      )();
      await nextTurn();
      expect(store.rpc).toHaveBeenCalledWith(setCodexFastUntil, {
        accountId: "home",
        until: "2027-01-15",
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      expect(paseo.toast.show).toHaveBeenCalledWith("Fast mode date saved for home", expect.anything());
    });

    it("saves only a real date, saying what one looks like", () => {
      const { draw, saveDisabled, type } = open();
      expect(textOf(draw())).toContain("through the end of that day in your time zone when usage allows");
      expect(textOf(draw())).toContain("uses more quota");
      type("2026-02-30");
      expect(saveDisabled(draw())).toBe(true);
      expect(textOf(draw())).toContain("Enter a real date (YYYY-MM-DD).");
      type("2026-12-31");
      expect(saveDisabled(draw())).toBe(false);
    });

    it("refuses a date that has passed, which would never turn Fast mode on", () => {
      const { draw, saveDisabled, type, input, store } = open();
      type("2026-12-18");
      expect(textOf(draw())).toContain("That date has passed. Use today or later.");
      expect(saveDisabled(draw())).toBe(true);
      (input(draw()).props.onSubmitEditing as () => void)();
      expect(store.rpc).not.toHaveBeenCalled();
      type("2026-12-21");
      expect(textOf(draw())).not.toContain("That date has passed");
      expect(saveDisabled(draw())).toBe(false);
    });

    it("saves the same date again from another time zone, where the day ends at another time", () => {
      const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const there = here === "Asia/Tokyo" ? "Asia/Seoul" : "Asia/Tokyo";
      const same = open("2026-12-31", here);
      expect(same.saveDisabled(same.draw())).toBe(true);
      const moved = open("2026-12-31", there);
      expect(moved.saveDisabled(moved.draw())).toBe(false);
    });

    it("clears the date with Clear, and offers no Clear while off", async () => {
      const off = open();
      expect(
        [...elements(off.draw())].some((element) => element.type === "Button" && element.props.label === "Clear"),
      ).toBe(false);
      const { draw, store } = open("2026-12-31");
      (
        find(draw(), (element) => element.type === "Button" && element.props.label === "Clear").props
          .onPress as () => void
      )();
      await nextTurn();
      expect(store.rpc).toHaveBeenCalledWith(setCodexFastUntil, {
        accountId: "home",
        until: "",
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      expect(paseo.toast.show).toHaveBeenCalledWith("Fast mode date cleared for home", expect.anything());
    });

    it("offers Fast mode on a ChatGPT subscription card only, naming its date there while set", () => {
      const azure = { endpoint: "https://r.openai.azure.com/openai/v1" } as unknown as AccountView["azure"];
      const { card } = setUp({
        accounts: [
          account("work", { isDefault: true }),
          account("chat", { family: "codex", codexFastUntil: "2099-12-31" }),
          account("key", { family: "codex", auth: "api", azure }),
        ],
      });
      const chat = card("chat", "codex");
      const work = card("work");
      const key = card("key", "codex");
      expect(cardButton(chat, "Fast mode")?.props.label).toBe("Fast mode until Dec 31, 2099");
      expect(cardButton(chat, "Fast mode")?.props.pressed).toBe(true);
      expect(cardButton(chat, "Fast mode")?.props.icon).toBe("Gauge");
      expect(cardButton(work, "Fast mode")).toBeUndefined();
      expect(cardButton(key, "Fast mode")).toBeUndefined();
      const badge = (render: () => Element) =>
        [...elements(render())].find(
          (element) => element.type === "Badge" && element.props.label === "Fast until Dec 31, 2099",
        );
      expect(badge(chat)?.props.label).toBe("Fast until Dec 31, 2099");
      expect(badge(work)).toBeUndefined();
    });
  });

  describe("where accounts are kept", () => {
    it("offers script migration beside the current PATH and refreshes after success", async () => {
      const { surface, store } = setUp({ launchers: "/legacy", launcherMigration: "/paseo/bin" });
      const section = find(
        surface(),
        (element) => typeof element.type === "function" && element.type.name === "FamilySection",
      );
      const draw = mount(section.type as (props: unknown) => ReactNode, section.props);
      (find(draw(), named("IconButton", "Provider setup")).props.onPress as () => void)();
      const hint = find(draw(), (element) => typeof element.type === "function" && element.type.name === "ShellHint");
      const tree = mount(hint.type as (props: unknown) => ReactNode, hint.props)();
      expect(textOf(tree)).toContain('export PATH="/legacy:$PATH"');
      expect(textOf(tree)).toContain("/paseo/bin");
      await (find(tree, named("Button", "Migrate scripts")).props.onPress as () => void)();
      expect(store.rpc).toHaveBeenCalledWith(migrateClaudeLaunchers, {});
      expect(store.refresh).toHaveBeenCalled();
    });

    /** The folder box, opened from under the Claude accounts. */
    function open(claudeHomes: StateView["claudeHomes"]) {
      const { surface, store } = setUp({ claudeHomes });
      const section = find(
        surface(),
        (element) => typeof element.type === "function" && element.type.name === "FamilySection",
      );
      const drawSection = mount(section.type as (props: unknown) => ReactNode, section.props);
      (find(drawSection(), named("IconButton", "Provider setup")).props.onPress as () => void)();
      const hint = find(
        drawSection(),
        (element) => typeof element.type === "function" && element.type.name === "HomesHint",
      );
      const render = mount(hint.type as (props: unknown) => ReactNode, hint.props);
      const { action } = find(render(), (element) => element.props.icon === "FolderOpen").props;
      (find(action as ReactNode, named("IconButton", "Change where accounts are kept")).props.onPress as () => void)();
      const modal = find(
        render(),
        (element) => typeof element.type === "function" && element.type.name === "HomesModal",
      );
      const draw = mount(modal.type as (props: unknown) => ReactNode, modal.props);
      const input = (tree: Element) => find(tree, named("TextInput"));
      const saveDisabled = (tree: Element) =>
        find(tree, (element) => element.type === "Button" && element.props.label === "Save").props.disabled;
      const type = (text: string) => (input(draw()).props.onChangeText as (text: string) => void)(text);
      return { hint: render, draw, input, saveDisabled, type, store };
    }

    it("names the folder under the Claude accounts, and only there", () => {
      const { hint } = open({ dir: "~/.claude-config", isDefault: true });
      expect(textOf(hint())).toContain("~/.claude-config");
      // Older servers don't say, and keep accounts in the plugin's folder.
      const section = find(
        setUp().surface(),
        (element) => typeof element.type === "function" && element.type.name === "FamilySection",
      );
      const tree = mount(section.type as (props: unknown) => ReactNode, section.props)();
      expect(
        [...elements(tree)].some((element) => typeof element.type === "function" && element.type.name === "HomesHint"),
      ).toBe(false);
    });

    it("saves another folder once one is typed, saying the accounts move there", async () => {
      const { draw, input, saveDisabled, type, store } = open({ dir: "~/.claude-config", isDefault: true });
      expect(input(draw()).props.value).toBe("");
      expect(input(draw()).props.placeholder).toBe("~/.claude-config");
      expect(saveDisabled(draw())).toBe(true);
      expect(textOf(draw())).toContain("No changes yet.");
      type("~/accounts");
      expect(saveDisabled(draw())).toBe(false);
      expect(textOf(draw())).not.toContain("No changes yet.");
      store.rpc.mockResolvedValue({ ok: true, dir: "~/accounts", moving: 2 });
      (
        find(draw(), (element) => element.type === "Button" && element.props.label === "Save").props
          .onPress as () => void
      )();
      await nextTurn();
      expect(store.rpc).toHaveBeenCalledWith(setClaudeHomesDir, { dir: "~/accounts" });
      expect(paseo.toast.show).toHaveBeenCalledWith(
        "Claude accounts are kept in ~/accounts now · 2 to move once idle",
        expect.anything(),
      );
    });

    it("goes back to the default when emptied", () => {
      const { draw, input, saveDisabled, type } = open({ dir: "~/accounts", isDefault: false });
      expect(input(draw()).props.value).toBe("~/accounts");
      expect(saveDisabled(draw())).toBe(true);
      type("");
      expect(saveDisabled(draw())).toBe(false);
    });

    it("says on a card where its folder is moving and what it waits for, or why it couldn't", () => {
      const waiting = {
        to: "~/.claude-config",
        waiting: "Claude Code runs on it (an agent or a terminal); it moves once that stops",
        error: null,
        stays: null,
      };
      const failed = {
        to: "~/.claude-config/claude-home",
        waiting: null,
        error: "the Keychain entry is locked",
        stays: null,
      };
      expect(textOf(setUp({ accounts: [account("home", { moving: waiting })] }).card("home")())).toContain(
        "Moving its folder to ~/.claude-config: Claude Code runs on it (an agent or a terminal); it moves once that stops",
      );
      expect(textOf(setUp({ accounts: [account("home", { moving: failed })] }).card("home")())).toContain(
        "Couldn't move its folder to ~/.claude-config/claude-home: the Keychain entry is locked",
      );
    });

    it("says on a card why its folder stays where it is, which isn't an error", () => {
      const stays = {
        to: "~/.claude-config",
        waiting: null,
        error: null,
        stays: "its Keychain sign-in is too long to copy without showing it in the process list",
      };
      const shown = textOf(setUp({ accounts: [account("home", { moving: stays })] }).card("home")());
      expect(shown).toContain(
        "Its folder stays where it is instead of moving to ~/.claude-config: its Keychain sign-in is too long to copy without showing it in the process list",
      );
      expect(shown).not.toContain("Couldn't move");
      expect(shown).not.toContain("Moving its folder");
    });
  });

  it("saves the selected window on the selected account without opening details", async () => {
    const usage = {
      fetchedAt: new Date().toISOString(),
      cached: false,
      error: null,
      resets: null,
      credits: null,
      windows: ["five_hour", "weekly"].map((id) => ({ id, label: id, usedPercent: 50, resetsAt: null })),
    };
    const { card, store } = setUp({
      accounts: [account("work", { usage }), account("home", { usage, quotaCeilings: { weekly: 80 } })],
    });
    const bars = [...elements(card("home")())].filter(named("UsageBar"));
    expect(bars.map((bar) => bar.props.ceiling)).toEqual([100, 80]);
    const { windowId, onCeiling } = required(bars[1]).props;
    await (onCeiling as (id: string, percent: number) => Promise<void>)(windowId as string, 65);
    expect(store.rpc).toHaveBeenCalledWith(setQuotaCeiling, { accountId: "home", windowId: "weekly", percent: 65 });
    expect(store.refresh).toHaveBeenCalledOnce();
  });

  it("refreshes one Claude subscription account's usage from its card", () => {
    const { card, store } = setUp({
      accounts: [account("work", { isDefault: true }), account("home"), account("metered", { auth: "api" })],
    });
    const button = (render: () => Element) =>
      [...elements(render())].find(
        (element) => element.type === "IconButton" && String(element.props.label).startsWith("Refresh usage"),
      );
    (required(button(card("home"))).props.onPress as () => void)();
    expect(store.refresh).toHaveBeenCalledWith({ refreshUsage: true, accountId: "home" });
    // An API account has no usage to read.
    expect(button(card("metered"))).toBeUndefined();
  });

  it("keeps a removal marked as running when a usage read started earlier finishes", async () => {
    const { card, store } = setUp();
    let read!: () => void;
    store.refresh.mockImplementationOnce(() => new Promise<undefined>((resolve) => (read = () => resolve(undefined))));
    store.rpc.mockImplementation(() => new Promise(() => undefined));
    const render = card("home");
    (required(cardButton(render, "Refresh usage")).props.onPress as () => void)();
    (required(cardButton(render, "Remove")).props.onPress as () => void)();
    const confirm = () =>
      find(render(), (element) => element.type === "Button" && element.props.label === "Remove" && !element.props.size);
    (confirm().props.onPress as () => void)();
    expect(confirm().props.busy).toBe(true);
    read();
    await nextTurn();
    expect(confirm().props.busy).toBe(true);
    expect(required(cardButton(render, "Refresh usage")).props.busy).toBe(false);
  });

  it("renames once, saying why Save is off, with the field locked until the host answers", async () => {
    const { card, store } = setUp();
    store.rpc.mockImplementation(() => new Promise(() => undefined));
    const render = card("home");
    (required(cardButton(render, "Rename")).props.onPress as () => void)();
    const modal = find(
      render(),
      (element) => typeof element.type === "function" && element.type.name === "RenameModal",
    );
    const draw = mount(modal.type as (props: unknown) => ReactNode, modal.props);
    const field = () => find(draw(), named("TextInput"));
    expect(textOf(draw())).toContain("No changes yet.");
    (field().props.onChangeText as (text: string) => void)(" ");
    expect(textOf(draw())).toContain("Enter a name.");
    (field().props.onSubmitEditing as () => void)();
    expect(store.rpc).not.toHaveBeenCalled();
    (field().props.onChangeText as (text: string) => void)("Personal");
    expect(textOf(draw())).not.toMatch(/No changes yet|Enter a name/);
    (field().props.onSubmitEditing as () => void)();
    (field().props.onSubmitEditing as () => void)();
    expect(store.rpc).toHaveBeenCalledTimes(1);
    expect(field().props.editable).toBe(false);
  });

  it("says why an account's usage alert couldn't be saved", () => {
    const settings = {
      status: "ready",
      values: preferences.schema.parse({}),
      revision: "1",
      saving: false,
      saveError: null as string | null,
      save: vi.fn(async () => false),
    };
    paseo.settings = settings;
    const draw = mount(AccountPlan, { theme, store: {}, account: account("work"), expanded: true } as never);
    const alert = () => find(draw(), named("SettingsSelect", "Usage alert"));
    expect(alert().props.error).toBeNull();
    (alert().props.onValueChange as (value: string) => void)("70");
    settings.saveError = "The settings changed elsewhere.";
    expect(alert().props.error).toBe("The settings changed elsewhere.");
  });

  it("distinguishes remaining API budget from overspend", () => {
    const metered = account("metered", {
      auth: "api",
      spent: 3.25,
      planSettings: {
        kind: "budget",
        usd: 10,
        day: 1,
        time: "00:00",
        zone: "UTC",
        input: 1,
        output: 2,
        cachedInput: 0,
        cacheWrite: 0,
      },
    });
    const render = mount(AccountPlan, {
      theme,
      store: setUp().store,
      account: metered,
      expanded: false,
    } as unknown as Parameters<typeof AccountPlan>[0]);
    expect(textOf(render())).toContain("Est. $6.75 left in budget");
    metered.spent = 12;
    expect(textOf(render())).toContain("Est. $2.00 over budget");
    // A float hair over the budget is still $10.00 spent, not "$0.00 over budget".
    metered.spent = 10.0000000001;
    expect(textOf(render())).toContain("Est. $0.00 left in budget");
    metered.uncounted = 1;
    expect(textOf(render())).toMatch(/1 unmeasured turn(?!s)/);
    metered.uncounted = 2;
    expect(textOf(render())).toContain("2 unmeasured turns");
  });

  it("names the budget fields still to enter instead of a bare Fill fields", () => {
    const metered = account("metered", { auth: "api", spent: 0 });
    const props = {
      theme,
      store: setUp().store,
      account: metered,
      expanded: true,
      values: undefined as unknown,
      setValues: (values: unknown) => {
        props.values = values;
      },
    };
    const render = mount(AccountPlan, props as unknown as Parameters<typeof AccountPlan>[0]);
    (find(render(), named("Button", "Budget and billing cycle")).props.onPress as () => void)();
    const text = textOf(render());
    expect(text).not.toContain("Fill fields");
    expect(text).toContain("monthly budget");
    expect(text).toContain("input rate");
  });

  it("puts a wrongly typed budget or renewal value before what's still empty, as an error", () => {
    const form = (auth: AccountView["auth"], values: Record<string, string>) => {
      const render = mount(AccountPlan, {
        theme,
        store: setUp().store,
        account: account("work", { auth }),
        expanded: true,
        values,
        setValues: vi.fn(),
      } as unknown as Parameters<typeof AccountPlan>[0]);
      return find(render(), named("ErrorText")).props.error;
    };
    expect(form("api", {})).toBeNull();
    expect(form("api", { usd: "abc", input: "1" })).toBe("Enter the monthly budget.");
    expect(form("api", { usd: "abc", zone: "+08:00" })).toBe("Enter the monthly budget and time zone name.");
    expect(form("subscription", {})).toBeNull();
    expect(form("subscription", { date: "2027-02-31" })).toBe("Enter a real date (YYYY-MM-DD).");
  });

  it("explains a blocked banked reset on its disabled Use reset button", () => {
    const blocked = "Can be used once this account hits a limit.";
    const usage = {
      fetchedAt: new Date().toISOString(),
      cached: false,
      error: null,
      credits: null,
      windows: [],
      resets: { available: 2, usableNow: false, blockedReason: blocked, expiresAt: null, refills: [], label: null },
    };
    const { card } = setUp({ accounts: [account("home", { usage })] });
    const button = [...elements(card("home")())].find((e) => e.type === "Button" && e.props.label === "Use reset");
    expect(button).toBeDefined();
    expect(required(button).props.disabled).toBe(true);
    expect(required(button).props.tooltip).toBe(blocked);
  });

  it("opens the OpenAI key editor for a Codex API account", () => {
    const { card } = setUp({ accounts: [account("metered", { family: "codex", auth: "api" })] });
    const render = card("metered", "codex");
    (required(cardButton(render, "API settings")).props.onPress as () => void)();
    expect(find(render(), named("ApiAccountModal")).props.account).toMatchObject({ family: "codex", id: "metered" });
  });

  it('keeps a few of a wide card\'s buttons beside the name, and opens the rest from "…" under it', () => {
    let detailReads = 0;
    const home = Object.defineProperty(
      account("home", { status: "limited", proxyEditable: true, launcher: "claude-home.sh" }),
      "egress",
      {
        get() {
          detailReads++;
          return null;
        },
      },
    );
    const { card } = setUp({
      accounts: [account("work", { isDefault: true }), home],
    });
    const render = card("home");
    const labels = (tree: Element): string[] =>
      [...elements(tree)]
        .filter((element) => element.type === "IconButton" || element.type === "Button")
        .map((element) => String(element.props.label));
    const closed = labels(render());
    expect(closed.some((label: string) => label.includes("More actions"))).toBe(true);
    expect(closed.some((label: string) => label.startsWith("Remove"))).toBe(false);
    expect(closed.some((label: string) => label.startsWith("Show details"))).toBe(true);
    expect([...elements(render())].filter(named("IconButton"))).toHaveLength(5);
    (find(render(), named("IconButton", "More actions")).props.onPress as () => void)();
    const opened = labels(render());
    expect(opened.some((label: string) => label.includes("Fewer actions"))).toBe(true);
    expect(opened.some((label: string) => label.startsWith("Proxy"))).toBe(true);
    expect(opened.some((label: string) => label.startsWith("Rename"))).toBe(true);
    expect(opened.some((label: string) => label.startsWith("Remove"))).toBe(true);
    // Every card action names its account, so identical icons on different cards stay distinct to AT.
    expect(
      [...elements(render())].filter(
        (element) => element.type === "Button" && element.props.accessibilityLabel === "Remove for home",
      ),
    ).toHaveLength(1);
    (find(render(), named("IconButton", "Fewer actions")).props.onPress as () => void)();
    expect(labels(render())).toEqual(closed);
    (find(render(), named("IconButton", "Show details")).props.onPress as () => void)();
    expect(detailReads).toBe(0);
    expect(textOf(render())).toContain("Terminal:\u00a0claude-home.sh");
    expect(detailReads).toBe(1);
  });

  it("shares an added Claude account's sessions from its card, or gives it its own again, once confirmed", async () => {
    const { card, store } = setUp({
      accounts: [
        account("work", { isDefault: true }),
        account("home", { sessionsShared: false }),
        account("shared", { sessionsShared: true }),
      ],
    });
    store.rpc.mockResolvedValue({ ok: true, shared: true });
    const button = cardButton;
    const confirm = (render: () => Element, label: string) =>
      find(render(), (element) => element.type === "Button" && element.props.label === label);
    const home = card("home");
    // The card's button only asks.
    (required(button(home, "Default sessions folder")).props.onPress as () => void)();
    expect(store.rpc).not.toHaveBeenCalled();
    await (confirm(home, "Use the default folder").props.onPress as () => Promise<void>)();
    expect(store.rpc).toHaveBeenLastCalledWith(expect.anything(), { accountId: "home", shared: true });
    const shared = card("shared");
    (required(button(shared, "Own sessions folder")).props.onPress as () => void)();
    await (confirm(shared, "Use its own folder").props.onPress as () => Promise<void>)();
    expect(store.rpc).toHaveBeenLastCalledWith(expect.anything(), { accountId: "shared", shared: false });
    // Where the server doesn't offer it (the CLI login, another provider, an older server), there's none.
    expect(button(card("work"), "Default sessions folder")).toBeUndefined();
  });

  it("asks whether to sign out an account whose folder stays, off each time the dialog opens", async () => {
    const { card, store } = setUp({
      accounts: [account("work", { isDefault: true }), account("home", { externalHome: true }), account("own")],
    });
    store.rpc.mockResolvedValue({ ok: true, movedAgents: 0, moves: nothingMoved });
    const signOutSwitch = (render: () => Element) =>
      [...elements(render())].find(
        (element) => element.type === "SettingsSwitch" && element.props.label === "Also sign it out",
      );
    const removeButton = (render: () => Element) =>
      find(render(), (element) => element.type === "Button" && element.props.label === "Remove");
    const render = card("home");
    (required(cardButton(render, "Remove")).props.onPress as () => void)();
    expect(required(signOutSwitch(render)).props.value).toBe(false);
    (required(signOutSwitch(render)).props.onValueChange as (value: boolean) => void)(true);
    expect(removeButton(render).props.tooltip).toContain("sign it out");
    await (removeButton(render).props.onPress as () => Promise<void>)();
    expect(store.rpc).toHaveBeenLastCalledWith(expect.anything(), { accountId: "home", signOut: true });
    // Opened again, it starts off.
    (required(cardButton(render, "Remove")).props.onPress as () => void)();
    expect(required(signOutSwitch(render)).props.value).toBe(false);
    // A folder Accounts deletes is always signed out: nothing to ask.
    const own = card("own");
    (required(cardButton(own, "Remove")).props.onPress as () => void)();
    expect(signOutSwitch(own)).toBeUndefined();
    await (removeButton(own).props.onPress as () => Promise<void>)();
    expect(store.rpc).toHaveBeenLastCalledWith(expect.anything(), { accountId: "own" });
  });

  it("can't be told to keep an account while its removal runs", async () => {
    const { card, store } = setUp();
    let finish = () => {};
    store.rpc.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ok: true, movedAgents: 0, moves: nothingMoved });
        }),
    );
    const render = card("home");
    const dialog = () => find(render(), (element) => element.props.title === "Remove home?");
    (required(cardButton(render, "Remove")).props.onPress as () => void)();
    (find(dialog(), named("Button", "Remove")).props.onPress as () => void)();
    const cancel = find(dialog(), named("Button", "Cancel")).props;
    expect(cancel.disabled).toBe(true);
    finish();
    await nextTurn();
  });

  it("shows why a removal was refused in the Remove dialog, which stays open", async () => {
    const { card, store } = setUp();
    const refusal = [
      "2 ChatGPT conversations still run on home and can't move to another account:",
      "• “Fix the build” (3f9c2a4e-1b7d-4c55-9a0e-2d8f6b1c7e90)",
      "• Untitled agent (b81e7d0c-55a2-4f3e-8c19-6a7d2e4f0b13)",
      "Archive them (the work stays in your files), then remove home. To carry on with one, continue it on another account from the account button first.",
    ].join("\n");
    store.rpc.mockRejectedValue(new Error(refusal));
    const render = card("home");
    const dialog = () => find(render(), (element) => element.props.title === "Remove home?");
    const isOpen = () => [...elements(render())].some((element) => element.props.title === "Remove home?");
    // Selectable, so an agent's ID can be copied.
    const said = () =>
      [...elements(dialog())].find((element) => element.type === "Text" && element.props.selectable === true);
    const press = (label: string) => (find(dialog(), named("Button", label)).props.onPress as () => void)();
    (required(cardButton(render, "Remove")).props.onPress as () => void)();
    expect(said()).toBeUndefined();
    press("Remove");
    await vi.waitFor(() => expect(textOf(said())).toBe(refusal));
    expect(isOpen()).toBe(true);
    expect(paseo.toast.error).not.toHaveBeenCalled();
    expect(paseo.toast.show).not.toHaveBeenCalled();
    // Closed and opened again, it starts without it.
    press("Cancel");
    expect(isOpen()).toBe(false);
    (required(cardButton(render, "Remove")).props.onPress as () => void)();
    expect(said()).toBeUndefined();
    // Once nothing holds the account, removing it closes the dialog.
    store.rpc.mockResolvedValue({ ok: true, movedAgents: 0, moves: nothingMoved });
    press("Remove");
    await vi.waitFor(() => expect(isOpen()).toBe(false));
    expect(paseo.toast.show).toHaveBeenCalledWith("Removed home", expect.objectContaining({ variant: "success" }));
  });

  it("says a removal Paseo stopped waiting for goes on, rather than that it failed", async () => {
    const { card, store } = setUp();
    store.rpc.mockRejectedValue(new Error("Plugin RPC timed out after 30000ms"));
    const render = card("home");
    (required(cardButton(render, "Remove")).props.onPress as () => void)();
    const remove = find(render(), (element) => element.type === "Button" && element.props.label === "Remove");
    await (remove.props.onPress as () => Promise<void>)();
    // The dialog button discards remove()'s promise (`void`), so let its rejection settle.
    await Promise.resolve();
    await Promise.resolve();
    expect(paseo.toast.error).not.toHaveBeenCalled();
    expect(paseo.toast.show).toHaveBeenCalledWith(
      expect.stringMatching(/^Still removing home/),
      expect.objectContaining({ variant: "info" }),
    );
  });
});

describe("an agent's account menu", () => {
  const store = {
    getSnapshot: () => ({ state: {} as StateView, error: null, updatedAt: 0 }),
    subscribe: () => () => undefined,
    watch: () => () => undefined,
  } as unknown as ZeroSubStore;

  function setUp(entries: MenuEntry[]) {
    const close = vi.fn();
    const render = mount(accountMenu(store, () => entries) as (props: never) => ReactNode, { theme, close } as never);
    const entry = (label: string) =>
      find(render(), (element) => element.type === "Pressable" && element.props.accessibilityLabel === label);
    return { close, render, entry };
  }

  it("redraws every minute while open, so reset times keep up", () => {
    useMinute.mockClear();
    setUp([]).render();
    expect(useMinute).toHaveBeenCalledOnce();
  });

  it("puts an entry's second line under its title", () => {
    const { entry } = setUp([
      {
        kind: "item",
        id: "a",
        title: "david@example.com (limit reached ↻4h10m)",
        detail: "5h – · 7d –",
        icon: "Circle",
        behavior: { kind: "action", onPress: () => undefined },
      },
      {
        kind: "item",
        id: "b",
        title: "Manage accounts…",
        icon: "Users",
        behavior: { kind: "action", onPress: () => undefined },
      },
    ]);
    const lines = [...elements(entry("david@example.com (limit reached ↻4h10m), 5h – · 7d –").props.children)].filter(
      (element) => element.type === "Text",
    );
    expect(lines.map(textOf)).toEqual(["david@example.com (limit reached ↻4h10m)", "5h – · 7d –"]);
    expect(
      [...elements(entry("Manage accounts…").props.children)].filter((element) => element.type === "Text"),
    ).toHaveLength(1);
  });

  it("closes as an action runs, and shows what the action throws", async () => {
    const onPress = vi.fn(async () => {
      throw new Error("Couldn't reload this agent onto home.");
    });
    const { close, entry } = setUp([
      { kind: "item", id: "a", title: "home", icon: "Circle", behavior: { kind: "action", onPress } },
    ]);
    (entry("home").props.onPress as () => void)();
    expect(close).toHaveBeenCalled();
    await nextTurn();
    expect(paseo.toast.error).toHaveBeenCalledWith("Couldn't reload this agent onto home.");
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("leaves an entry that can't be picked alone", () => {
    const { entry } = setUp([
      {
        kind: "item",
        id: "a",
        title: "work",
        icon: "CircleCheck",
        disabled: true,
        behavior: { kind: "action", onPress: () => undefined },
      },
    ]);
    expect(entry("work").props.disabled).toBe(true);
  });

  it("opens a confirmation in its place, the same one as it re-renders", () => {
    const entries: MenuEntry[] = [
      {
        kind: "item",
        id: "use-reset",
        title: "Use a banked reset…",
        icon: "TimerReset",
        behavior: { kind: "popover", Content: Confirm },
      },
    ];
    const { close, render, entry } = setUp(entries);
    (entry("Use a banked reset…").props.onPress as () => void)();
    expect(close).not.toHaveBeenCalled();
    // The menu builds its entries afresh each time; what's open stays what was opened.
    entries[0] = { ...entries[0], behavior: { kind: "popover", Content: () => null } } as MenuEntry;
    const shown = render();
    expect(find(shown, (element) => element.type === Confirm).props).toMatchObject({ close });
    // The pressed entry is gone, and with it the focus: the confirmation takes it, so Escape still closes the menu.
    const page = find(shown, (element) => element.type === "View" && element.props.tabIndex === -1);
    const focus = vi.fn();
    (page.props.ref as (node: { focus(): void } | null) => void)({ focus });
    expect(focus).toHaveBeenCalledOnce();
    // The same function each time, so typing in the confirmation doesn't lose the focus as it re-renders.
    expect(find(render(), (element) => element.props.tabIndex === -1).props.ref).toBe(page.props.ref);
  });

  it("marks the list a menu and its entries menu items, with Escape closing it", () => {
    const preventDefault = vi.fn();
    const { close, render, entry } = setUp([
      { kind: "item", id: "a", title: "home", icon: "Circle", behavior: { kind: "action", onPress: () => undefined } },
    ]);
    expect(
      find(render(), (element) => element.type === "View" && element.props.accessibilityRole === "menu"),
    ).toBeDefined();
    expect(entry("home").props.accessibilityRole).toBe("menuitem");
    (entry("home").props.onKeyDown as (e: unknown) => void)({ key: "Escape", preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });
});
