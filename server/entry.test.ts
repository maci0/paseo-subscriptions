import { afterEach, beforeEach, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { DEFAULT_PREFERENCES, preferences } from "../shared/preferences";

const calls = vi.hoisted((): string[] => []);
vi.mock("./service", () => ({
  describe: String,
  logLine: (text: string) => text,
  Service: class {
    setPreferences(values: { autoSwitch: boolean }) {
      calls.push(`preferences autoSwitch=${values.autoSwitch}`);
    }
    attach(paseo: { daemon: boolean }) {
      expect(paseo.daemon).toBe(true);
    }
    start() {
      calls.push("start");
      return Promise.resolve();
    }
    stop() {
      return Promise.resolve();
    }
    onSessionOpen(_request: unknown, context: { paseo: { daemon: boolean } }) {
      expect(context.paseo.daemon).toBe(false);
      calls.push("route");
      return Promise.resolve(undefined);
    }
    onTurnStarted(agent: { id: string; turnId?: string }) {
      calls.push(`turn ${agent.turnId} of ${agent.id} started`);
      return Promise.resolve();
    }
    onTurnEnded(_event: unknown, context: { paseo: { daemon: boolean } }) {
      expect(context.paseo.daemon).toBe(true);
      calls.push("turn ended");
      return Promise.resolve();
    }
  },
}));

type Hook = (event: unknown, context: unknown) => Promise<unknown>;

/** The plugin's hooks, on a server whose saved preferences arrive when `answer` is called. */
function harness() {
  const hooks = new Map<string, Hook>();
  let answer = (_autoSwitch: boolean): void => {};
  const saved = new Promise((resolve) => {
    answer = (autoSwitch) => resolve({ status: "ready", values: { ...DEFAULT_PREFERENCES, autoSwitch } });
  });
  const server = {
    paseo: { daemon: true },
    registerSettings: (definition: unknown) => ({
      read: () => (definition === preferences ? saved : new Promise(() => {})),
      subscribe: () => () => {},
    }),
    addHook: (name: string, hook: Hook) => hooks.set(name, hook),
    handle: () => {},
    registerUsageSource: () => {},
    notifications: { send: () => Promise.resolve() },
  };
  const stop = contribute(server as unknown as Parameters<typeof contribute>[0]);
  const fire = (name: string) =>
    hooks.get(name)?.(
      { request: { agentId: "agent-1" }, agent: { id: "agent-1" }, turnId: "turn-1" },
      { paseo: { daemon: false } },
    );
  return { answer, fire, stop };
}

beforeEach(() => {
  calls.length = 0;
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("starts, routes and fails over only once the saved preferences are read", async () => {
  const { answer, fire, stop } = harness();
  const opened = fire("agent.open.before");
  await fire("agent.turn.after");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(calls).toEqual([]);

  answer(false);
  await opened;
  await vi.advanceTimersByTimeAsync(0);
  expect(calls[0]).toBe("preferences autoSwitch=false");
  expect(calls.slice(1).sort()).toEqual(["route", "start", "turn ended"]);
  await stop();
});

it("goes on with the defaults when the preferences take too long, and applies them once they arrive", async () => {
  const { answer, fire, stop } = harness();
  const opened = fire("agent.open.before");
  await vi.advanceTimersByTimeAsync(5_000);
  await opened;
  expect([...calls].sort()).toEqual(["route", "start"]);
  expect(console.error).toHaveBeenCalledWith(
    "[Paseo Subscriptions] could not read preferences",
    expect.stringContaining("too long"),
  );

  answer(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(calls.at(-1)).toBe("preferences autoSwitch=false");
  await stop();
});

it("passes on the turn's ID, which Paseo sends beside the agent", async () => {
  const { answer, fire, stop } = harness();
  answer(false);
  await fire("agent.turn.before");
  expect(calls).toContain("turn turn-1 of agent-1 started");
  await stop();
});
