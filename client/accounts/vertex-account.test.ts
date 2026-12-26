import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { drawn, find, mount, theme } from "../render.test-support";
import { VertexAccountForm } from "./vertex-account";

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  ...(await import("../render.test-support")).hooks,
}));
vi.mock("react-native", () => ({ Platform: { OS: "web" }, Text: "Text", View: "View", Pressable: "Pressable" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsCard: "SettingsCard",
  SettingsSwitch: "SettingsSwitch",
  TextInput: "TextInput",
  useToast: () => ({ show: () => undefined, error: () => undefined }),
}));
vi.mock("../ui", () => ({
  ACTIONS: {},
  KEEP_TIP: "k",
  CANCEL_TIP: "c",
  ROW: {},
  RADIUS: { field: 6 },
  Button: "Button",
  ErrorText: "ErrorText",
  useText: () => new Proxy({}, { get: () => ({}) }),
}));

it("saves an edit with the rest as another client saved it since the form opened", async () => {
  const rpc = vi.fn(async (_contract: unknown, _input: unknown) => ({ accountId: "claude-v" }));
  const vertex = { project: "old-project", region: "global", openCode: false, model: undefined };
  const props = {
    theme,
    store: { rpc, refresh: vi.fn(async () => undefined) },
    family: "claude",
    account: { id: "claude-v", label: "Old name", vertex },
    onDone: () => undefined,
    onCancel: () => undefined,
  };
  const draw = mount(VertexAccountForm, props as never);
  draw();
  props.account = { id: "claude-v", label: "New name", vertex: { ...vertex, project: "new-project" } };
  const input = find(draw(), (e) => e.type === "TextInput" && e.props.accessibilityLabel === "Location", drawn);
  (input.props.onChangeText as (text: string) => void)("us-central1");
  const save = find(draw(), (e) => e.type === "Button" && e.props.label === "Save", drawn);
  (save.props.onPress as () => void)();
  await nextTurn();
  expect(rpc.mock.calls[0]?.[1]).toMatchObject({
    label: "New name",
    project: "new-project",
    region: "us-central1",
    openCode: false,
  });
});

it("saves a new shortcut with the OpenCode switch shown beside it", async () => {
  const rpc = vi.fn(async (_contract: unknown, _input: unknown) => ({ accountId: "claude-v" }));
  const vertex = { project: "p", region: "global", openCode: true, model: "gemini-a" };
  const props = {
    theme,
    store: { rpc, refresh: vi.fn(async () => undefined) },
    family: "claude",
    account: { id: "claude-v", label: "V", vertex },
    onDone: () => undefined,
    onCancel: () => undefined,
  };
  const draw = mount(VertexAccountForm, props as never);
  draw();
  props.account = { ...props.account, vertex: { ...vertex, openCode: false } };
  const shortcut = (e: { type: unknown; props: Record<string, unknown> }) =>
    e.type === "TextInput" && e.props.accessibilityLabel === "Composer model shortcut (optional)";
  (find(draw(), shortcut, drawn).props.onChangeText as (text: string) => void)("gemini-b");
  expect(find(draw(), (e) => e.type === "SettingsSwitch", drawn).props.value).toBe(true);
  (find(draw(), (e) => e.type === "Button" && e.props.label === "Save", drawn).props.onPress as () => void)();
  await nextTurn();
  expect(rpc.mock.calls[0]?.[1]).toMatchObject({ openCode: true, model: "gemini-b" });
});

it("sends no shortcut another client added when OpenCode is turned off", async () => {
  const rpc = vi.fn(async (_contract: unknown, _input: unknown) => ({ accountId: "claude-v" }));
  const vertex = { project: "p", region: "global", openCode: true };
  const props = {
    theme,
    store: { rpc, refresh: vi.fn(async () => undefined) },
    family: "claude",
    account: { id: "claude-v", label: "V", vertex },
    onDone: () => undefined,
    onCancel: () => undefined,
  };
  const draw = mount(VertexAccountForm, props as never);
  draw();
  props.account = { ...props.account, vertex: { ...vertex, model: "gemini-x" } as never };
  (find(draw(), (e) => e.type === "SettingsSwitch", drawn).props.onValueChange as (on: boolean) => void)(false);
  (find(draw(), (e) => e.type === "Button" && e.props.label === "Save", drawn).props.onPress as () => void)();
  await nextTurn();
  expect(rpc.mock.calls[0]?.[1]).toMatchObject({ openCode: false, model: undefined });
});
