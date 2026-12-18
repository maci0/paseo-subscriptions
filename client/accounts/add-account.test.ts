import { required } from "../../shared/required.test-support";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ReactElement, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { AccountView } from "../../shared/model";
import { AddAccountModal, SignInSteps } from "./add-account";

// As in screens.test.ts, call steps directly without a React Native renderer.
// Keep hooks per mounted step and find Paseo views in the result.
const hooks = vi.hoisted(() => {
  let cells: unknown[] = [];
  let index = 0;
  return {
    run<T>(own: unknown[], render: () => T): T {
      const outer = { cells, index };
      cells = own;
      index = 0;
      try {
        return render();
      } finally {
        ({ cells, index } = outer);
      }
    },
    useState(initial: unknown) {
      const at = index++;
      const own = cells;
      if (!(at in own)) own[at] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      const set = (next: unknown) => {
        own[at] = typeof next === "function" ? (next as (value: unknown) => unknown)(own[at]) : next;
      };
      return [own[at], set];
    },
    useRef(initial: unknown) {
      const at = index++;
      if (!(at in cells)) cells[at] = { current: initial };
      return cells[at];
    },
  };
});

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useCallback: (callback: unknown) => callback,
  useMemo: (make: () => unknown) => make(),
  useEffect: () => undefined,
}));
vi.mock("react-native", () => ({
  Text: "Text",
  View: "View",
  Pressable: "Pressable",
  ActivityIndicator: "ActivityIndicator",
}));
vi.mock("@getpaseo/plugin/client", () => ({ openExternalUrl: async () => undefined }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: () => undefined,
  Modal: Object.assign(() => null, { Content: "ModalContent" }),
  TextInput: "TextInput",
  useToast: () => ({ show: () => undefined, error: () => undefined }),
}));
vi.mock("../ui", () => ({
  CANCEL_TIP: "Close without adding an account",
  RADIUS: { field: 6, control: 8, card: 12, pill: 999 },
  Button: "Button",
  ErrorText: ({ error }: { error: string | null }) => error,

  useText: () => new Proxy({}, { get: () => ({}) }),
}));
vi.mock("./api-account", () => ({ ApiAccountForm: "ApiAccountForm" }));
vi.mock("./azure-account", () => ({ AzureAccountForm: "AzureAccountForm" }));
vi.mock("./bedrock-account", () => ({ BedrockAccountForm: "BedrockAccountForm" }));
vi.mock("./api-price-form", () => ({ useInputStyle: () => ({}) }));
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  useStore: (store: { state: unknown }) => ({ state: store.state }),
}));

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

function mount<Props>(component: (props: Props) => ReactNode, props: Props): () => Element {
  const cells: unknown[] = [];
  return () => hooks.run(cells, () => component(props)) as Element;
}

function* elements(node: ReactNode): Generator<Element> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
  } else if (node && typeof node === "object" && "props" in node) {
    yield node as Element;
    yield* elements((node as Element).props.children);
  }
}

function find(tree: ReactNode, match: (element: Element) => boolean): Element {
  for (const element of elements(tree)) if (match(element)) return element;
  throw new Error("no such element");
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object" && "props" in node) {
    const element = node as Element;
    // A mocked function component (e.g. ErrorText) contributes its rendered text.
    if (typeof element.type === "function" && "error" in element.props)
      return textOf((element.type as (props: unknown) => ReactNode)(element.props));
    return textOf(element.props.children);
  }
  return "";
}

const theme = { colors: new Proxy({}, { get: () => "#000" }) };

function setUpAccount(family: "claude" | "codex" | "antigravity") {
  const store = {
    state: {
      accounts: [] as Partial<AccountView>[],
      logins: [],
      autoSwitch: true,
      browserSignIn: true,
      paidApiFallback: false,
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
    onClose: () => undefined,
  } as never);
  const step = (name: string) =>
    find(draw(), (element) => typeof element.type === "function" && element.type.name === name);
  return { store, draw, step };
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
    const { step, store } = setUpAccount(family);
    (step("ModeStep").props.onVertex as () => void)();
    expect(step("VertexAccountForm").props.family).toBe(family);
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("takes AWS Bedrock in its own form, without starting a sign-in or asking for a proxy", () => {
    const { store, draw, step } = setUpAccount("claude");
    (step("ModeStep").props.onBedrock as () => void)();
    const tree = draw();
    expect(find(tree, (element) => element.type === "BedrockAccountForm")).toBeTruthy();
    expect([...elements(tree)].some((element) => element.type === "ApiAccountForm")).toBe(false);
    expect(
      [...elements(tree)].some((element) => typeof element.type === "function" && element.type.name === "ProxyStep"),
    ).toBe(false);
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("offers Back to the connection choice from the import step, and Back returns there", () => {
    const { step } = setUpAccount("claude");
    (step("ModeStep").props.onImport as () => void)();
    const imp = step("ImportStep");
    expect(imp.props.onBack).toBeTypeOf("function");
    const fill = mount(imp.type as (props: unknown) => ReactNode, imp.props);
    const back = [...elements(fill())].find((e) => e.type === "Button" && e.props.label === "Back");
    expect(back).toBeTruthy();
    (required(back).props.onPress as () => void)();
    expect(step("ModeStep")).toBeTruthy();
  });

  it("offers Back to the connection choice from the API form, and Back returns there", () => {
    const { draw, step } = setUpAccount("claude");
    (step("ModeStep").props.onApi as () => void)();
    const tree = draw();
    const back = [...elements(tree)].find((e) => e.type === "Button" && e.props.label === "Back");
    expect(back).toBeTruthy();
    (required(back).props.onPress as () => void)();
    expect(step("ModeStep")).toBeTruthy();
    // The API form's own Cancel still just closes (its onCancel is the modal close, not Back).
    (step("ModeStep").props.onApi as () => void)();
    const form = find(draw(), (e) => e.type === "ApiAccountForm");
    expect(form.props.onCancel).toBeTypeOf("function");
  });

  it("takes an API key in its own form, without starting a sign-in", () => {
    const { store, draw, step } = setUpAccount("claude");
    (step("ModeStep").props.onApi as () => void)();
    expect(find(draw(), (element) => element.type === "ApiAccountForm")).toBeTruthy();
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("goes on to the proxy, then the sign-in, for a subscription", () => {
    const { store, step } = setUpAccount("claude");
    (step("ModeStep").props.onSubscription as () => void)();
    expect(step("ProxyStep")).toBeTruthy();
    expect(store.rpc).not.toHaveBeenCalled();
  });
});

describe("adding a folder that's signed in already", () => {
  function setUp() {
    const { store, draw, step } = setUpAccount("claude");
    (step("ModeStep").props.onImport as () => void)();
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
    expect(textOf(draw())).toContain("work (work@acme.com) · Max is ready, signed in as it was.");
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
    expect(textOf(fill())).toContain("Claude Code isn't signed in with ~/somewhere.");
    expect(textOf(fill())).not.toContain("requestType");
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
    const { store, draw, step } = setUpAccount("codex");
    (step("ModeStep").props.onOpenAi as () => void)();
    const form = find(draw(), (element) => element.type === "ApiAccountForm");
    expect(form.props.family).toBe("codex");
    expect(store.rpc).not.toHaveBeenCalled();
  });

  it("takes an Azure OpenAI key in its own form, without starting a sign-in", () => {
    const { store, draw, step } = setUpAccount("codex");
    (step("ModeStep").props.onApi as () => void)();
    const tree = draw();
    expect(find(tree, (element) => element.type === "AzureAccountForm")).toBeTruthy();
    expect([...elements(tree)].some((element) => element.type === "ApiAccountForm")).toBe(false);
    expect([...elements(tree)].some((element) => element.type === "BedrockAccountForm")).toBe(false);
    expect(store.rpc).not.toHaveBeenCalled();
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
    expect(buttons.map((element) => element.props.label)).toEqual(["Copy link", "Open in browser", "Continue"]);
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
});
