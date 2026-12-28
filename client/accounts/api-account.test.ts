import { setImmediate as nextTurn } from "node:timers/promises";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { addApiAccount, updateApiAccount } from "../../shared/rpc";
import { drawn, type Element, find as findIn, mount, theme } from "../render.test-support";
import { ApiAccountForm } from "./api-account";
import { AzureAccountForm } from "./azure-account";

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  ...(await import("../render.test-support")).hooks,
}));
vi.mock("react-native", () => ({
  Dimensions: { get: () => ({ width: 1200 }) },
  Platform: { OS: "web" },
  Text: "Text",
  View: "View",
  Pressable: "Pressable",
  ActivityIndicator: "ActivityIndicator",
}));
vi.mock("@getpaseo/plugin/client", () => ({ openExternalUrl: async () => undefined }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  SettingsCard: "SettingsCard",
  SettingsSelect: "SettingsSelect",
  SettingsSwitch: "SettingsSwitch",
  copyText: () => undefined,
  Modal: Object.assign(() => null, { Content: "ModalContent" }),
  TextInput: "TextInput",
  useToast: () => ({ show: () => undefined, error: () => undefined }),
}));
vi.mock("../ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui")>()),
  Button: "Button",
  ErrorText: "ErrorText",
  useText: () => new Proxy({}, { get: () => ({}) }),
}));
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  useStore: (store: { state: unknown }) => ({ state: store.state }),
}));

const find = (tree: ReactNode, match: (element: Element) => boolean) => findIn(tree, match, drawn);

it.each(["claude", "codex"])("lets a %s API account replace just its key", async (family) => {
  const store = { rpc: vi.fn(async () => ({ ok: true })), refresh: vi.fn(async () => undefined) };
  const onDone = vi.fn();
  const account = { id: "existing", family, api: { keyKind: "api_key" } };
  const draw = mount(ApiAccountForm, { theme, store, account, onDone, onCancel: () => undefined } as never);
  const field = find(
    draw(),
    (element) => element.type === "TextInput" && element.props.accessibilityLabel === "API key",
  );
  const save = () => find(draw(), (element) => element.type === "Button" && element.props.label === "Save");
  expect(save().props.disabled).toBe(true);
  (field.props.onChangeText as (text: string) => void)(" replacement-key ");
  expect(save().props.disabled).toBe(false);
  (save().props.onPress as () => void)();
  await nextTurn();
  expect(store.rpc).toHaveBeenCalledWith(
    updateApiAccount,
    expect.objectContaining({ accountId: "existing", key: "replacement-key" }),
  );
  expect(onDone).toHaveBeenCalledWith("existing");
});

it("refuses an Azure endpoint without https:// before it's sent", () => {
  const draw = mount(AzureAccountForm, { theme, store: {}, onDone: () => undefined } as never);
  const type = (label: string, text: string) =>
    (
      find(draw(), (element) => element.type === "TextInput" && element.props.accessibilityLabel === label).props
        .onChangeText as (text: string) => void
    )(text);
  const add = () => find(draw(), (element) => element.type === "Button" && element.props.label === "Add account");
  type("Account name", "Azure");
  type("API key", "example-key");
  type("Endpoint URL", "http://example.openai.azure.com");
  expect(add().props.disabled).toBe(true);
  expect(find(draw(), (element) => element.type === "ErrorText").props.error).toBe("Use https:// for the endpoint.");
  type("Endpoint URL", "https://example.openai.azure.com");
  expect(add().props.disabled).toBe(false);
});

describe("saving", () => {
  function setUp(fields: Record<string, unknown> = {}) {
    let answer!: (value: unknown) => void;
    const store = {
      rpc: vi.fn(() => new Promise((resolve) => (answer = resolve))),
      refresh: vi.fn(async () => undefined),
    };
    const onDone = vi.fn();
    const draw = mount(ApiAccountForm, { theme, store, onDone, onCancel: () => undefined, ...fields } as never);
    const input = (label: string) =>
      find(draw(), (element) => element.type === "TextInput" && element.props.accessibilityLabel === label);
    const type = (label: string, text: string) => (input(label).props.onChangeText as (text: string) => void)(text);
    const button = (label: string) =>
      find(draw(), (element) => element.type === "Button" && element.props.label === label);
    const press = (label: string) => (button(label).props.onPress as () => void)();
    const shows = (text: string) =>
      [...drawn(draw())].some((element) => element.type === "Text" && element.props.children === text);
    return { store, onDone, draw, input, type, button, press, shows, answer: (value: unknown) => answer(value) };
  }

  it("locks the fields until the host answers, and saves once", async () => {
    const { store, onDone, input, type, press, answer } = setUp();
    type("Account name", "Gateway");
    type("API key", "sk-ant-example");
    expect(input("API key").props.editable).toBe(true);
    press("Add account");
    expect(input("Account name").props.editable).toBe(false);
    expect(input("API key").props.editable).toBe(false);
    press("Add account");
    expect(store.rpc).toHaveBeenCalledTimes(1);
    answer({ accountId: "claude-new" });
    await nextTurn();
    expect(onDone).toHaveBeenCalledWith("claude-new");
  });

  it("doesn't report to the dialog once Back or another tab replaced the form", async () => {
    const { onDone, draw, type, press, answer } = setUp();
    type("Account name", "Gateway");
    type("API key", "sk-ant-example");
    press("Add account");
    draw.unmount();
    answer({ accountId: "claude-new" });
    await nextTurn();
    expect(onDone).not.toHaveBeenCalled();
  });

  it.each([
    ["claude", "API or Gateway"],
    ["codex", "OpenAI"],
    ["antigravity", "Gateway"],
  ])("suggests a name that fits a %s account", (family, name) => {
    expect(setUp({ family }).input("Account name").props.placeholder).toBe(`For example: ${name}`);
  });

  it("asks for a gateway's base URL, adding or editing", () => {
    const adding = setUp({ family: "antigravity" });
    expect(adding.shows("Enter the name, key and base URL to add this account.")).toBe(true);
    adding.type("Account name", "Gateway");
    adding.type("API key", "example-key");
    expect(adding.button("Add account").props.disabled).toBe(true);
    expect(adding.shows("Enter the base URL to add this account.")).toBe(true);
    adding.type("Base URL", "http://gateway.example.com");
    expect(adding.button("Add account").props.disabled).toBe(true);
    expect(find(adding.draw(), (element) => element.type === "ErrorText").props.error).toBe(
      "Use https:// for a gateway outside this machine.",
    );
    adding.type("Base URL", "http://127.0.0.1:8080");
    expect(adding.button("Add account").props.disabled).toBe(false);
    adding.type("Base URL", "https://gateway.example.com");
    expect(adding.button("Add account").props.disabled).toBe(false);

    const editing = setUp({
      account: {
        id: "agy-1",
        family: "antigravity",
        api: { keyKind: "api_key", baseUrl: "https://gateway.example.com" },
      },
    });
    expect(editing.shows("No changes yet.")).toBe(true);
    editing.type("Base URL", "");
    expect(editing.button("Save").props.disabled).toBe(true);
    expect(editing.shows("Enter the base URL to save.")).toBe(true);
  });

  it("names the token wherever it named the key", () => {
    const account = { id: "gateway", family: "claude", api: { keyKind: "auth_token", keyHint: "9f2a" } };
    expect(setUp({ account }).input("Token").props.placeholder).toBe("Keep the current token (…9f2a)");
    const { draw, type, shows } = setUp();
    const insecure = (secret: string) =>
      `Over http:// the ${secret} travels unencrypted. Use https:// unless the gateway is on a network you trust.`;
    type("Base URL", "http://gateway.example.com");
    expect(shows(insecure("key"))).toBe(true);
    expect(shows("Enter the name and key to add this account.")).toBe(true);
    const kind = find(draw(), (element) => element.type === "SettingsSelect");
    (kind.props.onValueChange as (value: string) => void)("auth_token");
    expect(shows(insecure("token"))).toBe(true);
    expect(shows("Enter the name and token to add this account.")).toBe(true);
  });

  it("sends a Pi key without Claude's key type and traffic switches", () => {
    const { store, type, press } = setUp({ family: "pi" });
    type("Account name", "Work key");
    type("API key", "sk-ant-example");
    press("Add account");
    expect(store.rpc).toHaveBeenCalledWith(addApiAccount, {
      family: "pi",
      label: "Work key",
      key: "sk-ant-example",
      baseUrl: "",
      proxy: undefined,
      shareSessions: undefined,
    });
  });
});

describe("a new Claude API account's form", () => {
  it("adds it as a Claude account with the key kind and traffic switches chosen", async () => {
    const store = { rpc: vi.fn(async () => ({ accountId: "claude-new" })), refresh: vi.fn(async () => undefined) };
    const done = vi.fn();
    const fill = mount(ApiAccountForm, { theme, store, onDone: done, onCancel: () => undefined } as never);
    const input = (label: string) =>
      find(fill(), (element) => element.type === "TextInput" && element.props.accessibilityLabel === label);
    (input("Account name").props.onChangeText as (text: string) => void)("Gateway");
    (find(fill(), (element) => element.type === "SettingsSelect").props.onValueChange as (value: string) => void)(
      "auth_token",
    );
    (input("Token").props.onChangeText as (text: string) => void)(" token-1234 ");
    (input("Base URL").props.onChangeText as (text: string) => void)("https://gateway.example.com");
    (
      find(fill(), (element) => element.type === "SettingsSwitch" && element.props.label === "Turn off telemetry").props
        .onValueChange as (on: boolean) => void
    )(true);
    await (
      find(fill(), (element) => element.type === "Button" && element.props.label === "Add account").props
        .onPress as () => Promise<void>
    )();
    expect(store.rpc).toHaveBeenCalledWith(addApiAccount, {
      family: "claude",
      label: "Gateway",
      keyKind: "auth_token",
      key: "token-1234",
      baseUrl: "https://gateway.example.com",
      proxy: undefined,
      disableTelemetry: true,
      disableErrorReporting: false,
      disableNonessentialTraffic: false,
    });
    await nextTurn();
    expect(done).toHaveBeenCalledWith("claude-new");
  });

  it("marks an insecure base URL invalid and hides its warning from AT, so it is announced once", () => {
    const store = { rpc: vi.fn(async () => ({ accountId: "x" })), refresh: vi.fn(async () => undefined) };
    const fill = mount(ApiAccountForm, { theme, store, onDone: () => undefined, onCancel: () => undefined } as never);
    const baseUrl = () =>
      find(fill(), (element) => element.type === "TextInput" && element.props.accessibilityLabel === "Base URL");
    (baseUrl().props.onChangeText as (text: string) => void)("http://gateway.example.com");
    const tree = fill();
    expect(baseUrl().props["aria-invalid"]).toBe(true);
    expect(String(baseUrl().props.accessibilityHint)).toContain("travels unencrypted");
    const warning = find(
      tree,
      (element) =>
        element.type === "Text" &&
        typeof element.props.children === "string" &&
        element.props.children.includes("travels unencrypted"),
    );
    expect(warning.props.accessibilityElementsHidden).toBe(true);
    expect(warning.props.importantForAccessibility).toBe("no-hide-descendants");
  });

  it.each([
    ["one switch", "", { keyKind: "auth_token", baseUrl: "https://new.example.com", key: undefined }],
    ["a new key", "sk-new", { keyKind: "api_key", baseUrl: "https://old.example.com", key: "sk-new" }],
  ])("sends %s with the rest as another client saved it since", async (_name, typed, sent) => {
    const rpc = vi.fn(async (_contract: unknown, _input: unknown) => ({ ok: true }));
    const api = { keyKind: "api_key", keyHint: "aaaa", baseUrl: "https://old.example.com" };
    const props = {
      theme,
      store: { rpc, refresh: vi.fn(async () => undefined) },
      account: { id: "gw", family: "claude", api: api as object },
      onDone: () => undefined,
      onCancel: () => undefined,
    };
    const draw = mount(ApiAccountForm, props as never);
    draw();
    props.account = {
      ...props.account,
      api: { keyKind: "auth_token", keyHint: "bbbb", baseUrl: "https://new.example.com", disableTelemetry: true },
    };
    const save = () => find(draw(), (element) => element.type === "Button" && element.props.label === "Save");
    // The other client's save isn't an edit here.
    expect(save().props.disabled).toBe(true);
    const errors = find(
      draw(),
      (element) => element.type === "SettingsSwitch" && String(element.props.label).includes("error"),
    );
    (errors.props.onValueChange as (value: boolean) => void)(true);
    const key = find(
      draw(),
      (element) => element.type === "TextInput" && element.props.accessibilityLabel === "API key",
    );
    (key.props.onChangeText as (text: string) => void)(typed);
    (save().props.onPress as () => void)();
    await nextTurn();
    // A typed key goes with the address and type shown beside it.
    expect(rpc).toHaveBeenCalledWith(updateApiAccount, {
      accountId: "gw",
      ...sent,
      disableTelemetry: true,
      disableErrorReporting: true,
      disableNonessentialTraffic: false,
    });
  });
});
