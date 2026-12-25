import type { PluginClientContext } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { LoginView, StateView } from "../shared/model";
import { discoverVertex } from "../shared/planning";
import { detectBedrockRegion, getState, setAgentAccount } from "../shared/rpc";
import { createZeroSubStore, describe as describeError, type StoreSnapshot, VISIBLE_POLL_MS } from "./store";

function view(overrides: Partial<StateView> = {}): StateView {
  return {
    version: 1,
    accounts: [],
    agents: [],
    logins: [],
    providers: {},
    browserSignIn: true,
    launchers: null,
    piLaunchers: null,
    piHomes: null,
    claudeHomes: null,
    showComposerPill: false,
    keepComposerPill: true,
    openCodeAvailable: false,
    autoSwitch: false,
    autoContinue: true,
    warnings: [],
    ...overrides,
  };
}

function fakeClient() {
  return { rpc: vi.fn() };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createStore() {
  const client = fakeClient();
  const store = createZeroSubStore(client as unknown as PluginClientContext);
  return { client, store };
}

describe("createZeroSubStore", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("supports detached subscribe/getSnapshot callbacks for useSyncExternalStore", async () => {
    const { client, store } = createStore();
    const state = view();
    client.rpc.mockResolvedValue(state);
    const { subscribe, getSnapshot } = store;
    expect(getSnapshot()).toBe(store.current);
    const seen: StoreSnapshot[] = [];
    const unsubscribe = subscribe(() => seen.push(getSnapshot()));
    await store.refresh();
    expect(client.rpc).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(store.current);
    expect(getSnapshot().state).toBe(state);
    unsubscribe();
    await store.refresh();
    expect(seen).toHaveLength(1);
  });

  it("shares parallel refresh calls", async () => {
    const { client, store } = createStore();
    const gate = deferred<StateView>();
    client.rpc.mockReturnValue(gate.promise);
    const first = store.refresh();
    const second = store.refresh();
    expect(second).toBe(first);
    expect(client.rpc).toHaveBeenCalledTimes(1);
    gate.resolve(view());
    await first;
    await second;
  });

  it("shares a queued fresh query with callers waiting for the result of an action", async () => {
    const { client, store } = createStore();
    const first = deferred<StateView>();
    const second = deferred<StateView>();
    client.rpc.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const pending = store.refresh();
    const fresh = store.refresh({ fresh: true });
    expect(store.refresh()).toBe(fresh);
    expect(store.refresh({ fresh: true })).toBe(fresh);
    expect(client.rpc).toHaveBeenCalledTimes(1);
    first.resolve(view());
    await pending;
    expect(client.rpc).toHaveBeenCalledTimes(2);
    const changed = view({ warnings: ["new"] });
    second.resolve(changed);
    await fresh;
    expect(store.current.state).toBe(changed);
  });

  it("never lets a stale answer overwrite a newer one", async () => {
    const { client, store } = createStore();
    const slow = deferred<StateView>();
    const fast = deferred<StateView>();
    client.rpc.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise);
    const slowCall = store.refresh();
    const fastCall = store.refresh({ refreshUsage: true });
    expect(client.rpc).toHaveBeenCalledTimes(2);
    expect(client.rpc).toHaveBeenCalledWith(getState, { refreshUsage: true });
    const newer = view({ warnings: ["new"] });
    fast.resolve(newer);
    await fastCall;
    expect(store.current.state).toBe(newer);
    await vi.advanceTimersByTimeAsync(19_999);
    slow.resolve(view({ warnings: ["old"] }));
    await slowCall;
    expect(store.current.state).toBe(newer);
    client.rpc.mockResolvedValueOnce(newer);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.rpc).toHaveBeenCalledTimes(3);
  });

  it("keeps a newer error when an older poll succeeds late", async () => {
    const { client, store } = createStore();
    const slow = deferred<StateView>();
    client.rpc.mockReturnValueOnce(slow.promise).mockRejectedValueOnce(new Error("offline"));
    const pending = store.refresh();
    await store.refresh({ refreshUsage: true });
    slow.resolve(view());
    await pending;
    expect(store.current).toEqual({ state: null, error: "offline", updatedAt: null });
  });

  it("stop prevents further polls and notifications", async () => {
    const { client, store } = createStore();
    const state = view();
    const gate = deferred<StateView>();
    client.rpc.mockResolvedValueOnce(state).mockReturnValueOnce(gate.promise);
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.current.state).toBe(state);
    const updatedAt = store.current.updatedAt;
    const listener = vi.fn();
    store.subscribe(listener);
    const pending = store.refresh();
    expect(client.rpc).toHaveBeenCalledTimes(2);
    store.stop();
    vi.setSystemTime(Date.now() + 1_000);
    gate.resolve(view());
    await pending;
    expect(listener).not.toHaveBeenCalled();
    expect(store.current.state).toBe(state);
    expect(store.current.updatedAt).toBe(updatedAt);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.rpc).toHaveBeenCalledTimes(2);
  });

  it("does not restart a queued fresh query after stopping", async () => {
    const { client, store } = createStore();
    const query = deferred<StateView>();
    client.rpc.mockReturnValueOnce(query.promise);
    const pending = store.refresh();
    const queued = store.refresh({ fresh: true });
    store.stop();
    query.resolve(view());
    await Promise.all([pending, queued, store.refresh({ refreshUsage: true })]);
    expect(client.rpc).toHaveBeenCalledOnce();
  });

  it("polls watched views faster until unwatch", async () => {
    const { client, store } = createStore();
    client.rpc.mockResolvedValue(view());
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.rpc).toHaveBeenCalledTimes(1);
    const unwatch = store.watch(VISIBLE_POLL_MS);
    await vi.advanceTimersByTimeAsync(VISIBLE_POLL_MS - 1);
    store.watch(VISIBLE_POLL_MS)();
    await vi.advanceTimersByTimeAsync(1);
    expect(client.rpc).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(VISIBLE_POLL_MS);
    expect(client.rpc).toHaveBeenCalledTimes(3);
    unwatch();
    await vi.advanceTimersByTimeAsync(VISIBLE_POLL_MS);
    expect(client.rpc).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(20_000 - VISIBLE_POLL_MS);
    expect(client.rpc).toHaveBeenCalledTimes(4);
  });

  it("does not notify on an identical poll, but still advances updatedAt", async () => {
    const { client, store } = createStore();
    vi.setSystemTime(new Date("2026-10-28T10:00:00Z"));
    client.rpc.mockResolvedValueOnce(view()).mockResolvedValueOnce(view());
    await store.refresh();
    const before = store.current;
    const listener = vi.fn();
    store.subscribe(listener);
    vi.setSystemTime(new Date("2026-10-28T10:01:00Z"));
    await store.refresh();
    expect(listener).not.toHaveBeenCalled();
    expect(store.current).toBe(before);
    expect(store.current.updatedAt).toBe(Date.parse("2026-10-28T10:01:00Z"));
    client.rpc.mockResolvedValue(view({ warnings: ["new"] }));
    await store.refresh();
    expect(listener).toHaveBeenCalledOnce();
    expect(store.current.state?.warnings).toEqual(["new"]);
  });

  it("works with methods taken off the store", async () => {
    const { client, store } = createStore();
    client.rpc.mockResolvedValue(view());
    const { start, stop, rpc, refresh, watch, watchClosely, subscribe, getSnapshot } = store;
    const listener = vi.fn();
    subscribe(listener);
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).toHaveBeenCalledTimes(1);
    const unwatch = watch(VISIBLE_POLL_MS);
    await vi.advanceTimersByTimeAsync(VISIBLE_POLL_MS);
    expect(client.rpc).toHaveBeenCalledTimes(2);
    unwatch();
    watchClosely()();
    await refresh({ refreshUsage: true });
    await rpc(setAgentAccount, { agentId: "agent-1", accountId: null });
    // start, the watched poll, refresh, the action, and the refresh after the action.
    expect(client.rpc).toHaveBeenCalledTimes(5);
    expect(getSnapshot()).toBe(store.current);
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.rpc).toHaveBeenCalledTimes(5);
  });

  it("leaves the state poll alone during provider discovery", async () => {
    const { client, store } = createStore();
    client.rpc.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline"));
    await store.rpc(discoverVertex, { project: "sample-project", region: "us-east1" });
    await expect(store.rpc(detectBedrockRegion, {})).rejects.toThrow("offline");
    expect(client.rpc).toHaveBeenCalledTimes(2);
  });

  it("asks for fresh state after an action, even while a poll is in flight", async () => {
    const { client, store } = createStore();
    const poll = deferred<StateView>();
    client.rpc.mockReturnValueOnce(poll.promise).mockResolvedValue(view());
    const polling = store.refresh();
    await store.rpc(setAgentAccount, { agentId: "agent-1", accountId: null });
    expect(client.rpc).toHaveBeenCalledTimes(2);
    poll.resolve(view());
    await polling;
    await vi.advanceTimersByTimeAsync(0);
    expect(client.rpc).toHaveBeenCalledTimes(3);
    expect(client.rpc).toHaveBeenLastCalledWith(getState, { refreshUsage: undefined });
  });

  it("polls quickly while a sign-in is open", async () => {
    const { client, store } = createStore();
    const login: LoginView = {
      id: "login-1",
      family: "claude",
      method: "code",
      accountId: null,
      step: "waiting",
      url: null,
      codeUrl: null,
      userCode: null,
      message: null,
      startedAt: "2026-10-18T00:00:00Z",
    };
    client.rpc.mockResolvedValueOnce(view({ logins: [login] })).mockResolvedValue(view());
    store.start();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(client.rpc).toHaveBeenCalledTimes(2);
    // The sign-in finished, so polling drops back to the idle interval.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(client.rpc).toHaveBeenCalledTimes(2);
  });
});

describe("createZeroSubStore with a usage refresh under way", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("answers other refreshes, and the one after an action, without waiting for it", async () => {
    const { client, store } = createStore();
    const usage = deferred<StateView>();
    const latest = view({ warnings: ["after the action"] });
    client.rpc.mockReturnValueOnce(usage.promise).mockResolvedValue(latest);
    const refreshing = store.refresh({ refreshUsage: true });
    // A poll, and an action with the refresh it asks for and the one its caller awaits.
    await store.refresh();
    await store.rpc(setAgentAccount, { agentId: "agent-1", accountId: null });
    await store.refresh();
    expect(store.current.state).toBe(latest);
    expect(client.rpc).toHaveBeenCalledWith(getState, { refreshUsage: true });
    expect(client.rpc).toHaveBeenLastCalledWith(getState, { refreshUsage: undefined });
    const calls = client.rpc.mock.calls.length;
    usage.resolve(view({ warnings: ["usage"] }));
    await refreshing;
    // The response predates displayed data, so the store requests the latest.
    expect(client.rpc).toHaveBeenCalledTimes(calls + 1);
    expect(store.current.state).toBe(latest);
  });

  it("shares a pending usage refresh and shows its result", async () => {
    const { client, store } = createStore();
    const usage = deferred<StateView>();
    client.rpc.mockReturnValueOnce(usage.promise);
    const first = store.refresh({ refreshUsage: true });
    const second = store.refresh({ refreshUsage: true });
    expect(second).toBe(first);
    expect(client.rpc).toHaveBeenCalledTimes(1);
    const fresh = view({ warnings: ["fresh usage"] });
    usage.resolve(fresh);
    await first;
    expect(store.current.state).toBe(fresh);
  });

  it("keeps the last result and its timestamp through a failed poll, then recovers", async () => {
    const { client, store } = createStore();
    vi.setSystemTime(new Date("2026-10-28T10:00:00Z"));
    const state = view();
    client.rpc.mockResolvedValueOnce(state).mockRejectedValue(new Error("Plugin is not available"));
    expect(store.current.updatedAt).toBeNull();
    await store.refresh();
    const arrived = Date.parse("2026-10-28T10:00:00Z");
    expect(store.current.updatedAt).toBe(arrived);
    vi.setSystemTime(new Date("2026-10-28T10:03:00Z"));
    await store.refresh();
    expect(store.current.error).toBe("Plugin is not available");
    expect(store.current.updatedAt).toBe(arrived);
    expect(store.current.state).toBe(state);
    const listener = vi.fn();
    store.subscribe(listener);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(listener).toHaveBeenCalledOnce();
    expect(store.current.updatedAt).toBe(arrived);
    expect(store.current.error).toBe("Plugin is not available");
    client.rpc.mockResolvedValue(view());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(client.rpc).toHaveBeenCalledTimes(4);
    expect(store.current.error).toBeNull();
  });
});

describe("describe", () => {
  it("words Zod's input errors for the user", async () => {
    const schema = z.object({ label: z.string().trim().min(1).max(40), key: z.string().trim().min(1) });
    const failure = schema.safeParse({ label: "x".repeat(41), key: " " }).error;
    expect(describeError(failure)).toBe("Name can be at most 40 characters. Key can't be empty.");
    // The same error once only its message is left, as after crossing an RPC.
    expect(describeError(new Error(failure?.message))).toBe("Name can be at most 40 characters. Key can't be empty.");
  });

  it("names cloud account fields as their forms do", () => {
    const schema = z.object({ endpoint: z.string().max(4), accessKeyId: z.string().min(1) });
    const failure = schema.safeParse({ endpoint: "https://", accessKeyId: "" }).error;
    expect(describeError(failure)).toBe("Endpoint can be at most 4 characters. Access key ID can't be empty.");
  });

  it("drops what Paseo wraps a plugin handler's error in", () => {
    const wrapped = (inner: string) =>
      new Error(`Request failed: ${inner} requestType=plugin.rpc.invoke.request code=handler_error`);
    expect(describeError(wrapped("Pick a folder of their own for the accounts, not ~ itself."))).toBe(
      "Pick a folder of their own for the accounts, not ~ itself.",
    );
    expect(describeError(new Error("Plugin is not available requestType=plugin.rpc.invoke.request"))).toBe(
      "Plugin is not available",
    );
    const issues = '[{"code":"too_big","maximum":40,"type":"string","inclusive":true,"path":["label"],"message":"x"}]';
    expect(describeError(wrapped(issues))).toBe("Name can be at most 40 characters.");
  });

  it("drops account emails and home usernames a daemon error can echo", () => {
    expect(describeError(new Error("no account for ada@example.com at /Users/ada/.claude/x"))).toBe(
      "no account for ••• at ~/.claude/x",
    );
    expect(describeError(new Error("failed at /Users/ada for ada@example.com"))).toBe("failed at ~ for •••");
    const issue = { code: "custom", path: ["label"], message: "bad ada@example.com refused" };
    expect(describeError(Object.assign(new Error("x"), { issues: [issue] }))).toBe("Name: bad ••• refused");
  });

  it("leaves other errors as they are", () => {
    expect(describeError(new Error("Plugin RPC timed out"))).toBe("Plugin RPC timed out");
    expect(describeError(new Error("[Paseo Subscriptions] not JSON"))).toBe("[Paseo Subscriptions] not JSON");
    expect(describeError("plain")).toBe("plain");
  });
});
