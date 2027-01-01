import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FamilyAdapter } from "../providers/adapter";
import type { FamilyResolver } from "../providers/families";
import { Service } from "../service";
import { MAIN_ACCOUNT_ID, StateStore } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";

let root: string;
let previousHome: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-startup-"));
  previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function adapter(family: "claude" | "codex"): FamilyAdapter {
  return {
    family,
    portable: family === "claude",
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async () => undefined,
    env: async () => ({}),
    identity: async () => ({ signedIn: true, email: null, plan: null, organization: null, identity: null }),
    usage: async () => ({ fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null }),
    redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
    login: async () => {
      throw new Error("not in tests");
    },
    logout: async () => undefined,
    detectLimit: () => null,
    detectSignOut: () => null,
  };
}

/** All service upkeep passes, so tests can await them before shutdown. */
function trackTicks(service: Service): Array<Promise<void>> {
  const ticks: Array<Promise<void>> = [];
  const target = service as unknown as { tick(): Promise<void> };
  const tick = target.tick.bind(service);
  target.tick = () => {
    const run = tick();
    ticks.push(run.catch(() => undefined));
    return run;
  };
  return ticks;
}

describe("a sign-in the daemon's environment sets", () => {
  it.each([
    ["ANTHROPIC_PROFILE", "agents on added accounts use their own sign-in"],
    ["ANTHROPIC_FEDERATION_RULE_ID", "agents on added accounts use their own sign-in"],
    ["OPENAI_FEDERATION_RULE_ID", "agents on added accounts run on it too"],
  ])("warns about %s", async (name, says) => {
    for (const other of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"])
      vi.stubEnv(other, undefined);
    vi.stubEnv(name, undefined);
    const service = new Service(
      { claude: adapter("claude"), codex: adapter("codex"), pi: absentPi() },
      new StateStore(join(root, "state.json")),
      { resolve: async () => ({ claude: "claude" as const, codex: "codex" as const }) } as unknown as FamilyResolver,
    );
    const paseo = {
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
    };
    const warned = async () => (await service.view(paseo as never)).warnings.filter((line) => line.includes(says));
    expect(await warned()).toEqual([]);
    vi.stubEnv(name, "fake-rule");
    expect(await warned()).toHaveLength(1);
    await service.stop();
  });
});

describe("starting up", () => {
  it("keeps up its upkeep when a step fails, and finishes that step later", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const store = new StateStore(join(root, "state.json"));
    const service = new Service({ claude: adapter("claude"), codex: adapter("codex"), pi: absentPi() }, store, {
      resolve: async () => ({ claude: "claude" as const }),
    } as unknown as FamilyResolver);
    const ticks = trackTicks(service);
    // The registry can't be written for a moment (a full disk, say) just as Paseo Subscriptions starts.
    const update = store.update.bind(store);
    let failures = 1;
    store.update = (change) =>
      failures-- > 0 ? Promise.reject(new Error("ENOSPC: no space left on device")) : update(change);
    try {
      await expect(service.start()).rejects.toThrow(/ENOSPC/);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(ticks).toHaveLength(1);
      await Promise.all(ticks);
      const ids = (await store.read()).accounts.map((entry) => entry.id);
      expect(ids).toEqual(expect.arrayContaining([MAIN_ACCOUNT_ID.claude, MAIN_ACCOUNT_ID.codex]));
    } finally {
      await service.stop();
      await Promise.all(ticks);
    }
  });
});

it("uses only the daemon API for interval upkeep after an RPC returns", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const service = new Service(
    { claude: adapter("claude"), codex: adapter("codex"), pi: absentPi() },
    new StateStore(join(root, "state.json")),
    { resolve: async () => ({ claude: "claude" as const }) } as unknown as FamilyResolver,
  );
  const ticks = trackTicks(service);
  const page = { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
  const daemonList = vi.fn(async () => page);
  let expired = false;
  const callerList = vi.fn(async () => {
    if (expired) throw new Error("Caller-scoped API expired");
    return page;
  });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await service.view({ agents: { list: callerList } } as never);
    expired = true;
    const handlerCalls = callerList.mock.calls.length;
    expect(handlerCalls).toBeGreaterThan(0);
    service.attach({ agents: { list: daemonList } } as never);
    await service.start();
    await Promise.all(ticks);
    daemonList.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.all(ticks);
    expect(daemonList).toHaveBeenCalled();
    expect(callerList).toHaveBeenCalledTimes(handlerCalls);
    expect(errors.mock.calls.flat().join(" ")).not.toContain("Caller-scoped API expired");
  } finally {
    await service.stop();
    await Promise.all(ticks);
    errors.mockRestore();
  }
});
