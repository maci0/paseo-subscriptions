import { setImmediate as nextTurn } from "node:timers/promises";
import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import type { ComponentType, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountView } from "../../shared/model";
import { find, mount, theme } from "../render.test-support";
import type { ZeroSubStore } from "../store";
import { forkPopover, openCodeForkPopover } from "./fork-confirm";

const toast = vi.hoisted(() => ({ show: vi.fn(), error: vi.fn() }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  ...(await import("../render.test-support")).hooks,
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));
vi.mock("react-native", () => ({ Platform: { OS: "web" }, Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", useToast: () => toast }));
vi.mock("../ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui")>()),
  Button: "Button",
  ErrorText: "ErrorText",
  useText: () => new Proxy({}, { get: () => ({}) }),
}));

beforeEach(() => vi.clearAllMocks());

const chat = { id: "chat", family: "codex", status: "ready", auth: "subscription" } as AccountView;

/** Presses the popover's own button, with the daemon answering `failure`. */
async function press(popover: (store: ZeroSubStore) => ComponentType<PluginButtonContentProps>, failure: string) {
  const snapshot = { state: { accounts: [chat] }, error: null, updatedAt: 0 };
  const store = {
    rpc: vi.fn(async () => {
      throw new Error(`Request failed: ${failure} requestType=plugin.rpc.invoke.request code=handler_error`);
    }),
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
  } as unknown as ZeroSubStore;
  const close = vi.fn();
  const draw = mount(popover(store) as (props: unknown) => ReactNode, { theme, close });
  const button = () => find(draw(), (element) => element.type === "Button" && element.props.tone === "primary");
  (button().props.onPress as () => void)();
  await nextTurn();
  return { close, button, error: find(draw(), (element) => element.type === "ErrorText").props.error };
}

describe.each([
  ["ChatGPT", (store: ZeroSubStore) => forkPopover(store, "agent-1", "claude", "codex")],
  ["OpenCode", (store: ZeroSubStore) => openCodeForkPopover(store, "agent-1")],
])("continuing on %s", (name, popover) => {
  it("closes and says it goes on once Paseo stops waiting, rather than that it failed", async () => {
    const { close, error } = await press(
      popover,
      "Plugin RPC timed out: paseo-subscriptions.subscriptions.agents.fork",
    );
    expect(error).toBeNull();
    expect(close).toHaveBeenCalledOnce();
    expect(toast.show).toHaveBeenCalledExactlyOnceWith(
      `Still continuing on ${name}. This agent's timeline says when it has started.`,
      expect.objectContaining({ variant: "info" }),
    );
  });

  it("keeps a refusal in the popover, ready to try again", async () => {
    const { close, button, error } = await press(popover, "This agent is working right now.");
    expect(error).toBe("This agent is working right now.");
    expect(button().props.busy).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(toast.show).not.toHaveBeenCalled();
  });
});

describe.each([
  ["ChatGPT", (store: ZeroSubStore) => forkPopover(store, "agent-1", "claude", "codex")],
  ["OpenCode", (store: ZeroSubStore) => openCodeForkPopover(store, "agent-1")],
])("continuing on %s, closed before the answer", (_name, popover) => {
  /** Presses the popover's own button, closes it by a press outside, then lets the daemon answer. */
  async function closedFirst(answer: () => unknown) {
    const snapshot = { state: { accounts: [chat] }, error: null, updatedAt: 0 };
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
    const close = vi.fn();
    const draw = mount(popover(store) as (props: unknown) => ReactNode, { theme, close });
    const button = find(draw(), (element) => element.type === "Button" && element.props.tone === "primary");
    (button.props.onPress as () => void)();
    draw.unmount();
    settle();
    await nextTurn();
    return close;
  }

  it("says a refusal in a toast", async () => {
    await closedFirst(() => {
      throw new Error("No ChatGPT account has room right now.");
    });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("No ChatGPT account has room right now.");
  });

  it("says it goes on without closing what is open by then", async () => {
    const close = await closedFirst(() => ({ id: "agent-2", title: "Fix the build", delivery: "sent" }));
    expect(toast.show).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it("doesn't close what is open by then once Paseo stops waiting", async () => {
    const close = await closedFirst(() => {
      throw new Error("Plugin RPC timed out: paseo-subscriptions.subscriptions.agents.fork");
    });
    expect(toast.show).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });
});
