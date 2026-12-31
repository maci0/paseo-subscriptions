import { setImmediate as nextTurn } from "node:timers/promises";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { AccountView, Family, LoginView } from "../../shared/model";
import { required } from "../../shared/required.test-support";
import { startLogin } from "../../shared/rpc";
import { elements, find, mount, textOf, theme } from "../render.test-support";
import { AddAccountModal, SignInSteps } from "./add-account";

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
  copyText: () => undefined,
  Modal: Object.assign(() => null, { Content: "ModalContent" }),
  SettingsCard: "SettingsCard",
  SettingsSwitch: "SettingsSwitch",
  TextInput: "TextInput",
  useToast: () => ({ show: () => undefined, error: () => undefined }),
}));
vi.mock("../ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui")>()),
  AlertText: "Text",
  Button: "Button",
  ErrorText: "ErrorText",
  useText: () => new Proxy({}, { get: () => ({}) }),
}));
vi.mock("./api-account", () => ({ ApiAccountForm: "ApiAccountForm" }));
vi.mock("./azure-account", () => ({ AzureAccountForm: "AzureAccountForm" }));
vi.mock("./bedrock-account", () => ({ BedrockAccountForm: "BedrockAccountForm" }));
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  useStore: (store: { state: unknown }) => ({ state: store.state }),
}));

function setUpAccount(family: Family, accountId?: string, isolatedBrowserProfiles = false) {
  const store = {
    state: {
      accounts: [] as Partial<AccountView>[],
      logins: [] as LoginView[],
      autoSwitch: true,
      browserSignIn: true,
      paidApiFallback: false,
      ...(isolatedBrowserProfiles ? { isolatedBrowserProfiles: true } : {}),
    },
    rpc: vi.fn(),
    refresh: vi.fn(async () => undefined),
    watchClosely: () => () => undefined,
  };
  const draw = mount(AddAccountModal, {
    theme,
    layout: { platform: "web", compact: false },
    host: { label: "This Mac" },
    multiHost: false,
    store,
    family,
    accountId,
    onClose: () => undefined,
  } as never);
  const step = (name: string) =>
    find(draw(), (element) => typeof element.type === "function" && element.type.name === name);
  const choose = (mode: string) => (step("ModeStep").props.onChoose as (mode: string) => void)(mode);
  const button = (label: string) =>
    [...elements(draw())].find((element) => element.type === "Button" && element.props.label === label);
  const press = (label: string) => (required(button(label)).props.onPress as () => void)();
  return { store, draw, step, choose, button, press };
}

describe("adding a Claude account", () => {
  it("offers every Claude connection method before sign-in", () => {
    const { store, step } = setUpAccount("claude");
    const modes = step("ModeStep");
    const shown = [...elements(mount(modes.type as (props: unknown) => ReactNode, modes.props)())];
    const choices = shown.flatMap((element) => (typeof element.props.title === "string" ? [element.props.title] : []));
    expect(choices).toEqual([
      "Claude subscription",
      "API key or token",
      "A folder that's signed in already",
      "AWS Bedrock",
      "Vertex AI",
    ]);
    // Off by default, Bedrock is only used when chosen, and the chooser says so.
    const bedrock = required(shown.find((element) => element.props.title === "AWS Bedrock"));
    expect(bedrock.props.detail).toMatch(/used only when you choose it/);
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("says Bedrock may take over by itself once every subscription is out, with paid API accounts turned on", () => {
    const { store, step } = setUpAccount("claude");
    store.state.paidApiFallback = true;
    const modes = step("ModeStep");
    const bedrock = required(
      [...elements(mount(modes.type as (props: unknown) => ReactNode, modes.props)())].find(
        (element) => element.props.title === "AWS Bedrock",
      ),
    );
    expect(bedrock.props.detail).toMatch(/only when every Claude subscription account is out/);
  });

  it.each(["claude", "antigravity"] as const)("offers Vertex AI for %s before starting sign-in", (family) => {
    const { step, store, choose } = setUpAccount(family);
    choose("vertex");
    expect(step("VertexAccountForm").props.family).toBe(family);
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("takes AWS Bedrock in its own form, without starting a sign-in or asking for a proxy", () => {
    const { store, draw, choose } = setUpAccount("claude");
    choose("bedrock");
    const tree = draw();
    expect(find(tree, (element) => element.type === "BedrockAccountForm")).toBeTruthy();
    expect([...elements(tree)].some((element) => element.type === "ApiAccountForm")).toBe(false);
    expect(
      [...elements(tree)].some((element) => typeof element.type === "function" && element.type.name === "ProxyStep"),
    ).toBe(false);
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("offers Back to the connection choice from the import step, and Back returns there", () => {
    const { step, choose } = setUpAccount("claude");
    choose("import");
    const imp = step("ImportStep");
    expect(imp.props.onBack).toBeTypeOf("function");
    const fill = mount(imp.type as (props: unknown) => ReactNode, imp.props);
    const back = [...elements(fill())].find((e) => e.props.label === "Back");
    expect(back).toBeTruthy();
    (required(back).props.onPress as () => void)();
    expect(step("ModeStep")).toBeTruthy();
  });

  it("offers Back to the connection choice from the API form, and Back returns there", () => {
    const { draw, step, choose } = setUpAccount("claude");
    choose("api");
    const tree = draw();
    const back = [...elements(tree)].find((e) => e.props.label === "Back");
    expect(back).toBeTruthy();
    (required(back).props.onPress as () => void)();
    expect(step("ModeStep")).toBeTruthy();
    // The API form's own Cancel still just closes (its onCancel is the modal close, not Back).
    choose("api");
    const form = find(draw(), (e) => e.type === "ApiAccountForm");
    expect(form.props.onCancel).toBeTypeOf("function");
  });

  it("takes an API key in its own form, without starting a sign-in", () => {
    const { store, draw, choose } = setUpAccount("claude");
    choose("api");
    expect(find(draw(), (element) => element.type === "ApiAccountForm")).toBeTruthy();
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("goes on to the proxy, then the sign-in, for a subscription", () => {
    const { store, step, choose } = setUpAccount("claude");
    choose("subscription");
    expect(step("ProxyStep")).toBeTruthy();
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("offers the isolated in-app browser profile option on Claude sign-in when experimental setting is enabled", async () => {
    const { store, step, choose, draw } = setUpAccount("claude", undefined, true);
    store.rpc.mockResolvedValue({
      id: "login-iso",
      family: "claude",
      method: "browser",
      accountId: "claude-111111111111",
      provider: "claude",
      browserProfileDir: "/tmp/paseo/browser-profiles/claude-111111111111",
      useInAppBrowser: true,
      step: "waiting",
      url: "https://claude.example/oauth",
      codeUrl: null,
      userCode: null,
      message: null,
      startedAt: "2026-01-01T00:00:00.000Z",
    });
    choose("subscription");
    const proxy = step("ProxyStep");
    expect(proxy.props.isolatedBrowser).toBe(true);
    expect(proxy.props.useInAppBrowser).toBe(true);
    (proxy.props.onContinue as () => void)();
    draw();
    await nextTurn();
    expect(store.rpc).toHaveBeenCalledWith(
      startLogin,
      expect.objectContaining({ family: "claude", useInAppBrowser: true }),
    );
  });
});

describe("adding a folder that's signed in already", () => {
  function setUp() {
    const { store, draw, step, choose } = setUpAccount("claude");
    choose("import");
    const input = step("ImportStep");
    const fill = mount(input.type as (props: unknown) => ReactNode, input.props);
    const type = (text: string) =>
      (find(fill(), (element) => element.type === "TextInput").props.onChangeText as (text: string) => void)(text);
    const add = () => find(fill(), (element) => element.type === "Button" && element.props.label === "Add account");
    return { store, draw, fill, type, add };
  }

  it("asks for the Claude folder, adds it and says who is signed in", async () => {
    const { fill, store, draw, type, add } = setUp();
    const empty = fill();
    expect(find(empty, (element) => element.type === "TextInput").props.placeholder).toBe(
      "~/.claude-config/claude-work",
    );
    expect(textOf(empty)).toContain("CLAUDE_CONFIG_DIR");
    expect(add().props.disabled).toBe(true);
    type(" ~/.claude-config/claude-work ");
    expect(add().props.disabled).toBe(false);
    store.rpc.mockResolvedValue({ accountId: "claude-aaaaaaaaaaaa" });
    store.state.accounts = [{ id: "claude-aaaaaaaaaaaa", label: "work", email: "work@acme.com", plan: "max" }];
    (add().props.onPress as () => void)();
    await nextTurn();
    expect(textOf(draw())).toContain("work (work@acme.com, Max) is ready, signed in as it was.");
    expect(store.rpc).toHaveBeenCalledWith(expect.objectContaining({ name: "subscriptions.accounts.import" }), {
      path: "~/.claude-config/claude-work",
    });
    expect(store.refresh).toHaveBeenCalled();
  });

  it("says why a folder can't be added, and keeps what was typed", async () => {
    const { store, fill, type, add } = setUp();
    type("~/somewhere");
    store.rpc.mockRejectedValue(
      new Error(
        "Request failed: Claude Code isn't signed in with ~/somewhere. requestType=plugin.rpc.invoke.request code=handler_error",
      ),
    );
    (add().props.onPress as () => void)();
    await nextTurn();
    expect(find(fill(), (element) => element.type === "ErrorText").props.error).toBe(
      "Claude Code isn't signed in with ~/somewhere.",
    );
    expect(find(fill(), (element) => element.type === "TextInput").props.value).toBe("~/somewhere");
  });
});

describe("adding a ChatGPT account", () => {
  it("asks first whether it's a subscription, an OpenAI API key or an Azure OpenAI key", () => {
    const { store, step } = setUpAccount("codex");
    const modes = step("ModeStep");
    const choices = [...elements(mount(modes.type as (props: unknown) => ReactNode, modes.props)())].flatMap(
      (element) => (typeof element.props.title === "string" ? [element.props.title] : []),
    );
    expect(choices).toEqual(["ChatGPT subscription", "OpenAI API key", "Azure OpenAI (API key)"]);
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("takes an OpenAI API key in the API key form, as a ChatGPT account", () => {
    const { store, draw, choose } = setUpAccount("codex");
    choose("openai");
    const form = find(draw(), (element) => element.type === "ApiAccountForm");
    expect(form.props.family).toBe("codex");
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("takes an Azure OpenAI key in its own form, without starting a sign-in", () => {
    const { store, draw, choose } = setUpAccount("codex");
    choose("api");
    const tree = draw();
    expect(find(tree, (element) => element.type === "AzureAccountForm")).toBeTruthy();
    expect([...elements(tree)].some((element) => element.type === "ApiAccountForm")).toBe(false);
    expect([...elements(tree)].some((element) => element.type === "BedrockAccountForm")).toBe(false);
    expect(store.rpc).not.toHaveBeenCalled();
  });
});

describe("a sign-in in the dialog", () => {
  const login = (step: LoginView["step"], fields: Partial<LoginView> = {}): LoginView => ({
    id: "login-1",
    family: "claude",
    method: "browser",
    accountId: "claude-aaaaaaaaaaaa",
    step,
    url: null,
    codeUrl: null,
    userCode: null,
    message: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    ...fields,
  });
  /** The dialog with its sign-in started and at `first`. */
  async function signIn(first: LoginView, accountId?: string, family: Family = "claude") {
    const dialog = setUpAccount(family, accountId);
    dialog.store.rpc.mockResolvedValue(first);
    if (!accountId && family === "claude") {
      dialog.choose("subscription");
      (dialog.step("ProxyStep").props.onContinue as () => void)();
    }
    dialog.draw();
    await nextTurn();
    dialog.store.state.logins = [first];
    return dialog;
  }
  const titles = (tree: ReactNode) => [...elements(tree)].map((element) => element.props.title);

  it("heads a renewed sign-in as signed in, and a new account's as added", async () => {
    const renewed = await signIn(login("done"), "claude-aaaaaaaaaaaa");
    expect(titles(renewed.draw())).toContain("Signed in");
    expect(titles(renewed.draw())).not.toContain("Account added");
    const added = await signIn(login("done"));
    expect(titles(added.draw())).toContain("Account added");
  });

  it("says the account button moves agents to a new account only where conversations can move", async () => {
    const claude = await signIn(login("done"));
    expect(textOf(claude.draw())).toContain(
      "New Claude agents can use it, and the message box's account button moves agents to it.",
    );
    const grok = await signIn(login("done", { family: "grok" }), undefined, "grok");
    expect(textOf(grok.draw())).toContain("New Grok Build agents can use it.");
  });

  it("keeps showing how a sign-in ended once the host forgets it", async () => {
    const { store, draw, button } = await signIn(login("done"));
    expect(titles(draw())).toContain("Account added");
    store.state.logins = [];
    expect(titles(draw())).toContain("Account added");
    expect(button("Cancel")).toBeUndefined();
  });

  it("offers to start again when the host drops a sign-in still under way", async () => {
    const { store, draw, button } = await signIn(login("verifying"));
    expect(button("Cancel")).toBeTruthy();
    store.state.logins = [];
    expect(find(draw(), (element) => element.type === "ErrorText").props.error).toBe(
      "The host ended this sign-in. Start it again.",
    );
    expect(button("Restart sign-in")).toBeTruthy();
  });

  it("offers to change the proxy after a sign-in that failed, and starts over with the new one", async () => {
    const { store, step, press, draw } = await signIn(login("failed", { message: "Couldn't reach the proxy." }));
    press("Change proxy");
    (step("ProxyStep").props.onChange as (proxy: string) => void)("http://127.0.0.1:7890");
    (step("ProxyStep").props.onContinue as () => void)();
    draw();
    expect(store.rpc).toHaveBeenLastCalledWith(
      startLogin,
      expect.objectContaining({ family: "claude", proxy: "http://127.0.0.1:7890" }),
    );
  });
});

describe("the sign-in link", () => {
  const login = (family: string, fields: Record<string, unknown>) => ({
    id: "login-1",
    family,
    method: "code",
    accountId: null,
    step: "waiting",
    url: null,
    codeUrl: null,
    userCode: null,
    message: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    ...fields,
  });
  function draw(family: string, fields: Record<string, unknown>, method = "code") {
    const tree = mount(SignInSteps, {
      theme,
      store: { rpc: vi.fn() },
      login: login(family, fields),
      family,
      method,
      browserUsable: true,
      onSwitch: () => undefined,
    } as never)();
    const buttons = [...elements(tree)].filter((element) => element.type === "Button");
    return { tree, buttons, button: (label: string) => buttons.find((element) => element.props.label === label) };
  }

  it("shows a Claude link to copy into a private window first, and still offers to open it", () => {
    const { tree, buttons, button } = draw("claude", {
      codeUrl: "https://claude.example/oauth?code=true",
      url: "http://localhost:5555/cb",
    });
    expect(textOf(tree)).toContain("https://claude.example/oauth?code=true");
    expect(textOf(tree)).toContain("Open the link in a private window to keep your current browser sign-in.");
    expect(buttons.map((element) => element.props.label)).toEqual([
      "Copy link",
      "Open in browser",
      "Continue",
      "Use the host browser instead",
    ]);
    expect(required(button("Copy link")).props.tone).toBe("primary");
    expect(required(button("Open in browser")).props.tone).toBeUndefined();
  });

  it("does the same for a Claude sign-in that finishes in the host's browser", () => {
    const { tree, button } = draw(
      "claude",
      { codeUrl: "https://claude.example/oauth?code=true", url: "https://claude.example/oauth" },
      "browser",
    );
    expect(textOf(tree)).toContain("https://claude.example/oauth");
    expect(textOf(tree)).toContain("private window");
    expect(required(button("Copy link")).props.tone).toBe("primary");
  });

  it("does the same for a ChatGPT sign-in", () => {
    const { tree, button } = draw("codex", { url: "https://chatgpt.example/device", userCode: "ABCD-1234" });
    expect(textOf(tree)).toContain("https://chatgpt.example/device");
    expect(textOf(tree)).toContain("private window");
    expect(required(button("Copy link")).props.tone).toBe("primary");
    expect(button("Open in browser")).toBeTruthy();
  });

  it("leaves the other providers' sign-in step as it was", () => {
    const { tree, buttons, button } = draw("antigravity", { url: "https://antigravity.example/login" });
    expect(textOf(tree)).not.toContain("private window");
    expect(buttons.map((element) => element.props.label)).toEqual(["Open sign-in page", "Copy link"]);
    expect(required(button("Open sign-in page")).props.tone).toBe("primary");
  });

  it("shows isolated in-app browser profile details and label when useInAppBrowser is active", () => {
    const { tree, button } = draw(
      "claude",
      {
        url: "https://claude.example/oauth",
        provider: "claude",
        browserProfileDir: "/tmp/paseo/browser-profiles/claude-1234",
        useInAppBrowser: true,
      },
      "browser",
    );
    expect(textOf(tree)).toContain("/tmp/paseo/browser-profiles/claude-1234");
    expect(button("Open in-app browser")).toBeTruthy();
  });
});
