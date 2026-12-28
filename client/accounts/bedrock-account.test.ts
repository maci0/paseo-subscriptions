import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { AccountView } from "../../shared/model";
import { required } from "../../shared/required.test-support";
import { addBedrockAccount, detectBedrockRegion, updateBedrockAccount } from "../../shared/rpc";
import { drawn as elements, mount, theme } from "../render.test-support";
import { BedrockAccountForm, bedrockCardDetails } from "./bedrock-account";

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
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  SettingsCard: "SettingsCard",
  SettingsSwitch: "SettingsSwitch",
  Modal: Object.assign(() => null, { Content: "ModalContent" }),
  TextInput: "TextInput",
  useToast: () => ({ show: () => undefined, error: () => undefined }),
}));
vi.mock("../ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui")>()),
  Button: "Button",
  ErrorText: "ErrorText",
  IconButton: "IconButton",
  useText: () => new Proxy({}, { get: () => ({}) }),
}));

function setUp(rpc: (contract: unknown, input: unknown) => Promise<unknown>, account?: Partial<AccountView>) {
  const store = { rpc: vi.fn(rpc), refresh: vi.fn(async () => undefined) };
  const done = vi.fn();
  const draw = mount(BedrockAccountForm, {
    theme,
    store,
    account: account as AccountView | undefined,
    paidFallback: false,
    onDone: done,
    onCancel: () => undefined,
  } as never);
  const input = (label: string) =>
    required(
      [...elements(draw())].find(
        (element) => element.type === "TextInput" && element.props.accessibilityLabel === label,
      ),
    );
  const button = (label: string) =>
    required([...elements(draw())].find((element) => element.type === "Button" && element.props.label === label));
  return { store, done, draw, input, button };
}

const account = {
  id: "claude-1",
  label: "Bedrock",
  status: "ready",
  bedrock: {
    region: "eu-central-1",
    source: "keys",
    profile: null,
    keyHint: "MPLE",
    sessionToken: false,
    models: { model: "", opus: "", sonnet: "", haiku: "" },
    prices: {},
    usage: null,
  },
} as unknown as AccountView;

describe("the AWS Bedrock form", () => {
  it("names the field an edit left empty, instead of asking for a change", () => {
    const { draw, input, button } = setUp(async () => null, account);
    const shows = (text: string) => [...elements(draw())].some((element) => element.props.children === text);
    expect(shows("No changes yet.")).toBe(true);
    (input("AWS region").props.onChangeText as (value: string) => void)("");
    expect(button("Save").props.disabled).toBe(true);
    expect(shows("Enter the AWS region to save.")).toBe(true);
  });

  it("lets credentials AWS refused be checked again unchanged", () => {
    const { input, button } = setUp(async () => null, { ...account, status: "signed_out" });
    expect(button("Check again").props.disabled).toBe(false);
    (input("AWS region").props.onChangeText as (value: string) => void)("eu-west-3");
    expect(button("Save").props.disabled).toBe(false);
  });

  it("looks up the host's region as it opens, and fills it in", async () => {
    const { store, draw, input } = setUp(async (contract) =>
      contract === detectBedrockRegion ? { region: "eu-central-1", source: "config" } : null,
    );
    draw();
    expect(store.rpc).toHaveBeenCalledTimes(1);
    expect(required(store.rpc.mock.calls[0])[0]).toBe(detectBedrockRegion);
    await nextTurn();
    expect(input("AWS region").props.value).toBe("eu-central-1");
    const text = [...elements(draw())]
      .map((element) => element.props.children)
      .filter((child) => typeof child === "string");
    expect(text).toContain("From the host's ~/.aws/config.");
    // Drawing again doesn't ask again.
    draw();
    expect(store.rpc).toHaveBeenCalledTimes(1);
  });

  it("leaves a region the user typed alone when the lookup answers late", async () => {
    let answer!: (value: unknown) => void;
    const { draw, input } = setUp((contract) =>
      contract === detectBedrockRegion ? new Promise((resolve) => (answer = resolve)) : Promise.resolve(null),
    );
    draw();
    const lookingUp = () =>
      [...elements(draw())].some((element) => element.props.children === "Looking up the host's AWS region…");
    expect(lookingUp()).toBe(true);
    (input("AWS region").props.onChangeText as (value: string) => void)("us-west-2");
    expect(lookingUp()).toBe(false);
    answer({ region: "eu-central-1", source: "instance" });
    await nextTurn();
    expect(input("AWS region").props.value).toBe("us-west-2");
  });

  it("sends an access key only when it's that source, and adds the account", async () => {
    const { store, draw, input, button, done } = setUp(async (contract) =>
      contract === addBedrockAccount ? { accountId: "claude-1", warning: null } : { region: null, source: null },
    );
    draw();
    (input("Account name").props.onChangeText as (value: string) => void)("Bedrock");
    (input("AWS region").props.onChangeText as (value: string) => void)("us-east-1");
    expect(button("Add account").props.disabled).toBe(false);
    const sources = [...elements(draw())].filter((element) => element.type === "Pressable");
    (
      required(sources.find((element) => element.props.accessibilityLabel === "Access key")).props.onPress as () => void
    )();
    expect(button("Add account").props.disabled).toBe(true);
    (input("Access key ID").props.onChangeText as (value: string) => void)("AKIAIOSFODNN7EXAMPLE");
    (input("Secret access key").props.onChangeText as (value: string) => void)(
      "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    );
    expect(input("Secret access key").props.secureTextEntry).toBe(true);
    await (button("Add account").props.onPress as () => Promise<void>)();
    await nextTurn();
    expect(done).toHaveBeenCalledWith("claude-1", null);
    const [, sent] = required(store.rpc.mock.calls.find(([contract]) => contract === addBedrockAccount));
    expect(sent).toMatchObject({
      label: "Bedrock",
      region: "us-east-1",
      source: "keys",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      profile: undefined,
    });
  });

  it.each([
    { field: "AWS region", value: "us-east-1", expected: { region: "us-east-1" } },
    {
      field: "Default model (ANTHROPIC_MODEL)",
      value: "global.anthropic.claude-example-v1:0",
      expected: { models: { model: "global.anthropic.claude-example-v1:0" } },
    },
  ])("saves a change to $field alone without a region lookup or a new secret", async ({ field, value, expected }) => {
    const { store, draw, button, input } = setUp(async () => ({ ok: true, warning: null }), account);
    draw();
    expect(store.rpc).not.toHaveBeenCalled();
    // Nothing to save until a field actually changes.
    expect(button("Save").props.disabled).toBe(true);
    (input(field).props.onChangeText as (value: string) => void)(value);
    draw();
    expect(button("Save").props.disabled).toBe(false);
    await (button("Save").props.onPress as () => Promise<void>)();
    const [contract, sent] = required(store.rpc.mock.calls[0]);
    expect(contract).toBe(updateBedrockAccount);
    expect(sent).toMatchObject({
      ...expected,
      accountId: "claude-1",
    });
    // Only the edited field goes, so what another client saved since the form opened stays.
    expect(Object.keys(JSON.parse(JSON.stringify(sent)) as object).sort()).toEqual(
      ["accountId", ...Object.keys(expected)].sort(),
    );
    expect(bedrockCardDetails(account)).toBe("eu-central-1 · access key\u00a0…MPLE");
  });

  it("moves focus with the checked radio on arrow keys, so the group keeps one tab stop (WCAG 2.1.1)", () => {
    const { draw } = setUp(async () => ({ region: null, source: null }));
    const focused: string[] = [];
    const radio = (label: string) =>
      required(
        [...elements(draw())].find(
          (element) => element.type === "Pressable" && element.props.accessibilityLabel === label,
        ),
      );
    // Refs attach as the tree renders; focus() lands on the node ref'd for that index.
    for (const element of [...elements(draw())].filter(
      (entry) => entry.type === "Pressable" && typeof entry.props.ref === "function",
    )) {
      const label = String(element.props.accessibilityLabel);
      (element.props.ref as (node: unknown) => void)({ focus: () => focused.push(label) });
    }
    const checked = radio("Host credentials");
    const onKeyDown = checked.props.onKeyDown as (event: { key: string; preventDefault(): void }) => void;
    onKeyDown({ key: "ArrowRight", preventDefault: () => undefined });
    expect(focused).toEqual(["AWS profile"]);
    const next = [...elements(draw())].find(
      (element) => element.type === "Pressable" && element.props.accessibilityLabel === "AWS profile",
    );
    expect(next?.props.accessibilityState).toEqual({ checked: true });
    expect(next?.props.tabIndex).toBe(0);
    expect(radio("Host credentials").props.tabIndex).toBe(-1);
  });
});

describe("a Bedrock account another client saves while its form is open", () => {
  const price = { input: 1, cachedInput: 0.1, cacheWrite: 1.25, output: 2 };
  const bedrock = {
    ...required(account.bedrock),
    models: { model: "", opus: "opus-1", sonnet: "sonnet-1", haiku: "" },
    prices: { "opus-1": price, "sonnet-1": price },
  };
  const open = (saved: Partial<typeof bedrock>) => {
    const rpc = vi.fn(async (_contract: unknown, _input: unknown) => ({ warning: null }));
    const props = {
      theme,
      store: { rpc, refresh: vi.fn(async () => undefined) },
      account: { ...account, bedrock } as AccountView,
      paidFallback: false,
      onDone: () => undefined,
      onCancel: () => undefined,
    };
    const draw = mount(BedrockAccountForm, props as never);
    draw();
    props.account = { ...account, bedrock: { ...bedrock, ...saved } } as AccountView;
    const all = () => [...elements(draw())];
    const type = (match: (props: Record<string, unknown>) => boolean, text: string) => {
      const input = all().find((element) => element.type === "TextInput" && match(element.props));
      (required(input).props.onChangeText as (text: string) => void)(text);
    };
    const save = () => required(all().find((entry) => entry.type === "Button" && entry.props.label === "Save"));
    return { rpc, type, save, all };
  };

  it("keeps the models and prices not edited here", async () => {
    const { rpc, type, save } = open({
      models: { ...bedrock.models, sonnet: "sonnet-2" },
      prices: { ...bedrock.prices, "sonnet-1": { ...price, input: 9 } },
    });
    type(({ value }) => value === "opus-1", "opus-2");
    type(({ accessibilityLabel }) => accessibilityLabel === "Output price of opus-1", "3");
    await (save().props.onPress as () => Promise<void>)();
    expect(rpc.mock.calls[0]?.[1]).toMatchObject({
      models: { model: "", opus: "opus-2", sonnet: "sonnet-2", haiku: "" },
      prices: { "opus-1": { ...price, output: 3 }, "sonnet-1": { ...price, input: 9 } },
    });
  });

  it("needs no access key for an edit that sends none", () => {
    const { type, save } = open({ source: "host", keyHint: null });
    type(({ accessibilityLabel }) => accessibilityLabel === "AWS region", "us-west-2");
    expect(save().props.disabled).toBe(false);
  });

  it("locks the credentials and prices while it saves, as an edit made then wouldn't be sent", async () => {
    const { rpc, type, save, all } = open({});
    let finish = () => {};
    rpc.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ warning: null });
        }),
    );
    const locked = () =>
      all()
        .filter((e) => ["Pressable", "IconButton"].includes(String(e.type)) || e.props.label === "Add model")
        .map((e) => e.props.disabled ?? false);
    type(({ accessibilityLabel }) => accessibilityLabel === "AWS region", "us-west-2");
    expect(new Set(locked())).toEqual(new Set([false]));
    const saving = (save().props.onPress as () => Promise<void>)();
    expect(new Set(locked())).toEqual(new Set([true]));
    finish();
    await saving;
  });
});

it("can't be canceled while the account is added, and says so when Paseo stops waiting", async () => {
  let fail = (_error: Error) => {};
  const { draw, input, button } = setUp((contract) =>
    contract === addBedrockAccount
      ? new Promise((_resolve, reject) => {
          fail = reject;
        })
      : Promise.resolve({ region: null, source: null }),
  );
  draw();
  (input("Account name").props.onChangeText as (value: string) => void)("Bedrock");
  (input("AWS region").props.onChangeText as (value: string) => void)("us-east-1");
  const saving = (button("Add account").props.onPress as () => Promise<void>)();
  expect(button("Cancel").props.disabled).toBe(true);
  fail(new Error("Plugin RPC timed out: subscriptions.bedrock.add"));
  await saving;
  await nextTurn();
  expect(button("Cancel").props.disabled).toBe(false);
  expect([...elements(draw())].some((e) => String(e.props.error ?? "").includes("still working on it"))).toBe(true);
});
