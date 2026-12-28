import { setImmediate as nextTurn } from "node:timers/promises";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { required } from "../../shared/required.test-support";
import { drawn, type Element, elements, mount, theme } from "../render.test-support";
import { AddAccountModal, SignInSteps } from "./add-account";
import { AzureAccountForm } from "./azure-account";
import { useTextInput } from "./form";
import { AddPiAccountModal } from "./pi-accounts";

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  ...(await import("../render.test-support")).hooks,
}));
const device = vi.hoisted(() => ({ OS: "web", width: 1200 }));
vi.mock("react-native", () => ({
  Dimensions: { get: () => device },
  Platform: device,
  Text: "Text",
  View: "View",
  Pressable: "Pressable",
  ActivityIndicator: "ActivityIndicator",
}));
vi.mock("@getpaseo/plugin/client", () => ({ openExternalUrl: async () => undefined }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsCard: "SettingsCard",
  SettingsSelect: "SettingsSelect",
  SettingsSwitch: "SettingsSwitch",
  Icon: "Icon",
  copyText: () => undefined,
  Modal: Object.assign(() => null, { Content: "ModalContent" }),
  TextInput: "TextInput",
  useToast: () => ({ show: (text: string) => void toasts.push(text), error: (text: string) => void toasts.push(text) }),
}));
vi.mock("../ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui")>()),
  Button: "Button",
  IconButton: "IconButton",
  ErrorText: "ErrorText",
  AlertText: "AlertText",
  useText: () => new Proxy({}, { get: () => ({}) }),
}));
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  useStore: (store: { state: unknown }) => ({ state: store.state }),
}));

const toasts: string[] = [];
beforeEach(() => {
  toasts.length = 0;
  Object.assign(device, { OS: "web", width: 1200 });
});

/** A host that answers a request once told to. */
function host() {
  let refuse: (error: Error) => void = () => undefined;
  let answer: (value: unknown) => void = () => undefined;
  const store = {
    state: { accounts: [], logins: [], autoSwitch: true, browserSignIn: true, paidApiFallback: false },
    rpc: vi.fn(
      () =>
        new Promise((resolve, reject) => {
          answer = resolve;
          refuse = reject;
        }),
    ),
    refresh: vi.fn(async () => undefined),
    watchClosely: () => () => undefined,
  };
  return {
    store,
    answer: async (value: unknown) => {
      answer(value);
      await nextTurn();
    },
    refuse: async (message: string) => {
      refuse(new Error(message));
      await nextTurn();
    },
  };
}

/** Draws a component, and works the inputs and buttons in it. */
function draw(component: unknown, props: object) {
  const render = mount(component as (props: unknown) => ReactNode, { theme, ...props });
  const find = (type: string, label: string) =>
    required(
      [...drawn(render())].find(
        (item) => item.type === type && (item.props.accessibilityLabel ?? item.props.label) === label,
      ),
    );
  return {
    render,
    unmount: () => render.unmount(),
    type: (label: string, value: string) =>
      (find("TextInput", label).props.onChangeText as (value: string) => void)(value),
    press: (label: string) => (find("Button", label).props.onPress as () => void)(),
    isOff: (label: string) => find("Button", label).props.disabled === true,
  };
}

describe("leaving a form while the host answers", () => {
  /** A dialog, and the form in it by its component's name. */
  function open(modal: unknown, props: object) {
    const { store, refuse } = host();
    const layout = { platform: "web", compact: false };
    const dialog = draw(modal, {
      layout,
      host: { label: "This Mac" },
      multiHost: false,
      store,
      onClose: () => undefined,
      ...props,
    });
    const child = (name: string): Element =>
      required([...elements(dialog.render())].find(({ type }) => typeof type === "function" && type.name === name));
    const form = (name: string) => {
      const { type, props } = child(name);
      return draw(type, props);
    };
    const button = (label: string) =>
      required([...elements(dialog.render())].find(({ props }) => (props.accessibilityLabel ?? props.label) === label));
    return { child, form, isOff: (label: string) => button(label).props.disabled === true, refuse };
  }

  it("keeps Back off while an account is added", async () => {
    const dialog = open(AddAccountModal, { family: "codex" });
    (dialog.child("ModeStep").props.onChoose as (mode: string) => void)("api");
    const azure = dialog.form("AzureAccountForm");
    azure.type("Account name", "Work");
    azure.type("Endpoint URL", "https://example.openai.azure.com");
    azure.type("API key", "example-key-0000");
    expect(dialog.isOff("Back")).toBe(false);
    azure.press("Add account");
    expect(azure.isOff("Cancel")).toBe(true);
    expect(dialog.isOff("Back")).toBe(true);
    await dialog.refuse("Azure refused that key (HTTP 401).");
    expect(dialog.isOff("Back")).toBe(false);
  });

  it("keeps Pi's tabs off while an account is added", async () => {
    const dialog = open(AddPiAccountModal, {});
    const api = dialog.form("ApiAccountForm");
    api.type("Account name", "Work");
    api.type("API key", "example-key-0000");
    api.press("Add account");
    expect(dialog.isOff("Vertex AI")).toBe(true);
    await dialog.refuse("That key is already added.");
    expect(dialog.isOff("Vertex AI")).toBe(false);
  });

  it("says in a toast what the host refused once the dialog was closed", async () => {
    const { store, refuse } = host();
    const endpoint = "https://example.openai.azure.com/openai/v1";
    const account = { id: "codex-1", label: "Azure", azure: { endpoint, keyHint: "0000", prices: {} } };
    const onDone = vi.fn();
    const form = draw(AzureAccountForm, { store, account, paidFallback: false, onDone, onCancel: () => undefined });
    form.type("API key", "example-key-1111");
    form.press("Save");
    form.unmount();
    await refuse("Azure refused that key (HTTP 401).");
    expect(toasts).toEqual(["Azure refused that key (HTTP 401)."]);
    expect(onDone).not.toHaveBeenCalled();
  });

  it("says in a toast what the host warned of once the dialog was closed", async () => {
    const { store, answer } = host();
    const endpoint = "https://example.openai.azure.com/openai/v1";
    const account = { id: "codex-1", label: "Azure", azure: { endpoint, keyHint: "0000", prices: {} } };
    const onDone = vi.fn();
    const form = draw(AzureAccountForm, { store, account, paidFallback: false, onDone, onCancel: () => undefined });
    form.type("API key", "example-key-1111");
    form.press("Save");
    form.unmount();
    const warning = "Saved, but the key couldn't be checked: Azure didn't answer.";
    await answer({ warning });
    expect(toasts).toEqual([warning]);
    expect(onDone).not.toHaveBeenCalled();
  });

  it("says nothing of a sign-in canceled while its code was sent", async () => {
    const { store, refuse } = host();
    const login = { id: "login-1", step: "waiting", url: null, codeUrl: "https://example.com/code", userCode: null };
    const steps = draw(SignInSteps, {
      store,
      login,
      family: "claude",
      method: "code",
      browserUsable: false,
      onSwitch: () => undefined,
    });
    const input = required([...drawn(steps.render())].find(({ type }) => type === "TextInput"));
    (input.props.onChangeText as (value: string) => void)("example-code");
    const submit = required([...drawn(steps.render())].find(({ type }) => type === "TextInput")).props.onSubmitEditing;
    (submit as () => void)();
    expect(store.rpc).toHaveBeenCalledOnce();
    steps.unmount();
    await refuse("That sign-in is over.");
    expect(toasts).toEqual([]);
  });
});

// Focus while Paseo's sheet slides in makes a browser scroll the sheet up, and it stays there with its end cut off.
it.each([
  ["a wide browser", "web", 1200, true],
  ["a browser at the sheet's limit", "web", 600, true],
  ["a phone's browser", "web", 599, false],
  ["the phone app", "ios", 390, true],
])("focuses a form's first field as it opens in %s", (_where, OS, width, focused) => {
  Object.assign(device, { OS, width });
  const Form = () =>
    useTextInput(theme as never)({
      value: "",
      onChangeText: () => undefined,
      placeholder: "",
      label: "Name",
      maxLength: 10,
      autoFocus: true,
    });
  const input = required([...elements(mount(Form, {})())].find(({ type }) => type === "TextInput"));
  expect(input.props.autoFocus).toBe(focused);
});
