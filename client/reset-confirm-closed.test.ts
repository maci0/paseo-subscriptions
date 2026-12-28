import { setImmediate as nextTurn } from "node:timers/promises";
import type { ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { AccountView } from "../shared/model";
import { drawn, find, mount, theme } from "./render.test-support";
import { ResetConfirm, resetPopover } from "./reset-confirm";
import type { ZeroSubStore } from "./store";

const toast = vi.hoisted(() => ({ show: vi.fn(), error: vi.fn() }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  ...(await import("./render.test-support")).hooks,
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));
vi.mock("react-native", () => ({ Platform: { OS: "web" }, Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", useToast: () => toast }));
vi.mock("./ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ui")>()),
  AlertText: "AlertText",
  Button: "Button",
  useText: () => new Proxy({}, { get: () => ({}) }),
}));
beforeEach(() => vi.clearAllMocks());

const account = {
  id: "chat",
  label: "Chat",
  family: "codex",
  status: "limited",
  auth: "subscription",
  usage: { windows: [], resets: { available: 1, expiresAt: null, refills: [], usableNow: true, blockedReason: null } },
} as unknown as AccountView;

function storeOf(answer: () => unknown) {
  const snapshot = { state: { accounts: [account] }, error: null, updatedAt: 0 };
  let settle = () => {};
  const waiting = new Promise<void>((resolve) => (settle = resolve));
  const store = {
    rpc: vi.fn(async () => {
      await waiting;
      return answer();
    }),
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
  } as unknown as ZeroSubStore;
  return { store, settle };
}
const primary = (node: ReactNode) =>
  find(node, (element) => element.type === "Button" && element.props.tone === "primary", drawn);

it("says a refused reset in a toast once its confirmation is closed", async () => {
  const { store, settle } = storeOf(() => {
    throw new Error("That agent doesn't run on this account.");
  });
  const onFinished = vi.fn();
  const draw = mount(ResetConfirm as (props: unknown) => ReactNode, {
    theme,
    store,
    account,
    agentId: "agent-1",
    onFinished,
    onCancel: vi.fn(),
  });
  (primary(draw()).props.onPress as () => void)();
  draw.unmount();
  settle();
  await nextTurn();
  expect(onFinished).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledExactlyOnceWith("That agent doesn't run on this account.");
});

it("says that the agent carries on only if a limit stopped it", () => {
  const { store } = storeOf(() => undefined);
  const said = (agentId?: string) => {
    const props = { theme, store, account, agentId, onFinished: vi.fn(), onCancel: vi.fn() };
    const shown = mount(ResetConfirm as (props: unknown) => ReactNode, props)();
    return [find(shown, (element) => element.type === "Text", drawn).props.children].flat().join("");
  };
  expect(said("agent-1")).toBe(
    "Refills your usage limits on Chat now, then this agent carries on if a limit stopped it. A reset can't be undone.",
  );
  expect(said()).toBe("Refills your usage limits on Chat now. A reset can't be undone.");
});

it("doesn't close what is open by then once the reset is done", async () => {
  const { store, settle } = storeOf(() => ({
    outcome: "reset",
    message: "Limits refilled.",
    left: 0,
    continued: true,
  }));
  const close = vi.fn();
  const draw = mount(resetPopover(store, "chat", "agent-1") as (props: unknown) => ReactNode, { theme, close });
  (primary(draw()).props.onPress as () => void)();
  draw.unmount();
  settle();
  await nextTurn();
  expect(toast.show).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
});
