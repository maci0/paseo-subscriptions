import { required } from "../../shared/required.test-support";
import "../testing/atomic-writes.test-support";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StateViewSchema, type Usage } from "../../shared/model";
import { preferences } from "../../shared/preferences";
import { getState } from "../../shared/rpc";
import type {
  AgentTimelineItem,
  FamilyAdapter,
  Identity,
  LimitHit,
  RedeemReply,
  UsageRead,
} from "../providers/adapter";
import { AntigravityAdapter, parseAntigravityUsage } from "../providers/antigravity";
import type { FamilyResolver } from "../providers/families";
import { detectClaudeLimit, detectClaudeSignOut, detectPiSignOut } from "../providers/limits";
import { buildTranscript, continuationPrompt } from "../routing/handoff";
import { paceScore } from "../routing/selection";
import type { SwitchGuard } from "../routing/switch-guard";
import { Service } from "../service";
import { MAIN_ACCOUNT_ID, type OpenCodeFork, StateStore, type StoredAccount, type StoredState } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";
import { loadReadings, saveReadings } from "../usage/readings";

const MAIN = MAIN_ACCOUNT_ID.claude;
const HELLO = "claude-hello";
const AGENT = "agent-1";

let root: string;
let previousHome: string | undefined;
/** Services created by this test, stopped at teardown. */
const services: Service[] = [];
let previousLaunchers: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-failover-"));
  previousHome = process.env.PASEO_HOME;
  previousLaunchers = process.env.ZEROSUB_LAUNCHER_DIR;
  process.env.ZEROSUB_LAUNCHER_DIR = join(root, "launchers");
  process.env.PASEO_HOME = root; // saved usage lands here, never in the real ~/.paseo
});

afterEach(async () => {
  // A reading is saved 3 s after it lands. Stopping saves it now, while PASEO_HOME is still this
  // test's folder, not a later test's.
  await Promise.all(services.splice(0).map((service) => service.stop()));
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  if (previousLaunchers === undefined) delete process.env.ZEROSUB_LAUNCHER_DIR;
  else process.env.ZEROSUB_LAUNCHER_DIR = previousLaunchers;
  // Retry because a background test write may still be pending.
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function account(id: string, label: string, kind: "main" | "managed") {
  return {
    id,
    family: "claude" as const,
    label,
    kind,
    home: kind === "main" ? null : join(tmpdir(), id),
    createdAt: "2026-09-23T00:00:00.000Z",
  };
}

/** A Claude adapter whose every failed turn is a session limit resetting at `resetsAt`. */
function claudeAdapter(hit: () => LimitHit): FamilyAdapter {
  const reading = (): UsageRead => ({
    fetchedAt: new Date().toISOString(),
    windows: [],
    error: null,
    cached: false,
    resets: null,
  });
  return {
    family: "claude",
    portable: true,
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async () => undefined,
    env: async (home: string | null) => (home ? { CLAUDE_CONFIG_DIR: home } : {}),
    identity: async () => null,
    usage: async () => reading(),
    redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
    login: async () => {
      throw new Error("not in tests");
    },
    logout: async () => undefined,
    detectLimit: (event: { outcome: { kind: string } }) => (event.outcome.kind === "failed" ? hit() : null),
    detectSignOut: () => null,
  } as unknown as FamilyAdapter;
}

/** A row of the agent's timeline as Paseo pages it: the item, and the turn Paseo tagged it with. */
type Row = { item: AgentTimelineItem; turnId?: string };

/** The rows Paseo tags with `turnId` while that turn runs. */
function inTurn(turnId: string, ...items: AgentTimelineItem[]): Row[] {
  return items.map((item) => ({ item, turnId }));
}

/** `recent`: what Paseo hands back when the plugin pages the agent's timeline from its tail, or how it answers. */
function fakePaseo(recent: readonly Row[] | (() => Promise<{ entries: readonly Row[] }>) = []) {
  const sent: string[] = [];
  const notes: Array<{ from: string | null; to: string; outcome: string; detail: string | null }> = [];
  const refetches: Array<{ direction?: string; limit?: number }> = [];
  const agent: {
    id: string;
    provider: string;
    status: string;
    archivedAt: null;
    lastUserMessageAt: string;
    currentModeId?: string | null;
  } = {
    id: AGENT,
    provider: "claude",
    status: "idle",
    archivedAt: null,
    lastUserMessageAt: "2026-09-23T07:00:00.000Z",
    currentModeId: "acceptEdits",
  };
  /** Paseo's background-work list, which can't be read until a test turns it on. */
  const work = {
    readable: false,
    items: [] as Array<{ id: string; kind: string; description: string | null; command?: string; canStop?: boolean }>,
    stopped: [] as string[],
  };
  const backgroundWork = {
    list: async () => {
      if (!work.readable) throw new Error("not readable (test)");
      return work.items;
    },
    stop: async (item: { id: string }) => {
      work.stopped.push(item.id);
      work.items = work.items.filter((entry) => entry.id !== item.id);
    },
  };
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: {
      list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false, nextCursor: null } }),
      // Only the agent Paseo has: a new one's session opens before Paseo can say anything about it.
      ref: (id: string = AGENT) => ({
        backgroundWork,
        setMetadata: async () => undefined,
        refresh: async () => ({ agent: id === agent.id ? agent : null }),
        send: async (text: string) => void sent.push(text),
        timeline: {
          append: async (item: { data: { from: string | null; to: string; outcome: string; detail: string | null } }) =>
            void notes.push(item.data),
          refetch: async (options: { direction?: string; limit?: number } = {}) => {
            refetches.push(options);
            return typeof recent === "function" ? recent() : { entries: recent };
          },
        },
      }),
    },
  };
  return { paseo, sent, notes, refetches, agent, work };
}

/** How a `paseo agent reload` ends. `fails after another` fails once another reload has opened a session too. */
type ReloadEnd = "no session" | "works" | "fails" | "times out" | "fails after another";

/** Reloads that end each way in turn, the last way thereafter. */
function inOrder(...ends: [ReloadEnd, ...ReloadEnd[]]): () => ReloadEnd {
  let next = 0;
  return () => required(ends[Math.min(next++, ends.length - 1)]);
}

interface SetUpOptions {
  /** How `paseo agent reload` ends: the same way on every call, or as the function says for each reload of an agent. */
  reload?: ReloadEnd | ((agentId: string) => ReloadEnd);
  /** Runs when `paseo agent reload` starts, before Paseo asks where the new session opens. */
  reloading?: (agentId: string) => Promise<void>;
  /** Runs once Paseo has asked where the new session opens, while it's still closing the old one. */
  opened?: (agentId: string) => Promise<void>;
  /** Replaces parts of the Claude adapter. */
  claude?: Partial<FamilyAdapter>;
  codex?: Partial<FamilyAdapter>;
  grok?: Partial<FamilyAdapter>;
  antigravity?: Partial<FamilyAdapter>;
  pi?: Partial<FamilyAdapter>;
  /** Reads turns with a real detector instead of taking every failed turn for a limit. */
  detectLimit?: FamilyAdapter["detectLimit"];
  /** The tail of the agent's timeline as Paseo returns it when asked. */
  recent?: Parameters<typeof fakePaseo>[0];
  /** What every usage reading returns. */
  usage?: () => UsageRead;
  /** Who the adapter says is signed in. */
  identity?: () => Identity;
  /** Reads turns for a sign-out with this instead of finding none. */
  detectSignOut?: FamilyAdapter["detectSignOut"];
}

async function setUp(state: Partial<StoredState>, hit: () => LimitHit, options: SetUpOptions = {}) {
  const store = new StateStore(join(root, "state.json"));
  await store.update((draft) => Object.assign(draft, state));
  const reopened: string[] = [];
  const fake = fakePaseo(options.recent);
  if (options.antigravity) fake.agent.provider = "antigravity";
  const context = { paseo: fake.paseo } as never;
  // Paseo asks for the new session's environment before it closes the old session, so the hook has
  // run by the time `paseo agent reload` returns, even when the reload then failed.
  const reopenedSession = (id: string) =>
    service.onSessionOpen(
      { agentId: id, provider: fake.agent.provider, reason: "refresh", purpose: "interactive", env: {} } as never,
      context,
    );
  const reopen = async (_paseo: unknown, id: string) => {
    reopened.push(id);
    const end = typeof options.reload === "function" ? options.reload(id) : options.reload;
    if (end === "no session") return { ok: true as const };
    await options.reloading?.(id);
    await reopenedSession(id);
    await options.opened?.(id);
    if (end === "fails after another") {
      // Paseo runs one reload of an agent at a time, so the other one opened its session after this one.
      await reopenedSession(id);
      return { ok: false as const, error: "Timed out closing previous session during refresh", timedOut: false };
    }
    if (end === "fails") {
      return { ok: false as const, error: "Timed out closing previous session during refresh", timedOut: false };
    }
    if (end === "times out") return { ok: false as const, error: "Command failed: paseo agent reload", timedOut: true };
    return { ok: true as const };
  };
  const families = {
    resolve: async () => ({ claude: "claude" as const, antigravity: "antigravity" as const, pi: "pi" as const }),
  };
  const claude = {
    ...claudeAdapter(hit),
    ...(options.detectLimit ? { detectLimit: options.detectLimit } : {}),
    ...(options.usage ? { usage: async () => required(options.usage)() } : {}),
    ...(options.identity ? { identity: async () => required(options.identity)() } : {}),
    ...(options.detectSignOut ? { detectSignOut: options.detectSignOut } : {}),
    ...options.claude,
  };
  const service = new Service(
    {
      claude,
      codex: { ...claudeAdapter(hit), family: "codex", ...options.codex },
      ...(options.grok && { grok: { ...claudeAdapter(hit), family: "grok", ...options.grok } }),
      pi: options.pi ? { ...claudeAdapter(hit), family: "pi", ...options.pi } : absentPi(),
      ...(options.antigravity && {
        antigravity: { ...claude, family: "antigravity", portable: false, ...options.antigravity },
      }),
    },
    store,
    families as unknown as FamilyResolver,
    reopen,
  );
  services.push(service);
  // A reload failover tries again goes at once (see "a reload that doesn't land", which times it).
  service.failoverReloadWaitMs = 0;
  // Each `limitTurn` is one turn, as the host delivers it: a start, then its end.
  const startTurn = () => service.onTurnStarted({ id: AGENT, provider: "claude" }, context);
  const failTurn = (message = "limit") =>
    service.onTurnEnded(
      {
        agent: { id: AGENT, provider: "claude" },
        turnId: "t",
        outcome: { kind: "failed", error: { message } },
      } as never,
      context,
    );
  const limitTurn = async () => {
    await startTurn();
    return failTurn();
  };
  return { service, store, reopened, startTurn, failTurn, limitTurn, ...fake };
}

/**
 * Uses a reset with timers held: the usage read it schedules a few seconds later would otherwise
 * land in a later test, maybe while its folder is being deleted.
 */
async function redeemNow(service: Service, paseo: unknown, accountId: string, agentId?: string) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    return await service.redeem(paseo as never, accountId, agentId);
  } finally {
    vi.useRealTimers();
  }
}

const inFuture = () => new Date(Date.now() + 30 * 60_000).toISOString();
/** Agents placed on an account in the last 10 minutes, as pacing counts them. */
const pendingOn = (service: Service, accountId: string) =>
  (service as unknown as { pendingOn(id: string, now: number): number }).pendingOn(accountId, Date.now());
/** Records an agent just placed on an account. */
const placed = (service: Service, accountId: string) =>
  (service as unknown as { notePlacement(id: string, now: number): void }).notePlacement(accountId, Date.now());
const inPast = () => new Date(Date.now() - 60_000).toISOString();

const TWIN = "claude-twin";
const signedInAs = (key: string) => ({ ...account(key, key, "managed"), identity: key, email: `${key}@example.com` });

describe("resuming when subscription quota returns", () => {
  it.each(["current", "alternate", "new turn", "disabled"] as const)("handles %s", async (scenario) => {
    const backup = { ...signedInAs(HELLO), limitedUntil: inFuture() };
    const { service, store, limitTurn, startTurn, paseo, sent, reopened } = await setUp(
      {
        accounts: [signedInAs(MAIN), backup] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: inPast() } },
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "usage limit" }),
      { reload: "works" },
    );
    service.setPreferences(preferences.schema.parse({ autoResumeAfterLimit: scenario !== "disabled" }));
    const poll = () =>
      (service as unknown as { resumeQuotaWaiters(host: unknown): Promise<void> }).resumeQuotaWaiters(paseo);

    await limitTurn();
    await poll();
    expect(sent).toEqual([]);
    expect(reopened).toEqual([]);
    if (scenario === "new turn") await startTurn();
    await store.update((draft) => {
      const restored = required(draft.accounts.find((a) => a.id === (scenario === "alternate" ? HELLO : MAIN)));
      restored.limitedUntil = null;
    });
    await poll();
    await poll();

    expect(sent).toHaveLength(scenario === "current" || scenario === "alternate" ? 1 : 0);
    expect(reopened).toEqual(scenario === "alternate" ? [AGENT] : []);
  });
});

describe("a Pi agent whose model's provider refuses its key", () => {
  it.each([
    ["anthropic/claude-opus-4-1", "kimi-coding/k2p5", false],
    ["kimi-coding/k2p5", "anthropic/claude-opus-4-1", true],
  ])("on %s, %s before, leaves the account's Anthropic key signed in: %s", async (model, before, signedIn) => {
    const key = { ...account("pi-key", "key", "managed"), family: "pi" as const, auth: "api" as const };
    const { service, store, agent, paseo } = await setUp(
      { accounts: [key] as never, sessions: { [AGENT]: { accountId: key.id, family: "pi", openedAt: inPast() } } },
      () => {
        throw new Error("unused: Pi has no limits");
      },
      { pi: { detectLimit: () => null, detectSignOut: detectPiSignOut } },
    );
    Object.assign(agent, { provider: "pi", model: before });
    await service.view(paseo as never);
    Object.assign(agent, { model });
    const message = '401 {"type":"error","error":{"type":"authentication_error","message":"invalid key"}}';
    await service.onTurnEnded(
      { agent: { id: AGENT, provider: "pi" }, turnId: "t", outcome: { kind: "failed", error: { message } } } as never,
      { paseo } as never,
    );
    expect((await store.read()).accounts[0]?.signedIn).toBe(signedIn);
  });
});

describe("a pin that allows a limited account", () => {
  const budget = () => ({ kind: "budget" as const, resetsAt: null, message: "You're out of extra usage" });

  it("refuses a limited account without allowLimited and takes it with it", async () => {
    const { service, store, paseo } = await setUp(
      {
        accounts: [
          { ...account(MAIN, "main", "main"), limitedUntil: inFuture(), limitKind: "window" },
          account(HELLO, "hello", "managed"),
        ] as never,
        defaults: { claude: HELLO, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: new Date().toISOString() } },
      },
      budget,
    );
    await expect(service.setAgentAccount(paseo as never, AGENT, MAIN)).rejects.toThrow();
    await expect(service.setAgentAccount(paseo as never, AGENT, null, { allowLimited: true })).rejects.toThrow(
      /Name the account/,
    );
    await service.setAgentAccount(paseo as never, AGENT, MAIN, { allowLimited: true });
    expect((await store.read()).bindings[AGENT]).toMatchObject({ accountId: MAIN, source: "user", allowLimited: true });
  });

  it("refuses a pin past a model limit or exclusion even with allowLimited", async () => {
    const { service, store, paseo, agent } = await setUp(
      {
        accounts: [
          {
            ...account(MAIN, "main", "main"),
            limitedUntil: inFuture(),
            limitKind: "window",
            modelLimits: { fable: { until: inFuture(), at: inPast(), source: "turn" as const } },
            excludedModels: ["opus"],
          },
          account(HELLO, "hello", "managed"),
        ] as never,
        defaults: { claude: HELLO, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: new Date().toISOString() } },
      },
      budget,
    );
    (agent as unknown as { model: string }).model = "claude-fable-5-2";
    await expect(service.setAgentAccount(paseo as never, AGENT, MAIN, { allowLimited: true })).rejects.toThrow(
      /Fable limit/,
    );
    (agent as unknown as { model: string }).model = "claude-opus-4-1";
    await expect(service.setAgentAccount(paseo as never, AGENT, MAIN, { allowLimited: true })).rejects.toThrow(
      /excludes this agent's model/,
    );
    await expect(service.setAgentAccount(paseo as never, AGENT, MAIN)).rejects.toThrow(/excludes this agent's model/);
    expect((await store.read()).bindings[AGENT]).toBeUndefined();
    (agent as unknown as { model: string }).model = "claude-sonnet-4-5";
    await service.setAgentAccount(paseo as never, AGENT, MAIN, { allowLimited: true });
    expect((await store.read()).bindings[AGENT]).toMatchObject({ accountId: MAIN, source: "user", allowLimited: true });
  });

  it("leaves the agent where it is when its account hits the limit", async () => {
    // Extra usage on the account ran out mid-turn: carrying the work on elsewhere would put it on an
    // account the caller chose not to use.
    const { service, store, reopened, sent, notes, paseo, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "main", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: HELLO, codex: null, pi: null },
        bindings: { [AGENT]: { accountId: MAIN, source: "user", at: new Date().toISOString(), allowLimited: true } },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: new Date().toISOString() } },
      },
      budget,
    );
    await limitTurn();
    const state = await store.read();
    expect(state.accounts.find((a) => a.id === MAIN)?.limitKind).toBe("budget");
    expect(state.sessions[AGENT]?.accountId).toBe(MAIN);
    expect(state.bindings[AGENT]).toMatchObject({ accountId: MAIN, allowLimited: true });
    expect(reopened).toEqual([]);
    expect(sent).toEqual([]);
    // The stop is on the timeline, marked as the pin's, not as a lack of room.
    expect(notes).toEqual([
      expect.objectContaining({
        from: "main",
        to: "main",
        reason: "limit",
        outcome: "stayed",
        continued: false,
        continuedIn: null,
        allowLimited: true,
      }),
    ]);
    // The state confirms the pin.
    expect((await service.view(paseo as never)).agents.find((route) => route.agentId === AGENT)).toMatchObject({
      accountId: MAIN,
      allowLimited: true,
    });
  });

  it("keeps the flag out of a plain pin's state and rows", async () => {
    const { service, store, notes, paseo, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "main", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: HELLO, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: new Date().toISOString() } },
      },
      budget,
    );
    await service.setAgentAccount(paseo as never, AGENT, MAIN);
    expect((await service.view(paseo as never)).agents.find((route) => route.agentId === AGENT)?.allowLimited).toBe(
      false,
    );
    await limitTurn();
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    expect(notes.every((note) => !("allowLimited" in note))).toBe(true);
  });

  it("keeps a quota maximum apart from a provider limit", async () => {
    // 81% used under an 80% maximum the user set: the account is at its ceiling, not at a provider limit.
    const { service, store, paseo } = await setUp(
      {
        accounts: [
          { ...account(MAIN, "main", "main"), quotaCeilings: { five_hour: 80 } },
          account(HELLO, "hello", "managed"),
        ] as never,
        defaults: { claude: HELLO, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: new Date().toISOString() } },
      },
      budget,
      {
        usage: () => ({
          fetchedAt: new Date().toISOString(),
          windows: [{ id: "five_hour", label: "5-hour", usedPercent: 81, resetsAt: inFuture() }],
          error: null,
          cached: false,
          resets: null,
        }),
      },
    );
    await service.refreshUsage(MAIN, true);
    await expect(service.setAgentAccount(paseo as never, AGENT, MAIN)).rejects.toThrow(/quota maximum/);
    await expect(service.setAgentAccount(paseo as never, AGENT, MAIN, { allowLimited: true })).rejects.toThrow(
      /quota maximum/,
    );
    expect((await store.read()).bindings[AGENT]).toBeUndefined();
    // The ceiling is the user's own maximum: it refuses with automatic switching off too, and
    // refuses a new default or next-agent pick for the account.
    service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
    await expect(service.setAgentAccount(paseo as never, AGENT, MAIN)).rejects.toThrow(/quota maximum/);
    await expect(service.setAgentAccount(paseo as never, AGENT, MAIN, { allowLimited: true })).rejects.toThrow(
      /quota maximum/,
    );
    await expect(service.setDefault(paseo as never, MAIN)).rejects.toThrow(/quota maximum/);
    await expect(service.setNextAgent(MAIN, true)).rejects.toThrow(/quota maximum/);
    expect((await store.read()).bindings[AGENT]).toBeUndefined();
    expect((await store.read()).defaults.claude).toBe(HELLO);
    expect((await store.read()).nextAgent.claude ?? null).toBeNull();
  });

  it("leaves an agent pinned past its limit to move once its account reaches a quota maximum", async () => {
    const { service, store, notes, limitTurn } = await setUp(
      {
        accounts: [
          { ...account(MAIN, "main", "main"), quotaCeilings: { five_hour: 80 } },
          account(HELLO, "hello", "managed"),
        ] as never,
        defaults: { claude: HELLO, codex: null, pi: null },
        bindings: { [AGENT]: { accountId: MAIN, source: "user", at: new Date().toISOString(), allowLimited: true } },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: new Date().toISOString() } },
      },
      budget,
      {
        usage: () => ({
          fetchedAt: new Date().toISOString(),
          windows: [{ id: "five_hour", label: "5-hour", usedPercent: 81, resetsAt: inFuture() }],
          error: null,
          cached: false,
          resets: null,
        }),
      },
    );
    await service.refreshUsage(MAIN, true);
    await limitTurn();
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    expect(notes.at(-1)).toMatchObject({ from: "main", to: "hello", reason: "limit", outcome: "switched" });
    expect(notes.at(-1)).not.toHaveProperty("allowLimited");
  });

  it("refuses the flag for an agent that can't move in place", async () => {
    const { service, store, paseo, agent } = await setUp(
      {
        accounts: [{ ...account(MAIN_ACCOUNT_ID.codex, "chatgpt", "main"), family: "codex" }] as never,
        defaults: { claude: null, codex: MAIN_ACCOUNT_ID.codex, pi: null },
      },
      budget,
    );
    agent.provider = "codex";
    (service as unknown as { families: FamilyResolver }).families = {
      resolve: async () => ({ codex: "codex" as const }),
    } as unknown as FamilyResolver;
    (service as unknown as { adapters: Record<string, FamilyAdapter> }).adapters.codex = {
      ...claudeAdapter(budget),
      family: "codex",
      portable: false,
    } as FamilyAdapter;
    await expect(
      service.setAgentAccount(paseo as never, AGENT, MAIN_ACCOUNT_ID.codex, { allowLimited: true }),
    ).rejects.toThrow(/can't be kept on an account past its limit/);
    expect((await store.read()).bindings[AGENT]).toBeUndefined();
  });
});

describe("one subscription, one limit", () => {
  const window = () => ({ kind: "window" as const, resetsAt: inFuture(), message: "You've hit your session limit" });
  const twinOfMain = (): StoredAccount =>
    ({ ...account(MAIN, "main", "main"), identity: "org|x", email: "x@example.com" }) as never;
  const twin = (): StoredAccount =>
    ({ ...account(TWIN, "twin", "managed"), identity: "org|x", email: "x@example.com" }) as never;

  it("limits the twin slot too and moves the agent to a different subscription", async () => {
    const other = { ...account(HELLO, "hello", "managed"), identity: "org|y", email: "y@example.com" } as never;
    const { store, reopened, limitTurn } = await setUp(
      { accounts: [twinOfMain(), twin(), other], defaults: { claude: MAIN, codex: null, pi: null }, sessions: {} },
      window,
    );
    await limitTurn();
    const state = await store.read();
    const byId = (id: string) => state.accounts.find((a) => a.id === id);
    expect(byId(TWIN)?.limitedUntil).toBe(byId(MAIN)?.limitedUntil);
    expect(byId(TWIN)).toMatchObject({ limitKind: "window", limitSource: "turn" });
    expect(byId(HELLO)?.limitedUntil).toBeNull();
    expect(state.sessions[AGENT]?.accountId).toBe(HELLO);
    expect(reopened).toEqual([AGENT]);
  });

  it("doesn't move the agent onto a twin that shares the exhausted quota", async () => {
    const { reopened, notes, limitTurn } = await setUp(
      { accounts: [twinOfMain(), twin()], defaults: { claude: MAIN, codex: null, pi: null }, sessions: {} },
      window,
    );
    await limitTurn();
    expect(reopened).toEqual([]);
    expect(notes.at(-1)).toMatchObject({ outcome: "stayed" });
  });

  it("lifts the twin's limit along with the one the user marks available", async () => {
    const { service, store, limitTurn } = await setUp(
      { accounts: [twinOfMain(), twin()], defaults: { claude: MAIN, codex: null, pi: null }, sessions: {} },
      window,
    );
    await limitTurn();
    await service.clearLimit(TWIN);
    const state = await store.read();
    expect(state.accounts.map((a) => a.limitedUntil)).toEqual([null, null]);
  });

  const reset = { redeemReset: async () => ({ outcome: "reset" as const, message: "Limits reset.", left: 0 }) };

  it("lifts the twin's limit along with a banked reset", async () => {
    const { service, store, paseo, limitTurn } = await setUp(
      { accounts: [twinOfMain(), twin()], defaults: { claude: MAIN, codex: null, pi: null }, sessions: {} },
      window,
      { claude: reset },
    );
    await limitTurn();
    expect((await redeemNow(service, paseo, TWIN)).outcome).toBe("reset");
    expect((await store.read()).accounts.map((a) => a.limitedUntil)).toEqual([null, null]);
  });

  it("lifts the limit and carries on when the provider says there's room after a lost reply", async () => {
    let outcome: "error" | "not_limited" = "error";
    const redeemReset = vi.fn(async () => ({ outcome, message: "This account has room again.", left: 0 }));
    const { service, store, paseo, sent, notes, limitTurn } = await setUp(
      { accounts: [twinOfMain()], defaults: { claude: MAIN, codex: null, pi: null }, sessions: {} },
      window,
      {
        claude: { redeemReset } as never,
        recent: inTurn("t", { type: "assistant_message", text: "[System Error] limit" }),
      },
    );
    await limitTurn();
    await redeemNow(service, paseo, MAIN, AGENT);
    expect((await store.read()).accounts[0]?.limitedUntil).not.toBeNull();
    const before = notes.length;
    outcome = "not_limited";
    expect(await redeemNow(service, paseo, MAIN, AGENT)).toMatchObject({ outcome, continued: true });
    expect((await store.read()).accounts[0]?.limitedUntil).toBeNull();
    expect(sent).toHaveLength(1);
    // No reset was used, so no row says so.
    expect(notes).toHaveLength(before);
  });

  it.each([
    ["a credit limit", { limitKind: "budget", limitedUntil: inFuture() }],
    ["the limit of the agent's model", { modelLimits: { fable: { until: inFuture(), at: inPast(), source: "turn" } } }],
  ])("doesn't lift %s or carry on when the provider has nothing to reset", async (_what, limit) => {
    const redeemReset = async () => ({ outcome: "not_limited", message: "Nothing to reset.", left: 1 });
    const { service, store, paseo, agent, sent } = await setUp(
      { accounts: [{ ...twinOfMain(), ...limit }] as never, sessions: {} },
      window,
      {
        claude: { redeemReset } as never,
        recent: inTurn("t", { type: "assistant_message", text: "[System Error] limit" }),
      },
    );
    Object.assign(agent, { model: "claude-fable-5-2" });
    await service.view(paseo as never);
    expect(await redeemNow(service, paseo, MAIN, AGENT)).toMatchObject({ outcome: "not_limited", continued: false });
    expect((await store.read()).accounts[0]).toMatchObject(limit);
    expect(sent).toEqual([]);
  });

  it("carries on when the credit limit is over and the provider has nothing to reset", async () => {
    const redeemReset = async () => ({ outcome: "not_limited", message: "Nothing to reset.", left: 1 });
    const { service, paseo, sent } = await setUp(
      { accounts: [{ ...twinOfMain(), limitKind: "budget", limitedUntil: inPast() }] as never, sessions: {} },
      window,
      {
        claude: { redeemReset } as never,
        recent: inTurn("t", { type: "assistant_message", text: "[System Error] limit" }),
      },
    );
    await service.view(paseo as never);
    expect(await redeemNow(service, paseo, MAIN, AGENT)).toMatchObject({ outcome: "not_limited", continued: true });
    expect(sent).toHaveLength(1);
  });

  it("uses the banked reset a closed chat's own account button offers", async () => {
    const at = inPast();
    const limit = { limitedUntil: inFuture(), limitKind: "window" as const };
    const { service, paseo, agent } = await setUp(
      {
        accounts: [
          { ...account(MAIN, "main", "main"), identity: "org|x", ...limit },
          { ...account(HELLO, "hello", "managed"), identity: "org|y", email: "y@example.com", ...limit },
        ] as never,
        bindings: { [AGENT]: { accountId: HELLO, source: "user", at } },
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: at } },
      },
      window,
      { claude: reset },
    );
    agent.status = "closed";
    await service.onAgentClosed(AGENT);
    expect((await service.view(paseo as never)).agents).toMatchObject([{ agentId: AGENT, accountId: HELLO }]);
    await expect(redeemNow(service, paseo, MAIN, AGENT)).rejects.toThrow("doesn't run on this account");
    expect(await redeemNow(service, paseo, HELLO, AGENT)).toMatchObject({ outcome: "reset" });
  });

  it("spends only one reset across concurrent twin requests and lets a different subscription redeem", async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const redeemReset = vi.fn<FamilyAdapter["redeemReset"]>(async (home) => {
      if (home === null) {
        entered();
        await blocked;
      }
      return { outcome: "reset", message: "Limits reset.", left: 0 };
    });
    const { service, store, paseo } = await setUp(
      {
        accounts: [twinOfMain(), twin(), signedInAs(HELLO) as never],
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      window,
      { claude: { redeemReset } },
    );
    const twinAccount = required((await store.read()).accounts.find(({ id }) => id === TWIN));
    const autoRedeem = service as unknown as {
      redeemOn(account: StoredAccount, automatic: boolean): Promise<{ outcome: string; message: string }>;
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = service.redeem(paseo as never, MAIN);
    try {
      await started;
      const automatic = autoRedeem.redeemOn(twinAccount, true);
      expect((await service.redeem(paseo as never, TWIN)).outcome).toBe("pending");
      expect((await service.redeem(paseo as never, HELLO)).outcome).toBe("reset");
      release();
      expect((await first).outcome).toBe("reset");
      expect(await automatic).toMatchObject({ outcome: "reset", message: "A reset was just used on this account." });
      expect((await service.redeem(paseo as never, TWIN)).outcome).toBe("already_used");
      expect(redeemReset.mock.calls.map(([home]) => home)).toEqual([null, join(tmpdir(), HELLO)]);
      const refresh = vi.spyOn(service, "refreshUsage");
      await service.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      release();
      await first;
      vi.useRealTimers();
    }
  });

  it("doesn't let a stale notice from the twin limit the subscription a reset just refilled", async () => {
    const { service, store, paseo, sent, limitTurn, startTurn, failTurn } = await setUp(
      { accounts: [twinOfMain(), twin()], defaults: { claude: MAIN, codex: null, pi: null }, sessions: {} },
      window,
      { claude: reset },
    );
    await limitTurn();
    // A turn on the CLI login ran into the limit before the reset on the twin, and ends just after it.
    await startTurn();
    // Each noted turn event takes a millisecond of its own, which can put its start ahead of the clock.
    await delay(5);
    expect((await redeemNow(service, paseo, TWIN)).outcome).toBe("reset");
    await failTurn();
    expect((await store.read()).accounts.map((a) => a.limitedUntil)).toEqual([null, null]);
    expect(sent).toHaveLength(1); // It continues where it is.
  });
});

describe("when the CLI login changes hands", () => {
  const reading = (percent: number) => (): UsageRead => ({
    fetchedAt: new Date().toISOString(),
    windows: [{ id: "five_hour", label: "5-hour", usedPercent: percent, resetsAt: inFuture() }],
    error: null,
    cached: false,
    resets: null,
  });
  const as = (key: string): Identity => ({
    signedIn: true,
    email: `${key}@example.com`,
    plan: null,
    organization: null,
    identity: key,
  });
  const stale = {
    ...signedInAs("old"),
    ...account(MAIN, "main", "main"),
    limitedUntil: inFuture(),
    limitKind: "window",
    limitedAt: inPast(),
    limitSource: "turn",
  };

  async function handOver(others: StoredAccount[]) {
    let percent = 0;
    let who = "old";
    const { service, store } = await setUp(
      { accounts: [stale as never, ...others], defaults: { claude: MAIN, codex: null, pi: null }, sessions: {} },
      () => ({ kind: "window", resetsAt: inFuture(), message: "" }),
      { usage: () => reading(percent)(), identity: () => as(who) },
    );
    await service.refreshUsage(MAIN, true);
    who = "new";
    percent = 40;
    await (service as unknown as { refreshIdentity(id: string): Promise<void> }).refreshIdentity(MAIN);
    await service.refreshUsage(MAIN, true);
    const main = required((await store.read()).accounts.find((a) => a.id === MAIN));
    const shown = (await service.view(fakePaseo().paseo as never)).accounts.find((a) => a.id === MAIN);
    return { main, shown };
  }

  it("drops the previous person's limit and reading", async () => {
    const { main, shown } = await handOver([]);
    expect(main).toMatchObject({ identity: "new", limitedUntil: null, limitKind: null, limitedAt: null });
    expect(shown?.usage?.windows.map((w) => w.usedPercent)).toEqual([40]);
  });

  it("brings back a login that was paused for the subscription it shared", async () => {
    const paused = { ...stale, disabled: true, pausedFor: HELLO };
    const { service, store } = await setUp(
      {
        accounts: [paused as never, { ...signedInAs("old"), id: HELLO } as never],
        defaults: { claude: HELLO, codex: null, pi: null } as never,
        sessions: {},
      },
      hit,
      { identity: () => as("new") },
    );
    await checkIdentity(service);
    const main = required((await store.read()).accounts.find((a) => a.id === MAIN));
    expect(main).toMatchObject({ identity: "new", disabled: false });
    expect(main.pausedFor).toBeUndefined();
  });

  it("takes over the limit of another slot already signed into the new account", async () => {
    const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const { main } = await handOver([
      {
        ...signedInAs("new"),
        limitedUntil: until,
        limitKind: "window",
        limitedAt: inPast(),
        limitSource: "turn",
      } as never,
    ]);
    expect(main).toMatchObject({ identity: "new", limitedUntil: until, limitKind: "window", limitSource: "turn" });
  });

  const hit = () => ({ kind: "window" as const, resetsAt: inFuture(), message: "" });
  const checkIdentity = (service: Service) =>
    (service as unknown as { refreshIdentity(id: string): Promise<void> }).refreshIdentity(MAIN);

  it("drops a prior plan's windows and renewal without losing user controls or reset safety", async () => {
    // Before the first read: one asked in the reset's own millisecond is ignored.
    const at = new Date(Date.now() - 1_000).toISOString();
    const held = { at, until: inFuture(), source: "turn" };
    const pendingReset = { at, key: "grant", claimId: "claim" };
    let identity: Identity = {
      ...as("old"),
      plan: "Ultra",
      planSource: "live",
      billing: { date: inFuture().slice(0, 10), estimated: true },
    };
    let usage = reading(100)();
    const { service, store, paseo } = await setUp(
      {
        accounts: [
          {
            ...stale,
            plan: "Ultra",
            limitSource: "reading",
            quotaCeilings: { five_hour: 80 },
            modelLimits: { alpha: { ...held, source: "reading" }, beta: held },
            lastResetAt: at,
            pendingReset,
          } as never,
        ],
      },
      hit,
      { identity: () => identity, usage: () => usage },
    );
    const refresh = async () => required((await service.view(paseo as never, true, MAIN)).accounts[0]);
    expect(await refresh()).toMatchObject({
      billing: identity.billing,
      plan: "Ultra",
      usage: { windows: [{ usedPercent: 100 }] },
    });
    identity = { ...as("old"), planSource: "live", billing: null };
    usage = { ...usage, windows: [] };
    const updated = await refresh();
    expect(updated.plan).toBeNull();
    expect(updated.billing).toBeUndefined();
    expect(updated.usage?.windows).toEqual([]);
    const saved = required((await store.read()).accounts[0]);
    expect(saved).toMatchObject({
      plan: null,
      limitedUntil: null,
      quotaCeilings: { five_hour: 80 },
      lastResetAt: at,
      pendingReset,
    });
    expect(saved.modelLimits).toEqual({ beta: held });
    expect((await new StateStore(join(root, "state.json")).read()).accounts[0]?.planVerified).toBe(true);
    identity = { ...as("old"), planSource: "fallback", plan: "Ultra" };
    expect((await refresh()).plan).toBeNull();
  });

  it("clears a paired login's stale limits and ignores cached quota after a downgrade", async () => {
    const { service, store, paseo } = await setUp(
      {
        accounts: [
          { ...stale, plan: "max", limitSource: "reading" } as never,
          {
            ...signedInAs("old"),
            plan: "max",
            limitedUntil: inFuture(),
            limitKind: "window",
            limitSource: "reading",
          } as never,
          {
            ...signedInAs("other"),
            plan: "max",
            limitedUntil: inFuture(),
            limitKind: "window",
            limitSource: "reading",
          } as never,
        ],
      },
      hit,
      {
        identity: () => ({ ...as("old"), plan: "pro", planSource: "live" }),
        usage: () => ({ ...reading(100)(), cached: true }),
      },
    );
    await service.refreshUsage("old", true);
    const result = await service.view(paseo as never, true, MAIN);
    for (const id of [MAIN, "old"]) {
      const slot = required(result.accounts.find((entry) => entry.id === id));
      expect(slot.plan).toBe("pro");
      expect(slot.usage).toBeFalsy();
      expect(slot.limitedUntil).toBeNull();
    }
    expect((await store.read()).accounts.find((entry) => entry.id === "other")).toMatchObject({
      plan: "max",
      limitKind: "window",
    });
  });

  it("updates the plan while the provider blocks another usage read", async () => {
    const usage = vi.fn(async () => ({ ...reading(100)(), retryAt: Date.now() + 90_000 }));
    const { service, paseo } = await setUp(
      { accounts: [{ ...stale, plan: "max", limitSource: "reading" } as never] },
      hit,
      {
        identity: () => ({ ...as("old"), plan: "pro", planSource: "live" }),
        claude: { usage },
      },
    );
    await service.refreshUsage(MAIN, true);
    const view = await service.view(paseo as never, true, MAIN);
    expect(view.accounts[0]).toMatchObject({ plan: "pro", status: "ready", limitedUntil: null });
    expect(view.accounts[0]?.usage).toBeFalsy();
    await service.refreshUsage(MAIN, true, true);
    expect(usage).toHaveBeenCalledOnce();
  });

  it.each(["codex", "grok", "antigravity"] as const)("refreshes %s plans alongside fresh limits", async (family) => {
    const identity = vi.fn(
      async (): Promise<Identity> => ({ ...as("old"), plan: "Free", planSource: "live", billing: null }),
    );
    const { service, paseo } = await setUp(
      {
        accounts: [{ ...signedInAs("old"), family, plan: "Pro" } as never],
      },
      hit,
      { [family]: { identity, usage: async () => reading(100)() } },
    );
    const view = await service.view(paseo as never, true, "old");
    expect(identity).toHaveBeenCalledWith(join(tmpdir(), "old"), { livePlan: true });
    expect(view.accounts[0]).toMatchObject({
      plan: "Free",
      status: "limited",
      usage: { windows: [{ usedPercent: 100 }] },
    });
  });

  it("rejects a late reading from before a downgrade and preserves a turn's budget limit", async () => {
    const old = slowReading(100);
    const usage = vi.fn(old.read);
    const { service, store, paseo } = await setUp(
      {
        accounts: [{ ...stale, limitKind: "budget", plan: "Ultra" } as never],
      },
      hit,
      { identity: () => ({ ...as("old"), plan: "Pro", planSource: "live" }), claude: { usage } },
    );
    const pending = service.refreshUsage(MAIN, true);
    await vi.waitFor(() => expect(usage).toHaveBeenCalledOnce());
    await checkIdentity(service);
    old.land();
    await pending;
    expect((await store.read()).accounts[0]).toMatchObject({
      plan: "Pro",
      limitKind: "budget",
      limitedUntil: stale.limitedUntil,
    });
    expect((await card(service, paseo))?.usage).toBeFalsy();
  });
  const card = async (service: Service, paseo: unknown) =>
    (await service.view(paseo as never)).accounts.find((a) => a.id === MAIN);
  /** The new person's reading, which lands once `land` is called. */
  function slowReading(percent: number) {
    let land = () => {};
    const landed = new Promise<void>((resolve) => (land = resolve));
    return { land, read: () => landed.then(reading(percent)) };
  }
  /** Another slot, signed into the new person's account and at its limit. */
  const newAtLimit = (until: string) =>
    ({
      ...signedInAs("new"),
      limitedUntil: until,
      limitKind: "window",
      limitedAt: inPast(),
      limitSource: "reading",
    }) as never;

  it.each(["queued", "committed"])("keeps the newer check while the earlier identity write is %s", async (phase) => {
    let returnLatest!: (identity: Identity) => void;
    const latest = new Promise<Identity>((resolve) => (returnLatest = resolve));
    const identity = vi.fn().mockResolvedValueOnce(as("earlier")).mockReturnValueOnce(latest);
    const { service, store } = await setUp({ accounts: [stale as never] }, hit, { claude: { identity } });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    const update = store.update.bind(store);
    const queued = vi.spyOn(store, "update").mockImplementationOnce(async (change) => {
      if (phase === "queued") await waiting;
      const state = await update(change);
      if (phase === "committed") await waiting;
      return state;
    });
    const earlier = checkIdentity(service);
    await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce());
    if (phase === "committed")
      await vi.waitFor(async () => expect((await store.read()).accounts[0]?.identity).toBe("earlier"));
    const newer = checkIdentity(service);
    await vi.waitFor(() => expect(identity).toHaveBeenCalledTimes(2));
    release();
    await earlier;
    returnLatest(as("new"));
    await newer;
    expect((await store.read()).accounts[0]?.identity).toBe("new");
  });

  it("rejects a late usage response from the previous CLI login", async () => {
    const old = slowReading(100);
    const usage = vi.fn().mockImplementationOnce(old.read).mockResolvedValue(reading(40)());
    const { service, paseo } = await setUp({ accounts: [stale as never] }, hit, {
      identity: () => as("new"),
      claude: { usage },
    });
    const pending = service.refreshUsage(MAIN, true);
    await vi.waitFor(() => expect(usage).toHaveBeenCalledOnce());
    await checkIdentity(service);
    old.land();
    await pending;
    await vi.waitFor(async () =>
      expect(await card(service, paseo)).toMatchObject({
        status: "ready",
        usage: { windows: [{ usedPercent: 40 }] },
      }),
    );
  });

  it("shows the new person on the card at once, without the previous person's limit or reading", async () => {
    let who = "old";
    const next = slowReading(40);
    const { service, paseo } = await setUp(
      { accounts: [stale as never], defaults: { claude: MAIN, codex: null, pi: null }, sessions: {} },
      hit,
      { identity: () => as(who), claude: { usage: async () => (who === "old" ? reading(97)() : next.read()) } },
    );
    await service.refreshUsage(MAIN, true);
    expect(await card(service, paseo)).toMatchObject({ status: "limited", usage: { windows: [{ usedPercent: 97 }] } });
    who = "new";
    await checkIdentity(service);
    // Nobody asked for a refresh: until the new person's reading lands, the card shows none.
    expect(await card(service, paseo)).toMatchObject({
      email: "new@example.com",
      status: "ready",
      limitedUntil: null,
      usage: null,
    });
    next.land();
    await vi.waitFor(async () =>
      expect((await card(service, paseo))?.usage?.windows.map((w) => w.usedPercent)).toEqual([40]),
    );
  });

  it.each(["startup", "background"])(
    "clears persisted usage if a %s identity change commits during shutdown",
    async (phase) => {
      const { service, store } = await setUp({ accounts: [stale as never] }, hit, {
        identity: () => as("new"),
        usage: reading(97),
      });
      if (phase === "startup") await saveReadings(new Map([[MAIN, { ...reading(97)(), credits: null }]]));
      else await service.refreshUsage(MAIN, true);
      const update = store.update.bind(store);
      let stopping: Promise<void> | undefined;
      vi.spyOn(store, "update").mockImplementation((change) =>
        update((draft) => {
          change(draft);
          if (draft.accounts.some((a) => a.id === MAIN && a.identity === "new")) stopping ??= service.stop();
        }),
      );
      if (phase === "startup") await service.start();
      else await checkIdentity(service);
      // The identity change during the write must be what triggers the stop.
      expect(stopping, "identity change during write should trigger stop").toBeDefined();
      await stopping;
      expect((await loadReadings()).has(MAIN)).toBe(false);
    },
  );

  it("finds a change of hands at startup, and drops the previous person's saved reading and limit", async () => {
    await saveReadings(new Map([[MAIN, { ...reading(97)(), credits: null }]]));
    const next = slowReading(40);
    const { service, store, paseo } = await setUp(
      { accounts: [stale as never], defaults: { claude: MAIN, codex: null, pi: null }, sessions: {} },
      hit,
      { identity: () => as("new"), claude: { usage: next.read } },
    );
    await service.start();
    expect((await store.read()).accounts.find((a) => a.id === MAIN)).toMatchObject({
      identity: "new",
      limitedUntil: null,
      limitedAt: null,
    });
    expect(await card(service, paseo)).toMatchObject({ status: "ready", usage: null });
    next.land();
    await vi.waitFor(async () =>
      expect((await card(service, paseo))?.usage?.windows.map((w) => w.usedPercent)).toEqual([40]),
    );
  });

  it("takes over another slot's limit when the CLI login is signed in here as that slot's account", async () => {
    const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
    let who = "old";
    const { service, store, paseo } = await setUp(
      {
        accounts: [stale as never, newAtLimit(until)],
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      hit,
      {
        identity: () => as(who),
        claude: {
          login: async () => {
            who = "new";
            return {
              progress: { step: "starting", url: null, codeUrl: null, userCode: null, message: null },
              onProgress: () => undefined,
              submitCode: async () => undefined,
              cancel: () => undefined,
              finished: Promise.resolve({ ok: true, message: null }),
            };
          },
        },
      },
    );
    const { id } = await service.startLogin("claude", "browser", MAIN);
    await vi.waitFor(async () =>
      expect((await service.view(paseo as never)).logins.find((entry) => entry.id === id)?.step).toBe("done"),
    );
    const main = (await store.read()).accounts.find((a) => a.id === MAIN);
    expect(main).toMatchObject({ identity: "new", limitedUntil: until, limitKind: "window", limitSource: "reading" });
  });

  it("spends a reset for the new person at once, though one was just spent for the previous person", async () => {
    const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
    let who = "old";
    const { service, store, paseo } = await setUp(
      {
        accounts: [stale as never, newAtLimit(until)],
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      hit,
      {
        identity: () => as(who),
        claude: { redeemReset: async () => ({ outcome: "reset", message: "Limits reset.", left: 0 }) },
      },
    );
    expect((await redeemNow(service, paseo, MAIN)).outcome).toBe("reset");
    who = "new";
    await checkIdentity(service);
    expect((await store.read()).accounts.find((a) => a.id === MAIN)?.limitedUntil).toBe(until);
    expect((await redeemNow(service, paseo, MAIN)).outcome).toBe("reset");
    expect((await store.read()).accounts.map((a) => a.limitedUntil)).toEqual([null, null]);
  });
});

describe("failover", () => {
  it("does not continue or claim a switch when a successful CLI never opens a session", async () => {
    const { store, sent, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } },
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your weekly limit" }),
      { reload: "no session" },
    );
    await limitTurn();
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
    expect(sent).toEqual([]);
    expect(notes.at(-1)).toMatchObject({ outcome: "pending", continued: false });
    expect(notes.at(-1)?.detail).toContain("did not open a new provider session");
  });

  it.each([true, false])("handles each message that never starts (after an earlier turn: %s)", async (after) => {
    const third = "claude-third";
    const { service, paseo, reopened } = await setUp(
      {
        accounts: [
          account(MAIN, "main", "main"),
          account(HELLO, "hello", "managed"),
          account(third, "third", "managed"),
        ] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" }),
    );
    const context = { paseo } as never;
    const end = (turnId: string | null, outcome: object) =>
      service.onTurnEnded({ agent: { id: AGENT, provider: "claude" }, turnId, outcome } as never, context);
    if (after) {
      await service.onTurnStarted({ id: AGENT, provider: "claude", turnId: "t0" }, context);
      await end("t0", { kind: "canceled" });
    }
    for (const _ of [1, 2]) await end(null, { kind: "failed", error: { message: "You've hit your session limit" } });
    expect(reopened).toEqual([AGENT, AGENT]);
  });

  it("counts no move that never happened against the switch guard", async () => {
    const { service, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "main", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } },
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" }),
      { reload: "fails" },
    );
    service.setPreferences(preferences.schema.parse({ failoverRetries: 0 }));
    for (let turn = 0; turn < 5; turn += 1) {
      await limitTurn();
      await delay(2);
    }
    expect(notes).toHaveLength(5);
    expect(notes.at(-1)?.detail).not.toMatch(/changed accounts/);
  });

  it("blames the CLI login for a session Paseo Subscriptions never routed, even when the agent is bound elsewhere", async () => {
    // Today's incident: the agent's session predates zerosub, and a switch to "hello" was waiting.
    const { store, reopened, sent, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        bindings: { [AGENT]: { accountId: HELLO, source: "user", at: new Date().toISOString() } },
        sessions: {},
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" }),
    );
    await limitTurn();
    const state = await store.read();
    expect(state.accounts.find((a) => a.id === MAIN)?.limitedUntil).not.toBeNull();
    expect(state.accounts.find((a) => a.id === HELLO)?.limitedUntil).toBeNull();
    expect(state.bindings[AGENT]?.accountId).toBe(HELLO);
    expect(reopened).toEqual([AGENT]);
    expect(notes.at(-1)).toMatchObject({ from: "marketing", to: "hello", outcome: "switched" });
    expect(sent).toHaveLength(1);
  });

  it("doesn't tell an agent to continue once someone has written to it or put it away", async () => {
    // Paseo's send cancels a turn that's running and unarchives an archived agent.
    for (const meanwhile of ["writes to it", "archives it"] as const) {
      let act = async () => {};
      const { service, paseo, agent, reopened, sent, notes, limitTurn } = await setUp(
        {
          accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
          defaults: { claude: MAIN, codex: null, pi: null },
          sessions: {},
        },
        () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" }),
        { reloading: () => act() },
      );
      act = async () => {
        if (meanwhile === "writes to it")
          await service.onTurnStarted({ id: AGENT, provider: "claude" }, { paseo } as never);
        else (agent as { archivedAt: string | null }).archivedAt = new Date().toISOString();
      };
      await limitTurn();
      expect(reopened).toEqual([AGENT]);
      expect(notes.at(-1)).toMatchObject({ from: "marketing", to: "hello", outcome: "switched" });
      expect(sent).toHaveLength(0);
    }
  });

  it.each(["new turn", "running", "initializing", "active turn", "permission request", "new message", "send failure"])(
    "reports no continuation when the follow-up encounters %s",
    async (duringRefresh) => {
      let landed = false;
      const { service, paseo, reopened, sent, notes, limitTurn } = await setUp(
        {
          accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
          defaults: { claude: MAIN, codex: null, pi: null },
        },
        () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" }),
        {
          opened: async () => {
            landed = true;
          },
        },
      );
      const ref = paseo.agents.ref;
      const context = { paseo } as never;
      const failedSend = vi.fn(async () => {
        throw new Error("Paseo disconnected");
      });
      paseo.agents.ref = (id) => {
        const handle = ref(id);
        return {
          ...handle,
          send: duringRefresh === "send failure" ? failedSend : handle.send,
          refresh: async () => {
            const { agent } = await handle.refresh();
            if (!agent || !landed) return { agent };
            // The daemon can return its idle snapshot even though the next turn started while it was in flight.
            if (duringRefresh === "new turn") await service.onTurnStarted({ id: AGENT, provider: "claude" }, context);
            if (duringRefresh === "running" || duringRefresh === "initializing")
              return { agent: { ...agent, status: duringRefresh } };
            if (duringRefresh === "active turn") return { agent: { ...agent, activeTurn: { id: "new-turn" } } };
            if (duringRefresh === "permission request")
              return { agent: { ...agent, pendingPermissions: [{ id: "ask-1" }] } };
            if (duringRefresh === "new message") return { agent: { ...agent, lastUserMessageAt: inFuture() } };
            return { agent };
          },
        };
      };

      await limitTurn();
      expect(reopened).toEqual([AGENT]);
      expect(notes.at(-1)).toMatchObject({ outcome: "switched", continued: false });
      expect(failedSend).toHaveBeenCalledTimes(duringRefresh === "send failure" ? 1 : 0);
      expect(sent).toEqual([]);
    },
  );

  it("moves on again when the next account runs out too", async () => {
    let resetsAt = inPast(); // marketing's window has already reset when hello runs out
    const { store, reopened, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      () => ({ kind: "window", resetsAt, message: "You've hit your session limit" }),
    );
    await limitTurn(); // marketing → hello
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    resetsAt = inFuture();
    await limitTurn(); // hello runs out → back to marketing
    expect(reopened).toHaveLength(2);
    expect(notes.at(-1)).toMatchObject({ from: "hello", to: "marketing", outcome: "switched" });
  });

  it("handles a redelivered turn-ended hook once, and the next turn again", async () => {
    const { service, paseo, store, reopened, sent, notes } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" }),
    );
    const context = { paseo } as never;
    const ended = {
      agent: { id: AGENT, provider: "claude" },
      turnId: "t1",
      outcome: { kind: "failed", error: { message: "limit" } },
    } as never;
    // No start noted (plugin restarted mid-turn): a redelivered ended hook must still count once.
    await service.onTurnEnded(ended, context);
    await service.onTurnEnded(ended, context);
    expect(reopened).toEqual([AGENT]);
    expect(sent).toHaveLength(1);
    expect(notes).toHaveLength(1);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    // The next turn, noted started anew, is handled again even under the same turn id: hello
    // takes the limit this time (nowhere left to move, so no second reopen or prompt).
    await service.onTurnStarted({ id: AGENT, provider: "claude" }, context);
    await service.onTurnEnded(ended, context);
    expect(notes).toHaveLength(2);
    expect((await store.read()).accounts.find((entry) => entry.id === HELLO)?.limitedUntil).not.toBeNull();
  });

  it("ignores a redelivered turn start for a turn already handled", async () => {
    const { service, paseo, store, reopened, sent, notes } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" }),
    );
    const context = { paseo } as never;
    const started = { id: AGENT, provider: "claude", turnId: "t1" } as never;
    const ended = {
      agent: { id: AGENT, provider: "claude" },
      turnId: "t1",
      outcome: { kind: "failed", error: { message: "limit" } },
    } as never;
    await service.onTurnStarted(started, context);
    await service.onTurnEnded(ended, context);
    // The pair redelivered: the start must not re-arm the ended hook for a second failover.
    await service.onTurnStarted(started, context);
    await service.onTurnEnded(ended, context);
    expect(reopened).toEqual([AGENT]);
    expect(sent).toHaveLength(1);
    expect(notes).toHaveLength(1);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("explains in the timeline when it stops switching an agent that keeps bouncing", async () => {
    const { reopened, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      () => ({ kind: "window", resetsAt: inPast(), message: "You've hit your session limit" }),
    );
    for (let turn = 0; turn < 5; turn += 1) await limitTurn();
    expect(reopened).toHaveLength(4);
    expect(notes.at(-1)).toMatchObject({ outcome: "stayed" });
    expect(notes.at(-1)?.detail).toMatch(/stopped switching it for now/);
  });

  it("counts a failover that waited for a turn", async () => {
    const { service, paseo, agent, reopened } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      () => ({ kind: "window", resetsAt: inPast(), message: "You've hit your session limit" }),
      {
        detectLimit: ((turn: { outcome: { kind: string } }) =>
          turn.outcome.kind === "failed"
            ? { kind: "window", resetsAt: new Date(Date.now() + 100).toISOString(), message: "limit" }
            : null) as never,
      },
    );
    const context = { paseo } as never;
    const live = agent as unknown as { status: string };
    const end = (turnId: string, outcome: object) =>
      service.onTurnEnded({ agent: { id: AGENT, provider: "claude" }, turnId, outcome } as never, context);
    for (let cycle = 0; cycle < 6; cycle += 1) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await service.onTurnStarted({ id: AGENT, provider: "claude", turnId: `a${cycle}` } as never, context);
        live.status = "running"; // The next turn is already going when failover looks.
        const failing = end(`a${cycle}`, { kind: "failed", error: { message: "limit" } });
        let done = false;
        void failing.finally(() => (done = true));
        while (!done) {
          await new Promise((resolve) => setImmediate(resolve));
          await vi.advanceTimersByTimeAsync(300);
        }
        await failing;
        live.status = "idle";
        await service.onTurnStarted({ id: AGENT, provider: "claude", turnId: `b${cycle}` } as never, context);
        await end(`b${cycle}`, { kind: "completed" });
      } finally {
        vi.useRealTimers();
      }
      await delay(120);
    }
    expect(reopened.length).toBeLessThanOrEqual(4);
  });

  it("doesn't blame the new account for the old one's limit when a message fails before its turn starts", async () => {
    // A real incident: marketing's weekly limit moved the agent to hello, then a message hit a closed
    // session. Paseo never started that turn, so the timeline still ended with marketing's notice.
    const notice = "You've hit your weekly limit · resets Sep 25 at 3:30pm (Asia/Calcutta)";
    const rows = inTurn(
      "t1",
      { type: "user_message", text: "fix the bug" },
      { type: "assistant_message", text: notice },
    );
    const { service, store, reopened, notes, paseo } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      () => {
        throw new Error("unused: the real detector reads the turns");
      },
      { detectLimit: detectClaudeLimit, recent: rows },
    );
    const context = { paseo } as never;
    const agent = { id: AGENT, provider: "claude" };
    await service.onTurnEnded({ agent, turnId: "t1", outcome: { kind: "completed" } } as never, context);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);

    const closed = "Claude session is closed";
    rows.push({ item: { type: "assistant_message", text: `[System Error] ${closed}` } });
    await service.onTurnEnded(
      { agent, turnId: null, outcome: { kind: "failed", error: { message: closed } } } as never,
      context,
    );
    expect((await store.read()).accounts.find((a) => a.id === HELLO)?.limitedUntil).toBeNull();
    expect(reopened).toHaveLength(1);
    expect(notes).toHaveLength(1);
  });

  it("switches and continues on Claude Code's 5-hour limit notice", async () => {
    const saoPaulo = new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/Sao_Paulo",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const turn: AgentTimelineItem[] = [
      { type: "user_message", text: "fix the bug" },
      { type: "assistant_message", text: `You've hit your 5-hour limit · resets 7pm (America/Sao_Paulo)` },
    ];
    const { service, store, reopened, sent, notes, paseo, refetches } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        bindings: {},
        sessions: {},
      },
      () => {
        throw new Error("unused: the real detector reads the turns");
      },
      { detectLimit: detectClaudeLimit, recent: inTurn("t1", ...turn) },
    );
    const before = Date.now();
    const event = {
      agent: { id: AGENT, provider: "claude" },
      turnId: "t1",
      outcome: { kind: "completed" },
    };
    await service.onTurnEnded(event as never, { paseo } as never);
    expect(refetches).toHaveLength(1);
    expect(refetches[0]).toMatchObject({ direction: "tail" });
    expect(refetches[0]?.limit).toBeGreaterThan(0);
    const state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(HELLO);
    expect(reopened).toEqual([AGENT]);
    expect(notes.at(-1)).toMatchObject({ from: "marketing", to: "hello", outcome: "switched", continued: true });
    expect(sent).toEqual([preferences.schema.parse({}).continuePrompt]);
    // marketing is out until the next 7pm in São Paulo, whatever the daemon's own zone.
    const marketing = state.accounts.find((a) => a.id === MAIN);
    expect(marketing?.limitKind).toBe("window");
    const until = Date.parse(marketing?.limitedUntil ?? "");
    expect(saoPaulo.format(until)).toBe("19:00");
    expect(until).toBeGreaterThan(before);
    expect(until).toBeLessThanOrEqual(Date.now() + 24 * 3_600_000);
  });

  // The turn-ended hook carries no rows, and Claude reports its limits as an ordinary reply, so the
  // plugin pages the timeline's tail to see them.
  describe("reading the ended turn's rows", () => {
    const notice = "You've hit your session limit · resets 3pm (UTC)";
    const twoAccounts = () => ({
      accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
      defaults: { claude: MAIN, codex: null, pi: null },
      sessions: {},
    });
    const unused = () => {
      throw new Error("unused: the real detector reads the turns");
    };
    const agent = { id: AGENT, provider: "claude" };

    it("leaves Paseo alone for turns that never started, have no id, or were canceled", async () => {
      const recent = inTurn("t2", { type: "assistant_message", text: notice });
      const { service, store, refetches, paseo } = await setUp(twoAccounts(), unused, {
        detectLimit: detectClaudeLimit,
        recent,
      });
      const context = { paseo } as never;
      await service.onTurnEnded(
        {
          agent,
          turnId: null,
          outcome: { kind: "failed", error: { message: "Claude session is closed" } },
        } as never,
        context,
      );
      // Without an id there's nothing to tell this turn's rows by: untagged rows include replayed history.
      await service.onTurnEnded({ agent, outcome: { kind: "completed" } } as never, context);
      await service.onTurnEnded({ agent, turnId: "t2", outcome: { kind: "canceled" } } as never, context);
      expect(refetches).toHaveLength(0);
      expect((await store.read()).sessions[AGENT]?.accountId ?? MAIN).toBe(MAIN);
    });

    it("doesn't read an earlier turn's limit again", async () => {
      // The page reaches back into the turn that hit the limit. A turn Claude Code starts by itself,
      // such as after a background task finishes, has no message to stop at, so only the turn ids
      // keep the old notice (a reply, or Paseo's untagged error row) from moving the agent again.
      const endings: Row[][] = [
        inTurn("t1", { type: "assistant_message", text: notice }),
        [{ item: { type: "assistant_message", text: `[System Error] ${notice}` } }],
      ];
      for (const ending of endings) {
        const recent = [
          ...inTurn("t1", { type: "user_message", text: "fix the bug" }),
          ...ending,
          ...inTurn("t2", { type: "assistant_message", text: "The background build finished." }),
        ];
        const { service, store, reopened, notes, paseo } = await setUp(twoAccounts(), unused, {
          detectLimit: detectClaudeLimit,
          recent,
        });
        await service.onTurnEnded({ agent, turnId: "t2", outcome: { kind: "completed" } } as never, { paseo } as never);
        expect((await store.read()).accounts.find((a) => a.id === MAIN)?.limitedUntil).toBeNull();
        expect(reopened).toEqual([]);
        expect(notes).toEqual([]);
      }
    });

    it("doesn't take an earlier turn with the same id for this one", async () => {
      // Providers count turns per session, and some session restarts keep the timeline (a voice-mode
      // toggle does), so an earlier turn can carry this turn's id. The prompt between them ends the turn.
      const recent = [
        ...inTurn("autonomous-turn-2", { type: "assistant_message", text: notice }),
        ...inTurn(
          "foreground-turn-1",
          { type: "user_message", text: "continue" },
          { type: "assistant_message", text: "Restarted the build." },
        ),
        ...inTurn("autonomous-turn-2", { type: "assistant_message", text: "The build finished." }),
      ];
      const { service, store, reopened, paseo } = await setUp(twoAccounts(), unused, {
        detectLimit: detectClaudeLimit,
        recent,
      });
      const turn = { agent, turnId: "autonomous-turn-2", outcome: { kind: "completed" } };
      await service.onTurnEnded(turn as never, { paseo } as never);
      expect((await store.read()).accounts.find((a) => a.id === MAIN)?.limitedUntil).toBeNull();
      expect(reopened).toEqual([]);
    });

    it("still finds the limit when the next turn starts before the page is read", async () => {
      // Another plugin's follow-up, or a queued message, can start the next turn while the hook is on its way.
      const recent = [
        ...inTurn("t1", { type: "user_message", text: "fix the bug" }, { type: "assistant_message", text: notice }),
        ...inTurn("t2", { type: "user_message", text: "Try again." }),
      ];
      const { service, store, reopened, paseo } = await setUp(twoAccounts(), unused, {
        detectLimit: detectClaudeLimit,
        recent,
      });
      await service.onTurnEnded({ agent, turnId: "t1", outcome: { kind: "completed" } } as never, { paseo } as never);
      expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
      expect(reopened).toEqual([AGENT]);
    });

    it("goes on with the turn's own failure when the page can't be read", async () => {
      const failed = { kind: "failed", error: { message: notice } };
      const recent = () => Promise.reject(new Error("The daemon went away"));
      const { service, store, paseo } = await setUp(twoAccounts(), unused, { detectLimit: detectClaudeLimit, recent });
      await service.onTurnEnded({ agent, turnId: "t1", outcome: failed } as never, { paseo } as never);
      expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    });

    it("doesn't wait for a page that never comes", async () => {
      // The SDK would wait 60 s for an answer, holding up the switch and anything else waiting for the turn to end.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        let asked = () => {};
        const reading = new Promise<void>((resolve) => (asked = resolve));
        const recent = () => {
          asked();
          return new Promise<never>(() => {});
        };
        const failed = { kind: "failed", error: { message: notice } };
        const { service, store, paseo } = await setUp(twoAccounts(), unused, {
          detectLimit: detectClaudeLimit,
          recent,
        });
        const ended = service.onTurnEnded({ agent, turnId: "t1", outcome: failed } as never, { paseo } as never);
        await Promise.race([reading, ended]); // the page is asked for, or the turn needed none
        await vi.advanceTimersByTimeAsync(10_000);
        await ended;
        expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("keeps the new session when the reload only ran out of time", async () => {
    // The daemon may still finish a reload that the command-line tool stopped waiting for. Each try
    // before the last takes its session back, as the next one records where the session opens.
    const { store, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } },
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your weekly limit" }),
      { reload: "times out" },
    );
    await limitTurn();
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });
});

// Paseo can fail a reload, or not answer it in time, while it's still closing the agent's old session,
// which it goes on doing (#128).
describe("a failover reload that doesn't land", () => {
  const openedAt = "2026-09-23T07:00:00.000Z";
  const OTHER = "agent-2";
  const onMarketing = (...others: string[]) => ({
    accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: Object.fromEntries(
      [AGENT, ...others].map((id) => [id, { accountId: MAIN, family: "claude" as const, openedAt }]),
    ),
  });
  const weekly = (): LimitHit => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your weekly limit" });
  const limitedUntil = async (store: StateStore, id: string) =>
    (await store.read()).accounts.find((entry) => entry.id === id)?.limitedUntil ?? null;

  it("is tried again, and the agent carries on once it lands", async () => {
    const { store, reopened, sent, notes, limitTurn } = await setUp(onMarketing(), weekly, {
      reload: inOrder("fails", "works"),
    });
    await limitTurn();
    expect(reopened).toEqual([AGENT, AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    expect(sent).toHaveLength(1);
    // Noted once the agent is on the new account, rather than as a move still to come.
    expect(notes).toEqual([
      expect.objectContaining({ from: "marketing", to: "hello", outcome: "switched", continued: true }),
    ]);
  });

  it.each([0, 1])("limits failed reloads to %i configured retries", async (failoverRetries) => {
    const { service, store, reopened, sent, notes, limitTurn } = await setUp(onMarketing(), weekly, {
      reload: "fails",
    });
    service.setPreferences(preferences.schema.parse({ failoverRetries }));
    await limitTurn();
    expect(reopened).toHaveLength(1 + failoverRetries);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
    expect(sent).toEqual([]);
    expect(notes).toEqual([expect.objectContaining({ outcome: "pending", continued: false })]);
  });

  it("counts one Paseo didn't answer in time as landed once the next one confirms it", async () => {
    // The command-line tool stopped waiting, and Paseo went on to open the session on hello.
    const { store, reopened, sent, notes, limitTurn } = await setUp(onMarketing(), weekly, {
      reload: inOrder("times out", "works"),
    });
    await limitTurn();
    expect(reopened).toEqual([AGENT, AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    expect(sent).toHaveLength(1);
    expect(notes).toEqual([expect.objectContaining({ outcome: "switched", continued: true })]);
  });

  it("waits longer before each try, and gives up after four", async () => {
    const started: number[] = [];
    const { service, store, sent, notes, limitTurn } = await setUp(onMarketing(), weekly, {
      reload: "fails",
      reloading: async () => void started.push(performance.now()),
    });
    service.failoverReloadWaitMs = 20;
    await limitTurn();
    expect(started).toHaveLength(4);
    // 20, 40 and 80 ms at least; a timer can fire a millisecond early.
    const waits = started.slice(1).map((at, index) => at - required(started[index]));
    expect(waits.map((wait, index) => wait >= 20 * 2 ** index - 1)).toEqual([true, true, true]);
    const state = await store.read();
    expect(state.sessions[AGENT]).toEqual({ accountId: MAIN, family: "claude", openedAt });
    expect(state.bindings[AGENT]?.accountId).toBe(HELLO); // destination on session reopen
    expect(sent).toEqual([]);
    expect(notes).toEqual([
      expect.objectContaining({ from: "marketing", to: "hello", outcome: "pending", continued: false }),
    ]);
    expect(notes[0]?.detail).toBe("Reloading it didn't work: Timed out closing previous session during refresh.");
  });

  it("doesn't leave the agent counted on the new account after a try that ran out of time and ones that failed", async () => {
    // The tries that failed would each put back the session the one before recorded: hello, where the
    // agent never got, so marketing's next limit would be blamed on hello.
    const { store, reopened, limitTurn } = await setUp(onMarketing(), weekly, {
      reload: inOrder("times out", "fails"),
    });
    await limitTurn();
    expect(reopened).toHaveLength(4);
    expect((await store.read()).sessions[AGENT]).toEqual({ accountId: MAIN, family: "claude", openedAt });
  });

  it("stops once the account the agent is leaving has room again", async () => {
    let refilled = false;
    const { store, reopened, sent, notes, limitTurn } = await setUp(onMarketing(), weekly, {
      reload: "fails",
      // While the first reload is under way, a reset refills marketing (or the user marks it available).
      opened: async () => {
        if (refilled) return;
        refilled = true;
        await store.update((draft) => {
          const marketing = draft.accounts.find((entry) => entry.id === MAIN);
          if (marketing) marketing.limitedUntil = null;
        });
      },
    });
    await limitTurn();
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
    expect(sent).toEqual([]);
    expect(notes).toEqual([expect.objectContaining({ to: "hello", outcome: "pending" })]);
  });

  it("stops once routing would keep the agent where it is", async () => {
    let picked = false;
    const { service, store, reopened, limitTurn } = await setUp(onMarketing(), weekly, {
      reload: "fails",
      // With automatic switching turned off, the user puts the agent back on marketing.
      opened: async () => {
        if (picked) return;
        picked = true;
        service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
        await store.update((draft) => {
          draft.bindings[AGENT] = { accountId: MAIN, source: "user", at: new Date().toISOString() };
        });
      },
    });
    await limitTurn();
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
  });

  it.each([
    ["closed the chat", true, { to: "hello", outcome: "switched", detail: null }],
    ["left it where it was", false, { to: "hello", outcome: "pending" }],
  ])("is noted at the next turn, by where that runs, after a reload that %s", async (_what, closes, note) => {
    const { service, paseo, agent, notes, startTurn, limitTurn } = await setUp(onMarketing(), weekly, {
      reload: "fails",
      opened: async () => {
        if (!closes) return;
        agent.status = "closed";
        await service.onAgentClosed(AGENT);
      },
    });
    let refuses = true;
    const { ref } = paseo.agents;
    paseo.agents.ref = (id) => {
      const found = ref(id);
      const append = async () => Promise.reject(new Error("Unknown agent"));
      return refuses ? { ...found, timeline: { ...found.timeline, append } } : found;
    };
    await limitTurn();
    expect(notes).toEqual([]);
    refuses = false;
    if (closes)
      await service.onSessionOpen(
        { agentId: AGENT, provider: "claude", reason: "resume", purpose: "interactive", env: {} } as never,
        { paseo } as never,
      );
    agent.status = "running";
    await startTurn();
    expect(notes).toEqual([expect.objectContaining(note)]);
  });

  it.each(["running", "idle"])(
    "is noted as made when a message opened the chat there between two tries (%s at the second)",
    async (status) => {
      let closed = () => {};
      const closing = new Promise<void>((resolve) => (closed = resolve));
      const { service, store, paseo, agent, notes, reopened, startTurn, limitTurn } = await setUp(
        onMarketing(),
        weekly,
        {
          reload: "fails",
          opened: async () => {
            if (reopened.length > 1) return;
            await delay(5);
            agent.status = "closed";
            await service.onAgentClosed(AGENT);
            closed();
          },
        },
      );
      service.setPreferences(preferences.schema.parse({ failoverRetries: 1 }));
      service.failoverReloadWaitMs = 1_500;
      const done = limitTurn();
      await closing;
      expect(reopened).toHaveLength(1);
      expect((await store.read()).sessions[AGENT]).toBeUndefined();
      await service.onSessionOpen(
        { agentId: AGENT, provider: "claude", reason: "resume", purpose: "interactive", env: {} } as never,
        { paseo } as never,
      );
      agent.status = status;
      await startTurn();
      if (status === "idle")
        await service.onTurnEnded(
          { agent: { id: AGENT, provider: "claude" }, turnId: "t2", outcome: { kind: "completed" } } as never,
          { paseo } as never,
        );
      await done;
      expect(reopened).toHaveLength(1);
      expect(notes).toEqual([expect.objectContaining({ to: "hello", outcome: "switched" })]);
    },
  );

  it("blames the account the agent left for a limit its old session answered with meanwhile, and carries the agent on", async () => {
    // Paseo has asked where the new session opens, so it's recorded on hello, but the old one on
    // marketing is still closing and answers "continue" with marketing's limit.
    const notice = "You've hit your weekly limit · resets 3pm";
    const recent = [
      ...inTurn("t", { type: "assistant_message", text: notice }),
      ...inTurn("t2", { type: "user_message", text: "continue" }, { type: "assistant_message", text: notice }),
    ];
    let answered: Promise<void> | undefined;
    const { service, store, sent, notes, refetches, paseo, limitTurn } = await setUp(onMarketing(), weekly, {
      detectLimit: detectClaudeLimit,
      recent,
      opened: async () => {
        const context = { paseo } as never;
        const read = refetches.length;
        await service.onTurnStarted({ id: AGENT, provider: "claude" }, context);
        answered = service.onTurnEnded(
          {
            agent: { id: AGENT, provider: "claude" },
            turnId: "t2",
            outcome: { kind: "completed" },
          } as never,
          context,
        );
        // It knows where the turn ran by the time it pages the turn.
        await vi.waitFor(() => expect(refetches.length).toBeGreaterThan(read));
      },
    });
    await limitTurn();
    await answered;
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    expect(await limitedUntil(store, HELLO)).toBeNull();
    expect(await limitedUntil(store, MAIN)).not.toBeNull();
    expect(sent).toHaveLength(1);
    expect(notes).toEqual([
      expect.objectContaining({ from: "marketing", to: "hello", outcome: "switched", continued: true }),
    ]);
  });

  it("lets the account's other agents fail over while it's tried again", async () => {
    // Failovers off one account take turns; trying a reload again doesn't hold up the others'.
    let retrying = () => {};
    const retried = new Promise<void>((resolve) => (retrying = resolve));
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let tries = 0;
    let otherStopped: Promise<void> | undefined;
    let stopAtLimit: (id: string) => Promise<void> = async () => undefined;
    const reloadsOfAgent = inOrder("fails", "works");
    const { service, store, reopened, paseo } = await setUp(onMarketing(OTHER), weekly, {
      reload: (id) => (id === AGENT ? reloadsOfAgent() : "works"),
      reloading: async (id) => {
        if (id !== AGENT) return;
        tries += 1;
        // The other agent stops at marketing's limit too, while this one's failover has the account.
        if (tries === 1) otherStopped = stopAtLimit(OTHER);
        if (tries === 2) {
          retrying();
          await gate;
        }
      },
    });
    stopAtLimit = (id) =>
      service.onTurnEnded(
        {
          agent: { id, provider: "claude" },
          turnId: "t",
          outcome: { kind: "failed", error: { message: "limit" } },
        } as never,
        { paseo } as never,
      );
    const agent = required((await paseo.agents.ref().refresh()).agent);
    const other = { ...agent, id: OTHER };
    paseo.agents.list = async () => ({
      entries: [{ agent }, { agent: other }],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    const { ref } = paseo.agents;
    paseo.agents.ref = ((id: string) => ({
      ...ref(),
      refresh: async () => ({ agent: id === OTHER ? other : agent }),
    })) as typeof ref;

    const stopped = stopAtLimit(AGENT);
    await retried;
    await otherStopped;
    expect((await store.read()).sessions[OTHER]?.accountId).toBe(HELLO);
    release();
    await stopped;
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    expect(reopened.filter((id) => id === AGENT)).toHaveLength(2);
  });
});

describe("forking to the other provider", () => {
  const CODEX_MAIN = MAIN_ACCOUNT_ID.codex;
  const MODES: Record<string, Array<{ id: string; label: string; colorTier: string }>> = {
    claude: [
      { id: "plan", label: "Plan Mode", colorTier: "planning" },
      { id: "default", label: "Always Ask", colorTier: "safe" },
      { id: "acceptEdits", label: "Accept File Edits", colorTier: "moderate" },
      { id: "auto", label: "Auto", colorTier: "moderate" },
      { id: "bypassPermissions", label: "Bypass", colorTier: "dangerous" },
    ],
    codex: [
      { id: "auto", label: "Default Permissions", colorTier: "moderate" },
      { id: "full-access", label: "Full Access", colorTier: "dangerous" },
    ],
  };

  /** `conversation` is the agent's timeline, which Paseo pages from its tail. `others` are the host's other agents. */
  async function setUpFork(
    modeId: string,
    conversation: readonly Row[] = [],
    labels: Record<string, string> = {},
    others: Array<Record<string, unknown>> = [],
    options: {
      prefs?: Record<string, unknown>;
      /** What `listAvailable` answers for OpenCode; omitted when the host has none. */
      opencodeAvailable?: boolean;
      /** What `listModels` answers for OpenCode. */
      catalog?: Array<Record<string, unknown>>;
      /** A failed `listModels` answer, which carries `error` instead of throwing. */
      catalogError?: string;
      /** OpenCode's modes. */
      opencodeModes?: Array<{ id: string; label: string; colorTier?: string }>;
      /** No ChatGPT account is configured at all. */
      noChatGPT?: boolean;
      /** The source agent's status, for refusals the manual path checks before anything else. */
      sourceStatus?: string;
      /** The source agent's provider, for a source outside the Claude family. */
      sourceProvider?: string;
      /** Seeded id counter, so a replay mints byte-for-byte identical fork and message ids. */
      nextId?: () => string;
    } = {},
  ) {
    const store = new StateStore(join(root, "state.json"));
    /** Let a test act between reads, or make a send or a read throw. */
    const hooks: {
      onRefetch?: (id: string) => void;
      onRefresh?: (id: string) => void;
      onModes?: (provider: string) => void;
      send?: (id: string, text: string, messageId: string | undefined) => void;
      createdStatus?: string;
      /** Makes every create fail with this message, after Paseo has recorded its request. */
      createError?: string;
      /** Makes every create throw this client-side error, without a Paseo response. */
      clientError?: string;
      /** The daemon stops mid-create: the client fails with no answer, and Paseo keeps the key's outcome unknown. */
      lostCreate?: boolean;
    } = {};
    /** Paseo's creation receipts: each idempotency key's first request fingerprint. */
    const receipts = new Map<string, string>();
    /** Keys whose create Paseo lost mid-run: it answers them with the same failed snapshot for good. */
    const unknownKeys = new Set<string>();
    const fingerprintOf = (value: unknown) =>
      JSON.stringify(value, (_key, entry) =>
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
          : entry,
      );
    await store.update((draft) =>
      Object.assign(draft, {
        accounts: options.noChatGPT
          ? [account(MAIN, "marketing", "main")]
          : [account(MAIN, "marketing", "main"), { ...account(CODEX_MAIN, "hello", "main"), family: "codex" }],
        defaults: { claude: MAIN, codex: options.noChatGPT ? null : CODEX_MAIN, pi: null },
      }),
    );
    const source = {
      id: AGENT,
      provider: options.sourceProvider ?? "claude",
      status: options.sourceStatus ?? "idle",
      title: "Fix the build",
      model: "claude-opus-5-5",
      currentModeId: modeId,
      workspaceId: "ws-1",
      archivedAt: null,
      lastUserMessageAt: "2026-09-23T07:00:00.000Z",
      labels,
    };
    /** Every timeline read, so tests can count how many pages a check needed. */
    const timelineReads: Array<{ id: string; direction?: string }> = [];
    const epochOf = (id: string) => (id === AGENT ? sourceEpoch : "epoch-1");
    const agents: Array<Record<string, unknown>> = [source, ...others];
    const byId = new Map(agents.map((agent) => [agent.id as string, agent]));
    const created: Array<{
      agentId: string;
      workspaceId?: string;
      idempotencyKey?: string;
      config: { provider: string; modeId?: string };
      title: string;
      prompt?: string;
      labels: Record<string, string>;
    }> = [];
    const notes: Array<{
      to: string;
      outcome: string;
      toFamily: string | null;
      toProvider: string | null;
      delivery?: string;
      detail: string | null;
      continuedIn: { agentId: string } | null;
    }> = [];
    /** Every prompt the plugin sent, and the message ID it was sent under. */
    const sends: Array<{ agentId: string; text: string; messageId?: string }> = [];
    /** Per-agent timelines, one row per item; the fake tags every turn it accepts. */
    const timelines = new Map<
      string,
      Array<{ item: AgentTimelineItem; turnId?: string; seqStart: number; seqEnd: number }>
    >();
    let seq = 0;
    const setTimeline = (id: string, rows: readonly Row[]) =>
      timelines.set(
        id,
        rows.map((row) => ({ ...row, seqStart: ++seq, seqEnd: seq })),
      );
    setTimeline(AGENT, conversation);
    /** Adds one turn to an agent's timeline, as Paseo would when the user types. */
    const addTurn = (id: string, item: AgentTimelineItem, clientMessageId?: string) => {
      const rows = timelines.get(id) ?? [];
      const entry = clientMessageId && item.type === "user_message" ? { ...item, clientMessageId } : item;
      rows.push({ item: entry, turnId: `turn-${++seq}`, seqStart: ++seq, seqEnd: seq });
      timelines.set(id, rows);
    };
    /** Makes the next source read fail, as a history gap does; `fork` gaps every other timeline. */
    const gap = { source: false, fork: false };
    let sourceEpoch = "epoch-1";
    const modes: Record<string, Array<{ id: string; label: string; colorTier?: string }>> = {
      ...MODES,
      opencode: options.opencodeModes ?? [
        // Paseo's real OpenCode catalog.
        { id: "build", label: "Build", colorTier: "moderate" },
        { id: "plan", label: "Plan", colorTier: "planning" },
      ],
    };
    const models: Record<string, Array<Record<string, unknown>>> = {
      claude: [{ id: "claude-opus-5-5", isDefault: true }],
      codex: [{ id: "gpt-5.6-sol", isDefault: true }],
      opencode: options.catalog ?? [
        {
          id: "opencode/glm-5p3-flash",
          label: "GLM 5.3 Flash",
          isDefault: true,
          thinkingOptions: [{ id: "high", label: "High" }],
        },
      ],
    };
    const available = [
      { provider: "claude", available: true },
      { provider: "codex", available: true },
    ];
    if (options.opencodeAvailable !== false) available.push({ provider: "opencode", available: true });
    const paseo = {
      config: { get: async () => ({ config: { providers: {} } }) },
      providers: {
        listAvailable: async () => ({ providers: available }),
        listModes: async (provider: string) => {
          hooks.onModes?.(provider);
          return { modes: modes[provider] };
        },
        listModels: async (provider: string) =>
          provider === "opencode" && options.catalogError
            ? { error: options.catalogError }
            : { models: models[provider] },
      },
      workspaces: {
        ref: (workspaceId: string) => ({
          agents: {
            create: async ({
              onEvent,
              ...request
            }: (typeof created)[number] & {
              onEvent?: (snapshot: { phase: string; error: string | null; outcomeUnknown?: boolean }) => void;
            }) => {
              // The client fails on its own, as on "Daemon client closed": Paseo's answer is never seen.
              if (hooks.clientError) throw new Error(hooks.clientError);
              // Paseo ties an idempotency key to its first request, failed or not: the same key with
              // another request is refused, and the same request again doesn't make a second agent.
              if (request.idempotencyKey) {
                const { idempotencyKey: _key, ...intent } = request;
                const fingerprint = fingerprintOf({ ...intent, workspaceId });
                const first = receipts.get(request.idempotencyKey);
                if (first !== undefined && first !== fingerprint) throw new Error("agent_request_key_conflict");
                receipts.set(request.idempotencyKey, fingerprint);
                if (byId.has(request.agentId)) return;
                if (hooks.lostCreate) {
                  unknownKeys.add(request.idempotencyKey);
                  throw new Error("Daemon client closed");
                }
                if (unknownKeys.has(request.idempotencyKey)) {
                  onEvent?.({ phase: "failed", error: "agent_request_outcome_unknown", outcomeUnknown: true });
                  throw new Error("agent_request_outcome_unknown");
                }
              }
              if (hooks.createError) {
                // Paseo answers with its failed creation result, which the client throws as its error.
                onEvent?.({ phase: "failed", error: hooks.createError });
                throw new Error(hooks.createError);
              }
              created.push({ ...request, workspaceId });
              const agent = {
                id: request.agentId,
                provider: request.config.provider.split("/")[0],
                status: hooks.createdStatus ?? "idle",
                currentModeId: request.config.modeId,
                title: request.title,
                workspaceId,
                archivedAt: null,
                labels: request.labels,
              };
              agents.push(agent);
              byId.set(agent.id, agent);
            },
          },
        }),
      },
      agents: {
        list: async () => ({
          entries: agents.map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => ({
          refresh: async () => {
            hooks.onRefresh?.(id);
            return { agent: byId.get(id) ?? null };
          },
          send: async (text: string, options: { messageId?: string } = {}) => {
            if (hooks.send) return hooks.send(id, text, options.messageId);
            sends.push({ agentId: id, text, messageId: options.messageId });
            addTurn(id, { type: "user_message", text }, options.messageId);
          },
          timeline: {
            append: async (item: {
              type: "plugin";
              id: string;
              kind: string;
              version: number;
              data: (typeof notes)[number];
            }) => {
              notes.push(item.data);
              addTurn(id, { ...item, pluginId: "paseo-subscriptions" } as AgentTimelineItem);
            },
            refetch: async (
              options: { direction?: string; cursor?: { epoch: string; seq: number } | null; limit?: number } = {},
            ) => {
              timelineReads.push({ id, direction: options.direction });
              hooks.onRefetch?.(id);
              if ((gap.source && id === AGENT) || (gap.fork && id !== AGENT)) {
                return {
                  entries: [],
                  gap: true,
                  staleCursor: false,
                  epoch: epochOf(id),
                  window: { maxSeq: 0 },
                  hasOlder: false,
                  startCursor: null,
                };
              }
              const rows = timelines.get(id) ?? [];
              const limit = options.limit ?? 500;
              const older =
                options.direction === "before" && options.cursor
                  ? rows.filter((row) => row.seqStart < required(options.cursor).seq)
                  : rows;
              const page = older.slice(-limit);
              return {
                entries: page,
                gap: false,
                staleCursor: false,
                epoch: epochOf(id),
                window: { maxSeq: rows.reduce((max, row) => Math.max(max, row.seqEnd), 0) },
                hasOlder: older.length > page.length,
                startCursor: page.length ? { epoch: epochOf(id), seq: required(page[0]).seqStart } : null,
              };
            },
          },
        }),
      },
    };
    const service = new Service(
      {
        claude: claudeAdapter(() => ({
          kind: "window",
          resetsAt: inFuture(),
          message: "You've hit your session limit",
        })),
        codex: {
          ...claudeAdapter(() => ({ kind: "window", resetsAt: null, message: "" })),
          family: "codex",
          portable: false,
        } as FamilyAdapter,
        pi: absentPi(),
      },
      store,
      { resolve: async () => ({ claude: "claude" as const, codex: "codex" as const }) } as unknown as FamilyResolver,
      async () => ({ ok: true as const }),
      undefined,
      undefined,
      options.nextId,
    );
    services.push(service);
    service.setPreferences(preferences.schema.parse({ forkOtherProvider: true, ...options.prefs }));
    const context = { paseo } as never;
    // Each helper call is one turn, as the host delivers it: a start, then its end.
    const limitTurn = async () => {
      await service.onTurnStarted({ id: AGENT, provider: "claude" }, context);
      return service.onTurnEnded(
        {
          agent: { id: AGENT, provider: "claude" },
          turnId: "t",
          outcome: { kind: "failed", error: { message: "limit" } },
        } as never,
        context,
      );
    };
    return {
      service,
      store,
      created,
      notes,
      limitTurn,
      paseo: paseo as never,
      context,
      sends,
      timelines,
      addTurn,
      gap,
      byId,
      agents,
      hooks,
      setSourceEpoch: (epoch: string) => {
        sourceEpoch = epoch;
      },
      timelineReads,
    };
  }

  it("carries the work on with the other provider, at the same permission level", async () => {
    const { store, created, notes, limitTurn } = await setUpFork("bypassPermissions");
    await limitTurn();
    expect(created).toHaveLength(1);
    const fork = created[0];
    expect(fork?.config).toEqual({ provider: "codex/gpt-5.6-sol", modeId: "full-access" });
    expect(fork?.title).toBe("Fix the build (continued on ChatGPT)");
    expect(fork?.labels).toEqual({ "subscriptions.continued-from": AGENT });
    expect(fork?.prompt).toMatch(
      /earlier Claude Code session that stopped because every Claude account reached its usage limit/,
    );
    expect((await store.read()).bindings[fork?.agentId ?? ""]).toMatchObject({
      accountId: CODEX_MAIN,
      source: "thread",
    });
    expect(notes.at(-1)).toMatchObject({
      outcome: "continued",
      toFamily: "codex",
      to: "hello",
      continuedIn: { agentId: fork?.agentId },
    });
  });

  it("mints an other-provider fork's id from the seeded counter, so a replay is byte-for-byte", async () => {
    let seeded = 0;
    const { created, limitTurn } = await setUpFork("bypassPermissions", [], {}, [], {
      nextId: () => `seeded-${seeded++}`,
    });
    await limitTurn();
    expect(created).toHaveLength(1);
    expect(created[0]?.agentId).toBe("seeded-0");
  });

  it("opens a ChatGPT fork on a limited subscription with a usable banked reset before a paid Azure account", async () => {
    const prefs = { paidApiFallback: true, autoRedeem: true };
    const limit = { limitedUntil: inFuture(), limitKind: "window" as const, limitedAt: new Date().toISOString() };
    const reading = (usableNow: boolean) => ({
      fetchedAt: new Date().toISOString(),
      windows: [{ id: "primary", label: "5-hour", usedPercent: 100, resetsAt: null, minutes: 300 }],
      error: null,
      cached: false,
      credits: null,
      resets: { available: 1, usableNow, blockedReason: null, expiresAt: null, refills: [], label: null },
    });
    for (const usableNow of [true, false]) {
      const { service, store, created, notes, limitTurn } = await setUpFork("bypassPermissions", [], {}, [], { prefs });
      await store.update((draft) => {
        Object.assign(required(draft.accounts.find((entry) => entry.id === CODEX_MAIN)), limit);
        draft.accounts.push({
          ...account("azure", "Azure", "managed"),
          family: "codex",
          auth: "api",
          provider: "azure",
        } as never);
      });
      (service as unknown as { usage: Map<string, unknown> }).usage.set(CODEX_MAIN, reading(usableNow));
      await limitTurn();
      expect(created).toHaveLength(1);
      const bound = (await store.read()).bindings[created[0]?.agentId ?? ""]?.accountId;
      // A usable reset is free, and the fork's first turn spends it; without one, the paid account takes the fork and its note says so.
      expect(bound).toBe(usableNow ? CODEX_MAIN : "azure");
      expect(notes.at(-1)?.detail ?? null).toEqual(
        usableNow ? null : expect.stringMatching(/Azure OpenAI, a paid API/),
      );
    }
  });

  describe("a ChatGPT chat continued on Claude that lands on AWS Bedrock", () => {
    const BEDROCK = "claude-bedrock";
    const KEY = "claude-key";
    /** Continues a limited ChatGPT agent on a paid Claude account. */
    async function forkOntoBedrock(by: "auto" | "user", onto: "bedrock" | "key" = "bedrock", mode = "full-access") {
      const t = await setUpFork(mode, [], {}, [], {
        prefs: { paidApiFallback: true },
        sourceProvider: "codex",
      });
      const limit = { limitedUntil: inFuture(), limitKind: "window" as const, limitedAt: new Date().toISOString() };
      await t.store.update((draft) => {
        for (const entry of draft.accounts) Object.assign(entry, limit);
        if (onto === "bedrock")
          draft.accounts.push({
            ...account(BEDROCK, "bedrock", "managed"),
            auth: "api",
            provider: "bedrock",
            identity: "bedrock|eu-central-1|host",
            priority: 1,
          } as never);
        if (onto === "key")
          draft.accounts.push({
            ...account(KEY, "key", "managed"),
            auth: "api",
            identity: "api|anthropic|0123456789abcdef",
          } as never);
        draft.sessions[AGENT] = { accountId: CODEX_MAIN, family: "codex", openedAt: new Date().toISOString() };
      });
      if (by === "auto") {
        await t.service.onTurnEnded(
          {
            agent: { id: AGENT, provider: "codex" },
            turnId: "t",
            outcome: { kind: "failed", error: { message: "limit" } },
          } as never,
          { paseo: t.paseo } as never,
        );
      } else {
        await t.service.forkAgent(t.paseo, AGENT);
      }
      expect(t.created).toHaveLength(1);
      const forkId = required(t.created[0]).agentId;
      expect(required(t.created[0]).config.provider.startsWith("claude")).toBe(true);
      // Its session opens where it was bound.
      await t.service.onSessionOpen(
        {
          agentId: forkId,
          provider: "claude",
          reason: "create",
          purpose: "interactive",
          env: {},
          workspaceId: "ws-1",
          cwd: root,
        } as never,
        { paseo: t.paseo } as never,
      );
      expect((await t.store.read()).sessions[forkId]?.accountId).toBe(onto === "bedrock" ? BEDROCK : KEY);
      return { ...t, forkId };
    }

    /** Alignment's pass once the agent has been quiet a while, with the Claude subscription back. */
    async function alignWithRoom(t: Awaited<ReturnType<typeof forkOntoBedrock>>) {
      await t.service.clearLimit(MAIN);
      // Paseo's reload opens the agent's next session, which routing places.
      const service = t.service as unknown as { reopen(paseo: unknown, id: string): Promise<{ ok: true }> };
      service.reopen = async (_paseo, id) => {
        await t.service.onSessionOpen(
          {
            agentId: id,
            provider: "claude",
            reason: "refresh",
            purpose: "interactive",
            env: {},
            workspaceId: "ws-1",
            cwd: root,
          } as never,
          { paseo: t.paseo } as never,
        );
        return { ok: true as const };
      };
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
      try {
        return await t.service.alignSessions(t.paseo);
      } finally {
        vi.useRealTimers();
      }
    }

    it.each(["auto", "user"] as const)(
      "isn't pinned there (fork asked for by %s), and moves back once a Claude subscription has room",
      async (by) => {
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const t = await forkOntoBedrock(by);
        // the plugin's choice, not the user's: it only holds while no subscription can take the agent.
        expect((await t.store.read()).bindings[t.forkId]).toMatchObject({ accountId: BEDROCK, source: "auto" });
        expect(t.notes.at(-1)?.detail).toMatch(/It moves back to a Claude account once one has room/);
        expect((await t.service.view(t.paseo)).agents.find((route) => route.agentId === t.forkId)).toMatchObject({
          accountId: BEDROCK,
          pendingAccountId: null,
        });
        const summary = await alignWithRoom(t);
        expect(summary.reopened).toEqual([t.forkId]);
        expect((await t.store.read()).sessions[t.forkId]?.accountId).toBe(MAIN);
        expect(t.notes.at(-1)).toMatchObject({ reason: "room", to: "marketing" });
      },
    );

    it.each(["auto", "user"] as const)(
      "on a Claude key instead (fork asked for by %s), still moves back once a Claude subscription has room after the setting is turned off",
      async (by) => {
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const t = await forkOntoBedrock(by, "key");
        // Marked as the plugin's doing: with the setting off the key is no stand-in, so the mark is what's left.
        expect((await t.store.read()).bindings[t.forkId]).toMatchObject({
          accountId: KEY,
          source: "auto",
          standIn: true,
        });
        t.service.setPreferences(preferences.schema.parse({ forkOtherProvider: true }));
        const summary = await alignWithRoom(t);
        expect(summary.reopened).toEqual([t.forkId]);
        expect((await t.store.read()).sessions[t.forkId]?.accountId).toBe(MAIN);
        expect(t.notes.at(-1)).toMatchObject({ reason: "room", to: "marketing" });
      },
    );

    it("stays when the user has since picked Bedrock for it", async () => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const t = await forkOntoBedrock("auto");
      await t.store.update((draft) => {
        draft.bindings[t.forkId] = { accountId: BEDROCK, source: "user", at: new Date().toISOString() };
      });
      const summary = await alignWithRoom(t);
      expect(summary.reopened).toEqual([]);
      expect((await t.store.read()).sessions[t.forkId]?.accountId).toBe(BEDROCK);
      expect((await t.service.view(t.paseo)).agents.find((route) => route.agentId === t.forkId)?.accountId).toBe(
        BEDROCK,
      );
    });

    it("runs there in Auto mode too", async () => {
      const t = await forkOntoBedrock("auto", "bedrock", "auto");
      expect(t.created[0]?.config.modeId).toBe("auto");
      expect(t.notes.at(-1)).toMatchObject({ outcome: "continued", to: "bedrock" });
    });
  });

  it.each([
    ["its parent", [], "lead"],
    [
      "where its parent's own work went on ChatGPT",
      [{ id: "lead-on-chatgpt", provider: "codex", labels: { "subscriptions.continued-from": "lead" } }],
      "lead-on-chatgpt",
    ],
  ])("carries a sub-agent's work on as a sub-agent of %s", async (_, moved, parent) => {
    const lead = {
      id: "lead",
      provider: "claude",
      status: "idle",
      title: "Lead the release",
      workspaceId: "ws-1",
      archivedAt: null,
      labels: {},
    };
    const others = [
      lead,
      ...moved.map((agent) => ({
        status: "idle",
        title: "Lead the release (continued on ChatGPT)",
        workspaceId: "ws-1",
        archivedAt: null,
        ...agent,
      })),
    ];
    const { created, limitTurn } = await setUpFork(
      "bypassPermissions",
      [],
      { "paseo.parent-agent-id": "lead" },
      others,
    );
    await limitTurn();
    expect(created).toHaveLength(1);
    expect(created[0]?.labels).toEqual({ "subscriptions.continued-from": AGENT, "paseo.parent-agent-id": parent });
    expect(created[0]?.prompt).toMatch(
      /earlier Claude Code session that stopped because every Claude account reached its usage limit/,
    );
  });

  it("points at the earlier fork instead of starting another", async () => {
    const { created, notes, limitTurn } = await setUpFork("bypassPermissions");
    await limitTurn();
    await limitTurn();
    expect(created).toHaveLength(1);
    // Nothing was sent to it, so the row doesn't say that the work continues there.
    expect(notes.at(-1)).toMatchObject({
      outcome: "stayed",
      continued: false,
      delivery: "found",
      continuedIn: { agentId: created[0]?.agentId },
    });
  });

  it("refuses to continue by hand when the work already continues in another agent", async () => {
    const { service, paseo, created, limitTurn } = await setUpFork("bypassPermissions");
    await limitTurn();
    await expect(service.forkAgent(paseo, AGENT)).rejects.toThrow(/already continue/);
    expect(created).toHaveLength(1);
  });

  const tab = (id: string, provider: string, from: string, hour: number, archivedAt: string | null = null) => ({
    id,
    provider,
    status: "idle",
    title: `Tab ${id}`,
    workspaceId: "ws-1",
    archivedAt,
    lastUserMessageAt: `2026-09-23T0${hour}:00:00.000Z`,
    labels: { "subscriptions.continued-from": from },
  });

  it("names the agent that did the work last when several carry it on", async () => {
    const { service, paseo } = await setUpFork("bypassPermissions", [], {}, [
      tab("x", "codex", AGENT, 8),
      tab("y", "claude", "x", 9),
    ]);
    await expect(service.forkAgent(paseo, AGENT)).rejects.toThrow(/Tab y/);
  });

  it("points at the agent that did the work last at a limit too", async () => {
    const t = await setUpFork("bypassPermissions", [], {}, [tab("x", "codex", AGENT, 8), tab("y", "claude", "x", 9)]);
    await t.limitTurn();
    expect(t.created).toHaveLength(0);
    expect(t.notes.at(-1)).toMatchObject({ detail: expect.stringContaining("Tab y") });
  });

  it.each(["at a limit", "by hand"])(
    "names the Claude copy, not an earlier ChatGPT tab of the task, %s",
    async (how) => {
      const others = [tab("x", "claude", AGENT, 5), tab("b", "codex", AGENT, 6)];
      const t = await setUpFork("full-access", [], {}, others, { sourceProvider: "codex" });
      const at = new Date().toISOString();
      await t.store.update((draft) => {
        for (const entry of draft.accounts)
          if (entry.family === "codex")
            Object.assign(entry, { limitedUntil: inFuture(), limitKind: "window", limitedAt: at });
        const member = { accountId: CODEX_MAIN, identity: null, email: null, seen: {} };
        // Its current tab is this one again.
        draft.continuations[AGENT] = { activeAgentId: AGENT, members: { [AGENT]: member, b: member } };
        draft.sessions[AGENT] = { accountId: CODEX_MAIN, family: "codex", openedAt: at };
      });
      if (how === "by hand") await expect(t.service.forkAgent(t.paseo, AGENT)).rejects.toThrow(/Tab x/);
      else {
        const outcome = { kind: "failed", error: { message: "limit" } };
        await t.service.onTurnEnded(
          { agent: { id: AGENT, provider: "codex" }, turnId: "t", outcome } as never,
          t.context,
        );
        expect(t.notes.at(-1)).toMatchObject({ continuedIn: { agentId: "x" } });
      }
      expect(t.created).toHaveLength(0);
    },
  );

  it("starts no second Claude copy while the work goes on in ChatGPT, though the first one is archived", async () => {
    const t = await setUpFork(
      "full-access",
      [],
      {},
      [tab("z", "claude", AGENT, 8, "2026-09-23T10:00:00.000Z"), tab("w", "codex", "z", 9)],
      { sourceProvider: "codex" },
    );
    await expect(t.service.forkAgent(t.paseo, AGENT)).rejects.toThrow(/Tab w/);
    expect(t.created).toHaveLength(0);
  });

  it("records one pending placement for a fork with balancing on, as the fork opens", async () => {
    const { service, created, limitTurn, context } = await setUpFork("bypassPermissions", [], {}, [], {
      prefs: { balanceNewAgents: true },
    });
    await limitTurn();
    expect(pendingOn(service, CODEX_MAIN)).toBe(0);
    await service.onSessionOpen(
      {
        agentId: required(created[0]).agentId,
        provider: "codex",
        reason: "create",
        purpose: "interactive",
        workspaceId: "ws-1",
        env: {},
      } as never,
      context,
    );
    expect(pendingOn(service, CODEX_MAIN)).toBe(1);
  });

  it("won't fork into a mode more permissive than the original's", async () => {
    const { created, notes, limitTurn } = await setUpFork("default");
    await limitTurn();
    expect(created).toHaveLength(0);
    expect(notes.at(-1)).toMatchObject({ outcome: "stayed" });
    expect(notes.at(-1)?.detail).toMatch(/no mode as careful as this agent's \(“Always Ask”\)/);
  });

  it("hands the fork the whole conversation, not the rows the limit was read from", async () => {
    // The fork pages the conversation itself, so it still gets the request from 48 rows back.
    const steps = Array.from(
      { length: 45 },
      (_, step): AgentTimelineItem => ({ type: "assistant_message", text: `Step ${step + 1} done.` }),
    );
    const conversation = [
      ...inTurn("t0", { type: "user_message", text: "Fix the build" }, ...steps),
      ...inTurn(
        "t",
        { type: "user_message", text: "Now run the linter" },
        { type: "assistant_message", text: "You've hit your session limit · resets 3pm (UTC)" },
      ),
    ];
    const { created, limitTurn } = await setUpFork("bypassPermissions", conversation);
    await limitTurn();
    const prompt = created[0]?.prompt ?? "";
    expect(prompt.match(/User: Fix the build/g) ?? []).toHaveLength(1);
    expect(prompt).toContain("Step 45 done.");
    expect(prompt).toContain("User: Now run the linter");
  });

  it("carries an orchestrator's agent_message instructions when forking a sub-agent", async () => {
    const lead = {
      id: "lead",
      provider: "claude",
      status: "idle",
      title: "Lead the release",
      workspaceId: "ws-1",
      archivedAt: null,
      labels: {},
    };
    const agentPrompt = (id: string, text: string): AgentTimelineItem =>
      ({
        type: "tool_call",
        callId: `paseo-agent-message:${id}`,
        name: "agent_message",
        status: "completed",
        error: null,
        agentMessage: { event: "message", sender: { id: "lead", title: "Lead the release" }, text },
        detail: { type: "plain_text", text, icon: "bot" },
      }) as AgentTimelineItem;
    const conversation = [
      ...inTurn("t0", agentPrompt("m1", "Implement the parser"), {
        type: "assistant_message",
        text: "Parser skeleton ready.",
      }),
      ...inTurn("t", agentPrompt("m2", "Now run the linter"), {
        type: "assistant_message",
        text: "You've hit your session limit · resets 3pm (UTC)",
      }),
    ];
    const { created, limitTurn } = await setUpFork(
      "bypassPermissions",
      conversation,
      { "paseo.parent-agent-id": "lead" },
      [lead],
    );
    await limitTurn();
    const prompt = created[0]?.prompt ?? "";
    expect(prompt).toContain("From Lead the release (lead): Implement the parser");
    expect(prompt).toContain("Assistant: Parser skeleton ready.");
    expect(prompt).toContain("From Lead the release (lead): Now run the linter");
    expect(prompt).not.toContain("[agent_message]");
  });

  describe("forking to OpenCode", () => {
    const PREFS = {
      forkOtherProvider: true,
      claudeForkDestination: "opencode",
      forkOpenCodeModel: "opencode/glm-5p3-flash",
      forkOpenCodeThinking: "high",
    };

    it("treats a saved Paseo Default thinking option as the model default", async () => {
      const catalog = [
        {
          id: "opencode/glm-5p3-flash",
          label: "GLM 5.3 Flash",
          isDefault: true,
          thinkingOptions: [
            { id: "default", label: "Default", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ];
      const { created, limitTurn } = await setUpFork("bypassPermissions", [], {}, [], {
        prefs: { ...PREFS, forkOpenCodeThinking: "default" },
        catalog,
      });
      await limitTurn();
      expect(created).toHaveLength(1);
      expect(created[0]?.config).toEqual({ provider: "opencode/opencode/glm-5p3-flash", modeId: "build" });
    });

    it("continues a stopped Claude chat on OpenCode with the saved model, thinking, and no account", async () => {
      const { store, created, notes, sends, limitTurn } = await setUpFork("bypassPermissions", [], {}, [], {
        prefs: PREFS,
      });
      await limitTurn();
      expect(created).toHaveLength(1);
      const fork = created[0];
      expect(fork?.config).toEqual({
        provider: "opencode/opencode/glm-5p3-flash",
        modeId: "build", // Bypass is as loose as Build gets
        thinkingOptionId: "high",
      });
      expect(fork?.title).toBe("Fix the build (continued on OpenCode)");
      expect(fork?.labels).toEqual({ "subscriptions.continued-from": AGENT });
      expect(fork?.idempotencyKey).toBe(fork?.agentId);
      // The fork is created promptless; the handoff is delivered afterward under a reserved ID.
      expect(created[0]?.prompt).toBeUndefined();
      expect(sends).toHaveLength(1);
      expect(sends[0]?.agentId).toBe(fork?.agentId);
      expect(sends[0]?.text).toMatch(
        /earlier Claude Code session that stopped because every Claude account reached its usage limit/,
      );
      expect(sends[0]?.messageId).toMatch(/^zerosub-handoff-/);
      expect(sends[0]?.text).toContain(`zerosub transfer ${sends[0]?.messageId}`);
      // OpenCode is an agent program: no account provider, binding or account store entry.
      expect((await store.read()).bindings[fork?.agentId ?? ""]).toBeUndefined();
      expect(notes.at(-1)).toMatchObject({
        outcome: "continued",
        to: "OpenCode",
        toFamily: null,
        toProvider: "opencode",
        continuedIn: { agentId: fork?.agentId },
      });
    });

    it("mints an OpenCode fork's target and message ids from the seeded counter", async () => {
      let seeded = 0;
      const { created, sends, limitTurn } = await setUpFork("bypassPermissions", [], {}, [], {
        prefs: PREFS,
        nextId: () => `seeded-${seeded++}`,
      });
      await limitTurn();
      expect(created).toHaveLength(1);
      expect(created[0]?.agentId).toBe("seeded-0");
      expect(created[0]?.idempotencyKey).toBe("seeded-0");
      expect(sends).toHaveLength(1);
      expect(sends[0]?.messageId).toBe("zerosub-handoff-seeded-1");
      expect(sends[0]?.text).toContain("zerosub transfer zerosub-handoff-seeded-1");
    });

    it("uses the host's default model, and no thinking override, when none was saved", async () => {
      const { created, limitTurn } = await setUpFork("default", [], {}, [], {
        prefs: { forkOtherProvider: true, claudeForkDestination: "opencode" },
      });
      await limitTurn();
      expect(created[0]?.config).toEqual({ provider: "opencode/opencode/glm-5p3-flash", modeId: "plan" });
    });

    const RESERVED = { targetId: "fork-reserved", messageId: "zerosub-handoff-reserved" };
    const MARK = { epoch: "epoch-1", seq: 0 };
    const opencodeAgent = (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      provider: "opencode",
      status: "idle",
      title: "Fix the build (continued on OpenCode)",
      currentModeId: "build",
      workspaceId: "ws-1",
      archivedAt: null,
      labels: { "subscriptions.continued-from": AGENT },
      ...overrides,
    });
    const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");
    const whyOf = (source: "auto" | "user") =>
      source === "auto" ? "every Claude account reached its usage limit" : "the work was moved to OpenCode";
    const CREATE_CONFIG = {
      provider: "opencode/opencode/glm-5p3-flash",
      modeId: "build",
      thinkingOptionId: "high",
      workspaceId: "ws-1",
      cwd: null,
      parentId: null,
      title: "Fix the build (continued on OpenCode)",
      why: whyOf("user"),
    };
    const initialDigest = (source: "auto" | "user" = "user") =>
      digestOf(
        [
          continuationPrompt(buildTranscript([]), whyOf(source), "Claude Code"),
          `zerosub transfer ${RESERVED.messageId}`,
        ].join("\n"),
      );
    /** OpenCode with an existing, settled fork record and its live target agent. */
    const setUpReuse = async (fork: Record<string, unknown> = {}, record: Omit<OpenCodeFork, "forkAgentId"> = {}) => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await setup.store.update((draft) => {
        draft.opencodeForks[AGENT] = { forkAgentId: RESERVED.targetId, ...record };
      });
      setup.byId.set(RESERVED.targetId, opencodeAgent(RESERVED.targetId, fork));
      return setup;
    };
    const seededPending = (pending: NonNullable<OpenCodeFork["pending"]>): OpenCodeFork => ({
      forkAgentId: RESERVED.targetId,
      pending,
    });
    const reservedCreation = (source: "auto" | "user" = "user", sentDigest = initialDigest(source)): OpenCodeFork =>
      seededPending({
        stage: "creating",
        targetId: RESERVED.targetId,
        messageId: RESERVED.messageId,
        seen: MARK,
        config: { ...CREATE_CONFIG, why: whyOf(source) },
        sentDigest,
      });

    it("sends new instructions to the existing fork exactly once, then nothing new on a third fork", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await setup.limitTurn();
      expect(setup.created).toHaveLength(1);
      const forkId = required(setup.created[0]).agentId;
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      await setup.limitTurn();
      expect(setup.created).toHaveLength(1);
      const updates = setup.sends.filter((send) => send.text.includes("Now also update the CHANGELOG"));
      expect(updates).toHaveLength(1);
      expect(required(updates[0]).agentId).toBe(forkId);
      expect(required(updates[0]).messageId).toMatch(/^zerosub-handoff-/);
      expect(required(updates[0]).text).toContain(`zerosub transfer ${required(updates[0]).messageId}`);
      expect(setup.notes.at(-1)).toMatchObject({ outcome: "continued", continuedIn: { agentId: forkId } });
      // Nothing new on the source: nothing is sent, and the row says so instead of claiming a handoff.
      await setup.limitTurn();
      expect(setup.sends).toHaveLength(2);
      expect(setup.notes.at(-1)).toMatchObject({
        outcome: "stayed",
        detail: "No update was sent: the OpenCode continuation already has everything from this agent.",
        continuedIn: { agentId: forkId },
      });
    });

    it("sends an agent's or a schedule's prompt after the fork as an instruction, not as progress", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await setup.limitTurn();
      expect(setup.created).toHaveLength(1);
      const toolPrompt = (callId: string, name: string, text: string, agentMessage?: object) =>
        ({
          type: "tool_call",
          callId,
          name,
          status: "completed",
          error: null,
          ...(agentMessage ? { agentMessage } : {}),
          detail: { type: "plain_text", text, icon: "bot" },
        }) as AgentTimelineItem;
      setup.addTurn(
        AGENT,
        toolPrompt("paseo-agent-message:m9", "agent_message", "STOP: do not push anything", {
          event: "message",
          sender: { id: "lead", title: "Lead" },
          text: "STOP: do not push anything",
        }),
      );
      setup.addTurn(AGENT, toolPrompt("paseo-system:nightly", "heartbeat", "Run the nightly regression check"));
      await setup.limitTurn();
      const update = required(setup.sends.at(-1)).text;
      const users = update.slice(update.indexOf("<user-updates>"), update.indexOf("</user-updates>"));
      const progress = update.slice(update.indexOf("<progress-updates>"), update.indexOf("</progress-updates>"));
      expect(users).toContain("STOP: do not push anything");
      expect(users).toContain("Run the nightly regression check");
      expect(progress).not.toContain("STOP: do not push anything");
      expect(progress).not.toContain("Run the nightly regression check");
    });

    /** A settled fork whose source gained only a plugin note, with `act` run once as its watermark is saved. */
    const duringWatermarkWrite = async (act: (setup: Awaited<ReturnType<typeof setUpFork>>) => void) => {
      const setup = await setUpReuse({}, { seen: MARK });
      setup.addTurn(AGENT, {
        type: "plugin",
        id: "external-note",
        pluginId: "synthetic",
        kind: "note",
        version: 1,
        data: {},
      });
      const inspected = required(setup.timelines.get(AGENT)?.at(-1)).seqEnd;
      const save = setup.store.update.bind(setup.store);
      let done = false;
      setup.store.update = async (change) => {
        const next = await save(change);
        if (!done && next.opencodeForks[AGENT]?.seen?.seq === inspected) {
          done = true;
          act(setup);
        }
        return next;
      };
      return { setup, inspected };
    };

    it("reports an instruction that arrives while an empty update's watermark is saved, then sends it once", async () => {
      const { setup, inspected } = await duringWatermarkWrite((setup) =>
        setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2"),
      );
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/newer message/);
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).seen).toEqual({
        epoch: "epoch-1",
        seq: inspected,
      });
      expect((await setup.service.forkAgent(setup.paseo, AGENT, "opencode")).delivery).toBe("sent");
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).text).toContain("Now also update the CHANGELOG");
      expect(setup.created).toHaveLength(0);
    });

    it("reports an instruction that lands between the history recheck and the final refresh", async () => {
      const { setup, inspected } = await duringWatermarkWrite((setup) => {
        // The history recheck has nothing new; the instruction lands just before the last source refresh.
        let reads = 0;
        setup.hooks.onRefetch = (id) => {
          if (id !== AGENT || ++reads !== 1) return;
          setup.hooks.onRefresh = (refreshed) => {
            if (refreshed !== AGENT) return;
            setup.hooks.onRefresh = undefined;
            setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
            required(setup.byId.get(AGENT)).lastUserMessageAt = "2026-09-23T07:30:00.000Z";
          };
        };
      });
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/newer message/);
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).seen?.seq).toBe(inspected);
      expect((await setup.service.forkAgent(setup.paseo, AGENT, "opencode")).delivery).toBe("sent");
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).text).toContain("Now also update the CHANGELOG");
    });

    it("refuses up-to-date when the source starts working while the watermark is saved", async () => {
      const { setup, inspected } = await duringWatermarkWrite((setup) => {
        required(setup.byId.get(AGENT)).status = "running";
      });
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(
        /working or waiting for permission/,
      );
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).seen?.seq).toBe(inspected);
    });

    it.each([
      ["a history gap", "gap", /couldn't read this agent's handoff history/],
      ["an epoch reset", "epoch", /couldn't tell what it has already received/],
    ])("calls %s while the watermark is saved an inspection, not up-to-date", async (_, kind, detail) => {
      const { setup, inspected } = await duringWatermarkWrite((setup) => {
        if (kind === "gap") setup.gap.source = true;
        else setup.setSourceEpoch("epoch-2");
      });
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("found");
      expect(setup.notes.at(-1)?.detail).toMatch(detail);
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).seen?.seq).toBe(inspected);
    });

    it("never sends to a recorded fork that names a different source", async () => {
      const setup = await setUpReuse(
        { labels: { "subscriptions.continued-from": "different-source" } },
        { seen: MARK },
      );
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/moved/);
      expect(setup.sends).toHaveLength(0);
    });

    it("advances past plugin-only notes without sending an empty update or feeding a repeat", async () => {
      const setup = await setUpReuse({}, { seen: MARK });
      setup.addTurn(AGENT, {
        type: "plugin",
        id: "external-note",
        pluginId: "synthetic",
        kind: "note",
        version: 1,
        data: {},
      });
      expect((await setup.service.forkAgent(setup.paseo, AGENT, "opencode")).delivery).toBe("up-to-date");
      expect((await setup.service.forkAgent(setup.paseo, AGENT, "opencode")).delivery).toBe("up-to-date");
      expect(setup.sends).toHaveLength(0);
      expect(setup.timelines.get(AGENT)).toHaveLength(3);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).seen).toEqual({
        epoch: "epoch-1",
        seq: required(setup.timelines.get(AGENT)?.at(-2)).seqEnd,
      });
      expect(setup.notes).toHaveLength(2);
      expect(setup.notes.every((note) => note.delivery === "up-to-date")).toBe(true);
    });

    it("returns an inspection result instead of replaying history after a source epoch reset", async () => {
      const setup = await setUpReuse({}, { seen: MARK });
      setup.addTurn(AGENT, { type: "user_message", text: "OLD already sent" });
      setup.setSourceEpoch("epoch-2");
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("found");
      expect(setup.sends).toHaveLength(0);
      expect(setup.notes.at(-1)).toMatchObject({ outcome: "stayed", delivery: "found" });
      expect(setup.notes.at(-1)?.detail).toMatch(/couldn't tell what it has already received/);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).seen).toEqual(MARK);
    });

    it("retries a lost create acknowledgement with the same target, idempotency key, and message ID", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await setup.store.update((draft) => {
        draft.opencodeForks[AGENT] = reservedCreation();
      });
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.agentId).toBe(RESERVED.targetId);
      expect(setup.created).toHaveLength(1);
      expect(setup.created[0]).toMatchObject({
        agentId: RESERVED.targetId,
        idempotencyKey: RESERVED.targetId,
        title: CREATE_CONFIG.title,
        config: {
          provider: CREATE_CONFIG.provider,
          modeId: CREATE_CONFIG.modeId,
          thinkingOptionId: CREATE_CONFIG.thinkingOptionId,
        },
        labels: { "subscriptions.continued-from": AGENT },
      });
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).messageId).toBe(RESERVED.messageId);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending).toBeUndefined();
    });

    const KIMI_CATALOG = [
      {
        id: "opencode/glm-5p3-flash",
        label: "GLM 5.3 Flash",
        isDefault: true,
        thinkingOptions: [{ id: "high", label: "High" }],
      },
      { id: "opencode/kimi-k3", label: "Kimi K3", thinkingOptions: [{ id: "high", label: "High" }] },
    ];

    it("starts a failed create again under new IDs once its model or title changed", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS, catalog: KIMI_CATALOG });
      setup.hooks.createError = "GLM is down";
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/GLM is down/);
      delete setup.hooks.createError;
      const reserved = required((await setup.store.read()).opencodeForks[AGENT]?.pending);
      expect(reserved.createFailed).toBe(true);
      setup.service.setPreferences(preferences.schema.parse({ ...PREFS, forkOpenCodeModel: "opencode/kimi-k3" }));
      required(setup.byId.get(AGENT)).title = "Fix the build and the tests";
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("sent");
      // Paseo keeps the failed request under its key, so a changed request needs a key of its own.
      expect(setup.created).toHaveLength(1);
      expect(setup.created[0]).toMatchObject({
        title: "Fix the build and the tests (continued on OpenCode)",
        config: { provider: "opencode/opencode/kimi-k3" },
      });
      expect(required(setup.created[0]).agentId).not.toBe(reserved.targetId);
      expect(required(setup.created[0]).idempotencyKey).toBe(required(setup.created[0]).agentId);
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).messageId).not.toBe(reserved.messageId);
      const record = required((await setup.store.read()).opencodeForks[AGENT]);
      expect(record.forkAgentId).toBe(required(setup.created[0]).agentId);
      expect(record.pending).toBeUndefined();
    });

    it("retries a failed create unchanged under the same target and message IDs", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      setup.hooks.createError = "GLM is down";
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/GLM is down/);
      delete setup.hooks.createError;
      const reserved = required((await setup.store.read()).opencodeForks[AGENT]?.pending);
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.agentId).toBe(reserved.targetId);
      expect(setup.created).toHaveLength(1);
      expect(setup.created[0]).toMatchObject({ agentId: reserved.targetId, idempotencyKey: reserved.targetId });
      expect(setup.sends.map((send) => send.messageId)).toEqual([reserved.messageId]);
    });

    it("keeps a create's outcome unknown when the client fails before Paseo answers", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS, catalog: KIMI_CATALOG });
      setup.hooks.clientError = "Daemon client closed";
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/Daemon client closed/);
      delete setup.hooks.clientError;
      const reserved = required((await setup.store.read()).opencodeForks[AGENT]?.pending);
      expect(reserved.createFailed).toBeUndefined();
      // The daemon may still finish that create, so a changed pick must not mint new IDs.
      setup.service.setPreferences(preferences.schema.parse({ ...PREFS, forkOpenCodeModel: "opencode/kimi-k3" }));
      await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(setup.created).toHaveLength(1);
      expect(setup.created[0]).toMatchObject({
        agentId: reserved.targetId,
        config: { provider: "opencode/opencode/glm-5p3-flash" },
      });
    });

    it("starts again under new IDs once Paseo answers a lost create's key with outcome unknown", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      setup.hooks.lostCreate = true;
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/Daemon client closed/);
      delete setup.hooks.lostCreate;
      const reserved = required((await setup.store.read()).opencodeForks[AGENT]?.pending);
      // The reserved request goes again; Paseo keeps that key failed for good, so it can never land.
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(
        /agent_request_outcome_unknown/,
      );
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending).toMatchObject({
        targetId: reserved.targetId,
        createFailed: true,
      });
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("sent");
      expect(setup.created).toHaveLength(1);
      expect(required(setup.created[0]).agentId).not.toBe(reserved.targetId);
      expect(required(setup.created[0]).idempotencyKey).toBe(required(setup.created[0]).agentId);
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).messageId).not.toBe(reserved.messageId);
    });

    it("marks a create failed when Paseo refuses its key for another request", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      setup.hooks.createError = "GLM is down";
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/GLM is down/);
      delete setup.hooks.createError;
      // An outcome-unknown reservation whose frozen request no longer matches Paseo's record of the key.
      await setup.store.update((draft) => {
        const pending = required(draft.opencodeForks[AGENT]?.pending);
        delete pending.createFailed;
        required(pending.config).title = "Another title";
      });
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(
        /agent_request_key_conflict/,
      );
      expect(required((await setup.store.read()).opencodeForks[AGENT]?.pending).createFailed).toBe(true);
    });

    it("retries a create interrupted before its outcome was seen with the reserved request, not the new model pick", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS, catalog: KIMI_CATALOG });
      setup.hooks.createError = "GLM is down";
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/GLM is down/);
      delete setup.hooks.createError;
      // The service stopped before it saw the rejection: Paseo has the request, the record doesn't know how it ended.
      await setup.store.update((draft) => {
        delete required(draft.opencodeForks[AGENT]?.pending).createFailed;
      });
      const reserved = required((await setup.store.read()).opencodeForks[AGENT]?.pending);
      setup.service.setPreferences(preferences.schema.parse({ ...PREFS, forkOpenCodeModel: "opencode/kimi-k3" }));
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("sent");
      expect(setup.created).toHaveLength(1);
      expect(setup.created[0]).toMatchObject({
        agentId: reserved.targetId,
        idempotencyKey: reserved.targetId,
        title: "Fix the build (continued on OpenCode)",
        config: { provider: "opencode/opencode/glm-5p3-flash", modeId: "build", thinkingOptionId: "high" },
      });
      expect(setup.sends.map((send) => send.messageId)).toEqual([reserved.messageId]);
    });

    const damage = {
      "the registry is not JSON": "{ not json",
      "the source's record doesn't validate": JSON.stringify({
        accounts: [],
        opencodeForks: { [AGENT]: { forkAgentId: 7 } },
      }),
    };
    const targets = {
      absent: [] as Array<Record<string, unknown>>,
      archived: [opencodeAgent(RESERVED.targetId, { archivedAt: "2026-09-23T08:00:00.000Z" })],
    };
    describe.each(Object.entries(damage))("after a restart where %s", (name, broken) => {
      // An unreadable registry holds only the sources Paseo still lists an OpenCode continuation for.
      const held = name === "the registry is not JSON" ? { archived: targets.archived } : targets;
      /** A reservation is unconfirmed when the registry breaks; the restarted service can't see it. */
      const restart = async (target: Array<Record<string, unknown>>) => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        await setUpReuse(
          {},
          seededPending({
            stage: "sending",
            targetId: RESERVED.targetId,
            messageId: "zerosub-handoff-m1",
            seen: MARK,
            sentDigest: digestOf("unconfirmed"),
          }),
        );
        await writeFile(join(root, "state.json"), broken);
        return setUpFork("bypassPermissions", [], {}, target, { prefs: PREFS });
      };

      it.each(Object.entries(held))(
        "requires a manual confirmation after finding the reserved target is %s",
        async (_, target) => {
          const second = await restart(target);
          await second.limitTurn();
          expect(second.created).toHaveLength(0);
          expect(second.sends).toHaveLength(0);
          expect(second.notes.at(-1)).toMatchObject({ outcome: "stayed" });
          expect(second.notes.at(-1)?.detail).toMatch(/record of what it sent to OpenCode/);

          await expect(second.service.forkAgent(second.paseo, AGENT, "opencode")).rejects.toThrow(
            /choose Continue on OpenCode again/,
          );
          expect(second.created).toHaveLength(0);
          expect(second.sends).toHaveLength(0);
          await second.service.forkAgent(second.paseo, AGENT, "opencode");
          expect(second.created).toHaveLength(1);
          expect(second.sends).toHaveLength(1);
        },
      );
    });

    it("settles a recovered registry's global hold, so an agent with no OpenCode continuation forks automatically", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await writeFile(join(root, "state.json"), "{ not json");
      // Another agent's OpenCode continuation, whose record went with the damaged registry.
      const older = opencodeAgent("oc-older", { labels: { "subscriptions.continued-from": "agent-older" } });
      const second = await setUpFork("bypassPermissions", [], {}, [older], { prefs: PREFS });
      expect(Object.keys((await second.store.read()).opencodeHolds)).toEqual(["*"]);
      await second.limitTurn();
      expect(second.created).toHaveLength(1);
      expect(second.sends).toHaveLength(1);
      // Only the agent whose continuation is listed keeps a hold; the global one is gone.
      expect(Object.keys((await second.store.read()).opencodeHolds)).toEqual(["agent-older"]);
    });

    describe("a global hold that can't be settled", () => {
      const holdAndFork = async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
        await writeFile(join(root, "state.json"), "{ not json");
        return setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      };

      it("keeps the hold when the agent list can't be read", async () => {
        const second = await holdAndFork();
        (second.paseo as { agents: { list: unknown } }).agents.list = async () => {
          throw new Error("Not connected");
        };
        await expect(second.service.forkAgent(second.paseo, AGENT, "opencode")).rejects.toThrow("Not connected");
        expect(second.created).toHaveLength(0);
        expect(Object.keys((await second.store.read()).opencodeHolds)).toEqual(["*"]);
      });

      it("keeps the hold when the agent list is incomplete", async () => {
        const second = await holdAndFork();
        (second.paseo as { agents: { list: unknown } }).agents.list = async () => ({
          entries: [],
          pageInfo: { hasMore: true, nextCursor: "more" },
        });
        await second.service.forkAgent(second.paseo, AGENT, "opencode").catch(() => undefined);
        expect(Object.keys((await second.store.read()).opencodeHolds)).toContain("*");
        expect(second.created).toHaveLength(0);
      });
    });

    /** Runs `change` when `continueInNewAgent` itself refreshes the source, after every earlier check. */
    const atHelperRefresh = (
      setup: Awaited<ReturnType<typeof setUpFork>>,
      change: (source: Record<string, unknown>) => void,
    ) => {
      setup.hooks.onRefresh = (id) => {
        if (id === AGENT && new Error().stack?.includes("continueInNewAgent")) change(required(setup.byId.get(AGENT)));
      };
    };

    it("repeats a reserved create with its frozen title even when the source is renamed at the create", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await setup.store.update((draft) => {
        draft.opencodeForks[AGENT] = reservedCreation();
      });
      atHelperRefresh(setup, (source) => {
        source.title = "Other task";
      });
      await setup.service.forkAgent(setup.paseo, AGENT, "opencode").catch(() => undefined);
      expect(setup.created).toHaveLength(1);
      expect(setup.created[0]).toMatchObject({
        agentId: RESERVED.targetId,
        idempotencyKey: RESERVED.targetId,
        workspaceId: CREATE_CONFIG.workspaceId,
        title: CREATE_CONFIG.title,
        config: {
          provider: CREATE_CONFIG.provider,
          modeId: CREATE_CONFIG.modeId,
          thinkingOptionId: CREATE_CONFIG.thinkingOptionId,
        },
      });
    });

    it("refuses a reserved create when the source moves workspace at the create, instead of changing it", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await setup.store.update((draft) => {
        draft.opencodeForks[AGENT] = reservedCreation();
      });
      atHelperRefresh(setup, (source) => {
        source.workspaceId = "ws-2";
      });
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/moved/);
      expect(setup.created).toHaveLength(0);
      const pending = required((await setup.store.read()).opencodeForks[AGENT]).pending;
      expect(pending?.stage).toBe("creating");
      // Its outcome is still unknown: only the frozen request may go out under its key.
      expect(pending?.createFailed).toBeUndefined();
    });

    it("starts a fresh create again when the source moved before the create was sent", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      atHelperRefresh(setup, (source) => {
        source.workspaceId = "ws-2";
      });
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/moved/);
      expect(setup.created).toHaveLength(0);
      const first = required((await setup.store.read()).opencodeForks[AGENT]?.pending);
      expect(first.createFailed).toBe(true);
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("sent");
      expect(setup.created).toHaveLength(1);
      expect(setup.created[0]).toMatchObject({ workspaceId: "ws-2" });
      expect(required(setup.created[0]).agentId).not.toBe(first.targetId);
    });

    it("keeps a failed create's reservation retryable when the source moves before it is sent again", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await setup.store.update((draft) => {
        draft.opencodeForks[AGENT] = reservedCreation();
        required(draft.opencodeForks[AGENT].pending).createFailed = true;
      });
      atHelperRefresh(setup, (source) => {
        source.workspaceId = "ws-2";
      });
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/moved/);
      expect(setup.created).toHaveLength(0);
      const pending = required((await setup.store.read()).opencodeForks[AGENT]?.pending);
      expect(pending.targetId).toBe(RESERVED.targetId);
      expect(pending.createFailed).toBe(true);
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("sent");
      expect(setup.created).toHaveLength(1);
      expect(required(setup.created[0]).agentId).not.toBe(RESERVED.targetId);
    });

    it.each([
      ["a history gap before the write", 2, "gap"],
      ["a history gap after the write", 3, "gap"],
      ["an epoch reset before the write", 2, "epoch"],
      ["an epoch reset after the write", 3, "epoch"],
    ])("calls %s on an update an inspection, not a newer message", async (_, read, kind) => {
      const setup = await setUpReuse({}, { seen: MARK });
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      let reads = 0;
      setup.hooks.onRefetch = (id) => {
        if (id !== AGENT || ++reads !== read) return;
        if (kind === "gap") setup.gap.source = true;
        else setup.setSourceEpoch("epoch-2");
      };
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("found");
      expect(setup.sends).toHaveLength(0);
      expect(setup.notes.at(-1)?.detail).not.toMatch(/newer message/);
      expect(setup.notes.at(-1)?.detail).toMatch(
        kind === "gap" ? /couldn't read this agent's handoff history/ : /couldn't tell what it has already received/,
      );
      const record = required((await setup.store.read()).opencodeForks[AGENT]);
      expect(record.seen).toEqual(MARK);
      expect(record.pending).toBeUndefined();
    });

    it.each([
      ["before the write", 3],
      ["after the write", 4],
    ])("keeps a creation reserved and uncertain on a history gap %s", async (_, read) => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      let reads = 0;
      setup.hooks.onRefetch = (id) => {
        if (id === AGENT && ++reads === read) setup.gap.source = true;
      };
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("uncertain");
      expect(setup.sends).toHaveLength(0);
      expect(setup.notes.at(-1)).toMatchObject({ outcome: "stayed" });
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending?.stage).toBe("creating");
    });

    /** Rewrites the registry file as a restart would find it. */
    const editRegistry = async (edit: (raw: Record<string, Record<string, unknown>>) => void) => {
      const raw = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
      edit(raw);
      await writeFile(join(root, "state.json"), JSON.stringify(raw));
    };

    it("keeps holding a source when its hold is corrupted before a second restart", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      await setUpReuse(
        {},
        seededPending({
          stage: "sending",
          targetId: RESERVED.targetId,
          messageId: "zerosub-handoff-m1",
          seen: MARK,
          sentDigest: "d",
        }),
      );
      await writeFile(join(root, "state.json"), "{ not json");
      await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS }); // the first restart records the hold
      await editRegistry((raw) => {
        raw.opencodeHolds = { [AGENT]: { at: 7 } };
      });
      const third = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await third.limitTurn();
      expect(third.created).toHaveLength(0);
      expect(third.sends).toHaveLength(0);
      expect(third.notes.at(-1)?.detail).toMatch(/record of what it sent to OpenCode/);
    });

    it("asks again after a second loss, even though the first one was acknowledged", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      await setUpReuse(
        {},
        seededPending({
          stage: "sending",
          targetId: RESERVED.targetId,
          messageId: "zerosub-handoff-m1",
          seen: MARK,
          sentDigest: "d",
        }),
      );
      await editRegistry((raw) => {
        raw.opencodeForks = { [AGENT]: { forkAgentId: 7 } };
      });
      const first = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await expect(first.service.forkAgent(first.paseo, AGENT, "opencode")).rejects.toThrow(
        /choose Continue on OpenCode again/,
      );
      await first.service.forkAgent(first.paseo, AGENT, "opencode");
      expect(first.created).toHaveLength(1);
      // The new record is lost too: a new event the first acknowledgement doesn't cover.
      await editRegistry((raw) => {
        raw.opencodeForks = { [AGENT]: { forkAgentId: 7 } };
      });
      const second = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await expect(second.service.forkAgent(second.paseo, AGENT, "opencode")).rejects.toThrow(
        /choose Continue on OpenCode again/,
      );
      expect(second.created).toHaveLength(0);
      expect(second.sends).toHaveLength(0);
    });

    it.each(Object.entries(targets))(
      "never replaces a fork whose record has no checkpoint when the target is %s",
      async (_, target) => {
        const setup = await setUpFork("bypassPermissions", [], {}, target, { prefs: PREFS });
        await setup.store.update((draft) => {
          draft.opencodeForks[AGENT] = { forkAgentId: RESERVED.targetId };
        });
        await setup.limitTurn();
        expect(setup.created).toHaveLength(0);
        expect(setup.sends).toHaveLength(0);
        await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(
          /choose Continue on OpenCode again/,
        );
        expect(setup.created).toHaveLength(0);
        await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
        expect(setup.created).toHaveLength(1);
      },
    );

    it("refuses an update when the source's parent changes while the mode catalog is read", async () => {
      const parents = ["parent-a", "parent-b"].map((id) => ({
        id,
        provider: "claude",
        status: "idle",
        workspaceId: "ws-1",
        archivedAt: null,
        labels: {},
      }));
      const setup = await setUpFork("bypassPermissions", [], { "paseo.parent-agent-id": "parent-a" }, parents, {
        prefs: PREFS,
      });
      await setup.store.update((draft) => {
        draft.opencodeForks[AGENT] = { forkAgentId: RESERVED.targetId, seen: MARK };
      });
      setup.byId.set(
        RESERVED.targetId,
        opencodeAgent(RESERVED.targetId, {
          labels: { "subscriptions.continued-from": AGENT, "paseo.parent-agent-id": "parent-a" },
        }),
      );
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      // Calls 1-4 are the earlier checks; call 5 is the catalog read inside the check right before the send.
      let reads = 0;
      setup.hooks.onModes = () => {
        if (++reads === 5)
          (required(setup.byId.get(AGENT)).labels as Record<string, string>)["paseo.parent-agent-id"] = "parent-b";
      };
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/moved/);
      expect(setup.sends).toHaveLength(0);
    });

    it("refuses a reserved creation when the source and fork move together while modes are read", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      // Calls 1-4 are the create's own and the check before the write; call 5 is inside the check
      // right before the send, after that check has already compared the source with its record.
      let reads = 0;
      setup.hooks.onModes = () => {
        if (++reads === 5) for (const agent of setup.byId.values()) agent.workspaceId = "ws-2";
      };
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/moved/);
      expect(setup.created).toHaveLength(1);
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending?.stage).toBe("creating");
    });

    it("re-reads the persisted reservation after a restart-shaped rebuild of the service", async () => {
      const first = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await first.store.update((draft) => {
        draft.opencodeForks[AGENT] = reservedCreation();
      });
      // A second service over the same state file: what a worker restart re-reads.
      const second = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      const done = await second.service.forkAgent(second.paseo, AGENT, "opencode");
      expect(done.agentId).toBe(RESERVED.targetId);
      expect(first.created).toHaveLength(0);
      expect(second.created).toHaveLength(1);
      expect(required(second.created[0]).agentId).toBe(RESERVED.targetId);
    });

    it.each([
      ["moved workspace", { workspaceId: "ws-2" }],
      ["busy target", { status: "running" }],
      ["pending permission", { pendingPermissions: [{ id: "p1" }] }],
      ["changed parent", { labels: { "subscriptions.continued-from": AGENT, "paseo.parent-agent-id": "elsewhere" } }],
      ["changed provider", { provider: "claude" }],
    ])("keeps a resumed creation reserved when its target has a %s", async (_, overrides) => {
      const setup = await setUpReuse(overrides, reservedCreation());
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("uncertain");
      expect(setup.sends).toHaveLength(0);
      expect(setup.created).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending?.stage).toBe("creating");
      expect(setup.notes.at(-1)).toMatchObject({ outcome: "stayed", delivery: "uncertain" });
    });

    it("resumes a promptless creation with the exact legacy digest of an oversized transcript", async () => {
      const todo = "Task list at the time it stopped:\n- [ ] Finish";
      const text = `${"x".repeat(40_000 - "User:  STOP".length - todo.length)} STOP`;
      const legacy = continuationPrompt(`User: ${text}\n\n${todo}`, whyOf("user"), "Claude Code");
      const digest = digestOf(`${legacy}\nzerosub transfer ${RESERVED.messageId}`);
      const setup = await setUpFork(
        "bypassPermissions",
        [
          { item: { type: "user_message", text } },
          { item: { type: "todo", items: [{ text: "Finish", completed: false }] } },
        ],
        {},
        [],
        { prefs: PREFS },
      );
      const record = reservedCreation("user", digest);
      required(record.pending).seen = { epoch: MARK.epoch, seq: 2 };
      await setup.store.update((draft) => {
        draft.opencodeForks[AGENT] = record;
      });
      setup.byId.set(RESERVED.targetId, opencodeAgent(RESERVED.targetId));
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.agentId).toBe(RESERVED.targetId);
      expect(setup.created).toHaveLength(0);
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).messageId).toBe(RESERVED.messageId);
      const transcript = required(setup.sends[0]).text.match(
        /<previous-session>\n([\s\S]*?)\n<\/previous-session>/,
      )?.[1];
      expect(transcript?.length).toBeLessThanOrEqual(40_000);
      expect(transcript).toMatch(/STOP$/);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending).toBeUndefined();
    });

    it("rebuilds an automatic fork with its reserved reason when a manual retry delivers it", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await setup.store.update((draft) => {
        draft.opencodeForks[AGENT] = reservedCreation("auto");
      });
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.agentId).toBe(RESERVED.targetId);
      expect(setup.created).toHaveLength(1);
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).messageId).toBe(RESERVED.messageId);
      expect(required(setup.sends[0]).text).toContain("every Claude account reached its usage limit");
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending).toBeUndefined();
    });

    it("keeps a manually reserved reason when the retry is automatic", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await setup.store.update((draft) => {
        draft.opencodeForks[AGENT] = reservedCreation("user");
      });
      await setup.limitTurn();
      expect(setup.created).toHaveLength(1);
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).text).toContain("the work was moved to OpenCode");
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending).toBeUndefined();
    });

    it("keeps a legacy reservation without a saved reason uncertain instead of guessing the trigger", async () => {
      const setup = await setUpReuse({}, reservedCreation("auto"));
      await setup.store.update((draft) => {
        const config = required(draft.opencodeForks[AGENT]?.pending?.config);
        delete config.why;
      });
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("uncertain");
      expect(setup.created).toHaveLength(0);
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending?.stage).toBe("creating");
    });

    it("names the reserved fork by its known ID when it has no title to show", async () => {
      const setup = await setUpReuse(
        { title: null },
        reservedCreation("user", digestOf("a different reserved prompt")),
      );
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("uncertain");
      expect(done.title).toBe(`OpenCode agent ${RESERVED.targetId}`);
      expect(setup.notes.at(-1)?.continuedIn).toEqual({
        agentId: RESERVED.targetId,
        title: `OpenCode agent ${RESERVED.targetId}`,
      });
    });

    it("finds a receipt older than the last 500 rows without sending again", async () => {
      const sent = "The reserved initial handoff.\nzerosub transfer zerosub-handoff-m1";
      const setup = await setUpReuse(
        {},
        seededPending({
          stage: "sending",
          targetId: RESERVED.targetId,
          messageId: "zerosub-handoff-m1",
          seen: MARK,
          sentDigest: digestOf(sent),
        }),
      );
      // The receipt sits at row 1, behind 500 newer rows: one tail page misses it.
      const rows = [
        { item: { type: "user_message", text: sent } as AgentTimelineItem, seqStart: 1, seqEnd: 1 },
        ...Array.from({ length: 500 }, (_, row) => ({
          item: { type: "assistant_message", text: `Row ${row}` } as AgentTimelineItem,
          seqStart: row + 2,
          seqEnd: row + 2,
        })),
      ];
      setup.timelines.set(RESERVED.targetId, rows);
      await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      const record = required((await setup.store.read()).opencodeForks[AGENT]);
      expect(record.pending).toBeUndefined();
      expect(setup.sends.filter((send) => send.agentId === RESERVED.targetId)).toHaveLength(0);
      expect(setup.timelineReads.filter((read) => read.id === RESERVED.targetId)).toHaveLength(2);
    });

    it("stops a receipt scan at its page budget and stays uncertain", async () => {
      const sent = "The reserved initial handoff.\nzerosub transfer zerosub-handoff-m1";
      const setup = await setUpReuse(
        {},
        seededPending({
          stage: "sending",
          targetId: RESERVED.targetId,
          messageId: "zerosub-handoff-m1",
          seen: MARK,
          sentDigest: digestOf(sent),
        }),
      );
      // More non-matching rows than any budget: the scan can't finish, so nothing is claimed.
      setup.timelines.set(
        RESERVED.targetId,
        Array.from({ length: 5_500 }, (_, row) => ({
          item: { type: "assistant_message", text: `Row ${row}` } as AgentTimelineItem,
          seqStart: row + 1,
          seqEnd: row + 1,
        })),
      );
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("uncertain");
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending?.messageId).toBe("zerosub-handoff-m1");
      expect(setup.timelineReads.filter((read) => read.id === RESERVED.targetId).length).toBeLessThanOrEqual(10);
    });

    it("stays uncertain when the fork's history has a gap instead of calling it undelivered", async () => {
      const sent = "The reserved initial handoff.\nzerosub transfer zerosub-handoff-m1";
      const setup = await setUpReuse(
        {},
        seededPending({
          stage: "sending",
          targetId: RESERVED.targetId,
          messageId: "zerosub-handoff-m1",
          seen: MARK,
          sentDigest: digestOf(sent),
        }),
      );
      setup.gap.fork = true;
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("uncertain");
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending?.messageId).toBe("zerosub-handoff-m1");
    });

    it("settles a pending send by marker and digest when a reload dropped the message ID", async () => {
      const sent = "The reserved initial handoff.\nzerosub transfer zerosub-handoff-m1";
      const setup = await setUpReuse(
        {},
        seededPending({
          stage: "sending",
          targetId: RESERVED.targetId,
          messageId: "zerosub-handoff-m1",
          seen: MARK,
          sentDigest: digestOf(sent),
        }),
      );
      // A provider reload changed the epoch and dropped clientMessageId and turnId from the row.
      setup.timelines.set(RESERVED.targetId, [{ item: { type: "user_message", text: sent }, seqStart: 1, seqEnd: 1 }]);
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      const record = required((await setup.store.read()).opencodeForks[AGENT]);
      expect(record.pending).toBeUndefined();
      // The settled reservation's mark, then the update's mark on top of it.
      expect(record.seen).toEqual({ epoch: "epoch-1", seq: 2 });
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).text).toContain("Now also update the CHANGELOG");
    });

    it("reconciles a first-page receipt with a single read of the fork's timeline", async () => {
      const sent = "The reserved initial handoff.\nzerosub transfer zerosub-handoff-m1";
      const setup = await setUpReuse(
        {},
        seededPending({
          stage: "sending",
          targetId: RESERVED.targetId,
          messageId: "zerosub-handoff-m1",
          seen: MARK,
          sentDigest: digestOf(sent),
        }),
      );
      setup.timelines.set(RESERVED.targetId, [{ item: { type: "user_message", text: sent }, seqStart: 1, seqEnd: 1 }]);
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("up-to-date");
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending).toBeUndefined();
      expect(setup.timelineReads.filter((read) => read.id === RESERVED.targetId)).toHaveLength(1);
    });

    it("keeps an unconfirmed send reserved and reports uncertainty instead of resending", async () => {
      const sent = "The reserved initial handoff.\nzerosub transfer zerosub-handoff-m1";
      const setup = await setUpReuse(
        {},
        seededPending({
          stage: "sending",
          targetId: RESERVED.targetId,
          messageId: "zerosub-handoff-m1",
          seen: MARK,
          sentDigest: digestOf(sent),
        }),
      );
      // The fork's timeline holds no marker: no trustworthy receipt either way.
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("uncertain");
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending?.messageId).toBe("zerosub-handoff-m1");
      expect(setup.sends).toHaveLength(0);
      expect(setup.notes.at(-1)).toMatchObject({ outcome: "stayed", continuedIn: { agentId: RESERVED.targetId } });
      expect(setup.notes.at(-1)?.detail).toMatch(/couldn't be confirmed \(transfer zerosub-handoff-m1\)/);
    });

    it.each([
      ["archived", true],
      ["gone", false],
    ])("continues on OpenCode again once the fork of an unconfirmed send is %s", async (_, archived) => {
      const sent = "The reserved initial handoff.\nzerosub transfer zerosub-handoff-m1";
      const setup = await setUpReuse(
        {},
        seededPending({
          stage: "sending",
          targetId: RESERVED.targetId,
          messageId: "zerosub-handoff-m1",
          seen: MARK,
          sentDigest: digestOf(sent),
        }),
      );
      expect((await setup.service.forkAgent(setup.paseo, AGENT, "opencode")).delivery).toBe("uncertain");
      if (archived) required(setup.byId.get(RESERVED.targetId)).archivedAt = "2026-09-23T08:00:00.000Z";
      else setup.byId.delete(RESERVED.targetId);
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("sent");
      expect(done.agentId).not.toBe(RESERVED.targetId);
      expect(setup.created).toHaveLength(1);
      expect(setup.sends).toHaveLength(1);
      const record = required((await setup.store.read()).opencodeForks[AGENT]);
      expect(record.forkAgentId).toBe(done.agentId);
      expect(record.pending).toBeUndefined();
    });

    it("reuses the same message ID when an update's acknowledgement was lost", async () => {
      const sent = "The update text.\nzerosub transfer zerosub-handoff-u1";
      const setup = await setUpReuse(
        {},
        seededPending({
          stage: "sending",
          targetId: RESERVED.targetId,
          messageId: "zerosub-handoff-u1",
          seen: MARK,
          sentDigest: digestOf(sent),
        }),
      );
      // The send arrived; the service stopped before it could record the receipt.
      setup.timelines.set(RESERVED.targetId, [
        {
          item: { type: "user_message", text: sent, clientMessageId: "zerosub-handoff-u1" },
          turnId: "turn-x",
          seqStart: 1,
          seqEnd: 1,
        },
      ]);
      await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(setup.sends).toHaveLength(0); // reconciled, not resent
      const rows = required(setup.timelines.get(RESERVED.targetId));
      expect(
        rows.filter((row) => row.item.type === "user_message" && row.item.clientMessageId === "zerosub-handoff-u1"),
      ).toHaveLength(1);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending).toBeUndefined();
    });

    it("replaces a settled fork that was archived later", async () => {
      const setup = await setUpReuse({ archivedAt: "2026-09-23T08:00:00.000Z" }, { seen: MARK });
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.agentId).not.toBe(RESERVED.targetId);
      expect(setup.created).toHaveLength(1);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).forkAgentId).toBe(done.agentId);
    });

    it("transfers an imported handoff as instructions, filtering only its own message IDs", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      await setup.limitTurn();
      setup.addTurn(
        AGENT,
        {
          type: "user_message",
          text: "This task is continuing from an earlier session that stopped because it hit its limit.",
        },
        "user-2",
      );
      setup.addTurn(AGENT, { type: "user_message", text: "Old reserved copy" }, "zerosub-handoff-old");
      await setup.limitTurn();
      const update = required(setup.sends.at(-1));
      expect(update.text).toContain("This task is continuing from an earlier session");
      expect(update.text).not.toContain("Old reserved copy");
    });

    it("reports found for an earlier fork without a state record and sends nothing", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [opencodeAgent("fork-old")], { prefs: PREFS });
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done).toMatchObject({ agentId: "fork-old", delivery: "found" });
      expect(setup.sends).toHaveLength(0);
      expect(setup.notes.at(-1)).toMatchObject({ outcome: "stayed", continuedIn: { agentId: "fork-old" } });
      expect(setup.notes.at(-1)?.detail).toMatch(/couldn't tell what it has already received/);
    });

    it("refuses to send into a fork that moved, is working, changed parent, or waits for permission", async () => {
      const refused = async (overrides: Record<string, unknown>) => {
        const setup = await setUpReuse(overrides, { seen: MARK });
        await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(
          /moved, is working or is waiting for permission/,
        );
        expect(setup.sends).toHaveLength(0);
      };
      await refused({ workspaceId: "ws-2" });
      await refused({ status: "running" });
      await refused({ labels: { "subscriptions.continued-from": AGENT, "paseo.parent-agent-id": "elsewhere" } });
      await refused({ pendingPermissions: [{ id: "p1" }] });
    });

    it("refuses, with the reason, when the source's handoff history has a gap", async () => {
      const setup = await setUpReuse({}, { seen: MARK });
      setup.gap.source = true;
      await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(setup.sends).toHaveLength(0);
      expect(setup.notes.at(-1)).toMatchObject({ outcome: "stayed", continuedIn: { agentId: RESERVED.targetId } });
      expect(setup.notes.at(-1)?.detail).toMatch(/couldn't read this agent's handoff history/);
    });

    it("refuses to keep sending to an older fork once the source moved to a more careful mode", async () => {
      const setup = await setUpReuse({}, { seen: MARK });
      required(setup.byId.get(AGENT)).currentModeId = "plan";
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/mode changed/);
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).seen).toEqual(MARK);
    });

    it.each([
      ["a broader mode than the source's", "build", "plan"],
      ["a mode the catalog doesn't list", "mystery", "bypassPermissions"],
    ])("refuses a fork now in %s", async (_, forkMode, sourceMode) => {
      const setup = await setUpReuse({ currentModeId: forkMode }, { seen: MARK });
      required(setup.byId.get(AGENT)).currentModeId = sourceMode;
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/mode changed/);
      expect(setup.sends).toHaveLength(0);
    });

    it("still sends to a fork in a more careful mode than the source's", async () => {
      const setup = await setUpReuse({ currentModeId: "build" }, { seen: MARK });
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      expect((await setup.service.forkAgent(setup.paseo, AGENT, "opencode")).delivery).toBe("sent");
      expect(setup.sends).toHaveLength(1);
    });

    it("refuses an update when the source gained a newer instruction after it was read", async () => {
      const setup = await setUpReuse({}, { seen: MARK });
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      let sourceReads = 0;
      setup.hooks.onRefetch = (id) => {
        if (id === AGENT && ++sourceReads === 2) setup.addTurn(AGENT, { type: "user_message", text: "STOP" }, "user-3");
      };
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/newer message/);
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending).toBeUndefined();
      expect(required((await setup.store.read()).opencodeForks[AGENT]).seen).toEqual(MARK);
    });

    it("rebuilds an undelivered reserved creation with the source's newer instruction", async () => {
      const setup = await setUpReuse({}, reservedCreation());
      setup.addTurn(AGENT, { type: "user_message", text: "STOP, DO NOT MODIFY ANYTHING" }, "user-2");
      const stopSeq = required(setup.timelines.get(AGENT)?.at(-1)).seqEnd;
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("sent");
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).messageId).toBe(RESERVED.messageId);
      expect(required(setup.sends[0]).text).toContain("STOP, DO NOT MODIFY ANYTHING");
      // The rebuilt reservation's mark covers the STOP, not the row Paseo Subscriptions appended afterward.
      expect(required((await setup.store.read()).opencodeForks[AGENT]).seen?.seq).toBe(stopSeq);
    });

    /** Runs `act` once, right after the store commits a sending reservation. */
    const duringSendingWrite = (setup: Awaited<ReturnType<typeof setUpFork>>, act: () => void) => {
      const save = setup.store.update.bind(setup.store);
      let done = false;
      setup.store.update = async (change) => {
        const next = await save(change);
        if (!done && next.opencodeForks[AGENT]?.pending?.stage === "sending") {
          done = true;
          act();
        }
        return next;
      };
    };

    it("releases an update reservation when a STOP lands while it is being written", async () => {
      const setup = await setUpReuse({}, { seen: MARK });
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      duringSendingWrite(setup, () =>
        setup.addTurn(AGENT, { type: "user_message", text: "STOP, DO NOT MODIFY ANYTHING" }, "user-3"),
      );
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/newer message/);
      expect(setup.sends).toHaveLength(0);
      const record = required((await setup.store.read()).opencodeForks[AGENT]);
      expect(record.pending).toBeUndefined();
      expect(record.seen).toEqual(MARK);
      // Nothing was dispatched, so the next call carries both instructions in one send.
      await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).text).toContain("STOP, DO NOT MODIFY ANYTHING");
    });

    it("returns a creation to its reserved state when a STOP lands while it is being written", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      duringSendingWrite(setup, () =>
        setup.addTurn(AGENT, { type: "user_message", text: "STOP, DO NOT MODIFY ANYTHING" }, "user-2"),
      );
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/newer message/);
      expect(setup.sends).toHaveLength(0);
      const pending = required((await setup.store.read()).opencodeForks[AGENT]?.pending);
      expect(pending.stage).toBe("creating");
      await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(setup.created).toHaveLength(1);
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).messageId).toBe(pending.messageId);
      expect(required(setup.sends[0]).text).toContain("STOP, DO NOT MODIFY ANYTHING");
    });

    it.each([
      ["the freshness read", 2],
      ["the read after the reservation is written", 3],
    ])("refuses when the source moves to Plan during %s", async (_, read) => {
      const setup = await setUpReuse({ currentModeId: "build" }, { seen: MARK });
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      let reads = 0;
      setup.hooks.onRefetch = (id) => {
        if (id === AGENT && ++reads === read) required(setup.byId.get(AGENT)).currentModeId = "plan";
      };
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/mode changed/);
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending).toBeUndefined();
    });

    it("never sends a reservation whose original prompt doesn't match its digest, even with newer input", async () => {
      const setup = await setUpReuse({}, reservedCreation("user", digestOf("a different reserved prompt")));
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("uncertain");
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending?.sentDigest).toBe(
        digestOf("a different reserved prompt"),
      );
      expect(setup.notes.at(-1)).toMatchObject({ outcome: "stayed", delivery: "uncertain" });
    });

    async function finishForkWait<T>(action: () => Promise<T>): Promise<T> {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        let done = false;
        const result = action().finally(() => {
          done = true;
        });
        // Each retry reads Paseo again, so wait for asynchronous work between timer advances.
        void result.catch(() => undefined);
        await vi.waitFor(
          async () => {
            await vi.advanceTimersByTimeAsync(6_000);
            expect(done).toBe(true);
          },
          { interval: 5, timeout: 30_000 },
        );
        return await result;
      } finally {
        vi.useRealTimers();
      }
    }

    it("waits for an automatic source that reports idle just after its turn ended", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS, sourceStatus: "running" });
      let reads = 0;
      setup.hooks.onRefresh = (id) => {
        if (id === AGENT && ++reads === 3) required(setup.byId.get(id)).status = "idle";
      };
      await finishForkWait(setup.limitTurn);
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(setup.created).toHaveLength(1);
      expect(setup.sends).toHaveLength(1);
    });

    it("keeps an oversized todo inside the update's bounds with the latest STOP last", async () => {
      const setup = await setUpReuse({}, { seen: MARK });
      setup.addTurn(AGENT, { type: "user_message", text: "CONTINUE EVERYTHING" }, "user-2");
      setup.addTurn(AGENT, { type: "assistant_message", text: "Continuing with the release." });
      setup.addTurn(AGENT, { type: "todo", items: [{ text: `Ship it ${"t".repeat(200_000)}`, completed: false }] });
      setup.addTurn(AGENT, { type: "user_message", text: "STOP, DO NOT MODIFY ANYTHING" }, "user-3");
      await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      const text = required(setup.sends[0]).text;
      expect(text.length).toBeLessThan(42_000);
      expect(text).toContain("[… omitted …]");
      expect(text.indexOf("Task list at the time it stopped:")).toBeLessThan(
        text.indexOf("STOP, DO NOT MODIFY ANYTHING"),
      );
      expect(text).toMatch(/Continuing with the release\.[\s\S]*STOP, DO NOT MODIFY ANYTHING/);
      expect(text).toMatch(/- \[ \] Ship it[\s\S]*STOP, DO NOT MODIFY ANYTHING/);
      expect(text).toMatch(/CONTINUE EVERYTHING[\s\S]*STOP, DO NOT MODIFY ANYTHING/);
    });

    it("never sends the older initial request when a STOP lands after it was gathered", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
      setup.addTurn(AGENT, { type: "user_message", text: "Fix the build" }, "user-1");
      // The STOP arrives after the create gathered the window it reserved, before the delivery.
      let added = false;
      setup.hooks.onRefetch = (id) => {
        if (id === AGENT && setup.created.length === 1 && !added) {
          added = true;
          setup.addTurn(AGENT, { type: "user_message", text: "STOP, DO NOT MODIFY ANYTHING" }, "user-2");
        }
      };
      await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(setup.sends).toHaveLength(1);
      expect(required(setup.sends[0]).text).toContain("STOP, DO NOT MODIFY ANYTHING");
    });

    it.each([true, false])(
      "waits for an initializing fork before delivering (becomes idle: %s)",
      async (becomesIdle) => {
        const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: PREFS });
        setup.hooks.createdStatus = "initializing";
        let reads = 0;
        setup.hooks.onRefresh = (id) => {
          if (setup.byId.get(id)?.status !== "initializing") return;
          reads++;
          if (becomesIdle && reads === 2) required(setup.byId.get(id)).status = "idle";
        };

        const done = await finishForkWait(() => setup.service.forkAgent(setup.paseo, AGENT, "opencode"));
        expect(done.delivery).toBe(becomesIdle ? "sent" : "uncertain");
        expect(setup.created).toHaveLength(1);
        expect(setup.sends).toHaveLength(becomesIdle ? 1 : 0);
        if (becomesIdle) expect(reads).toBe(2);
        else {
          expect(reads).toBeGreaterThan(1);
          expect(required((await setup.store.read()).opencodeForks[AGENT]).pending?.stage).toBe("creating");
        }
      },
    );

    it("settles a send whose acknowledgement was lost when the receipt is there", async () => {
      const setup = await setUpReuse({}, { seen: MARK });
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      setup.hooks.send = (id, text, messageId) => {
        setup.sends.push({ agentId: id, text, messageId });
        setup.addTurn(id, { type: "user_message", text }, messageId);
        throw new Error("socket hang up");
      };
      expect((await setup.service.forkAgent(setup.paseo, AGENT, "opencode")).delivery).toBe("sent");
      expect(setup.sends).toHaveLength(1);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).pending).toBeUndefined();
    });

    it("stays uncertain, keeping the transfer, when the send and the receipt read both throw", async () => {
      const setup = await setUpReuse({}, { seen: MARK });
      setup.addTurn(AGENT, { type: "user_message", text: "Now also update the CHANGELOG" }, "user-2");
      setup.hooks.send = (id, text, messageId) => {
        setup.sends.push({ agentId: id, text, messageId });
        setup.hooks.onRefetch = (read) => {
          if (read === RESERVED.targetId) throw new Error("timeline read failed");
        };
        throw new Error("socket hang up");
      };
      const done = await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(done.delivery).toBe("uncertain");
      expect(done.agentId).toBe(RESERVED.targetId);
      const pending = required((await setup.store.read()).opencodeForks[AGENT]).pending;
      expect(pending?.messageId).toBe(required(setup.sends[0]).messageId);
      expect(setup.notes.at(-1)?.detail).toContain(required(setup.sends[0]?.messageId));
      expect(setup.sends).toHaveLength(1);
    });

    it("keeps the update's watermark when older history has no usable cursor", async () => {
      const setup = await setUpReuse({}, { seen: { epoch: "epoch-1", seq: 1 } });
      setup.timelines.set(
        AGENT,
        Array.from({ length: 600 }, (_, row) => ({
          item: { type: "assistant_message", text: `Row ${row}` } as AgentTimelineItem,
          seqStart: row + 1,
          seqEnd: row + 1,
        })),
      );
      const timeline = setup.paseo as unknown as {
        agents: { ref: (id: string) => { timeline: { refetch: (o: unknown) => Promise<Record<string, unknown>> } } };
      };
      const ref = timeline.agents.ref;
      timeline.agents.ref = (id: string) => {
        const real = ref(id);
        if (id !== AGENT) return real;
        const refetch = real.timeline.refetch;
        real.timeline.refetch = async (options: unknown) => ({ ...(await refetch(options)), startCursor: null });
        return real;
      };
      await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(setup.sends).toHaveLength(0);
      expect(required((await setup.store.read()).opencodeForks[AGENT]).seen).toEqual({ epoch: "epoch-1", seq: 1 });
      expect(setup.notes.at(-1)?.detail).toMatch(/couldn't read this agent's handoff history/);
    });

    const refusalCases: Array<{
      name: string;
      options: {
        prefs?: Record<string, unknown>;
        opencodeAvailable?: boolean;
        catalog?: Array<Record<string, unknown>>;
      };
      refusal: RegExp;
    }> = [
      {
        name: "the saved model has left the catalog",
        options: {
          catalog: [
            { id: "opencode/other", label: "Other", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }] },
          ],
        },
        refusal: /saved OpenCode model is no longer in this host's catalog/,
      },
      {
        name: "the saved thinking option is gone from the model",
        options: {
          catalog: [
            {
              id: "opencode/glm-5p3-flash",
              label: "GLM 5.3 Flash",
              isDefault: true,
              thinkingOptions: [{ id: "low", label: "Low" }],
            },
          ],
        },
        refusal: /GLM 5.3 Flash” no longer offers the saved thinking option/,
      },
      {
        name: "the host reports no OpenCode",
        options: { opencodeAvailable: false },
        refusal: /OpenCode isn't available in Paseo on this host/,
      },
      {
        name: "no model is marked default and none was saved",
        options: {
          catalog: [
            { id: "opencode/glm-5p3-flash", label: "GLM 5.3 Flash", thinkingOptions: [{ id: "high", label: "High" }] },
          ],
          prefs: { forkOpenCodeModel: "" },
        },
        refusal: /No OpenCode model is marked default on this host/,
      },
    ];
    it.each(refusalCases)("refuses the fork when $name", async ({ options, refusal }) => {
      const { created, notes, limitTurn } = await setUpFork("bypassPermissions", [], {}, [], {
        ...options,
        prefs: { ...PREFS, ...options.prefs },
      });
      await limitTurn();
      expect(created).toHaveLength(0);
      expect(notes.at(-1)).toMatchObject({ outcome: "stayed", toProvider: null, continuedIn: null });
      expect(notes.at(-1)?.detail).toMatch(refusal);
    });

    it("refuses the fork when OpenCode has no mode as careful as the original's", async () => {
      const { created, notes, limitTurn } = await setUpFork("default", [], {}, [], {
        prefs: PREFS,
        opencodeModes: [{ id: "yolo", label: "Yolo", colorTier: "dangerous" }],
      });
      await limitTurn();
      expect(created).toHaveLength(0);
      expect(notes.at(-1)).toMatchObject({ outcome: "stayed" });
      expect(notes.at(-1)?.detail).toMatch(/no mode as careful as this agent's \(“Always Ask”\)/);
    });

    it("never picks an OpenCode mode without a permission tier", async () => {
      // Paseo's own factory modes have no colorTier: they aren't permission tiers, so never chosen.
      const { created, notes, limitTurn } = await setUpFork("bypassPermissions", [], {}, [], {
        prefs: PREFS,
        opencodeModes: [{ id: "bypass", label: "Bypass" }],
      });
      await limitTurn();
      expect(created).toHaveLength(0);
      expect(notes.at(-1)).toMatchObject({ outcome: "stayed" });
      expect(notes.at(-1)?.detail).toMatch(/no mode as careful as this agent's \(“Bypass”\)/);
    });

    it("never picks an OpenCode mode whose colorTier is an agent's color", async () => {
      // Paseo reports a colored OpenCode agent's hex color as its colorTier, in place of the tier.
      const { created, notes, limitTurn } = await setUpFork("bypassPermissions", [], {}, [], {
        prefs: PREFS,
        opencodeModes: [
          { id: "build", label: "Build", colorTier: "#f97316" },
          { id: "plan", label: "Plan", colorTier: "#3b82f6" },
        ],
      });
      await limitTurn();
      expect(created).toHaveLength(0);
      expect(notes.at(-1)?.detail).toMatch(/no mode as careful as this agent's/);
    });
  });

  describe("a continuation of the other kind", () => {
    const chatGptAgent = {
      id: "gpt-fork",
      provider: "codex",
      status: "idle",
      title: "Fix the build (continued on ChatGPT)",
      workspaceId: "ws-1",
      archivedAt: null,
      labels: { "subscriptions.continued-from": AGENT },
    };
    const openCodeAgent = {
      ...chatGptAgent,
      id: "oc-fork",
      provider: "opencode",
      title: "Fix the build (continued on OpenCode)",
    };
    const AUTO = { forkOtherProvider: true };

    it("creates no OpenCode fork when ChatGPT already continued the agent", async () => {
      const { created, notes, limitTurn } = await setUpFork("bypassPermissions", [], {}, [chatGptAgent], {
        prefs: { ...AUTO, claudeForkDestination: "opencode" },
      });
      await limitTurn();
      expect(created).toHaveLength(0);
      expect(notes.at(-1)?.detail).toMatch(/already continued in “Fix the build \(continued on ChatGPT\)”/);
    });

    it("creates no ChatGPT fork when OpenCode already continued the agent", async () => {
      const { created, notes, limitTurn } = await setUpFork("bypassPermissions", [], {}, [openCodeAgent], {
        prefs: AUTO,
      });
      await limitTurn();
      expect(created).toHaveLength(0);
      expect(notes.at(-1)?.detail).toMatch(/already continued in “Fix the build \(continued on OpenCode\)”/);
    });

    it("refuses a manual OpenCode fork that names the ChatGPT chat", async () => {
      const { created, service, paseo } = await setUpFork("bypassPermissions", [], {}, [chatGptAgent], {
        prefs: { autoSwitch: false },
      });
      await expect(service.forkAgent(paseo, AGENT, "opencode")).rejects.toThrow(
        /already continued in “Fix the build \(continued on ChatGPT\)”/,
      );
      expect(created).toHaveLength(0);
    });

    it("refuses a manual ChatGPT fork that names the OpenCode chat", async () => {
      const { created, service, paseo } = await setUpFork("bypassPermissions", [], {}, [openCodeAgent], {
        prefs: { autoSwitch: false },
      });
      await expect(service.forkAgent(paseo, AGENT)).rejects.toThrow(
        /already continued in “Fix the build \(continued on OpenCode\)”/,
      );
      expect(created).toHaveLength(0);
    });

    it.each(["user", "auto"] as const)(
      "starts no second ChatGPT fork while the work is back on Claude (%s)",
      async (by) => {
        const back = {
          ...chatGptAgent,
          id: "claude-back",
          provider: "claude",
          title: "Fix the build (continued on Claude)",
          lastUserMessageAt: "2026-09-23T08:00:00.000Z",
          labels: { "subscriptions.continued-from": chatGptAgent.id },
        };
        const { created, service, paseo, notes, limitTurn } = await setUpFork(
          "bypassPermissions",
          [],
          {},
          [{ ...chatGptAgent, archivedAt: "2026-09-23T08:30:00.000Z" }, back],
          { prefs: by === "auto" ? AUTO : { autoSwitch: false } },
        );
        const refusal = /already continued in “Fix the build \(continued on Claude\)”/;
        if (by === "user") await expect(service.forkAgent(paseo, AGENT)).rejects.toThrow(refusal);
        else {
          await limitTurn();
          expect(notes.at(-1)?.detail).toMatch(refusal);
        }
        expect(created).toHaveLength(0);
      },
    );

    it("starts no Claude fork of a task that continues in another ChatGPT tab", async () => {
      const { created, service, store, paseo } = await setUpFork(
        "full-access",
        [],
        {},
        [{ ...chatGptAgent, id: "gpt-b", title: "Fix the build", lastUserMessageAt: "2026-09-23T08:00:00.000Z" }],
        { prefs: { autoSwitch: false }, sourceProvider: "codex" },
      );
      await store.update((draft) => {
        draft.accounts.push({ ...account("gpt2", "second", "managed"), family: "codex" } as never);
        const member = (accountId: string) => ({ accountId, identity: null, email: null, seen: {} });
        for (const [id, accountId] of [
          [AGENT, CODEX_MAIN],
          ["gpt-b", "gpt2"],
        ] as const) {
          draft.bindings[id] = { accountId, source: "thread", at: inPast() };
          draft.sessions[id] = { accountId, family: "codex", openedAt: inPast() };
        }
        draft.continuations[AGENT] = {
          activeAgentId: "gpt-b",
          members: { [AGENT]: member(CODEX_MAIN), "gpt-b": member("gpt2") },
        } as never;
      });
      await expect(service.forkAgent(paseo, AGENT)).rejects.toThrow(/already continued in “Fix the build”/);
      expect(created).toHaveLength(0);
    });

    it("never ends with two continuations after a failed OpenCode create, a ChatGPT fork, then Continue on OpenCode", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: { autoSwitch: false } });
      setup.hooks.createError = "OpenCode couldn't start";
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/couldn't start/);
      delete setup.hooks.createError;
      expect((await setup.store.read()).opencodeForks[AGENT]?.pending?.stage).toBe("creating");
      await setup.service.forkAgent(setup.paseo, AGENT);
      expect(setup.created.map((agent) => agent.config.provider.split("/")[0])).toEqual(["codex"]);
      // The OpenCode create never landed, so the ChatGPT fork took the work and its reservation went.
      expect((await setup.store.read()).opencodeForks[AGENT]).toBeUndefined();
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(
        /already continued in “Fix the build \(continued on ChatGPT\)”/,
      );
      expect(setup.created).toHaveLength(1);
      expect(setup.sends).toHaveLength(0);
    });

    it("keeps an OpenCode reservation when a later ChatGPT fork is refused before it starts", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: { autoSwitch: false }, noChatGPT: true });
      setup.hooks.createError = "OpenCode couldn't start";
      await expect(setup.service.forkAgent(setup.paseo, AGENT, "opencode")).rejects.toThrow(/couldn't start/);
      delete setup.hooks.createError;
      const reserved = required((await setup.store.read()).opencodeForks[AGENT]?.pending);
      await expect(setup.service.forkAgent(setup.paseo, AGENT)).rejects.toThrow();
      expect(setup.created).toHaveLength(0);
      expect((await setup.store.read()).opencodeForks[AGENT]?.pending?.targetId).toBe(reserved.targetId);
      await setup.service.forkAgent(setup.paseo, AGENT, "opencode");
      expect(setup.created[0]?.agentId).toBe(reserved.targetId);
    });

    it("creates no ChatGPT fork while an OpenCode reservation's fork exists", async () => {
      const setup = await setUpFork("bypassPermissions", [], {}, [], { prefs: { autoSwitch: false } });
      await setup.store.update((draft) => {
        draft.opencodeForks[AGENT] = {
          forkAgentId: "oc-fork",
          pending: {
            stage: "creating",
            targetId: "oc-fork",
            messageId: "zerosub-handoff-m1",
            seen: { epoch: "epoch-1", seq: 0 },
          },
        };
      });
      // Paseo doesn't list it yet, but it answers for its ID.
      setup.byId.set("oc-fork", openCodeAgent);
      await expect(setup.service.forkAgent(setup.paseo, AGENT)).rejects.toThrow(
        /already continued in “Fix the build \(continued on OpenCode\)”/,
      );
      expect(setup.created).toHaveLength(0);
    });
  });

  describe("OpenCode availability in the state view", () => {
    it.each([[true], [false]])("reports openCodeAvailable %s from the host's provider list", async (present) => {
      const { service, paseo } = await setUpFork("default", [], {}, [], { opencodeAvailable: present });
      expect((await service.view(paseo)).openCodeAvailable).toBe(present);
    });

    it("reads availability once a minute and keeps the last good answer through a failed read", async () => {
      const { service, paseo } = await setUpFork("default");
      const answers: Array<() => Promise<unknown>> = [
        async () => ({ providers: [{ provider: "opencode", available: true }] }),
        async () => {
          throw new Error("daemon unreachable");
        },
        async () => ({ providers: [], error: "probe failed" }),
        async () => ({ providers: [{ provider: "opencode", available: false }] }),
      ];
      const listAvailable = vi.fn(() => required(answers.shift())());
      (paseo as { providers: { listAvailable: unknown } }).providers.listAvailable = listAvailable;
      const start = Date.now();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(start);
        const probe = () =>
          (service as unknown as { openCodeAvailable(host: unknown): Promise<boolean> }).openCodeAvailable(paseo);
        expect(await Promise.all([probe(), probe()])).toEqual([true, true]);
        vi.setSystemTime(start + 59_000);
        expect((await service.view(paseo)).openCodeAvailable).toBe(true);
        expect(listAvailable).toHaveBeenCalledTimes(1);
        // Past a minute it reads again; a thrown read or an error answer keeps the last good value.
        vi.setSystemTime(start + 61_000);
        expect((await service.view(paseo)).openCodeAvailable).toBe(true);
        expect((await service.view(paseo)).openCodeAvailable).toBe(true);
        expect((await service.view(paseo)).openCodeAvailable).toBe(false);
        expect(listAvailable).toHaveBeenCalledTimes(4);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("a failed catalog read", () => {
    it("refuses with the read error, before any saved-model or default check", async () => {
      const { created, notes, limitTurn } = await setUpFork("bypassPermissions", [], {}, [], {
        prefs: { forkOtherProvider: true, claudeForkDestination: "opencode" },
        catalogError: "daemon unreachable",
      });
      await limitTurn();
      expect(created).toHaveLength(0);
      expect(notes.at(-1)?.detail).toBe("Couldn't read this host's OpenCode models: daemon unreachable");
    });
  });

  describe("OpenCode mode choice", () => {
    it.each([
      ["plan", "plan"],
      ["default", "plan"],
      ["acceptEdits", "build"],
      ["auto", "build"],
      ["bypassPermissions", "build"],
    ])("sends a %s Claude agent to OpenCode %s", async (claudeMode, openCodeMode) => {
      const { created, limitTurn } = await setUpFork(claudeMode, [], {}, [], {
        prefs: { forkOtherProvider: true, claudeForkDestination: "opencode" },
      });
      await limitTurn();
      expect(created[0]?.config.modeId).toBe(openCodeMode);
    });
  });

  describe("manual OpenCode continuation", () => {
    const PREFS = {
      autoSwitch: false,
      forkOtherProvider: false,
      forkOpenCodeModel: "opencode/glm-5p3-flash",
      forkOpenCodeThinking: "high",
    };
    const manually = async (options: { modeId?: string } & Parameters<typeof setUpFork>[4] = {}) => {
      const { modeId = "bypassPermissions", ...rest } = options;
      const setup = await setUpFork(modeId, [], {}, [], rest);
      return { ...setup, fork: () => setup.service.forkAgent(setup.paseo, AGENT, "opencode") };
    };

    it("continues a stopped Claude chat on OpenCode with every toggle off and no ChatGPT accounts", async () => {
      const { store, created, notes, sends, fork } = await manually({ prefs: PREFS, noChatGPT: true });
      const done = await fork();
      expect(created).toHaveLength(1);
      expect(done).toEqual({
        agentId: created[0]?.agentId,
        title: "Fix the build (continued on OpenCode)",
        delivery: "sent",
      });
      expect(created[0]?.config).toEqual({
        provider: "opencode/opencode/glm-5p3-flash",
        modeId: "build", // Bypass is as loose as Build gets
        thinkingOptionId: "high",
      });
      expect(created[0]?.title).toBe("Fix the build (continued on OpenCode)");
      expect(sends[0]?.text).toMatch(/stopped because the work was moved to OpenCode/);
      // OpenCode is an agent program: no account provider, binding or account store entry.
      expect((await store.read()).bindings[done.agentId]).toBeUndefined();
      expect(notes.at(-1)).toMatchObject({
        reason: "manual",
        continued: true,
        to: "OpenCode",
        toFamily: null,
        toProvider: "opencode",
        continuedIn: { agentId: done.agentId },
      });
    });

    it("points a second manual call at the earlier OpenCode fork instead of starting another", async () => {
      const { created, fork } = await manually({ prefs: PREFS });
      const first = await fork();
      const second = await fork();
      expect(created).toHaveLength(1);
      expect(second.agentId).toBe(first.agentId);
    });

    it("refuses when the saved model has left the catalog", async () => {
      const { created, fork } = await manually({
        prefs: PREFS,
        catalog: [
          { id: "opencode/other", label: "Other", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }] },
        ],
      });
      await expect(fork()).rejects.toThrow(/saved OpenCode model is no longer in this host's catalog/);
      expect(created).toHaveLength(0);
    });

    it("refuses when the saved thinking option is gone from the model", async () => {
      const { created, fork } = await manually({
        prefs: PREFS,
        catalog: [
          {
            id: "opencode/glm-5p3-flash",
            label: "GLM 5.3 Flash",
            isDefault: true,
            thinkingOptions: [{ id: "low", label: "Low" }],
          },
        ],
      });
      await expect(fork()).rejects.toThrow(/GLM 5.3 Flash” no longer offers the saved thinking option/);
      expect(created).toHaveLength(0);
    });

    it("refuses when OpenCode has no mode as careful as the original's", async () => {
      const { created, fork } = await manually({
        prefs: PREFS,
        opencodeModes: [{ id: "yolo", label: "Yolo", colorTier: "dangerous" }],
        modeId: "default",
      });
      await expect(fork()).rejects.toThrow(/no mode as careful as this agent's \(“Always Ask”\)/);
      expect(created).toHaveLength(0);
    });

    it("refuses a running agent", async () => {
      const { created, fork } = await manually({ prefs: PREFS, sourceStatus: "running" });
      await expect(fork()).rejects.toThrow(
        "This agent is working right now. Wait for its turn to finish, then continue it elsewhere.",
      );
      expect(created).toHaveLength(0);
    });

    it("refuses a Codex source", async () => {
      const { created, fork } = await manually({ prefs: PREFS, sourceProvider: "codex" });
      await expect(fork()).rejects.toThrow("Only Claude agents can continue on OpenCode.");
      expect(created).toHaveLength(0);
    });
  });

  it.each(["archived", "used again"])("doesn't start a copy of an agent %s after its limit", async (what) => {
    const t = await setUpFork("bypassPermissions", inTurn("t", { type: "user_message", text: "Fix it" } as never));
    const agent = required(t.byId.get(AGENT)) as Record<string, unknown>;
    const { claude } = (t.service as unknown as { adapters: { claude: FamilyAdapter } }).adapters;
    const usage = claude.usage.bind(claude);
    let acted = false;
    claude.usage = async (...args) => {
      if (!acted) {
        acted = true;
        if (what === "archived") {
          agent.archivedAt = new Date().toISOString();
          await t.service.onAgentArchived(AGENT);
        } else {
          agent.lastUserMessageAt = new Date().toISOString();
          agent.status = "running";
          await t.service.onTurnStarted({ id: AGENT, provider: "claude", turnId: "t2" }, t.context);
        }
      }
      return usage(...args);
    };
    await t.limitTurn();
    expect(acted).toBe(true);
    expect(t.created).toHaveLength(0);
  });

  it.each([
    ["ChatGPT", {}],
    ["OpenCode", { claudeForkDestination: "opencode" }],
  ])("doesn't fork to %s an agent that was used again and finished since", async (_name, prefs) => {
    const t = await setUpFork(
      "bypassPermissions",
      inTurn("t", { type: "user_message", text: "Fix it" } as never),
      {},
      [],
      { prefs },
    );
    const agent = required(t.byId.get(AGENT)) as Record<string, unknown>;
    const { claude } = (t.service as unknown as { adapters: { claude: FamilyAdapter } }).adapters;
    const usage = claude.usage.bind(claude);
    let acted = false;
    claude.usage = async (...args) => {
      if (!acted) {
        acted = true;
        // The user carries on in the same agent (on another model, say), and that turn completes.
        agent.lastUserMessageAt = new Date().toISOString();
        await t.service.onTurnStarted({ id: AGENT, provider: "claude", turnId: "t2" }, t.context);
        t.addTurn(AGENT, { type: "user_message", text: "Use Haiku and carry on" } as never);
        t.addTurn(AGENT, { type: "assistant_message", text: "Done, all fixed." } as never);
        await t.service.onTurnEnded(
          { agent: { id: AGENT, provider: "claude" }, turnId: "t2", outcome: { kind: "completed" } } as never,
          t.context,
        );
      }
      return usage(...args);
    };
    await t.limitTurn();
    expect(acted).toBe(true);
    expect(t.created).toHaveLength(0);
  });

  it("forks onto a limited ChatGPT subscription with a usable reset when no account has room", async () => {
    const t = await setUpFork("bypassPermissions", [], {}, [], { prefs: { autoRedeem: true } });
    await t.store.update((draft) => {
      Object.assign(required(draft.accounts.find((entry) => entry.id === CODEX_MAIN)), {
        limitedUntil: inFuture(),
        limitKind: "window",
        limitedAt: new Date().toISOString(),
      });
    });
    (t.service as unknown as { usage: Map<string, UsageRead> }).usage.set(CODEX_MAIN, {
      fetchedAt: new Date().toISOString(),
      windows: [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: inFuture() }],
      error: null,
      cached: false,
      resets: { available: 1, usableNow: true, blockedReason: null, expiresAt: null, refills: [], label: null },
    });
    await t.limitTurn();
    expect(t.created).toHaveLength(1);
    expect((await t.store.read()).bindings[required(t.created[0]).agentId]?.accountId).toBe(CODEX_MAIN);
  });

  it.each([true, false])(
    "continues by hand onto a limited ChatGPT account only when its reset would be used (automatic switching %s)",
    async (autoSwitch) => {
      const t = await setUpFork("acceptEdits", inTurn("t", { type: "user_message", text: "Fix it" } as never), {}, [], {
        prefs: { autoSwitch, autoRedeem: true },
      });
      await t.store.update((draft) => {
        Object.assign(required(draft.accounts.find((entry) => entry.id === CODEX_MAIN)), {
          limitedUntil: inFuture(),
          limitKind: "window",
          limitedAt: new Date().toISOString(),
        });
      });
      (t.service as unknown as { usage: Map<string, UsageRead> }).usage.set(CODEX_MAIN, {
        fetchedAt: new Date().toISOString(),
        windows: [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: inFuture() }],
        error: null,
        cached: false,
        resets: { available: 1, usableNow: true, blockedReason: null, expiresAt: null, refills: [], label: null },
      });
      const forked = t.service.forkAgent(t.paseo, AGENT);
      if (autoSwitch) await forked;
      else await expect(forked).rejects.toThrow(/at its limit/);
      expect(t.created).toHaveLength(autoSwitch ? 1 : 0);
    },
  );

  it("doesn't continue an agent by hand while it waits for permission", async () => {
    const t = await setUpFork("bypassPermissions", inTurn("t", { type: "user_message", text: "Fix it" } as never));
    (required(t.byId.get(AGENT)) as Record<string, unknown>).pendingPermissions = [{ id: "p1" }];
    await expect(t.service.forkAgent(t.paseo, AGENT)).rejects.toThrow(/working right now/);
    expect(t.created).toHaveLength(0);
  });
});

describe("disabling an account", () => {
  it("hides eligible CLI logins and only restores those the switch disabled", async () => {
    const { service, store } = await setUp(
      {
        accounts: [
          account(MAIN, "CLI", "main"),
          account(HELLO, "work", "managed"),
          { ...account(MAIN_ACCOUNT_ID.codex, "personal", "main"), family: "codex", disabled: true },
          { ...account(MAIN_ACCOUNT_ID.pi, "Pi", "main"), family: "pi" },
          { ...account(MAIN_ACCOUNT_ID.grok, "Grok", "main"), family: "grok" },
        ] as never,
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "" }),
    );
    const paseo = fakePaseo().paseo as never;
    await service.setCliLoginsHidden(paseo, true);
    await service.setCliLoginsHidden(paseo, true);
    const state = await store.read();
    expect(state.pausedCliLogins).toEqual([MAIN]);
    expect(state.accounts.filter((a) => a.disabled).map((a) => a.id)).toEqual([MAIN, MAIN_ACCOUNT_ID.codex]);
    await expect(service.setAccountEnabled(paseo, MAIN, true)).rejects.toThrow("Account display");
    // No alerts about logins the user doesn't see.
    const alerted = required(await service.alertInputs()).accounts.map((a) => a.id);
    expect(alerted).toEqual([HELLO, MAIN_ACCOUNT_ID.pi, MAIN_ACCOUNT_ID.grok]);
    await service.setCliLoginsHidden(paseo, false);
    const restored = await store.read();
    expect(restored.pausedCliLogins).toBeUndefined();
    expect(restored.accounts.filter((a) => a.disabled).map((a) => a.id)).toEqual([MAIN_ACCOUNT_ID.codex]);
  });

  it("shows a hidden CLI login again once the last account standing in for it is removed", async () => {
    const { service, store } = await setUp(
      { accounts: [account(MAIN, "CLI", "main"), account(HELLO, "work", "managed")] as never },
      () => ({ kind: "window", resetsAt: inFuture(), message: "" }),
    );
    const paseo = fakePaseo().paseo as never;
    await service.setCliLoginsHidden(paseo, true);
    await service.remove(paseo, HELLO);
    const state = await store.read();
    expect(state.accounts).toMatchObject([{ id: MAIN, disabled: false }]);
    // The switch stays on, for the next account that can stand in.
    expect(state.pausedCliLogins).toEqual([]);
  });

  it("moves its agents off and back, and won't disable the last usable account", async () => {
    const { service, store, reopened } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        bindings: { [AGENT]: { accountId: HELLO, source: "user", at: new Date().toISOString() } },
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: new Date().toISOString() } },
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "" }),
    );
    const paseo = fakePaseo().paseo as never;

    const off = await service.setAccountEnabled(paseo, HELLO, false);
    expect(off.reopened).toEqual([AGENT]);
    let state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(MAIN);
    expect(state.bindings[AGENT]?.accountId).toBe(HELLO); // kept for when it's enabled again

    await expect(service.setAccountEnabled(paseo, MAIN, false)).rejects.toThrow(/only Claude account in use/);

    const on = await service.setAccountEnabled(paseo, HELLO, true);
    expect(on.reopened).toEqual([AGENT]);
    state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(HELLO);
    expect(reopened).toHaveLength(2);
  });

  it("won't disable an account whose agents routing would leave on it", async () => {
    // Routing never moves agents onto an account at its limit, so they'd stay put.
    const others = {
      "a limit": { ...account(HELLO, "hello", "managed"), limitedUntil: inFuture(), limitKind: "window" },
    };
    for (const [why, other] of Object.entries(others)) {
      const { service, store, reopened, paseo } = await setUp(
        {
          accounts: [account(MAIN, "marketing", "main"), other] as never,
          defaults: { claude: MAIN, codex: null, pi: null },
          sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: new Date().toISOString() } },
        },
        () => ({ kind: "window", resetsAt: inFuture(), message: "" }),
      );
      await expect(service.setAccountEnabled(paseo as never, MAIN, false), why).rejects.toThrow(
        /nowhere to go: .* at their limit/,
      );
      expect((await store.read()).accounts.find((entry) => entry.id === MAIN)?.disabled, why).toBe(false);
      expect(reopened).toEqual([]);
    }
  });

  it("says that accounts on an API key don't take over when none else is left to disable the last subscription for", async () => {
    const setting = "turn on “Use paid APIs as a last resort”";
    const key = { ...account(HELLO, "key", "managed"), auth: "api", identity: "api|anthropic|0123456789abcdef" };
    const refusal = async (other: object) => {
      const { service, paseo } = await setUp(
        {
          accounts: [account(MAIN, "marketing", "main"), other] as never,
          defaults: { claude: MAIN, codex: null, pi: null },
        },
        () => ({ kind: "window", resetsAt: inFuture(), message: "" }),
      );
      return service.setAccountEnabled(paseo as never, MAIN, false).then(
        () => "",
        (error: Error) => error.message,
      );
    };
    const withRoom = await refusal(key);
    expect(withRoom).toContain("use an API key and don't take over by themselves");
    expect(withRoom).toContain(setting);
    expect(withRoom).not.toContain("limit");
    // On a custom endpoint it never takes over, whatever the setting.
    const custom = await refusal({ ...key, identity: "api|https://gateway.example|0123456789abcdef" });
    expect(custom).toContain("use an API key and don't take over by themselves");
    expect(custom).not.toContain(setting);
  });
});

describe("usage readings", () => {
  const CREDITS = { balance: 57714.93, unlimited: false };
  const USE_CREDITS = preferences.schema.parse({ useCredits: true });
  const NEW_AGENT = "agent-new";
  const full = (credits: UsageRead["credits"]) => (): UsageRead => ({
    fetchedAt: new Date().toISOString(),
    windows: [{ id: "primary", label: "Weekly", usedPercent: 100, resetsAt: inFuture() }],
    error: null,
    cached: false,
    resets: null,
    credits,
  });
  const state = (limit: Partial<StoredAccount> = {}) => ({
    accounts: [{ ...account(MAIN, "marketing", "main"), ...limit }, account(HELLO, "hello", "managed")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
  });
  const limitedUntil = async (store: StateStore) =>
    (await store.read()).accounts.find((a) => a.id === MAIN)?.limitedUntil ?? null;
  const unused = () => ({ kind: "window" as const, resetsAt: inFuture(), message: "" });
  /** Dates the account's limit an hour back, so usage readings may second-guess it. */
  const settle = (store: StateStore) =>
    store.update((draft) => {
      const main = draft.accounts.find((a) => a.id === MAIN);
      if (main) main.limitedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    });
  /** The account a brand-new agent's session opens on. */
  const newAgentOpensOn = async (service: Service, store: StateStore, paseo: unknown) => {
    await service.onSessionOpen(
      { agentId: NEW_AGENT, provider: "claude", reason: "create", purpose: "interactive", env: {} } as never,
      { paseo } as never,
    );
    return (await store.read()).sessions[NEW_AGENT]?.accountId;
  };

  const read = (...windows: UsageRead["windows"]) => ({
    fetchedAt: new Date().toISOString(),
    windows,
    error: null,
    cached: false,
    resets: null,
  });

  it("limits an account whose full window comes without a reset time, for an hour at a time", async () => {
    const { service, store } = await setUp(state(), unused, {
      usage: () => read({ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: null }),
    });
    await service.refreshUsage(MAIN, true);
    const until = required(await limitedUntil(store));
    expect(Date.parse(until) - Date.now()).toBeGreaterThan(59 * 60_000);
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).toBe(until);
  });

  it("ends a reading's limit with the window still full, once the later one has room again", async () => {
    const soon = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const late = new Date(Date.now() + 100 * 3_600_000).toISOString();
    const fiveHour = { id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: soon };
    let weekly = 100;
    const { service, store } = await setUp(state(), unused, {
      usage: () => read(fiveHour, { id: "seven_day", label: "Weekly", usedPercent: weekly, resetsAt: late }),
    });
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).toBe(late);
    weekly = 0;
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).toBe(soon);
  });

  it("marks an Antigravity account available until its next reading", async () => {
    const id = "antigravity-a";
    const { service, paseo } = await setUp(
      { accounts: [{ ...account(id, "agy", "managed"), family: "antigravity" }] as never },
      unused,
      {
        antigravity: {},
        usage: () =>
          read(
            { id: "agy-gemini", label: "Weekly · Gemini Models", usedPercent: 100, resetsAt: inFuture() },
            { id: "agy-other", label: "Weekly · Claude and GPT models", usedPercent: 100, resetsAt: inFuture() },
          ),
      },
    );
    const status = async () => (await service.view(paseo as never)).accounts.find((entry) => entry.id === id)?.status;
    await service.refreshUsage(id, true);
    expect(await status()).toBe("limited");
    vi.spyOn(service, "refreshUsage").mockResolvedValue();
    await service.clearLimit(id);
    expect(await status()).toBe("ready");
  });

  it("shares one agent list between state reads that overlap", async () => {
    /** Lists asked for while the first one is still being read. */
    const lists = async (reads: number) => {
      const { service, paseo } = await setUp(state(), unused);
      let finish = () => {};
      const gate = new Promise<void>((resolve) => (finish = resolve));
      const { list } = paseo.agents;
      const calls = vi.fn(async () => {
        await gate;
        return list();
      });
      paseo.agents.list = calls;
      const views = Array.from({ length: reads }, () => service.view(paseo as never));
      await vi.waitFor(() => expect(calls).toHaveBeenCalled());
      await delay(50);
      const started = calls.mock.calls.length;
      finish();
      await Promise.all(views);
      return started;
    };
    expect(await lists(3)).toBe(await lists(1));
  });

  it("asks for the agent list again when Paseo doesn't answer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { service, paseo } = await setUp(state(), unused);
      const { list } = paseo.agents;
      const calls = vi.fn((): ReturnType<typeof list> => new Promise(() => undefined));
      paseo.agents.list = calls;
      void service.view(paseo as never);
      await vi.waitFor(() => expect(calls).toHaveBeenCalled());
      await delay(50);
      paseo.agents.list = list;
      vi.setSystemTime(Date.now() + 10_001);
      expect((await service.view(paseo as never)).accounts.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cools down failed usage polls and honors provider retries during manual refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const started = Date.now();
      const retryAt = started + 5 * 60_000;
      const reading = full(null)();
      const available = { ...reading, windows: [{ ...required(reading.windows[0]), usedPercent: 25 }] };
      const usage = vi
        .fn<FamilyAdapter["usage"]>()
        .mockResolvedValueOnce(available)
        .mockRejectedValueOnce(new Error("Usage temporarily unavailable"))
        .mockResolvedValueOnce({ ...available, windows: [], retryAt })
        .mockResolvedValue(available);
      const { service, store, paseo, reopened } = await setUp(state(), unused, { claude: { usage } });
      await service.refreshUsage(MAIN, true);
      await service.refreshUsage(MAIN, true);
      vi.setSystemTime(started + 60_000);
      await service.refreshUsage(MAIN);
      expect(usage).toHaveBeenCalledTimes(2);
      const shown = (await service.view(paseo as never)).accounts.find((entry) => entry.id === MAIN)?.usage;
      expect(shown?.windows).toEqual(available.windows);
      expect(shown?.error).toBe("Usage temporarily unavailable");
      expect(await limitedUntil(store)).toBeNull();
      expect(reopened).toEqual([]);

      await service.view(paseo as never, true, MAIN);
      expect(usage).toHaveBeenCalledTimes(3);
      vi.setSystemTime(retryAt - 1);
      await service.view(paseo as never, true, MAIN);
      expect(usage).toHaveBeenCalledTimes(3);
      vi.setSystemTime(retryAt);
      await service.refreshUsage(MAIN);
      expect(usage).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("extends a reading to the last full account window, ignoring expired and model-only windows", async () => {
    const short = inFuture();
    const week = new Date(Date.now() + 86_400_000).toISOString();
    const windows = [
      { id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: short },
      { id: "seven_day", label: "Weekly", usedPercent: 99, resetsAt: week },
      {
        id: "weekly_example",
        label: "Weekly · Example",
        usedPercent: 100,
        resetsAt: new Date(Date.now() + 172_800_000).toISOString(),
      },
    ];
    const usage = (): UsageRead => ({
      fetchedAt: new Date().toISOString(),
      windows,
      error: null,
      cached: false,
      resets: null,
    });
    const { service, store } = await setUp(state(), unused, { usage });
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).toBe(short);
    required(windows[1]).usedPercent = 100;
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).toBe(week);
    required(windows[0]).resetsAt = inPast();
    const second = await setUp(state(), unused, { usage });
    await second.service.refreshUsage(MAIN, true);
    expect(await limitedUntil(second.store)).toBe(week);
  });

  it("doesn't take one model's full window for the whole account's limit", async () => {
    const opusFull = (): UsageRead => ({
      fetchedAt: new Date().toISOString(),
      windows: [
        { id: "five_hour", label: "5-hour", usedPercent: 12, resetsAt: inFuture() },
        { id: "seven_day", label: "Weekly", usedPercent: 40, resetsAt: inFuture() },
        { id: "seven_day_opus", label: "Weekly · Opus", usedPercent: 100, resetsAt: inFuture() },
      ],
      error: null,
      cached: false,
      resets: null,
    });
    const { service, store, paseo } = await setUp(state(), unused, { usage: opusFull });
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).toBeNull();
    expect(await newAgentOpensOn(service, store, paseo)).toBe(MAIN);
  });

  const fableFull = (): UsageRead => ({
    fetchedAt: new Date().toISOString(),
    windows: [
      { id: "five_hour", label: "5-hour", usedPercent: 8, resetsAt: inFuture() },
      { id: "seven_day", label: "Weekly", usedPercent: 73, resetsAt: inFuture() },
      { id: "weekly_fable", label: "Weekly · Fable", usedPercent: 100, resetsAt: inFuture() },
    ],
    error: null,
    cached: false,
    resets: null,
  });

  it("clears a limit a reading took once the account's own windows have room, one model's window full or not", async () => {
    // Saved by a version that took any full window for the account's: the account stayed blocked until Fable reset.
    const { service, store, paseo } = await setUp(
      state({ limitedUntil: inFuture(), limitKind: "window", limitedAt: inPast(), limitSource: "reading" }),
      unused,
      { usage: fableFull },
    );
    await settle(store);
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).toBeNull();
    expect(await newAgentOpensOn(service, store, paseo)).toBe(MAIN);
  });

  it("clears a limit a turn ran into once the account's own windows have room, one model's window full or not", async () => {
    // A model's own hit lands on that model (see "one model's limit"), so what a turn left on the
    // account is the account's, and only its own windows say whether it has room.
    const { service, store, limitTurn } = await setUp(
      state(),
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" }),
      { usage: fableFull },
    );
    await limitTurn();
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).not.toBeNull(); // a fresh turn limit is trusted for a while
    await settle(store);
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).toBeNull();
    expect((await store.read()).accounts.find((a) => a.id === MAIN)?.modelLimits.fable?.source).toBe("reading");
  });

  it("limits a model by its own full window, and lifts it once the window has room", async () => {
    let reading = fableFull;
    const { service, store, paseo } = await setUp(state(), unused, { usage: () => reading() });
    const main = async () => required((await store.read()).accounts.find((a) => a.id === MAIN));
    await service.refreshUsage(MAIN, true);
    expect((await main()).modelLimits.fable).toMatchObject({ source: "reading" });
    expect((await main()).limitedUntil).toBeNull();
    expect(await newAgentOpensOn(service, store, paseo)).toBe(MAIN); // other models still start there

    reading = () => ({
      ...fableFull(),
      windows: fableFull().windows.map((w) => (w.id === "weekly_fable" ? { ...w, usedPercent: 40 } : w)),
    });
    await service.refreshUsage(MAIN, true);
    expect((await main()).modelLimits).toEqual({});
    expect((await main()).limitedUntil).toBeNull();
  });

  it("spreads a model's reading limit to the same subscription's other slot, and lifts it there too", async () => {
    // One subscription, one limit: a model window full in a reading is the same fact the turn path
    // spreads (see "spreads a model's limit"), so the twin slot must see it too.
    let reading = fableFull;
    const { service, store } = await setUp(
      {
        accounts: [signedInAs(MAIN), { ...signedInAs(TWIN), identity: signedInAs(MAIN).identity }] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
      },
      unused,
      { usage: () => reading() },
    );
    const twin = async () => required((await store.read()).accounts.find((a) => a.id === TWIN));
    await service.refreshUsage(MAIN, true);
    expect((await twin()).modelLimits.fable).toMatchObject({ source: "reading" });
    expect((await twin()).limitedUntil).toBeNull();

    reading = () => ({
      ...fableFull(),
      windows: fableFull().windows.map((w) => (w.id === "weekly_fable" ? { ...w, usedPercent: 40 } : w)),
    });
    await service.refreshUsage(MAIN, true);
    expect((await twin()).modelLimits).toEqual({});
  });

  it("takes a full window without credits for a limit, whatever the setting", async () => {
    for (const prefs of [preferences.schema.parse({}), USE_CREDITS]) {
      const { service, store } = await setUp(state(), unused, { usage: full(null) });
      service.setPreferences(prefs);
      await service.refreshUsage(MAIN, true);
      expect(await limitedUntil(store)).not.toBeNull();
    }
  });

  it("still takes a full window for a limit while credits are left, so new agents start elsewhere", async () => {
    const { service, store, paseo } = await setUp(state(), unused, { usage: full(CREDITS) });
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).not.toBeNull();
    expect(await newAgentOpensOn(service, store, paseo)).toBe(HELLO);
  });

  it("lifts a reading's whole-account limit on the twin slot too, once its windows have room", async () => {
    // One subscription, one limit: `markLimited` spreads a reading's limit to every slot, so the
    // reading that finds room again must lift it there as well, not only on the slot it read.
    const until = inFuture();
    const longAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    const { service, store } = await setUp(
      {
        accounts: [
          { ...signedInAs(MAIN), limitedUntil: until, limitKind: "window", limitedAt: longAgo, limitSource: "reading" },
          {
            ...signedInAs(TWIN),
            identity: signedInAs(MAIN).identity,
            limitedUntil: until,
            limitKind: "window",
            limitedAt: longAgo,
            limitSource: "reading",
          },
        ] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
      },
      unused,
      {
        usage: () => ({
          ...full(null)(),
          windows: [{ id: "primary", label: "Weekly", usedPercent: 40, resetsAt: inFuture() }],
        }),
      },
    );
    await service.refreshUsage(MAIN, true);
    expect((await store.read()).accounts.find((a) => a.id === MAIN)?.limitedUntil).toBeNull();
    expect((await store.read()).accounts.find((a) => a.id === TWIN)?.limitedUntil).toBeNull();
  });

  it("lifts the twin's limit when a slot's saved identity differs only in spelling", async () => {
    // Slots of one subscription can carry the same identity in different spellings (an older
    // registry row, a workspace-only Codex key): `sameSubscription` folds them into one person,
    // so the reading that finds room must lift the limit there too.
    const until = inFuture();
    const longAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    const { service, store } = await setUp(
      {
        accounts: [
          { ...signedInAs(MAIN), limitedUntil: until, limitKind: "window", limitedAt: longAgo, limitSource: "reading" },
          {
            ...signedInAs(TWIN),
            identity: signedInAs(MAIN).identity?.toUpperCase(),
            limitedUntil: until,
            limitKind: "window",
            limitedAt: longAgo,
            limitSource: "reading",
          },
        ] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
      },
      unused,
      {
        usage: () => ({
          ...full(null)(),
          windows: [{ id: "primary", label: "Weekly", usedPercent: 40, resetsAt: inFuture() }],
        }),
      },
    );
    await service.refreshUsage(MAIN, true);
    expect((await store.read()).accounts.find((a) => a.id === MAIN)?.limitedUntil).toBeNull();
    expect((await store.read()).accounts.find((a) => a.id === TWIN)?.limitedUntil).toBeNull();
  });

  it("keeps an account going on its credits when told to use them", async () => {
    const { service, store, paseo } = await setUp(state(), unused, { usage: full(CREDITS) });
    service.setPreferences(USE_CREDITS);
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).toBeNull();
    expect(await newAgentOpensOn(service, store, paseo)).toBe(MAIN);
  });

  it("clears a limit a reading found once told to use the credits", async () => {
    const { service, store } = await setUp(state(), unused, { usage: full({ balance: null, unlimited: true }) });
    await service.refreshUsage(MAIN, true);
    await settle(store);
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).not.toBeNull(); // not while the setting is off

    service.setPreferences(USE_CREDITS);
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).toBeNull();
  });

  it("leaves a limit a turn ran into until it resets, credits or not", async () => {
    // The provider stopped the turn, so the credits didn't cover it: clearing the limit would only send new agents back.
    const { service, store, limitTurn } = await setUp(
      state(),
      () => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your usage limit" }),
      { usage: full(CREDITS) },
    );
    service.setPreferences(USE_CREDITS);
    await limitTurn();
    await settle(store);
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).not.toBeNull();
  });

  it("takes a limit saved without its source for a turn's", async () => {
    const { service, store } = await setUp(state({ limitedUntil: inFuture(), limitKind: "window" }), unused, {
      usage: full(CREDITS),
    });
    service.setPreferences(USE_CREDITS);
    await settle(store);
    await service.refreshUsage(MAIN, true);
    expect(await limitedUntil(store)).not.toBeNull();
  });

  it("stores a reading that leaves credits out as having none", async () => {
    const { service, paseo } = await setUp(state(), unused);
    await service.refreshUsage(MAIN, true);
    const shown = (await service.view(paseo as never)).accounts.find((a) => a.id === MAIN);
    expect(shown?.usage?.credits).toBeNull();
  });
});

describe("changing the default account", () => {
  const openedAt = "2026-09-23T07:00:00.000Z";
  const stateWithLiveAgent = () => ({
    accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    bindings: {},
    sessions: { [AGENT]: { accountId: MAIN, family: "claude" as const, openedAt } },
  });

  it("moves agents that follow the default", async () => {
    const { service, store, reopened } = await setUp(stateWithLiveAgent(), () => ({
      kind: "window",
      resetsAt: inFuture(),
      message: "",
    }));
    const paseo = fakePaseo().paseo as never;

    const summary = await service.setDefault(paseo, HELLO);
    expect(summary.reopened).toEqual([AGENT]);
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).defaults.claude).toBe(HELLO);
  });

  it("keeps the old default when Paseo can't list the open agents to keep them where they are", async () => {
    const { service, store, reopened } = await setUp(stateWithLiveAgent(), () => ({
      kind: "window",
      resetsAt: inFuture(),
      message: "",
    }));
    service.setPreferences(preferences.schema.parse({ moveAgentsOnDefaultChange: false }));
    const { paseo } = fakePaseo();
    paseo.agents.list = async () => {
      throw new Error("Not connected");
    };

    await expect(service.setDefault(paseo as never, HELLO)).rejects.toThrow("Not connected");
    expect((await store.read()).defaults.claude).toBe(MAIN);
    // Alignment then has nothing to move them for.
    paseo.agents.list = fakePaseo().paseo.agents.list;
    expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);
    expect(reopened).toEqual([]);
  });

  it("answers, with the agents it didn't get to, when moving them fails", async () => {
    const { service, store, reopened } = await setUp(stateWithLiveAgent(), () => ({
      kind: "window",
      resetsAt: inFuture(),
      message: "",
    }));
    const { paseo } = fakePaseo();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // The first read is setDefault's own; the second is where the move goes wrong.
    const read = store.read.bind(store);
    let reads = 0;
    vi.spyOn(store, "read").mockImplementation(async () => {
      reads += 1;
      if (reads === 4) throw new Error("state.json can't be read");
      return read();
    });

    expect(await service.setDefault(paseo as never, HELLO)).toMatchObject({ reopened: [], failed: [] });
    expect((await read()).defaults.claude).toBe(HELLO);
    expect(reopened).toEqual([]);
  });

  const WORK = "claude-work";
  const CODEX_MAIN = MAIN_ACCOUNT_ID.codex;
  const KEEP = preferences.schema.parse({ autoSwitch: true, moveAgentsOnDefaultChange: false });
  const NOTHING_MOVED = { reopened: [], deferred: [], failed: [], pending: [], continuedIn: null };
  const session = (accountId: string) => ({ accountId, family: "claude" as const, openedAt });

  /** Several agents, each answering for itself. `reopened` lists the ones Paseo was asked to reload. */
  async function setUpAgents(
    state: Partial<StoredState>,
    listed: Array<{
      id: string;
      status: string;
      provider?: string;
      archived?: boolean;
      backgroundWork?: number;
      updatedAt?: string;
      model?: string;
    }>,
    options: {
      claude?: Partial<FamilyAdapter>;
      codex?: Partial<FamilyAdapter>;
      onList?: (service: Service, context: never) => void | Promise<void>;
    } = {},
  ) {
    const store = new StateStore(join(root, "state.json"));
    await store.update((draft) => Object.assign(draft, state));
    const agents = listed.map(({ id, status, provider, archived, backgroundWork, updatedAt, model }) => ({
      id,
      provider: provider ?? "claude",
      model,
      status,
      archivedAt: archived ? "2026-09-23T08:00:00.000Z" : null,
      lastUserMessageAt: openedAt,
      updatedAt,
      backgroundWork: { count: backgroundWork ?? 0 },
    }));
    /** The timeline notes Paseo Subscriptions added, by agent. */
    const notes: Array<{ agentId: string; data: { reason: string } }> = [];
    const paseo = {
      config: { get: async () => ({ config: { providers: {} } }) },
      agents: {
        list: async () => {
          await options.onList?.(service, context);
          return { entries: agents.map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null } };
        },
        ref: (id: string) => ({
          refresh: async () => ({ agent: agents.find((agent) => agent.id === id) }),
          send: async () => undefined,
          timeline: {
            append: async (item: { data: { reason: string } }) => void notes.push({ agentId: id, data: item.data }),
            refetch: async () => ({ entries: [] }),
          },
        }),
      },
    };
    const context = { paseo } as never;
    const reopened: string[] = [];
    const hit = (): LimitHit => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" });
    const service: Service = new Service(
      {
        claude: { ...claudeAdapter(hit), ...options.claude },
        codex: { ...claudeAdapter(hit), family: "codex", portable: false, ...options.codex } as FamilyAdapter,
        pi: absentPi(),
      },
      store,
      { resolve: async () => ({ claude: "claude" as const, codex: "codex" as const }) } as unknown as FamilyResolver,
      async (_paseo: unknown, id: string) => {
        reopened.push(id);
        const provider = agents.find((agent) => agent.id === id)?.provider;
        await service.onSessionOpen(
          { agentId: id, provider, reason: "refresh", purpose: "interactive", env: {} } as never,
          context,
        );
        return { ok: true as const };
      },
    );
    services.push(service);
    service.setPreferences(KEEP);
    return { service, store, paseo: paseo as never, context, reopened, agents, notes };
  }

  describe("moving idle agents off a busy account", () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const reading = (percent: number, week = 10): UsageRead => ({
      fetchedAt: new Date().toISOString(),
      windows: [
        {
          id: "five_hour",
          label: "5-hour",
          usedPercent: percent,
          resetsAt: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
          minutes: 300,
        },
        {
          id: "seven_day",
          label: "Weekly",
          usedPercent: week,
          resetsAt: new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString(),
          minutes: 10_080,
        },
      ],
      error: null,
      cached: false,
      resets: null,
    });

    /** `work` (the CLI login) reads 60% two hours into its window, so it's projected past the gate. */
    async function setUpBusy(
      agentId: string,
      updatedAt: string,
      options: {
        personal?: number;
        /** `personal`'s weekly percent. */
        personalWeek?: number;
        prefs?: Record<string, unknown>;
        bindings?: StoredState["bindings"];
        onList?: (service: Service) => void | Promise<void>;
        /** More agents on `work`, idle as long as `agentId`. */
        others?: string[];
        /** Agents just placed on `personal`, which its reading doesn't show yet. */
        pending?: number;
        /** The models agents run, by agent. */
        models?: Record<string, string>;
        /** Replaces the two accounts; `usedBy` gives each one's 5-hour percent by account ID (`work` stays at 60). */
        accounts?: StoredAccount[];
        usedBy?: Record<string, number>;
      } = {},
    ) {
      const ids = [agentId, ...(options.others ?? [])];
      const setup = await setUpAgents(
        {
          accounts: (options.accounts ?? [
            account(MAIN, "work", "main"),
            account(HELLO, "personal", "managed"),
          ]) as never,
          defaults: { claude: MAIN, codex: null, pi: null },
          sessions: Object.fromEntries(ids.map((id) => [id, session(MAIN)])),
          bindings: options.bindings ?? {},
        },
        ids.map((id) => ({ id, status: "idle", updatedAt, model: options.models?.[id] })),
        {
          claude: {
            usage: async (home: string | null) => {
              const byHome = (options.accounts ?? []).find((entry) => entry.home === home);
              return home
                ? reading(options.usedBy?.[byHome?.id ?? ""] ?? options.personal ?? 20, options.personalWeek)
                : reading(60);
            },
          } as Partial<FamilyAdapter>,
          onList: options.onList,
        },
      );
      setup.service.setPreferences(
        preferences.schema.parse({ autoSwitch: true, balanceNewAgents: true, autoContinue: false, ...options.prefs }),
      );
      for (let n = 0; n < (options.pending ?? 0); n += 1) placed(setup.service, HELLO);
      await setup.service.view(setup.paseo, true);
      // The pass runs after the readings land; wait until it's done.
      await vi.waitFor(() => expect((setup.service as unknown as { relieving: Set<string> }).relieving.size).toBe(0), {
        timeout: 30_000,
      });
      return setup;
    }

    it("moves an agent idle for an hour off it", async () => {
      const { store, reopened, notes } = await setUpBusy("fix-build", ago(120));
      expect(reopened).toEqual(["fix-build"]);
      const state = await store.read();
      expect(state.bindings["fix-build"]).toMatchObject({ accountId: HELLO, source: "auto" });
      expect(state.sessions["fix-build"]?.accountId).toBe(HELLO);
      expect(notes).toContainEqual({
        agentId: "fix-build",
        data: expect.objectContaining({ reason: "pacing", from: "work", to: "personal" }),
      });
    });

    it("stays put when the only other account is the same subscription", async () => {
      const who = { identity: "org|user", email: "u@example.com" };
      const { reopened } = await setUpBusy("fix-build", ago(120), {
        accounts: [
          { ...account(MAIN, "work", "main"), ...who },
          { ...account(HELLO, "personal", "managed"), ...who },
        ] as never,
        personal: 20,
      });
      expect(reopened).toEqual([]);
    });

    describe("with accounts in the user's order", () => {
      const TEAM1 = "claude-team1";
      const TEAM2 = "claude-team2";

      // At 50% Team 1 is under the gate, and would pass it with the agent.
      it.each([
        [85, TEAM2],
        [50, TEAM2],
        [30, TEAM1],
      ])("moves an agent to the first number that can take it (Team 1 at %i%%)", async (percent, to) => {
        const { store, reopened } = await setUpBusy("fix-build", ago(120), {
          accounts: [
            { ...account(MAIN, "work", "main"), priority: 3 },
            { ...account(TEAM1, "team1", "managed"), priority: 1 },
            { ...account(TEAM2, "team2", "managed"), priority: 2 },
          ] as unknown as StoredAccount[],
          usedBy: { [TEAM1]: percent, [TEAM2]: 10 },
        });
        expect(reopened).toEqual(["fix-build"]);
        expect((await store.read()).bindings["fix-build"]).toMatchObject({ accountId: to, source: "auto" });
      });
    });

    it("moves at most three agents in one pass", async () => {
      const { reopened } = await setUpBusy("a1", ago(120), { others: ["a2", "a3", "a4", "a5"] });
      expect(reopened).toHaveLength(3);
    });

    it("leaves an agent where it is when the other account has used 90% of its week", async () => {
      const { reopened } = await setUpBusy("fix-build", ago(120), { personalWeek: 90 });
      expect(reopened).toEqual([]);
    });

    it("leaves an agent idle for more than a day", async () => {
      const { reopened } = await setUpBusy("old-spike", ago(26 * 60));
      expect(reopened).toEqual([]);
    });

    it("leaves an agent used in the last hour", async () => {
      const { reopened } = await setUpBusy("review-pr", ago(10));
      expect(reopened).toEqual([]);
    });

    it("leaves an agent the user put there", async () => {
      const { store, reopened } = await setUpBusy("fix-build", ago(120), {
        bindings: { "fix-build": { accountId: MAIN, source: "user", at: openedAt } },
      });
      expect(reopened).toEqual([]);
      expect((await store.read()).bindings["fix-build"]).toMatchObject({ accountId: MAIN, source: "user" });
    });

    it("never moves an agent onto AWS Bedrock, even with paid API fallback on", async () => {
      const bedrock = {
        ...account("claude-bedrock", "bedrock", "managed"),
        auth: "api" as const,
        provider: "bedrock" as const,
        identity: "bedrock|eu-central-1|host",
      };
      const { store, reopened } = await setUpBusy("fix-build", ago(120), {
        accounts: [account(MAIN, "work", "main"), bedrock] as never,
        prefs: { paidApiFallback: true },
      });
      expect(reopened).toEqual([]);
      expect((await store.read()).sessions["fix-build"]?.accountId).toBe(MAIN);
    });

    describe("with a model's own limit on an account", () => {
      const FABLE = "claude-fable-5-2";
      const OPUS = "claude-opus-4-1";
      const SPARE = "claude-spare";
      const fableFull = { fable: { until: inFuture(), at: inPast(), source: "turn" as const } };
      // `personal` has the most room (20%) but its Fable window is full; `spare` reads 40%.
      const withFableFull = (spare: boolean) =>
        [
          account(MAIN, "work", "main"),
          { ...account(HELLO, "personal", "managed"), modelLimits: fableFull },
          ...(spare ? [account(SPARE, "spare", "managed")] : []),
        ] as unknown as StoredAccount[];

      it("moves a Fable agent to the account without that limit", async () => {
        const { store, reopened } = await setUpBusy("fix-build", ago(120), {
          accounts: withFableFull(true),
          usedBy: { [HELLO]: 20, [SPARE]: 40 },
          models: { "fix-build": FABLE },
        });
        expect(reopened).toEqual(["fix-build"]);
        expect((await store.read()).bindings["fix-build"]).toMatchObject({ accountId: SPARE, source: "auto" });
      });

      it("moves an Opus agent onto the account whose Fable window is full", async () => {
        const { store, reopened } = await setUpBusy("fix-build", ago(120), {
          accounts: withFableFull(true),
          usedBy: { [HELLO]: 20, [SPARE]: 40 },
          models: { "fix-build": OPUS },
        });
        expect(reopened).toEqual(["fix-build"]);
        expect((await store.read()).bindings["fix-build"]).toMatchObject({ accountId: HELLO, source: "auto" });
      });

      it("moves a later Opus agent when an earlier Fable agent has nowhere to go", async () => {
        const { store, reopened } = await setUpBusy("fable-agent", ago(120), {
          others: ["opus-agent"],
          accounts: withFableFull(false),
          models: { "fable-agent": FABLE, "opus-agent": OPUS },
        });
        expect(reopened).toEqual(["opus-agent"]);
        const state = await store.read();
        expect(state.sessions["fable-agent"]?.accountId).toBe(MAIN);
        expect(state.bindings["opus-agent"]).toMatchObject({ accountId: HELLO, source: "auto" });
      });

      it("moves a later Opus agent when an earlier Fable agent's only target would pass the gate", async () => {
        // `spare` is the only account with room for Fable, and its 75% reading would pass the gate with the agent.
        const { store, reopened } = await setUpBusy("fable-agent", ago(120), {
          others: ["opus-agent"],
          accounts: withFableFull(true),
          usedBy: { [HELLO]: 20, [SPARE]: 75 },
          models: { "fable-agent": FABLE, "opus-agent": OPUS },
        });
        expect(reopened).toEqual(["opus-agent"]);
        const state = await store.read();
        expect(state.sessions["fable-agent"]?.accountId).toBe(MAIN);
        expect(state.bindings["opus-agent"]).toMatchObject({ accountId: HELLO, source: "auto" });
      });
    });

    it("moves nothing with automatic switching off", async () => {
      const { reopened } = await setUpBusy("fix-build", ago(120), { prefs: { autoSwitch: false } });
      expect(reopened).toEqual([]);
    });

    it("moves nothing to an account that pending placements alone push past the gate", async () => {
      // `personal` reads 20% two hours in: projected 30%, and 70% with four agents just placed there.
      const { reopened } = await setUpBusy("fix-build", ago(120), { pending: 4 });
      expect(reopened).toEqual([]);
    });

    it("stops moving agents once the account they go to would reach the gate", async () => {
      const others = ["agent-2", "agent-3", "agent-4", "agent-5", "agent-6"];
      const { service, reopened } = await setUpBusy("fix-build", ago(120), { others, personal: 45 });
      // At 45% two hours in, personal projects to 67.5%, and the pass charges pending+1 for the
      // agent it is placing: the first move projects to 77.5% but a second would reach 87.5%,
      // past the 80% pace gate, so exactly one agent moves.
      expect(reopened).toEqual(["fix-build"]);
      const usage = (service as unknown as { usage: Map<string, Usage> }).usage.get(HELLO);
      const pending = pendingOn(service, HELLO);
      expect(pending).toBe(reopened.length);
      expect(paceScore(usage, pending, Date.now()).gated).toBe(false);
      expect(paceScore(usage, pending + 1, Date.now()).gated).toBe(true);
    });

    it("leaves an agent the user puts on the account during the pass", async () => {
      const relieving = (service: Service) => (service as unknown as { relieving: Set<string> }).relieving;
      const { store, reopened } = await setUpBusy("fix-build", ago(120), {
        // The pass reads the bindings before it lists agents, so this pick lands after that read.
        onList: async (service) => {
          if (relieving(service).size === 0) return;
          await (service as unknown as { store: StateStore }).store.update((draft) => {
            draft.bindings["fix-build"] = { accountId: MAIN, source: "user", at: openedAt };
          });
        },
      });
      expect(reopened).toEqual([]);
      expect((await store.read()).bindings["fix-build"]).toMatchObject({ accountId: MAIN, source: "user" });
    });

    it("moves nothing with spreading off", async () => {
      const { reopened } = await setUpBusy("fix-build", ago(120), { prefs: { balanceNewAgents: false } });
      expect(reopened).toEqual([]);
    });

    it("stops when spreading is turned off during the pass", async () => {
      const relieving = (service: Service) => (service as unknown as { relieving: Set<string> }).relieving;
      const { reopened } = await setUpBusy("fix-build", ago(120), {
        // The pass lists agents after its own preference check, so this turns spreading off mid-pass.
        onList: (service) => {
          if (relieving(service).size > 0)
            service.setPreferences(preferences.schema.parse({ autoSwitch: true, balanceNewAgents: false }));
        },
      });
      expect(reopened).toEqual([]);
    });

    it("leaves ChatGPT agents on a busy ChatGPT account", async () => {
      const CODEX_OTHER = "codex-other";
      const { service, store, paseo, reopened } = await setUpAgents(
        {
          accounts: [
            { ...account(CODEX_MAIN, "work", "main"), family: "codex" },
            { ...account(CODEX_OTHER, "personal", "managed"), family: "codex" },
          ] as never,
          defaults: { claude: null, codex: CODEX_MAIN, pi: null },
          sessions: { "fix-build": { accountId: CODEX_MAIN, family: "codex" as const, openedAt } },
        },
        [{ id: "fix-build", status: "idle", provider: "codex", updatedAt: ago(120) }],
        {
          codex: { usage: async (home: string | null) => (home ? reading(20) : reading(60)) } as Partial<FamilyAdapter>,
        },
      );
      service.setPreferences(
        preferences.schema.parse({ autoSwitch: true, balanceNewAgents: true, autoContinue: false }),
      );
      await service.view(paseo, true);
      await vi.waitFor(() => expect((service as unknown as { relieving: Set<string> }).relieving.size).toBe(0));
      expect(reopened).toEqual([]);
      expect((await store.read()).bindings["fix-build"]).toBeUndefined();
    });

    it("moves nothing when the other account would pass the gate too", async () => {
      const { reopened } = await setUpBusy("fix-build", ago(120), { personal: 75 });
      expect(reopened).toEqual([]);
    });
  });

  it("moves an agent whose last turn failed off an account it can't work on", async () => {
    const { service, store, paseo, reopened } = await setUpAgents(
      {
        accounts: [
          { ...account(MAIN, "marketing", "main"), limitedUntil: inFuture() },
          account(WORK, "work", "managed"),
        ] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { drifted: session(MAIN) },
        bindings: { drifted: { accountId: WORK, source: "user", at: openedAt } },
      },
      [{ id: "drifted", status: "error" }],
    );
    expect((await service.view(paseo)).agents.find((route) => route.agentId === "drifted")).toMatchObject({
      accountId: WORK,
      pendingAccountId: MAIN,
    });
    await service.alignSessions(paseo);
    expect(reopened).toEqual(["drifted"]);
    expect((await store.read()).sessions.drifted?.accountId).toBe(WORK);
  });

  it("leaves an agent on an account it can still work on, however it's routed now", async () => {
    // A reload cancels what the agent is doing (background helpers too), so nothing moves it unasked.
    const { service, store, paseo, reopened } = await setUpAgents(
      {
        accounts: [account(MAIN, "marketing", "main"), account(WORK, "work", "managed")] as never,
        defaults: { claude: WORK, codex: null, pi: null },
        sessions: { picked: session(MAIN), followed: session(MAIN) },
        bindings: { picked: { accountId: WORK, source: "user", at: openedAt } },
      },
      [
        { id: "picked", status: "idle" },
        { id: "followed", status: "idle" },
      ],
    );
    expect((await service.alignSessions(paseo)).reopened).toEqual([]);
    expect(reopened).toEqual([]);
    const { agents } = await service.view(paseo);
    expect(agents.find((route) => route.agentId === "picked")).toMatchObject({
      accountId: WORK,
      pendingAccountId: MAIN,
    });
    expect((await store.read()).sessions.followed?.accountId).toBe(MAIN);
  });

  it("waits for an agent's background work before moving it off an account it can't work on", async () => {
    const { service, store, paseo, reopened, agents } = await setUpAgents(
      {
        accounts: [
          { ...account(MAIN, "marketing", "main"), limitedUntil: inFuture() },
          account(WORK, "work", "managed"),
        ] as never,
        defaults: { claude: WORK, codex: null, pi: null },
        sessions: { working: session(MAIN) },
      },
      [{ id: "working", status: "idle", backgroundWork: 1 }],
    );
    await service.alignSessions(paseo);
    expect(reopened).toEqual([]);
    expect((await store.read()).sessions.working?.accountId).toBe(MAIN);

    required(agents[0]).backgroundWork.count = 0;
    await service.alignSessions(paseo);
    expect(reopened).toEqual(["working"]);
    expect((await store.read()).sessions.working?.accountId).toBe(WORK);
  });

  it("doesn't wait for background work when an agent is switched by hand or fails over at a limit", async () => {
    // A dev server can run for hours: only moves nobody asked for wait for it.
    const { service, store, paseo, context, reopened } = await setUpAgents(
      {
        accounts: [account(MAIN, "marketing", "main"), account(WORK, "work", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { picked: session(MAIN), failing: session(MAIN) },
      },
      [
        { id: "picked", status: "idle", backgroundWork: 1 },
        { id: "failing", status: "idle", backgroundWork: 1 },
      ],
    );
    await service.setAgentAccount(paseo, "picked", WORK);
    expect(reopened).toEqual(["picked"]);
    expect((await store.read()).sessions.picked?.accountId).toBe(WORK);

    await service.onTurnEnded(
      {
        agent: { id: "failing", provider: "claude" },
        turnId: null,
        outcome: { kind: "failed", error: { message: "limit" } },
      } as never,
      context,
    );
    expect(reopened).toEqual(["picked", "failing"]);
    expect((await store.read()).sessions.failing?.accountId).toBe(WORK);
  });

  it("carries an agent on at a limit once the move that had it is done, background work and all", async () => {
    const { service, store, context, reopened } = await setUpAgents(
      {
        accounts: [account(MAIN, "marketing", "main"), account(WORK, "work", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { failing: session(MAIN) },
      },
      [{ id: "failing", status: "idle", backgroundWork: 1 }],
    );
    // Alignment has the agent (looking it over, say) as its turn ends at the limit.
    const release = required(
      (service as unknown as { tryClaim(agentId: string): (() => void) | null }).tryClaim("failing"),
    );
    const ended = service.onTurnEnded(
      {
        agent: { id: "failing", provider: "claude" },
        turnId: null,
        outcome: { kind: "failed", error: { message: "limit" } },
      } as never,
      context,
    );
    await vi.waitFor(async () =>
      expect((await store.read()).accounts.find((entry) => entry.id === MAIN)?.limitedUntil).not.toBeNull(),
    );
    expect(reopened).toEqual([]);
    release();
    await ended;
    expect(reopened).toEqual(["failing"]);
    expect((await store.read()).sessions.failing?.accountId).toBe(WORK);
  });

  it("leaves an agent alone when the move alignment was about to finish was dropped meanwhile", async () => {
    const { service, store, paseo, reopened } = await setUpAgents(
      {
        accounts: [account(MAIN, "marketing", "main"), account(WORK, "work", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { serving: session(MAIN) },
        bindings: { serving: { accountId: WORK, source: "user", at: openedAt } },
      },
      [{ id: "serving", status: "idle", backgroundWork: 1 }],
    );
    // As when alignment reaches an agent whose waiting move a turn end has just dropped.
    await (
      service as unknown as {
        finishDeferred(paseo: unknown, agentId: string, family: string, polled: boolean): Promise<void>;
      }
    ).finishDeferred(paseo, "serving", "claude", true);
    expect(reopened).toEqual([]);
    expect((await store.read()).sessions.serving?.accountId).toBe(MAIN);
  });

  it("doesn't promise a move left for the turn that will be dropped when it ends", async () => {
    const { service, paseo } = await setUpAgents(
      {
        accounts: [account(MAIN, "marketing", "main"), account(WORK, "work", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { busy: session(MAIN) },
        bindings: { busy: { accountId: WORK, source: "user", at: openedAt } },
      },
      [{ id: "busy", status: "running" }],
    );
    // Left by alignment for the turn, though the agent's account works: it's dropped at the turn's end.
    (service as unknown as { deferred: Map<string, { row: null; unattended: boolean }> }).deferred.set("busy", {
      row: null,
      unattended: true,
    });
    expect((await service.view(paseo)).agents.find((route) => route.agentId === "busy")?.waiting).toBe("restart");
    // One the user asked for still happens when the turn ends.
    (service as unknown as { deferred: Map<string, { row: null; unattended: boolean }> }).deferred.set("busy", {
      row: null,
      unattended: false,
    });
    expect((await service.view(paseo)).agents.find((route) => route.agentId === "busy")?.waiting).toBe("turn");
  });

  it("leaves an idle agent pinned past the limit after the pass listed it", async () => {
    const { service, store, context, reopened } = await setUpAgents(
      {
        accounts: [account(MAIN, "marketing", "main"), account(WORK, "work", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { failing: session(MAIN), quiet: session(MAIN) },
      },
      [
        { id: "failing", status: "idle" },
        { id: "quiet", status: "idle" },
      ],
    );
    service.setPreferences(
      preferences.schema.parse({ autoSwitch: true, autoContinue: false, moveAgentsOnDefaultChange: false }),
    );
    const pass = vi.spyOn(service as unknown as { moveIdleAgentsOff: () => Promise<void> }, "moveIdleAgentsOff");
    // The pin lands after the pass built its list, while it reads the agent's last turn.
    vi.spyOn(
      service as unknown as { lastTurnHitLimit: (paseo: unknown, id: string) => Promise<boolean> },
      "lastTurnHitLimit",
    ).mockImplementation(async (_paseo, id) => {
      if (id === "quiet") {
        await store.update((draft) => {
          draft.bindings.quiet = { accountId: MAIN, source: "user", at: new Date().toISOString(), allowLimited: true };
        });
      }
      return false;
    });
    await service.onTurnEnded(
      {
        agent: { id: "failing", provider: "claude" },
        turnId: null,
        outcome: { kind: "failed", error: { message: "limit" } },
      } as never,
      context,
    );
    await vi.waitFor(() => expect(pass).toHaveBeenCalled());
    await required(pass.mock.results[0]).value;
    expect(reopened).not.toContain("quiet");
    const state = await store.read();
    expect(state.sessions.quiet?.accountId).toBe(MAIN);
    expect(state.bindings.quiet).toMatchObject({ accountId: MAIN, allowLimited: true });
  });

  it("leaves idle agents alone while the account at its limit has a banked reset, which comes before Bedrock", async () => {
    const bedrock = {
      ...account("claude-bedrock", "bedrock", "managed"),
      auth: "api" as const,
      provider: "bedrock" as const,
      identity: "bedrock|eu-central-1|host",
    };
    const withReset: UsageRead = {
      fetchedAt: new Date().toISOString(),
      windows: [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: inFuture() }],
      error: null,
      cached: false,
      credits: null,
      resets: { available: 1, usableNow: true, blockedReason: null, expiresAt: null, refills: [], label: null },
    } as never;
    const { service, context, reopened } = await setUpAgents(
      {
        accounts: [account(MAIN, "marketing", "main"), bedrock] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { failing: session(MAIN), quiet: session(MAIN) },
        // The user chose to keep this one at the limit.
        bindings: {
          failing: { accountId: MAIN, source: "user", at: new Date().toISOString(), allowLimited: true },
        } as never,
      },
      [
        { id: "failing", status: "idle" },
        { id: "quiet", status: "idle" },
      ],
      {
        claude: {
          usage: async () => withReset,
          redeemReset: async () => ({ outcome: "reset", message: "Limits reset.", left: 0 }),
        } as never,
      },
    );
    service.setPreferences(
      preferences.schema.parse({
        autoSwitch: true,
        autoContinue: false,
        moveAgentsOnDefaultChange: false,
        paidApiFallback: true,
        autoRedeem: true,
      }),
    );
    (service as unknown as { usage: Map<string, UsageRead> }).usage.set(MAIN, withReset);
    const pass = vi.spyOn(service as unknown as { moveIdleAgentsOff: () => Promise<void> }, "moveIdleAgentsOff");
    await service.onTurnEnded(
      {
        agent: { id: "failing", provider: "claude" },
        turnId: null,
        outcome: { kind: "failed", error: { message: "limit" } },
      } as never,
      context,
    );
    await vi.waitFor(() => expect(pass).toHaveBeenCalled());
    await required(pass.mock.results[0]).value;
    expect(reopened).toEqual([]);
  });

  it("leaves an agent with background work when moving idle agents off an account at its limit", async () => {
    const { service, store, paseo, context, reopened } = await setUpAgents(
      {
        accounts: [account(MAIN, "marketing", "main"), account(WORK, "work", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { failing: session(MAIN), quiet: session(MAIN), serving: session(MAIN) },
      },
      [
        { id: "failing", status: "idle" },
        // Looked at first, so it's been passed over by the time "quiet" moves.
        { id: "serving", status: "idle", backgroundWork: 1 },
        { id: "quiet", status: "idle" },
      ],
    );
    service.setPreferences(
      preferences.schema.parse({ autoSwitch: true, autoContinue: false, moveAgentsOnDefaultChange: false }),
    );
    await service.onTurnEnded(
      {
        agent: { id: "failing", provider: "claude" },
        turnId: null,
        outcome: { kind: "failed", error: { message: "limit" } },
      } as never,
      context,
    );
    await vi.waitFor(() => expect(reopened).toContain("quiet"));
    expect(reopened).not.toContain("serving");
    const state = await store.read();
    expect(state.sessions.serving?.accountId).toBe(MAIN);
    // Passed over, not pinned to the next account and left waiting: alignment moves it once its work stops.
    expect(state.bindings.serving).toBeUndefined();
    expect((await service.view(paseo)).agents.find((route) => route.agentId === "serving")?.waiting).toBe("background");
  });

  it("moves a later Opus agent off an account at its limit when an earlier Fable agent has nowhere to go", async () => {
    const { service, store, context, reopened } = await setUpAgents(
      {
        accounts: [
          account(MAIN, "marketing", "main"),
          // The only other account has no Fable room, so a Fable agent can't go anywhere.
          {
            ...account(WORK, "work", "managed"),
            modelLimits: { fable: { until: inFuture(), at: inPast(), source: "turn" as const } },
          },
        ] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { failing: session(MAIN), "fable-agent": session(MAIN), "opus-agent": session(MAIN) },
      },
      [
        { id: "failing", status: "idle", model: "claude-opus-4-1" },
        // Listed first, so the pass meets it before "opus-agent".
        { id: "fable-agent", status: "idle", model: "claude-fable-5-2" },
        { id: "opus-agent", status: "idle", model: "claude-opus-4-1" },
      ],
    );
    service.setPreferences(
      preferences.schema.parse({ autoSwitch: true, autoContinue: false, moveAgentsOnDefaultChange: false }),
    );
    await service.onTurnEnded(
      {
        agent: { id: "failing", provider: "claude" },
        turnId: null,
        outcome: { kind: "failed", error: { message: "limit" } },
      } as never,
      context,
    );
    await vi.waitFor(() => expect(reopened).toContain("opus-agent"));
    expect(reopened).not.toContain("fable-agent");
    await vi.waitFor(async () => expect((await store.read()).sessions["opus-agent"]?.accountId).toBe(WORK));
    expect((await store.read()).sessions["fable-agent"]?.accountId).toBe(MAIN);
  });

  it("keeps a deferred move waiting for background work only when nobody asked for it", async () => {
    const { service, store, paseo, context, reopened, agents } = await setUpAgents(
      {
        accounts: [
          { ...account(MAIN, "marketing", "main"), limitedUntil: inFuture() },
          account(WORK, "work", "managed"),
          account("claude-spare", "spare", "managed"),
        ] as never,
        defaults: { claude: WORK, codex: null, pi: null },
        sessions: { drifted: session(MAIN), picked: session(WORK) },
      },
      [
        { id: "drifted", status: "running" },
        { id: "picked", status: "running" },
      ],
    );
    // Alignment's move waits for the turn; the turn ends with a dev server still running.
    expect((await service.alignSessions(paseo)).deferred).toEqual(["drifted"]);
    required(agents[0]).status = "idle";
    required(agents[0]).backgroundWork.count = 1;
    await service.onTurnEnded(
      {
        agent: { id: "drifted", provider: "claude" },
        turnId: null,
        outcome: { kind: "completed" },
      } as never,
      context,
    );
    expect(reopened).toEqual([]);

    // A switch the user asked for waits for the turn, and once alignment finds it idle, not for background work.
    await service.setAgentAccount(paseo, "picked", "claude-spare");
    expect(reopened).toEqual([]);
    required(agents[1]).status = "idle";
    required(agents[1]).backgroundWork.count = 1;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 5_000); // past the daemon's cached list of agents
      await service.alignSessions(paseo);
    } finally {
      vi.useRealTimers();
    }
    expect(reopened).toEqual(["picked"]);
    expect((await store.read()).sessions.picked?.accountId).toBe("claude-spare");
  });

  it("says when each pending move happens", async () => {
    const limited = await setUpAgents(
      {
        accounts: [
          { ...account(MAIN, "marketing", "main"), limitedUntil: inFuture() },
          account(WORK, "work", "managed"),
        ] as never,
        defaults: { claude: WORK, codex: null, pi: null },
        sessions: { idle: session(MAIN), working: session(MAIN), busy: session(MAIN) },
      },
      [
        { id: "idle", status: "idle" },
        { id: "working", status: "idle", backgroundWork: 2 },
        { id: "busy", status: "running", backgroundWork: 2 },
      ],
    );
    // Off a limited account, alignment moves it once it's idle, its background work stops, or its turn ends.
    const off = Object.fromEntries(
      (await limited.service.view(limited.paseo)).agents.map((route) => [route.agentId, route.waiting]),
    );
    expect(off).toEqual({ idle: "idle", working: "background", busy: "turn" });

    // Off an account that still works, nothing moves it unasked: it moves when its session next starts.
    const working = await setUpAgents(
      {
        accounts: [account(MAIN, "marketing", "main"), account(WORK, "work", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { picked: session(MAIN), busy: session(MAIN) },
        bindings: {
          picked: { accountId: WORK, source: "user", at: openedAt },
          busy: { accountId: WORK, source: "user", at: openedAt },
        },
      },
      [
        { id: "picked", status: "idle" },
        { id: "busy", status: "running", backgroundWork: 1 },
      ],
    );
    // Nothing moves either when the turn ends, so not "when its current turn ends".
    const later = (await working.service.view(working.paseo)).agents;
    expect(later).toEqual([
      expect.objectContaining({ agentId: "picked", pendingAccountId: MAIN, waiting: "restart" }),
      expect.objectContaining({ agentId: "busy", pendingAccountId: MAIN, waiting: "restart" }),
    ]);
  });

  it("moves an agent whose last turn failed when it's switched", async () => {
    // A failed turn leaves the agent in "error" with its session still open: its next message goes to
    // that session as it is, so only a reload moves it.
    const { service, store, paseo, reopened } = await setUpAgents(
      {
        accounts: [account(MAIN, "marketing", "main"), account(WORK, "work", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { failed: session(MAIN) },
      },
      [{ id: "failed", status: "error" }],
    );
    const summary = await service.setAgentAccount(paseo, "failed", WORK);
    expect(summary.reopened).toEqual(["failed"]);
    expect(reopened).toEqual(["failed"]);
    expect((await store.read()).sessions.failed?.accountId).toBe(WORK);
  });

  it("keeps each open agent that follows the default on the account it runs on, and nothing else", async () => {
    const { service, store, paseo, reopened } = await setUpAgents(
      {
        accounts: [
          account(MAIN, "marketing", "main"),
          account(WORK, "work", "managed"),
          account(HELLO, "hello", "managed"),
        ] as never,
        defaults: { claude: WORK, codex: null, pi: null },
        bindings: { chosen: { accountId: MAIN, source: "user", at: openedAt } },
        sessions: {
          idle: session(WORK),
          busy: session(WORK),
          chosen: session(MAIN),
          closed: session(WORK),
          there: session(HELLO),
        },
      },
      [
        { id: "idle", status: "idle" },
        { id: "busy", status: "running" },
        { id: "unrouted", status: "idle" }, // opened before Paseo Subscriptions routed anything, so on the CLI login
        { id: "chosen", status: "idle" },
        { id: "closed", status: "closed" },
        { id: "there", status: "idle" }, // already on the new default
        { id: "chatgpt", status: "idle", provider: "codex" }, // a Claude default isn't its concern
      ],
    );

    expect(await service.setDefault(paseo, HELLO)).toEqual(NOTHING_MOVED);
    expect(reopened).toEqual([]);
    const state = await store.read();
    expect(state.defaults.claude).toBe(HELLO);
    const { bindings } = state;
    expect(state.sessions.busy?.accountId).toBe(WORK);
    expect(bindings.idle).toMatchObject({ accountId: WORK, source: "auto" });
    expect(bindings.busy).toMatchObject({ accountId: WORK, source: "auto" });
    expect(bindings.unrouted).toMatchObject({ accountId: MAIN, source: "auto" });
    expect(bindings.chosen).toMatchObject({ accountId: MAIN, source: "user" });
    expect(bindings.closed).toBeUndefined();
    expect(bindings.there).toBeUndefined();
    expect(bindings.chatgpt).toBeUndefined();

    // Kept agents read as pinned, so their account button offers "Follow default"; the rest follow it.
    const routes = new Map((await service.view(paseo)).agents.map((route) => [route.agentId, route]));
    expect(routes.get("idle")).toMatchObject({ accountId: WORK, pinned: true, pendingAccountId: null });
    expect(routes.get("closed")).toMatchObject({ accountId: HELLO, pinned: false });
    expect(routes.get("there")).toMatchObject({ accountId: HELLO, pinned: false });
  });

  it("moves an agent whose account it can't stay on, as it would with the switch on", async () => {
    const cases: Array<[string, Partial<StoredAccount> | null]> = [
      ["at its limit", { limitedUntil: inFuture(), limitKind: "window" }],
      ["signed out", { signedIn: false }],
      ["disabled", { disabled: true }],
      ["removed", null],
    ];
    for (const [why, work] of cases) {
      const { service, store, paseo, reopened } = await setUpAgents(
        {
          accounts: [
            account(MAIN, "marketing", "main"),
            ...(work ? [{ ...account(WORK, "work", "managed"), ...work }] : []),
            account(HELLO, "hello", "managed"),
          ] as never,
          defaults: { claude: MAIN, codex: null, pi: null },
          bindings: {},
          sessions: { stuck: session(WORK), fine: session(MAIN) },
        },
        [
          { id: "stuck", status: "idle" },
          { id: "fine", status: "idle" },
        ],
      );
      // Without automatic switching, changing the default is how a stuck agent gets out.
      service.setPreferences({ ...KEEP, autoSwitch: false });
      expect(await service.setDefault(paseo, HELLO), why).toEqual({ ...NOTHING_MOVED, reopened: ["stuck"] });
      expect(reopened, why).toEqual(["stuck"]);
      const state = await store.read();
      expect(state.sessions.stuck?.accountId, why).toBe(HELLO);
      expect(state.bindings.stuck, why).toBeUndefined();
      expect(state.bindings.fine, why).toMatchObject({ accountId: MAIN, source: "auto" });
    }
  });

  it("moves a Fable agent off an account whose Fable window is full, and keeps an Opus agent there", async () => {
    const { service, store, paseo, reopened } = await setUpAgents(
      {
        accounts: [
          account(MAIN, "marketing", "main"),
          {
            ...account(WORK, "work", "managed"),
            modelLimits: { fable: { until: inFuture(), at: inPast(), source: "turn" as const } },
          },
          account(HELLO, "hello", "managed"),
        ] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        bindings: {},
        sessions: { "fable-agent": session(WORK), "opus-agent": session(WORK) },
      },
      [
        { id: "fable-agent", status: "idle", model: "claude-fable-5-2" },
        { id: "opus-agent", status: "idle", model: "claude-opus-4-1" },
      ],
    );
    service.setPreferences(KEEP);
    expect(await service.setDefault(paseo, HELLO)).toEqual({ ...NOTHING_MOVED, reopened: ["fable-agent"] });
    expect(reopened).toEqual(["fable-agent"]);
    const state = await store.read();
    expect(state.sessions["fable-agent"]?.accountId).toBe(HELLO);
    expect(state.bindings["fable-agent"]).toBeUndefined();
    // The Opus agent can stay on `work`, so it is kept there, as it would be without the limit.
    expect(state.bindings["opus-agent"]).toMatchObject({ accountId: WORK, source: "auto" });
    expect(state.sessions["opus-agent"]?.accountId).toBe(WORK);
  });

  it("changes nothing when the account is already the default", async () => {
    const accounts = [account(MAIN, "marketing", "main"), account(WORK, "work", "managed")] as never;
    const agents = [
      { id: "idle", status: "idle" },
      { id: "busy", status: "running" },
    ];
    for (const prefs of [KEEP, preferences.schema.parse({})]) {
      const { service, store, paseo, reopened } = await setUpAgents(
        {
          accounts,
          defaults: { claude: WORK, codex: null, pi: null },
          bindings: {},
          sessions: { idle: session(WORK), busy: session(WORK) },
        },
        agents,
      );
      service.setPreferences(prefs);
      expect(await service.setDefault(paseo, WORK)).toEqual(NOTHING_MOVED);
      expect((await store.read()).bindings).toEqual({});
      expect(reopened).toEqual([]);
    }

    // Until another account is chosen, the CLI login is the default.
    const { service, store, paseo, reopened } = await setUpAgents(
      {
        accounts,
        defaults: { claude: null, codex: null, pi: null },
        bindings: {},
        sessions: { idle: session(MAIN), busy: session(MAIN) },
      },
      agents,
    );
    expect(await service.setDefault(paseo, MAIN)).toEqual(NOTHING_MOVED);
    const state = await store.read();
    expect(state.defaults.claude).toBe(MAIN);
    expect(state.bindings).toEqual({});
    expect(reopened).toEqual([]);
  });

  it("keeps an agent whose session is still being routed on the account it opens on", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let preparing = false;
    const { service, store, paseo, context, reopened } = await setUpAgents(
      {
        accounts: [
          account(MAIN, "marketing", "main"),
          account(WORK, "work", "managed"),
          account(HELLO, "hello", "managed"),
        ] as never,
        defaults: { claude: WORK, codex: null, pi: null },
      },
      [{ id: "starting", status: "initializing" }],
      {
        claude: {
          prepareHome: async () => {
            if (preparing) return;
            preparing = true;
            await gate;
          },
        },
      },
    );
    // Routed by the old default, but it hasn't recorded where it opens yet.
    const opening = service.onSessionOpen(
      { agentId: "starting", provider: "claude", reason: "create", purpose: "interactive", env: {} } as never,
      context,
    );
    await vi.waitFor(() => expect(preparing).toBe(true));
    // A history session opened for the same agent meanwhile mustn't hide the one still being routed.
    await service.onSessionOpen(
      { agentId: "starting", provider: "claude", reason: "resume", purpose: "history", env: {} } as never,
      context,
    );
    const changing = service.setDefault(paseo, HELLO);
    await vi.waitFor(async () => expect((await store.read()).defaults.claude).toBe(HELLO));
    release();
    const [summary, opened] = await Promise.all([changing, opening]);

    expect(opened?.env).toMatchObject({ CLAUDE_CONFIG_DIR: join(tmpdir(), WORK) });
    const state = await store.read();
    expect(state.sessions.starting?.accountId).toBe(WORK);
    expect(state.bindings.starting).toMatchObject({ accountId: WORK, source: "auto" });
    expect(summary.reopened).toEqual([]);
    expect(reopened).toEqual([]);
  });

  it("leaves agents that are only starting now to the new default", async () => {
    let release = () => {};
    let gate: Promise<void> | undefined;
    let reloading: Promise<unknown> | undefined;
    const { service, store, paseo, reopened } = await setUpAgents(
      {
        accounts: [
          account(MAIN, "marketing", "main"),
          account(WORK, "work", "managed"),
          account(HELLO, "hello", "managed"),
        ] as never,
        defaults: { claude: WORK, codex: null, pi: null },
        bindings: {},
        sessions: { reloading: session(WORK) },
      },
      [
        { id: "fresh", status: "initializing" }, // listed before Paseo asked Paseo Subscriptions where to open it
        { id: "reloading", status: "idle" },
      ],
      {
        claude: { prepareHome: async () => gate },
        // Paseo reloads this one after the default changed, while the open agents are being listed.
        onList: async (service, context) => {
          // The service also lists agents as it attaches, before the default changes.
          if ((await store.read()).defaults.claude !== HELLO) return;
          reloading ??= service.onSessionOpen(
            { agentId: "reloading", provider: "claude", reason: "refresh", purpose: "interactive", env: {} } as never,
            context,
          );
        },
      },
    );
    await service.onSessionOpen(
      { agentId: "reloading", provider: "claude", reason: "resume", purpose: "interactive", env: {} } as never,
      { paseo } as never,
    );
    gate = new Promise<void>((resolve) => (release = resolve));
    expect(await service.setDefault(paseo, HELLO)).toEqual(NOTHING_MOVED);
    release();
    await reloading;
    const state = await store.read();
    expect(state.sessions.reloading?.accountId).toBe(HELLO);
    expect(state.bindings.reloading).toBeUndefined();
    expect(state.bindings.fresh).toBeUndefined();
    expect(reopened).toEqual([]);
  });

  it("keeps open agents on the CLI login when the first default is chosen", async () => {
    const { service, store, paseo, reopened } = await setUpAgents(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: null, codex: null, pi: null },
        sessions: { routed: session(MAIN) },
      },
      [
        { id: "routed", status: "idle" },
        { id: "unrouted", status: "running" },
      ],
    );
    await service.setDefault(paseo, HELLO);
    const state = await store.read();
    expect(state.defaults.claude).toBe(HELLO);
    expect(state.bindings.routed).toMatchObject({ accountId: MAIN, source: "auto" });
    expect(state.bindings.unrouted).toMatchObject({ accountId: MAIN, source: "auto" });
    expect(reopened).toEqual([]);
  });

  it("still moves a kept agent when its account hits a limit", async () => {
    const { service, store, reopened, notes, limitTurn } = await setUp(stateWithLiveAgent(), () => ({
      kind: "window",
      resetsAt: inFuture(),
      message: "You've hit your session limit",
    }));
    service.setPreferences(KEEP);
    await service.setDefault(fakePaseo().paseo as never, HELLO);
    expect((await store.read()).bindings[AGENT]).toMatchObject({ accountId: MAIN, source: "auto" });

    await limitTurn();
    const state = await store.read();
    expect(state.bindings[AGENT]).toMatchObject({ accountId: HELLO, source: "auto" });
    expect(state.sessions[AGENT]?.accountId).toBe(HELLO);
    expect(reopened).toEqual([AGENT]);
    expect(notes.at(-1)).toMatchObject({ from: "marketing", to: "hello", outcome: "switched" });
  });

  it("moves a kept agent to the new default when asked to follow it", async () => {
    const { service, store, reopened } = await setUp(stateWithLiveAgent(), () => ({
      kind: "window",
      resetsAt: inFuture(),
      message: "",
    }));
    service.setPreferences(KEEP);
    const paseo = fakePaseo().paseo as never;
    await service.setDefault(paseo, HELLO);
    expect(reopened).toEqual([]);

    await service.setAgentAccount(paseo, AGENT, null); // "Follow default" and `/account default`
    const state = await store.read();
    expect(state.bindings[AGENT]).toBeUndefined();
    expect(state.sessions[AGENT]?.accountId).toBe(HELLO);
    expect(reopened).toEqual([AGENT]);
  });

  it("pins ChatGPT threads as before, since they can't move either way", async () => {
    const codex = (id: string, label: string, kind: "main" | "managed") => ({
      ...account(id, label, kind),
      family: "codex",
    });
    const { service, store, paseo, reopened } = await setUpAgents(
      {
        accounts: [codex(CODEX_MAIN, "chatgpt", "main"), codex("codex-work", "work", "managed")] as never,
        defaults: { claude: null, codex: CODEX_MAIN, pi: null },
        sessions: { thread: { accountId: CODEX_MAIN, family: "codex", openedAt } },
      },
      [
        { id: "thread", status: "idle", provider: "codex" },
        { id: "archived", status: "closed", provider: "codex", archived: true },
      ],
    );
    await service.setDefault(paseo, "codex-work");
    const { bindings } = await store.read();
    expect(bindings.thread).toMatchObject({ accountId: CODEX_MAIN, source: "thread" });
    expect(bindings.archived).toMatchObject({ accountId: CODEX_MAIN, source: "thread" });
    expect(reopened).toEqual([]);
  });

  it("doesn't let alignment move open agents before they're kept", async () => {
    // The new default is in place while a session still being routed holds up keeping the open
    // agents, for up to 5 s. An alignment pass then would take them for agents that follow it.
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let preparing = false;
    const { service, store, paseo, context, reopened } = await setUpAgents(
      {
        accounts: [
          account(MAIN, "marketing", "main"),
          account(WORK, "work", "managed"),
          account(HELLO, "hello", "managed"),
        ] as never,
        defaults: { claude: WORK, codex: null, pi: null },
        bindings: {},
        sessions: { idle: session(WORK) },
      },
      [
        { id: "starting", status: "initializing" },
        { id: "idle", status: "idle" },
      ],
      {
        claude: {
          prepareHome: async () => {
            if (preparing) return;
            preparing = true;
            await gate;
          },
        },
      },
    );
    const opening = service.onSessionOpen(
      { agentId: "starting", provider: "claude", reason: "create", purpose: "interactive", env: {} } as never,
      context,
    );
    await vi.waitFor(() => expect(preparing).toBe(true));
    const changing = service.setDefault(paseo, HELLO);
    await vi.waitFor(async () => expect((await store.read()).defaults.claude).toBe(HELLO));
    expect(await service.alignSessions(paseo)).toEqual(NOTHING_MOVED);
    release();
    await Promise.all([changing, opening]);

    expect(reopened).toEqual([]);
    expect((await store.read()).bindings.idle).toMatchObject({ accountId: WORK, source: "auto" });
  });
});

describe("a limit hit while the agent is being moved", () => {
  const openedAt = "2026-09-23T07:00:00.000Z";
  const OTHER = "agent-2";
  const state = (bindings: StoredState["bindings"] = {}) => ({
    accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    bindings,
    sessions: { [AGENT]: { accountId: MAIN, family: "claude" as const, openedAt } },
  });
  const hit = (): LimitHit => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" });
  const limitedUntil = async (store: StateStore, id: string) =>
    (await store.read()).accounts.find((entry) => entry.id === id)?.limitedUntil ?? null;

  it("records the limit on the account the turn ran on, and leaves the agent where it went meanwhile", async () => {
    let moveAway = async () => {};
    const { store, reopened, notes, limitTurn } = await setUp(state(), hit, {
      recent: async () => {
        await moveAway(); // the user picked hello while the turn's timeline was being read
        return { entries: [] };
      },
    });
    moveAway = async () => {
      await store.update((draft) => {
        draft.bindings[AGENT] = { accountId: HELLO, source: "user", at: new Date().toISOString() };
        draft.sessions[AGENT] = { accountId: HELLO, family: "claude", openedAt: new Date().toISOString() };
      });
    };
    await limitTurn();
    expect(await limitedUntil(store, MAIN)).not.toBeNull();
    expect(await limitedUntil(store, HELLO)).toBeNull();
    expect(reopened).toEqual([]);
    expect(notes).toEqual([]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("records the limit when another move has the agent, and leaves the agent where that move put it", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started = () => {};
    const reloading = new Promise<void>((resolve) => (started = resolve));
    const { service, store, reopened, paseo, limitTurn } = await setUp(state(), hit, {
      reloading: () => {
        started();
        return gate;
      },
    });
    const moving = service.setAgentAccount(paseo as never, AGENT, HELLO);
    await reloading;
    // Recorded at once; failover waits for the move, then finds the agent already moved.
    const limiting = limitTurn();
    await vi.waitFor(async () => expect(await limitedUntil(store, MAIN)).not.toBeNull());
    release();
    expect((await moving).reopened).toEqual([AGENT]);
    await limiting;
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("leaves the other idle agents on an account a reset refilled just before the limit came in", async () => {
    const { service, store, reopened, paseo, startTurn, failTurn } = await setUp(
      {
        ...state(),
        sessions: {
          [AGENT]: { accountId: MAIN, family: "claude", openedAt },
          [OTHER]: { accountId: MAIN, family: "claude", openedAt },
        },
      },
      hit,
      { claude: { redeemReset: async () => ({ outcome: "reset", message: "Limits reset", left: 0 }) } },
    );
    const agent = required((await paseo.agents.ref().refresh()).agent);
    const other = { ...agent, id: OTHER };
    paseo.agents.list = async () => ({
      entries: [{ agent }, { agent: other }],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    const { ref } = paseo.agents;
    paseo.agents.ref = ((id: string) => {
      const handle = ref();
      return { ...handle, refresh: async () => ({ agent: id === OTHER ? other : agent }) };
    }) as typeof ref;
    await startTurn();
    expect((await redeemNow(service, paseo, MAIN)).outcome).toBe("reset");
    const moveIdle = vi.spyOn(service as unknown as { moveIdleAgentsOff(): Promise<void> }, "moveIdleAgentsOff");
    await failTurn();
    await Promise.all(moveIdle.mock.results.map(({ value }) => value));
    expect(reopened).toEqual([]);
    expect(await limitedUntil(store, MAIN)).toBeNull();
    expect((await store.read()).sessions[OTHER]?.accountId).toBe(MAIN);
  });
});

describe("using a reset for a stopped agent", () => {
  const openedAt = "2026-09-23T07:00:00.000Z";
  const state = () => ({
    accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: { [AGENT]: { accountId: MAIN, family: "claude" as const, openedAt } },
  });
  const hit = (): LimitHit => ({ kind: "window", resetsAt: inFuture(), message: "" });
  const reset = { redeemReset: async () => ({ outcome: "reset" as const, message: "Limits reset.", left: 0 }) };

  it("carries on an agent whose last turn stopped at the limit", async () => {
    const { service, paseo, sent } = await setUp(state(), hit, {
      claude: reset,
      recent: inTurn("t", { type: "assistant_message", text: "You've hit your session limit · resets 3pm" }),
      detectLimit: detectClaudeLimit,
    });
    const ref = paseo.agents.ref;
    const send = vi.fn(ref().send);
    paseo.agents.ref = (id) => ({ ...ref(id), send });
    expect(await redeemNow(service, paseo, MAIN, AGENT)).toMatchObject({ outcome: "reset", continued: true });
    expect(sent).toHaveLength(1);
    // The send carries a messageId derived from the stopped turn, so a retried send is deduped by the host.
    expect(send).toHaveBeenCalledExactlyOnceWith(preferences.schema.parse({}).continuePrompt, {
      activeTurnBehavior: "queue",
      messageId: expect.stringMatching(/^zerosub-handoff-continue-\d+$/),
    });
  });

  it("notes a repeated reset continuation once, under the same timeline id", async () => {
    const { service, paseo } = await setUp(state(), hit, {
      claude: reset,
      recent: inTurn("t", { type: "assistant_message", text: "You've hit your session limit · resets 3pm" }),
      detectLimit: detectClaudeLimit,
    });
    await service.onTurnStarted({ id: AGENT, provider: "claude" }, { paseo } as never);
    const ids: Array<string | undefined> = [];
    const realRef = paseo.agents.ref;
    paseo.agents.ref = (id?: string) => ({
      ...realRef(id),
      timeline: {
        ...realRef(id).timeline,
        append: async (item: { id?: string; data?: unknown }) => void ids.push(item.id),
      },
    });
    const ask = (
      service as unknown as {
        continueAfterReset(
          p: unknown,
          a: string,
          ac: unknown,
          d: string,
          t: number | undefined,
          at: number,
        ): Promise<boolean>;
      }
    ).continueAfterReset.bind(service);
    const store = (service as unknown as { store: { read(): Promise<StoredState> } }).store;
    const account = (await store.read()).accounts.find((entry) => entry.id === MAIN) as never;
    const turn = (service as unknown as { turnAt: Map<string, number> }).turnAt.get(AGENT);
    const askedAt = Date.now();
    expect(await ask(paseo, AGENT, account, "Limits reset.", turn, askedAt)).toBe(true);
    // A restart forgets the in-memory continue claim; the same ask replayed must note the same row.
    (service as unknown as { continuedTurns: Map<string, number> }).continuedTurns.delete(AGENT);
    expect(await ask(paseo, AGENT, account, "Limits reset.", turn, askedAt)).toBe(true);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  it("retries the continue prompt after a failed send, under the same message id", async () => {
    const { service, paseo, sent } = await setUp(state(), hit, {
      claude: reset,
      recent: inTurn("t", { type: "assistant_message", text: "You've hit your session limit · resets 3pm" }),
      detectLimit: detectClaudeLimit,
    });
    await service.onTurnStarted({ id: AGENT, provider: "claude" }, { paseo } as never);
    const carryOn = (
      service as unknown as { carryOn(p: unknown, a: string, t: number | undefined): Promise<boolean> }
    ).carryOn.bind(service);
    const turn = (service as unknown as { turnAt: Map<string, number> }).turnAt.get(AGENT);
    const attempts: Array<string | undefined> = [];
    let failFirst = true;
    const realRef = paseo.agents.ref;
    paseo.agents.ref = (id?: string) => ({
      ...realRef(id),
      send: async (_text: string, options?: { messageId?: string }) => {
        attempts.push(options?.messageId);
        if (failFirst) {
          failFirst = false;
          throw new Error("connection lost");
        }
        sent.push(_text);
      },
    });
    // A send that throws may still have landed, but one that plainly didn't must not burn the turn's
    // only continue: the retry re-sends under the same message id, so the host dedups a landed first.
    expect(await carryOn(paseo, AGENT, turn)).toBe(false);
    expect(await carryOn(paseo, AGENT, turn)).toBe(true);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
    expect(sent).toHaveLength(1);
    // And a third ask after the retry landed sends nothing more.
    expect(await carryOn(paseo, AGENT, turn)).toBe(false);
    expect(attempts).toHaveLength(2);
  });

  it("sends the continue prompt only once for a stopped turn, however often it's asked", async () => {
    const { service, paseo, sent, limitTurn } = await setUp(state(), hit, {
      claude: reset,
      recent: inTurn("t", { type: "assistant_message", text: "You've hit your session limit · resets 3pm" }),
      detectLimit: detectClaudeLimit,
    });
    // End a limit turn so the agent has a stopped turn to continue from.
    await limitTurn();
    const carryOn = (
      service as unknown as { carryOn(p: unknown, a: string, t: number | undefined): Promise<boolean> }
    ).carryOn.bind(service);
    const currentTurn = () => (service as unknown as { turnAt: Map<string, number> }).turnAt.get(AGENT);
    // Failover may already have sent the continue for this turn; asking again must not send another.
    const before = sent.length;
    expect(await carryOn(paseo, AGENT, currentTurn())).toBe(false);
    expect(await carryOn(paseo, AGENT, currentTurn())).toBe(false);
    expect(sent).toHaveLength(before);
    expect(before).toBeLessThanOrEqual(1);
  });

  it("doesn't interrupt a turn that started while a manual reset checked the timeline", async () => {
    let startTurn = async () => {};
    const { service, paseo, notes, sent } = await setUp(state(), hit, {
      claude: reset,
      recent: async () => {
        await startTurn();
        return {
          entries: inTurn("t", { type: "assistant_message", text: "You've hit your session limit · resets 3pm" }),
        };
      },
      detectLimit: detectClaudeLimit,
    });
    startTurn = () => service.onTurnStarted({ id: AGENT, provider: "claude" }, { paseo } as never);

    expect(await redeemNow(service, paseo, MAIN, AGENT)).toMatchObject({ outcome: "reset", continued: false });
    expect(notes).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("leaves the agent alone when its timeline can't be read, as nothing says the limit stopped it", async () => {
    const { service, paseo, sent } = await setUp(state(), hit, {
      claude: reset,
      recent: async () => {
        throw new Error("Not connected");
      },
      detectLimit: detectClaudeLimit,
    });
    expect(await redeemNow(service, paseo, MAIN, AGENT)).toMatchObject({ outcome: "reset", continued: false });
    expect(sent).toEqual([]);
  });
});

describe("a banked reset that doesn't settle it", () => {
  const BEDROCK = "claude-bedrock";
  const bedrock = {
    ...account(BEDROCK, "bedrock", "managed"),
    auth: "api" as const,
    provider: "bedrock" as const,
    identity: "bedrock|eu-central-1|host",
  };
  const hit = (): LimitHit => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" });
  const limited = () => ({
    limitedUntil: inFuture(),
    limitKind: "window" as const,
    limitedAt: new Date().toISOString(),
  });
  const reading = (usedPercent: number, banked = 0): UsageRead => ({
    fetchedAt: new Date().toISOString(),
    windows: [{ id: "five_hour", label: "5-hour", usedPercent, resetsAt: inFuture() }],
    error: null,
    cached: false,
    credits: null,
    resets: banked
      ? { available: banked, usableNow: true, blockedReason: null, expiresAt: null, refills: [], label: null }
      : null,
  });
  const openOn = (accountId: string) => ({
    [AGENT]: { accountId, family: "claude" as const, openedAt: new Date().toISOString() },
  });
  const sessionOn = async (store: StateStore) => (await store.read()).sessions[AGENT]?.accountId;
  const setReading = (service: Service, accountId: string, usage: UsageRead) =>
    (service as unknown as { usage: Map<string, UsageRead> }).usage.set(accountId, usage);

  it.each(["error", "unavailable"] as const)(
    "goes to Bedrock and stays there when the reset a reading shows can't be spent (%s)",
    async (outcome) => {
      const { service, store, reopened, limitTurn } = await setUp(
        {
          accounts: [account(MAIN, "main", "main"), bedrock] as never,
          defaults: { claude: MAIN, codex: null, pi: null },
          sessions: openOn(MAIN),
        },
        hit,
        {
          usage: () => reading(100, 1),
          // Bedrock itself never hits a limit here.
          claude: { redeemReset: async () => ({ outcome, message: "Not now.", left: outcome === "error" ? null : 1 }) },
        },
      );
      service.setPreferences(preferences.schema.parse({ paidApiFallback: true, autoRedeem: true }));
      await limitTurn();
      expect(await sessionOn(store)).toBe(BEDROCK);
      expect(reopened).toEqual([AGENT]);
    },
  );

  it.each([true, false])(
    "spends another limited account's reset when the agent's own has none (paid fallback %s)",
    async (paid) => {
      const spent: Array<string | null> = [];
      const { service, store, notes, limitTurn } = await setUp(
        {
          accounts: [
            { ...account(MAIN, "main", "main"), ...limited() },
            account(HELLO, "hello", "managed"),
            ...(paid ? [bedrock] : []),
          ] as never,
          defaults: { claude: HELLO, codex: null, pi: null },
          sessions: openOn(HELLO),
        },
        hit,
        {
          claude: {
            usage: async (home) => reading(100, home === null ? 1 : 0),
            redeemReset: async (home) => {
              spent.push(home);
              return home === null
                ? { outcome: "reset", message: "Limits reset.", left: 0 }
                : { outcome: "none", message: "No banked resets left on this account.", left: 0 };
            },
          },
        },
      );
      service.setPreferences(preferences.schema.parse({ autoRedeem: true, paidApiFallback: paid }));
      setReading(service, MAIN, reading(100, 1));
      await limitTurn();
      expect(await sessionOn(store)).toBe(MAIN);
      expect(spent).toEqual([join(tmpdir(), HELLO), null]);
      expect(notes).toEqual([
        expect.objectContaining({ to: "main", outcome: "switched", detail: "A banked reset was used on main." }),
      ]);
    },
  );

  it("goes to Bedrock when the limit outlives the reset its own account just used", async () => {
    let left = 2;
    const { service, store, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "main", "main"), bedrock] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: openOn(MAIN),
      },
      hit,
      {
        usage: () => reading(100, left),
        claude: { redeemReset: async () => ({ outcome: "reset", message: "Limits reset.", left: --left }) },
      },
    );
    service.setPreferences(preferences.schema.parse({ paidApiFallback: true, autoRedeem: true }));
    await limitTurn();
    expect(await sessionOn(store)).toBe(MAIN);
    await delay(5);
    await limitTurn();
    expect(await sessionOn(store)).toBe(BEDROCK);
    expect(left).toBe(1);
  });

  it("goes to Bedrock when the other account's reset was used a moment ago", async () => {
    const { service, store, reopened, limitTurn } = await setUp(
      {
        accounts: [
          account(MAIN, "main", "main"),
          {
            ...account(HELLO, "hello", "managed"),
            ...limited(),
            limitSource: "turn",
            lastResetAt: new Date(Date.now() - 60_000).toISOString(),
          },
          bedrock,
        ] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: openOn(MAIN),
      },
      hit,
      {
        claude: {
          usage: async (home) => reading(100, home === null ? 0 : 1),
          redeemReset: async () => ({ outcome: "none", message: "No banked resets.", left: 0 }),
        },
      },
    );
    service.setPreferences(preferences.schema.parse({ paidApiFallback: true, autoRedeem: true }));
    setReading(service, HELLO, reading(100, 1));
    await limitTurn();
    expect(await sessionOn(store)).toBe(BEDROCK);
    expect(reopened).toEqual([AGENT]);
  });

  it("spends no subscription's reset on a throttled API account", async () => {
    let redeemed = 0;
    const { service, startTurn, failTurn } = await setUp(
      {
        accounts: [{ ...account(MAIN, "main", "main"), ...limited(), limitSource: "reading" }, bedrock] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        bindings: { [AGENT]: { accountId: BEDROCK, source: "user", at: new Date().toISOString() } },
        sessions: openOn(BEDROCK),
      },
      hit,
      {
        claude: {
          redeemReset: async () => {
            redeemed += 1;
            return { outcome: "reset", message: "Limits reset.", left: 0 };
          },
        },
      },
    );
    service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
    setReading(service, MAIN, reading(100, 1));
    await startTurn();
    await failTurn("API Error: 429 Too many tokens, please wait before trying again.");
    expect(redeemed).toBe(0);
  });

  it("spends no ChatGPT account's reset on a throttled CLI login that runs on an API key", async () => {
    const cli = MAIN_ACCOUNT_ID.codex;
    const redeemed: (string | null)[] = [];
    const { service, store, paseo, agent } = await setUp(
      {
        accounts: [
          { ...account(cli, "CLI login", "main"), family: "codex", plan: "API key" },
          { ...account("codex-b", "ChatGPT", "managed"), family: "codex", ...limited(), limitSource: "reading" },
        ] as never,
        defaults: { claude: null, codex: cli, pi: null },
        sessions: { [AGENT]: { accountId: cli, family: "codex", openedAt: "2026-09-23T07:00:00.000Z" } },
      },
      hit,
      {
        codex: {
          portable: false,
          detectLimit: () => null,
          redeemReset: async (home) => {
            redeemed.push(home);
            return { outcome: "error", message: "The reset request didn't finish", left: null };
          },
        },
      },
    );
    agent.provider = "codex";
    (service as unknown as { families: { resolve: () => Promise<unknown> } }).families = {
      resolve: async () => ({ codex: "codex" as const }),
    };
    service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
    setReading(service, "codex-b", reading(100, 1));
    await service.onTurnStarted({ id: AGENT, provider: "codex" }, { paseo } as never);
    const error = { message: "exceeded retry limit, last status: 429 Too Many Requests" };
    await service.onTurnEnded(
      { agent: { id: AGENT, provider: "codex" }, turnId: "t", outcome: { kind: "failed", error } } as never,
      { paseo } as never,
    );
    expect(redeemed).toEqual([]);
    expect((await store.read()).accounts[0]).toMatchObject({ limitKind: "window" });
  });

  it("keeps an agent on Bedrock when the subscription's last reset request went unanswered long ago", async () => {
    const at = new Date(Date.now() - 20 * 60_000).toISOString();
    const { service, store, reopened, paseo } = await setUp(
      {
        accounts: [
          {
            ...account(MAIN, "main", "main"),
            ...limited(),
            pendingReset: { key: `claude|${MAIN}`, claimId: "lost", at },
          },
          bedrock,
        ] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { [AGENT]: { ...openOn(BEDROCK)[AGENT], standIn: true } } as never,
      },
      hit,
    );
    service.setPreferences(preferences.schema.parse({ autoRedeem: true, paidApiFallback: true }));
    setReading(service, MAIN, reading(100, 1));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    try {
      await service.alignSessions(paseo as never);
    } finally {
      vi.useRealTimers();
    }
    expect(reopened).toEqual([]);
    expect(await sessionOn(store)).toBe(BEDROCK);
  });

  it("switches off an account whose limit outlived the reset, instead of carrying on there", async () => {
    const { service, store, paseo, sent, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "main", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: openOn(MAIN),
      },
      hit,
      { claude: { redeemReset: async () => ({ outcome: "reset", message: "Limits reset (5-hour).", left: 0 }) } },
    );
    expect((await redeemNow(service, paseo, MAIN)).outcome).toBe("reset");
    await delay(5);
    await limitTurn(); // Begins after the reset, and hits the weekly limit it didn't lift.
    expect(await sessionOn(store)).toBe(HELLO);
    expect((await store.read()).accounts[0]?.limitedUntil).not.toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("doesn't take a reset the provider kept (not_limited) for a spent one", async () => {
    const outcomes: string[] = [];
    const { service, store, paseo, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "main", "main")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: openOn(MAIN),
      },
      hit,
      {
        claude: {
          redeemReset: async (_home, options) => {
            const outcome = options?.onlyAtLimit ? ("not_limited" as const) : ("reset" as const);
            outcomes.push(outcome);
            return { outcome, message: outcome, left: 1 };
          },
        },
      },
    );
    service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
    await limitTurn();
    expect((await store.read()).accounts[0]).toMatchObject({ limitedUntil: null });
    expect((await store.read()).accounts[0]?.lastResetAt).toBeUndefined();
    // The user sees the limit again, and uses the reset that was kept.
    expect((await redeemNow(service, paseo, MAIN)).outcome).toBe("reset");
    expect(outcomes).toEqual(["not_limited", "reset"]);
  });

  const one = () => ({
    accounts: [account(MAIN, "main", "main")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: openOn(MAIN),
  });
  /** Runs `act` with the clock `ms` from now. */
  const inLater = async (ms: number, act: () => Promise<unknown>) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
    try {
      await act();
    } finally {
      vi.useRealTimers();
    }
  };

  it("uses no second reset on its own while the first one's 30 minutes last", async () => {
    let left = 3;
    const { service, limitTurn } = await setUp(one(), hit, {
      usage: () => reading(100, left),
      claude: { redeemReset: async () => ({ outcome: "reset", message: "Limits reset.", left: --left }) },
    });
    service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
    await limitTurn();
    await inLater(60_000, limitTurn); // The limit outlived the reset.
    await inLater(6 * 60_000, limitTurn);
    expect(left).toBe(2);
  });

  it.each(["error", "unavailable"] as const)(
    "doesn't ask again a moment after the provider refused (%s)",
    async (outcome) => {
      let asked = 0;
      const { service, limitTurn } = await setUp(one(), hit, {
        usage: () => reading(100, 1),
        claude: {
          redeemReset: async () => {
            asked += 1;
            return { outcome, message: "Not now.", left: null };
          },
        },
      });
      service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
      await limitTurn();
      await limitTurn();
      expect(asked).toBe(1);
    },
  );

  it("asks for the reset of whoever signs in after a refusal", async () => {
    let who = "old";
    const as = (key: string): Identity => ({
      signedIn: true,
      email: `${key}@example.com`,
      plan: null,
      organization: null,
      identity: key,
    });
    const { service, store, paseo, limitTurn } = await setUp(
      {
        accounts: [
          { ...account(MAIN, "main", "main"), identity: "old", email: "old@example.com" },
          { ...account(HELLO, "hello", "managed"), identity: "hello", email: "hello@example.com" },
        ] as never,
        defaults: { claude: HELLO, codex: null, pi: null },
        sessions: openOn(HELLO),
      },
      hit,
      {
        claude: {
          identity: async (home) => as(home === null ? who : "hello"),
          usage: async (home) => reading(100, home === null ? 1 : 0),
          redeemReset: async (home) => {
            if (home !== null) return { outcome: "none", message: "No banked resets.", left: 0 };
            return who === "old"
              ? { outcome: "unavailable", message: "Not now.", left: 1 }
              : { outcome: "reset", message: "Limits reset.", left: 0 };
          },
        },
      },
    );
    service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
    await service.refreshUsage(MAIN, true);
    expect((await redeemNow(service, paseo, MAIN)).outcome).toBe("unavailable");
    who = "new";
    await (service as unknown as { refreshIdentity(id: string): Promise<unknown> }).refreshIdentity(MAIN);
    await service.refreshUsage(MAIN, true);
    await limitTurn();
    expect(await sessionOn(store)).toBe(MAIN);
  });

  it("uses a reset at the next limit when the last request spent nothing", async () => {
    const replies: RedeemReply[] = [
      {
        outcome: "error",
        message: "Anthropic answered 429 to the check. No reset was used.",
        left: null,
        unspent: true,
      },
      { outcome: "reset", message: "Limits reset.", left: 0 },
    ];
    let asked = 0;
    const { service, store, limitTurn } = await setUp(one(), hit, {
      usage: () => reading(100, 1),
      claude: { redeemReset: async () => required(replies[asked++]) },
    });
    service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
    await limitTurn();
    expect((await store.read()).accounts[0]?.pendingReset).toBeUndefined();
    await inLater(3 * 60 * 60_000, async () => {
      await service.refreshUsage(MAIN, true);
      await limitTurn();
    });
    expect(asked).toBe(2);
  });

  it("counts a reset the provider says was already used under the same claim", async () => {
    const replies: RedeemReply[] = [
      { outcome: "error", message: "The reset request didn't finish.", left: null },
      { outcome: "already_used", message: "This reset was already used.", left: 0 },
    ];
    const { service, store, paseo } = await setUp(
      { ...one(), accounts: [{ ...account(MAIN, "main", "main"), ...limited(), limitSource: "turn" }] as never },
      hit,
      { claude: { redeemReset: async () => required(replies.shift()) } },
    );
    expect((await redeemNow(service, paseo, MAIN, AGENT)).outcome).toBe("error");
    expect(await redeemNow(service, paseo, MAIN, AGENT)).toMatchObject({
      outcome: "reset",
      message: "The earlier reset on main went through, so another one wasn't spent.",
    });
    const [main] = (await store.read()).accounts;
    expect(main).toMatchObject({ limitedUntil: null });
    expect(main?.lastResetAt).toBeDefined();
    expect(main?.pendingReset).toBeUndefined();
  });

  it("drops an old claim once a live reading shows no resets left", async () => {
    let banked = 0;
    let asked = 0;
    const { service, store, limitTurn } = await setUp(one(), hit, {
      usage: () => reading(100, banked),
      claude: {
        redeemReset: async () => {
          asked += 1;
          return { outcome: "reset", message: "Limits reset.", left: 0 };
        },
      },
    });
    await store.update((draft) => {
      const at = new Date(Date.now() - 60 * 60_000).toISOString();
      required(draft.accounts[0]).pendingReset = { key: `claude|${MAIN}`, claimId: "lost", at };
    });
    await service.refreshUsage(MAIN, true, true);
    expect((await store.read()).accounts[0]?.pendingReset).toBeUndefined();
    banked = 1;
    service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
    await limitTurn();
    expect(asked).toBe(1);
  });

  it.each([false, true])(
    "moves to the other account when it was refilled while its own reset was asked for (fork on: %s)",
    async (fork) => {
      let refill = async () => {};
      const { service, store, paseo, limitTurn, sent } = await setUp(
        {
          ...one(),
          accounts: [
            account(MAIN, "main", "main"),
            { ...account(HELLO, "hello", "managed"), ...limited(), limitSource: "turn" },
          ] as never,
        },
        hit,
        {
          claude: {
            usage: async (home) => reading(home === null ? 100 : 0, 0),
            redeemReset: async (home) => {
              if (home !== null) return { outcome: "reset", message: "Limits reset.", left: 0 };
              // The user (or the other account's own agent) spends the other account's reset meanwhile.
              await refill();
              return { outcome: "none", message: "No banked resets left.", left: 0 };
            },
          },
        },
      );
      service.setPreferences(preferences.schema.parse({ autoRedeem: true, forkOtherProvider: fork }));
      setReading(service, HELLO, reading(100, 1));
      refill = async () => void (await service.redeem(paseo as never, HELLO));
      await limitTurn();
      expect(sent).toHaveLength(1);
      expect(await sessionOn(store)).toBe(HELLO);
    },
  );

  it.each([true, false])("leaves an account whose limit outlived its reset (message started: %s)", async (began) => {
    const { service, store, paseo } = await setUp(
      {
        accounts: [account(MAIN, "main", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: openOn(MAIN),
      },
      hit,
      {
        detectLimit: ((turn: { outcome: { kind: string } }) =>
          turn.outcome.kind === "failed" ? hit() : null) as never,
        claude: { redeemReset: async () => ({ outcome: "reset", message: "Limits reset.", left: 0 }) },
      },
    );
    const context = { paseo } as never;
    const start = (turnId: string) =>
      service.onTurnStarted({ id: AGENT, provider: "claude", turnId } as never, context);
    const end = (turnId: string | null, outcome: object) =>
      service.onTurnEnded({ agent: { id: AGENT, provider: "claude" }, turnId, outcome } as never, context);
    expect((await redeemNow(service, paseo, MAIN)).outcome).toBe("reset");
    await delay(5);
    await start("t1");
    await end("t1", { kind: "completed" });
    await delay(5);
    if (began) await start("t2");
    await end(began ? "t2" : null, { kind: "failed", error: { message: "You've hit your weekly limit" } });
    expect(await sessionOn(store)).toBe(HELLO);
  });

  it("waits for a reset running on the other account", async () => {
    const { service, store, paseo, limitTurn } = await setUp(
      {
        ...one(),
        accounts: [
          account(MAIN, "main", "main"),
          { ...account(HELLO, "hello", "managed"), ...limited(), limitSource: "turn" },
        ] as never,
      },
      hit,
      {
        claude: {
          usage: async (home) => reading(100, home === null ? 0 : 1),
          redeemReset: async (home) =>
            home === null
              ? { outcome: "none", message: "No banked resets left.", left: 0 }
              : { outcome: "reset", message: "Limits reset.", left: 0 },
        },
      },
    );
    service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
    setReading(service, HELLO, reading(100, 1));
    // The write that lifts the other account's limit is still to come.
    const inner = service as unknown as { refilled: (...args: unknown[]) => Promise<void> };
    const refilled = inner.refilled.bind(service);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const writing = vi.spyOn(inner, "refilled").mockImplementation(async (...args) => {
      await held;
      return refilled(...args);
    });
    const pressed = service.redeem(paseo as never, HELLO);
    await vi.waitFor(() => expect(writing).toHaveBeenCalled());
    const ended = limitTurn();
    // Released once the failover has decided or, as it waits, shortly after.
    await Promise.race([ended, delay(200)]);
    release();
    await Promise.all([ended, pressed]);
    expect(await sessionOn(store)).toBe(HELLO);
  });

  it("ignores a reading asked for before the reset", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const { service, store, paseo } = await setUp(
      {
        accounts: [{ ...account(MAIN, "main", "main"), ...limited(), limitSource: "reading" }] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      hit,
      {
        claude: {
          usage: async () => {
            reads += 1;
            if (reads > 1) return reading(3);
            const before = reading(100);
            await held;
            return before;
          },
          redeemReset: async () => ({ outcome: "reset", message: "Limits reset.", left: 0 }),
        },
      },
    );
    const poll = service.refreshUsage(MAIN, true);
    await vi.waitFor(() => expect(reads).toBe(1));
    expect((await redeemNow(service, paseo, MAIN)).outcome).toBe("reset");
    release();
    await poll;
    const limitedUntil = async () => (await store.read()).accounts[0]?.limitedUntil;
    expect(await limitedUntil()).toBeNull();
    // The next poll isn't held back by the one that was ignored.
    await service.refreshUsage(MAIN);
    expect(reads).toBe(2);
    expect(await limitedUntil()).toBeNull();
  });

  it("sends an unanswered reset request again under the same claim from the subscription's other slot", async () => {
    const claims: Array<string | undefined> = [];
    const who = { identity: "org|user", email: "u@example.com" };
    const { service, store, paseo } = await setUp(
      {
        accounts: [
          { ...account(MAIN, "main", "main"), ...who },
          { ...account(TWIN, "twin", "managed"), ...who },
        ] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      hit,
      {
        claude: {
          redeemReset: async (_home, options) => {
            claims.push(options?.claimId);
            return claims.length === 1
              ? { outcome: "error", message: "The reset request didn't finish.", left: null }
              : { outcome: "reset", message: "Limits reset.", left: 0 };
          },
        },
      },
    );
    expect((await redeemNow(service, paseo, MAIN)).outcome).toBe("error");
    expect((await redeemNow(service, paseo, TWIN)).outcome).toBe("reset");
    expect(claims).toHaveLength(2);
    expect(claims[1]).toBe(claims[0]);
    expect((await store.read()).accounts.map((entry) => entry.pendingReset)).toEqual([undefined, undefined]);
  });

  it.each([1, 0])(
    "moves an agent off a throttled paid account, to a banked reset first (%s banked)",
    async (banked) => {
      let left = banked;
      const key = {
        ...account("claude-key", "key", "managed"),
        auth: "api" as const,
        identity: "api|anthropic|abcdef",
      };
      const { service, store, sent, startTurn, failTurn } = await setUp(
        {
          accounts: [{ ...account(MAIN, "main", "main"), ...limited(), limitSource: "reading" }, bedrock, key] as never,
          defaults: { claude: MAIN, codex: null, pi: null },
          sessions: { [AGENT]: { ...openOn(BEDROCK)[AGENT], standIn: true } } as never,
        },
        hit,
        {
          claude: {
            usage: async () => reading(100, left),
            redeemReset: async () => {
              left -= 1;
              return { outcome: "reset", message: "Limits reset.", left };
            },
          },
        },
      );
      service.setPreferences(preferences.schema.parse({ autoRedeem: true, paidApiFallback: true }));
      setReading(service, MAIN, reading(100, left));
      await startTurn();
      await failTurn("API Error: 429 Too many tokens, please wait before trying again.");
      expect(await sessionOn(store)).toBe(banked ? MAIN : "claude-key");
      expect(left).toBe(0);
      expect(sent).toHaveLength(1);
    },
  );
});

describe("aligning agents with their accounts", () => {
  const openedAt = "2026-09-23T07:00:00.000Z";
  const onMarketing = (bindings: StoredState["bindings"] = {}) => ({
    accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    bindings,
    sessions: { [AGENT]: { accountId: MAIN, family: "claude" as const, openedAt } },
  });
  const hit = (): LimitHit => ({ kind: "window", resetsAt: inFuture(), message: "" });
  const full = (accountId: string) => (draft: StoredState) => {
    const target = draft.accounts.find((entry) => entry.id === accountId);
    if (target) target.limitedUntil = inFuture();
  };
  const turnEnded = {
    agent: { id: AGENT, provider: "claude" },
    turnId: "t",
    outcome: { kind: "completed" },
  } as never;

  it("leaves an agent on a working account when switching no longer skips the one picked for it", async () => {
    // hello was full when the user picked it, so the agent stayed on marketing while switching was
    // on. Turning switching off routes it to hello, but marketing still works: a reload would cancel
    // what it's doing, so it moves when its session reopens, and its button says so meanwhile.
    const { service, store, reopened, notes, paseo } = await setUp(
      onMarketing({ [AGENT]: { accountId: HELLO, source: "user", at: openedAt } }),
      hit,
    );
    await store.update(full(HELLO));
    service.attach(paseo as never);
    expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);

    service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
    expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);
    expect(reopened).toEqual([]);
    expect(notes).toEqual([]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
    const route = (await service.view(paseo as never)).agents.find((entry) => entry.agentId === AGENT);
    expect(route).toMatchObject({ accountId: HELLO, pendingAccountId: MAIN });
  });

  it("moves an idle agent off an account a usage reading found full when switching is on", async () => {
    const { service, store, notes, paseo } = await setUp(onMarketing(), hit);
    await store.update(full(MAIN));

    expect((await service.alignSessions(paseo as never)).reopened).toEqual([AGENT]);
    const state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(HELLO);
    expect(state.bindings[AGENT]).toMatchObject({ accountId: HELLO, source: "auto" });
    expect(notes[0]).toMatchObject({ from: "marketing", to: "hello", reason: "limit", outcome: "switched" });
  });

  it("marks the whole account limited and switches an idle agent when its custom ceiling is saved", async () => {
    const resetsAt = inFuture();
    const { service, store, reopened, paseo, notes } = await setUp(onMarketing(), hit, {
      usage: () => ({
        fetchedAt: new Date().toISOString(),
        windows: [{ id: "seven_day_opus", label: "Weekly · Opus", usedPercent: 81, resetsAt }],
        error: null,
        cached: false,
        resets: null,
      }),
    });
    service.attach(paseo as never);
    await service.refreshUsage(MAIN, true);
    expect(reopened).toEqual([]);

    await service.setQuotaCeiling(MAIN, "seven_day_opus", 80);

    await vi.waitFor(() => expect(notes.at(-1)).toMatchObject({ reason: "limit", outcome: "switched", to: "hello" }));
    const state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(HELLO);
    expect(state.accounts.find((entry) => entry.id === MAIN)).toMatchObject({
      quotaCeilings: { seven_day_opus: 80 },
      limitedUntil: null,
    });
    expect((await service.view(paseo as never)).accounts.find((entry) => entry.id === MAIN)).toMatchObject({
      status: "limited",
      limitedUntil: resetsAt,
      ceilingHit: true,
    });

    await service.setQuotaCeiling(MAIN, "seven_day_opus", 100);

    expect((await service.view(paseo as never)).accounts.find((entry) => entry.id === MAIN)).toMatchObject({
      status: "ready",
      ceilingHit: false,
    });
  });

  it("retains an Antigravity match only until a definitive login refresh", async () => {
    const id = "agy-refresh";
    const email = "first@example.test";
    const from = {
      ...account(id, "first", "managed"),
      home: join(root, id),
      family: "antigravity",
      email,
      identity: `antigravity|${email}`,
    };
    let identityUnavailable = true;
    const { service, store, paseo } = await setUp({ accounts: [from] as never }, hit, {
      antigravity: {
        identity: async () => ({
          signedIn: true,
          identityUnavailable,
          email: null,
          identity: null,
          plan: null,
          organization: null,
        }),
      },
    });
    const saved = async () => (await store.read()).accounts.find((a) => a.id === id);
    await service.view(paseo as never, true, id);
    expect(await saved()).toMatchObject({ email, identity: from.identity });
    identityUnavailable = false;
    await service.view(paseo as never, true, id);
    expect(await saved()).toMatchObject({ email: null, identity: null });
  });

  it("records the first Antigravity quota reading when startup discovers the identity", async () => {
    const accountId = "agy-first";
    const from = {
      ...account(accountId, "first", "managed"),
      home: join(root, accountId),
      family: "antigravity" as const,
    };
    const until = inFuture();
    const { service, store } = await setUp({ accounts: [from] as never }, hit, {
      antigravity: {
        identity: async (home) => ({
          signedIn: !!home,
          email: null,
          identity: home ? "antigravity|first@example.test" : null,
          plan: null,
          organization: null,
        }),
        usage: async () => ({
          windows: [{ id: "agy-gemini-models-weekly", label: "Gemini", usedPercent: 100, resetsAt: until }],
          fetchedAt: new Date().toISOString(),
          cached: false,
          error: null,
          resets: null,
        }),
      },
    });
    await service.start();
    await vi.waitFor(
      async () => {
        const saved = (await store.read()).accounts.find((a) => a.id === accountId);
        expect(saved?.identity).toBe("antigravity|first@example.test");
        expect(saved?.modelLimits.gemini?.until).toBe(until);
      },
      { interval: 5 },
    );
  });

  it("carries the catalog default into Antigravity routing without changing the requested model", async () => {
    const { service, paseo } = await setUp({}, hit, { antigravity: {} });
    const models = [{ id: "other" }, { id: "gemini-4-neon", isDefault: true }];
    const listModels = vi.fn(async () => ({ models }));
    Object.assign(paseo, { providers: { listModels } });
    const create = (model?: string) =>
      service.onAgentCreate(
        { config: { cwd: root, provider: "antigravity", model }, metadata: {} } as never,
        { paseo } as never,
      );
    expect((await create("claude-opus"))?.metadata?.["subscriptions.created-model"]).toBe("claude-opus");
    expect(listModels).not.toHaveBeenCalled();
    expect(await create("default")).toMatchObject({
      config: { model: "default" },
      metadata: { "subscriptions.created-model": "gemini-4-neon" },
    });
    models.pop();
    expect(await create()).toBeUndefined();
  });

  it("keeps the Antigravity group blocked until its last full window resets", async () => {
    const from = { ...account("agy-from", "first", "managed"), family: "antigravity" as const };
    const weekly = inFuture();
    const short = new Date(Date.now() + 60000).toISOString();
    const rows = [
      `Gemini Models\tWeekly Limit Remaining\t0%\t${weekly}`,
      `Gemini Models\tFive Hour Limit Remaining\t90%\t${short}`,
    ];
    const { service, store } = await setUp({ accounts: [from] as never }, hit, {
      antigravity: {},
      usage: () => ({
        fetchedAt: new Date().toISOString(),
        windows: parseAntigravityUsage(JSON.stringify({ response: rows.join("\n") })),
        cached: false,
        error: null,
        resets: null,
      }),
    });
    const refresh = async () => {
      await service.refreshUsage(from.id, true);
      return (await store.read()).accounts.find((a) => a.id === from.id)?.modelLimits.gemini?.until;
    };
    expect(await refresh()).toBe(weekly);
    rows[1] = `Gemini Models\tFive Hour Limit Remaining\t0%\t${short}`;
    rows.reverse();
    expect(await refresh()).toBe(weekly);
    rows[1] = `Gemini Models\tWeekly Limit Remaining\t50%\t${weekly}`;
    expect(await refresh()).toBe(short);
    rows[0] = `Gemini Models\tFive Hour Limit Remaining\t60%\t${short}`;
    expect(await refresh()).toBeUndefined();
  });

  describe("Antigravity work carried on in a new agent", () => {
    type Row = { continued: boolean; outcome: string; detail: string | null };
    /** The original chat on the first of these accounts, with a copy of the plugin's agents and notes. */
    const setUpWork = async (...ids: string[]) => {
      const accounts = ids.map((id, index) => ({
        ...account(id, id, "managed"),
        family: "antigravity" as const,
        home: join(root, id),
        priority: index + 1,
      }));
      const from = required(ids[0]);
      const adapter = new AntigravityAdapter();
      const { service, store, paseo } = await setUp(
        {
          accounts: accounts as never,
          defaults: { claude: null, codex: null, pi: null, antigravity: from },
          bindings: { [AGENT]: { accountId: from, source: "thread", at: openedAt } },
          sessions: { [AGENT]: { accountId: from, family: "antigravity", openedAt } },
        },
        hit,
        {
          antigravity: {
            env: (home) => adapter.env(home),
            detectLimit: (event) => adapter.detectLimit(event),
            detectSignOut: (event) => adapter.detectSignOut(event),
          },
        },
      );
      const context = { paseo } as never;
      const source = {
        id: AGENT,
        provider: "antigravity",
        status: "idle",
        title: "Fix the build",
        model: "gemini-pro",
        cwd: root,
        archivedAt: null as string | null,
        labels: {} as Record<string, string>,
        lastUserMessageAt: "2026-09-23T07:00:00.000Z" as string | null,
      };
      const agents = new Map([[AGENT, source]]);
      const created: string[] = [];
      const sent: string[] = [];
      const notes: Row[] = [];
      const entry = { item: { type: "user_message", text: "Repair the build." }, turnId: "x", seqStart: 1, seqEnd: 1 };
      Object.assign(paseo.agents, {
        create: async (request: { agentId: string; labels: Record<string, string>; title: string }) => {
          const { agentId, labels } = request;
          created.push(agentId);
          const title = `Tab ${created.length}`;
          agents.set(agentId, { ...source, id: agentId, labels, title, lastUserMessageAt: null });
          await service.onSessionOpen(
            { agentId, provider: "antigravity", reason: "create", purpose: "interactive", env: {} } as never,
            context,
          );
        },
        list: async (request?: { filter?: { includeArchived?: boolean } }) => ({
          entries: [...agents.values()]
            .filter((agent) => request?.filter?.includeArchived || !agent.archivedAt)
            .map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => ({
          setMetadata: async () => undefined,
          refresh: async () => (agents.has(id) ? { agent: agents.get(id) } : null),
          send: async () => {
            sent.push(id);
            required(agents.get(id)).lastUserMessageAt = new Date(Date.now() + sent.length).toISOString();
          },
          timeline: {
            append: async (item: { data: Row }) => void notes.push(item.data),
            refetch: async () => ({
              epoch: "e",
              window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
              entries: [entry],
              startCursor: null,
              endCursor: null,
              hasOlder: false,
              gap: false,
              staleCursor: false,
            }),
          },
        }),
      });
      const message =
        "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h.";
      let turns = 0;
      const limitTurn = async (id: string) => {
        const turnId = `t${turns++}`;
        const agent = { id, provider: "antigravity", turnId };
        await service.onTurnStarted(agent, context);
        await service.onTurnEnded({ agent, turnId, outcome: { kind: "failed", error: { message } } } as never, context);
      };
      return { service, store, paseo: paseo as never, agents, created, sent, notes, limitTurn };
    };

    it("starts one agent, however often the original hits its limit", async () => {
      const { created, sent, notes, limitTurn } = await setUpWork("agy-from", "agy-to");
      await limitTurn(AGENT);
      expect(notes.at(-1)).toMatchObject({ outcome: "continued", continued: true });
      await limitTurn(AGENT);
      expect(created).toHaveLength(1);
      expect(sent).toEqual(created);
      // Nothing was sent the second time, and its note says so.
      expect(notes.at(-1)).toMatchObject({ outcome: "stayed", continued: false });
      expect(notes.at(-1)?.detail).toContain("already continued in “Tab 1”");
    });

    it.each(["open", "archived"])("finds where the work went on from a tab that's %s", async (state) => {
      const { service, agents, created, notes, limitTurn } = await setUpWork("agy-from", "agy-b", "agy-c", "agy-d");
      await limitTurn(AGENT);
      const first = required(created[0]);
      await limitTurn(first);
      if (state === "archived") {
        required(agents.get(first)).archivedAt = new Date().toISOString();
        await service.onAgentArchived(first);
      }
      await limitTurn(AGENT);
      expect(created).toHaveLength(2);
      expect(notes.at(-1)?.detail).toContain("already continued in “Tab 2”");
    });

    it("starts a new one once the tab is archived", async () => {
      const { service, agents, created, limitTurn } = await setUpWork("agy-from", "agy-b");
      await limitTurn(AGENT);
      const first = required(created[0]);
      required(agents.get(first)).archivedAt = new Date().toISOString();
      await service.onAgentArchived(first);
      await limitTurn(AGENT);
      expect(created).toHaveLength(2);
    });

    it("refuses a second pick of the same account instead of saying the work moved", async () => {
      const { service, paseo, created, sent, notes } = await setUpWork("agy-from", "agy-b");
      await service.setAgentAccount(paseo, AGENT, "agy-b");
      expect(notes).toHaveLength(1);
      await expect(service.setAgentAccount(paseo, AGENT, "agy-b")).rejects.toThrow("already continued in “Tab 1”");
      expect(created).toHaveLength(1);
      expect(sent).toHaveLength(1);
      expect(notes).toHaveLength(1);
    });
  });

  it("records an Antigravity quota event for sibling models when usage refresh fails", async () => {
    const from = {
      ...account("agy-from", "first", "managed"),
      home: join(root, "from"),
      family: "antigravity" as const,
    };
    const to = { ...from, id: "agy-to", label: "second", home: join(root, "to") };
    const usage = vi.fn(async () => {
      throw new Error("offline");
    });
    const { service, store, agent, paseo } = await setUp(
      {
        accounts: [from, to] as never,
        defaults: { claude: null, codex: null, pi: null, antigravity: from.id },
        sessions: { [AGENT]: { accountId: from.id, family: "antigravity", openedAt } },
      },
      hit,
      { antigravity: { usage } },
    );
    service.setPreferences(preferences.schema.parse({ autoContinue: false }));
    Object.assign(agent, { model: "claude-opus" });
    const eventAgent = { id: AGENT, provider: "antigravity" };
    const context = { paseo } as never;
    await service.onTurnStarted(eventAgent, context);
    await service.onTurnEnded(
      {
        agent: eventAgent,
        turnId: "t",
        outcome: { kind: "failed", error: { message: "quota" } },
      } as never,
      context,
    );
    expect(usage).toHaveBeenCalled();
    expect((await store.read()).accounts.find((entry) => entry.id === from.id)?.modelLimits).toMatchObject({
      "claude/gpt": { source: "turn" },
    });
    expect((await service.previewRoute("antigravity", "gpt-5")).selected).toBe(to.label);
    expect((await service.previewRoute("antigravity", "claude-sonnet")).selected).toBe(to.label);
    expect((await service.previewRoute("antigravity", "gemini-pro")).selected).toBe(from.label);
  });

  it
    .skipIf(process.platform !== "linux" || spawnSync("sqlite3", ["-version"]).status !== 0)
    .each(["ceiling", "manual", "signed_out", "offline", "limit"] as const)(
    "switches the native Antigravity conversation safely (%s)",
    async (scenario) => {
      const accountFor = (id: string) => ({
        ...account(id, id, "managed"),
        family: "antigravity" as const,
        home: join(root, id),
      });
      const from = accountFor("agy-from");
      const to = accountFor("agy-to");
      const blocked = { ...accountFor("agy-blocked"), priority: 1 };
      const quotaWindow = "agy-gemini-models-5-hour";
      const sessionId = "81318fea-3900-4805-8684-2febb454bdcd";
      const fromDir = join(from.home, ".gemini", "antigravity-cli", "conversations");
      const toDb = join(to.home, ".gemini", "antigravity-cli", "conversations", `${sessionId}.db`);
      await mkdir(fromDir, { recursive: true });
      execFileSync("sqlite3", [
        join(fromDir, `${sessionId}.db`),
        "CREATE TABLE history (message); INSERT INTO history VALUES ('first');",
      ]);
      const adapter = new AntigravityAdapter();
      const { service, store, reopened, paseo, notes, agent, sent } = await setUp(
        {
          accounts: (scenario === "ceiling" ? [from, blocked, to] : [from, to]) as never,
          defaults: { claude: null, codex: null, pi: null, antigravity: from.id },
          bindings: { [AGENT]: { accountId: from.id, source: "thread", at: openedAt } },
          sessions: { [AGENT]: { accountId: from.id, family: "antigravity", openedAt } },
        },
        hit,
        {
          antigravity: {
            env: (home) => adapter.env(home),
            detectLimit: (event) => adapter.detectLimit(event),
            detectSignOut: (event) => adapter.detectSignOut(event),
            usage: async (home) => ({
              fetchedAt: new Date().toISOString(),
              windows: [
                {
                  id: quotaWindow,
                  label: "5-hour · Gemini",
                  usedPercent: home === blocked.home ? 100 : 81,
                  resetsAt: home === blocked.home ? null : inFuture(),
                },
              ],
              error: null,
              cached: false,
              resets: null,
            }),
            identity: async () => {
              if (scenario === "offline") throw new Error("offline");
              return { signedIn: false, email: null, plan: null, organization: null, identity: null };
            },
          },
        },
      );
      Object.assign(agent, {
        model: "gemini-pro",
        runtimeInfo: { sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: sessionId } })}` },
      });
      const context = { paseo } as never;
      const eventAgent = { id: AGENT, provider: "antigravity" };
      if (scenario === "manual") {
        await service.setAgentAccount(paseo as never, AGENT, to.id);
      } else if (scenario !== "ceiling") {
        service.signOutRecheckMs = 0;
        await service.onTurnStarted(eventAgent, context);
        const message =
          scenario === "limit"
            ? "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h."
            : "Authentication required";
        const event = {
          agent: eventAgent,
          turnId: "t",
          outcome: { kind: "failed", error: { message } },
        } as never;
        await service.onTurnEnded(event, context);
        await service.onTurnEnded(event, context);
        const original = (await store.read()).accounts.find((a) => a.id === from.id);
        if (scenario === "offline") {
          expect(original?.signedIn).toBe(true);
          expect(reopened).toEqual([]);
          expect(sent).toEqual([]);
          return;
        }
        if (scenario === "signed_out") expect(original?.signedIn).toBe(false);
        else expect(original?.modelLimits.gemini?.source).toBe("turn");
        expect(sent).toHaveLength(1);
      } else {
        service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
        await service.refreshUsage(from.id, true);
        await service.refreshUsage(blocked.id, true);
        await service.setQuotaCeiling(from.id, quotaWindow, 80);
        await expect(service.setAgentAccount(paseo as never, AGENT, blocked.id)).rejects.toThrow(/Gemini/i);
        expect((await service.view(paseo as never)).accounts.find((entry) => entry.id === blocked.id)).toMatchObject({
          status: "limited",
          limitedUntil: null,
          ceilingHit: false,
        });
        expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);
        expect(reopened).toEqual([]);

        agent.status = "running";
        await service.onTurnStarted(eventAgent, context);
        const align = vi.spyOn(service, "alignSessions");
        service.setPreferences(preferences.schema.parse({ autoSwitch: true }));
        expect((await align.mock.results[0]?.value)?.deferred).toEqual([AGENT]);
        expect(reopened).toEqual([]);

        agent.status = "idle";
        await service.onTurnEnded({ agent: eventAgent, turnId: "t", outcome: { kind: "completed" } } as never, context);
      }
      expect(reopened).toEqual([AGENT]);
      expect((await store.read()).sessions[AGENT]?.accountId).toBe(to.id);
      expect(notes.at(-1)).toMatchObject({
        reason: scenario === "ceiling" ? "limit" : scenario,
        outcome: "switched",
        sameConversation: true,
      });
      expect(execFileSync("sqlite3", [toDb, "SELECT message FROM history;"], { encoding: "utf8" })).toBe("first\n");
      if (scenario === "ceiling") {
        await expect(service.setAgentAccount(paseo as never, AGENT, null)).rejects.toThrow(/quota maximum/);
        expect((await store.read()).sessions[AGENT]?.accountId).toBe(to.id);
      }
    },
  );

  it("queues a quota-cap switch when usage arrives after a ceiling saved during the read", async () => {
    const redeemReset = vi.fn<FamilyAdapter["redeemReset"]>(async () => ({
      outcome: "reset",
      message: "reset",
      left: 0,
    }));
    const reading = (usedPercent: number): UsageRead => ({
      fetchedAt: new Date().toISOString(),
      windows: [{ id: "five_hour", label: "5-hour", usedPercent, resetsAt: inFuture() }],
      error: null,
      cached: false,
      resets: null,
    });
    let finish!: (value: UsageRead) => void;
    const later = new Promise<UsageRead>((resolve) => {
      finish = resolve;
    });
    const usage = vi
      .fn<FamilyAdapter["usage"]>(async () => reading(70))
      .mockImplementationOnce(async () => reading(70))
      .mockImplementationOnce(() => later);
    const { service, reopened, paseo, agent } = await setUp(onMarketing(), hit, { claude: { redeemReset, usage } });
    service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
    await service.refreshUsage(MAIN, true);
    agent.status = "running";
    await service.onTurnStarted({ id: AGENT, provider: "claude" }, { paseo } as never);
    const refresh = service.refreshUsage(MAIN, true);
    await vi.waitFor(() => expect(usage).toHaveBeenCalledTimes(2));
    const align = vi.spyOn(service, "alignSessions");
    await service.setQuotaCeiling(MAIN, "five_hour", 80);
    await align.mock.results[0]?.value;
    finish(reading(81));
    await refresh;
    await vi.waitFor(async () => {
      const view = await service.view(paseo as never);
      expect(view.agents.find((entry) => entry.agentId === AGENT)?.waiting).toBe("turn");
    });
    // A second pass waits for the same turn, without reloading a live session.
    expect(reopened).toEqual([]);
    agent.status = "idle";
    await service.onTurnEnded(turnEnded, { paseo } as never);
    await vi.waitFor(() => expect(reopened).toEqual([AGENT]));
    expect(redeemReset).not.toHaveBeenCalled();
  });

  it("waits for an idle agent on a capped account to settle before reloading it", async () => {
    const { service, store, reopened, paseo, agent } = await setUp(onMarketing(), hit, {
      usage: () => ({
        fetchedAt: new Date().toISOString(),
        windows: [{ id: "five_hour", label: "5-hour", usedPercent: 81, resetsAt: inFuture() }],
        error: null,
        cached: false,
        resets: null,
      }),
    });
    await store.update((draft) => {
      required(draft.accounts.find((entry) => entry.id === MAIN)).quotaCeilings = { five_hour: 80 };
    });
    agent.lastUserMessageAt = new Date().toISOString();
    await service.refreshUsage(MAIN, true);
    expect((await service.alignSessions(paseo as never)).deferred).toEqual([AGENT]);
    expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);
    expect(reopened).toEqual([]);

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_001 });
    try {
      await service.alignSessions(paseo as never);
      expect(reopened).toEqual([AGENT]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves an agent on a full account when switching is off", async () => {
    const { service, store, reopened, paseo } = await setUp(onMarketing(), hit);
    service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
    await store.update(full(MAIN));

    expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);
    expect(reopened).toEqual([]);
  });

  it("drops a move it left for the turn when the account came back meanwhile", async () => {
    const { service, store, reopened, paseo, agent } = await setUp(onMarketing(), hit);
    await store.update((draft) => {
      full(MAIN)(draft);
      draft.defaults.claude = HELLO;
    });
    agent.status = "running";
    expect((await service.alignSessions(paseo as never)).deferred).toEqual([AGENT]);
    // The limit lifts during the turn: marketing works again, so nobody's asked for the move any more.
    await store.update((draft) => {
      const target = draft.accounts.find((entry) => entry.id === MAIN);
      if (target) target.limitedUntil = null;
    });
    agent.status = "idle";
    await service.onTurnEnded(turnEnded, { paseo } as never);
    expect(reopened).toEqual([]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
  });

  it("moves a busy agent after its turn", async () => {
    const { service, store, reopened, paseo, agent } = await setUp(onMarketing(), hit);
    await store.update(full(MAIN));
    agent.status = "running";

    expect((await service.alignSessions(paseo as never)).deferred).toEqual([AGENT]);
    expect(reopened).toEqual([]);
    agent.status = "idle";
    await service.onTurnEnded(turnEnded, { paseo } as never);
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("leaves an agent whose turn just ended to failover", async () => {
    const { service, store, reopened, paseo } = await setUp(onMarketing(), hit);
    await service.onTurnEnded(turnEnded, { paseo } as never);
    await store.update(full(MAIN));

    expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);
    expect(reopened).toEqual([]);
  });

  it("doesn't try a move that didn't land again right away", async () => {
    const { service, store, reopened, paseo } = await setUp(onMarketing(), hit, { reload: "fails" });
    await store.update(full(MAIN));

    expect((await service.alignSessions(paseo as never)).failed).toHaveLength(1);
    await service.alignSessions(paseo as never);
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
  });

  it("doesn't promise a move alignment holds back after a try that didn't land, until it tries again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { service, store, reopened, paseo } = await setUp(onMarketing(), hit);
      await store.update((draft) => {
        const marketing = draft.accounts.find((entry) => entry.id === MAIN);
        if (marketing) marketing.limitedUntil = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
      });
      const waiting = async () =>
        (await service.view(paseo as never)).agents.find((route) => route.agentId === AGENT)?.waiting;
      expect(await waiting()).toBe("idle");
      // As alignment records a reload of it that didn't land (see `alignSessions`).
      const target = required(
        (await service.view(paseo as never)).agents.find((route) => route.agentId === AGENT),
      ).accountId;
      (service as unknown as { alignedAt: Map<string, { accountId: string; at: number }> }).alignedAt.set(AGENT, {
        accountId: target,
        at: Date.now(),
      });
      // Alignment won't try again for a while, so the button doesn't say "once it's idle" meanwhile.
      expect(await waiting()).toBe("restart");
      expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);
      vi.setSystemTime(Date.now() + 31 * 60_000);
      expect(await waiting()).toBe("idle");
      expect((await service.alignSessions(paseo as never)).reopened).toEqual([AGENT]);
      expect(reopened).toEqual([AGENT]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't promise a move the switch guard holds back", async () => {
    const { service, store, paseo } = await setUp(onMarketing(), hit);
    await store.update(full(MAIN));
    const waiting = async () =>
      (await service.view(paseo as never)).agents.find((route) => route.agentId === AGENT)?.waiting;
    expect(await waiting()).toBe("idle");
    const guard = (service as unknown as { switchGuard: SwitchGuard }).switchGuard;
    for (let move = 0; move < guard.limit; move++) guard.note(AGENT, Date.now());
    expect(await waiting()).toBe("restart");
    expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);
  });

  it("says once that it couldn't move an agent, not at every retry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { service, store, reopened, notes, paseo } = await setUp(onMarketing(), hit, { reload: "fails" });
      await store.update((draft) => {
        const marketing = draft.accounts.find((entry) => entry.id === MAIN);
        if (marketing) marketing.limitedUntil = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
      });
      await service.alignSessions(paseo as never);
      vi.setSystemTime(Date.now() + 31 * 60_000);
      await service.alignSessions(paseo as never);
      expect(reopened).toEqual([AGENT, AGENT]);
      expect(notes).toEqual([expect.objectContaining({ from: "marketing", to: "hello", outcome: "pending" })]);
      expect(notes[0]?.detail).toMatch(
        /^Reloading it didn't work: Timed out closing previous session during refresh\.$/,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves an agent on a usable stand-in for its disabled account, whichever ranks first", async () => {
    const WORK = "claude-work";
    const { service, store, reopened, paseo } = await setUp(
      {
        accounts: [
          account(MAIN, "marketing", "main"),
          { ...account(HELLO, "hello", "managed"), disabled: true },
          account(WORK, "work", "managed"),
        ] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        bindings: { [AGENT]: { accountId: HELLO, source: "user", at: openedAt } },
        sessions: { [AGENT]: { accountId: WORK, family: "claude", openedAt } },
      },
      hit,
    );
    // Marketing, the default, ranks first among the stand-ins now, but work does just as well.
    expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);
    expect(reopened).toEqual([]);
    expect((await service.view(paseo as never)).agents).toEqual([
      expect.objectContaining({ accountId: WORK, pendingAccountId: null }),
    ]);

    // Once work can't stand in, the agent moves to one that can, and still returns when hello is back.
    await store.update(full(WORK));
    expect((await service.alignSessions(paseo as never)).reopened).toEqual([AGENT]);
    const state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(MAIN);
    expect(state.bindings[AGENT]?.accountId).toBe(HELLO);
  });

  it("reopens a closed agent on the roomiest stand-in, not on the CLI login it no longer runs on", async () => {
    const WORK = "claude-work";
    const used = (percent: number): UsageRead => ({
      fetchedAt: new Date().toISOString(),
      windows: [{ id: "five_hour", label: "5-hour", usedPercent: percent, resetsAt: null }],
      error: null,
      cached: false,
      resets: null,
    });
    const { service, store, paseo, agent } = await setUp(
      {
        accounts: [
          account(MAIN, "marketing", "main"),
          account(HELLO, "hello", "managed"),
          account(WORK, "work", "managed"),
        ] as never,
        defaults: { claude: HELLO, codex: null, pi: null },
        sessions: {},
      },
      hit,
      { claude: { usage: async (home: string | null) => used(home === null ? 80 : 10) } },
    );
    await store.update(full(HELLO));
    for (const id of [MAIN, WORK]) await service.refreshUsage(id, true);
    // Open with no session of its own on record, it runs on the CLI login, and stays there.
    expect((await service.view(paseo as never)).agents).toEqual([expect.objectContaining({ accountId: MAIN })]);

    // Closed, it runs on none: it goes where there's the most room, and its account button says so first.
    agent.status = "closed";
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 5_000); // past the daemon's cached list of agents
      expect((await service.view(paseo as never)).agents).toEqual([expect.objectContaining({ accountId: WORK })]);
    } finally {
      vi.useRealTimers();
    }
    const opened = await service.onSessionOpen(
      { agentId: AGENT, provider: "claude", reason: "resume", purpose: "interactive", env: {} } as never,
      { paseo } as never,
    );
    expect(opened?.env.CLAUDE_CONFIG_DIR).toBe(join(tmpdir(), WORK));
  });

  it("leaves an agent the user has just sent a message to until it's quiet", async () => {
    const { service, store, reopened, paseo, agent } = await setUp(onMarketing(), hit);
    await store.update(full(MAIN));
    agent.lastUserMessageAt = new Date().toISOString(); // its turn hasn't started yet

    expect(await service.alignSessions(paseo as never)).toMatchObject({ reopened: [], deferred: [] });
    expect(reopened).toEqual([]);
    // A turn starting is the same signal.
    agent.lastUserMessageAt = openedAt;
    await service.onTurnStarted({ id: AGENT, provider: "claude" }, { paseo } as never);
    expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);
    expect(reopened).toEqual([]);
  });

  it("tries again at the next check, without a note, when Paseo can't say what the agent is doing", async () => {
    const { service, store, reopened, notes, paseo } = await setUp(onMarketing(), hit);
    await store.update(full(MAIN));
    // The connection drops after alignment found the agent: the second look is the one in the move.
    const { ref } = paseo.agents;
    let looks = 0;
    paseo.agents.ref = () => {
      const handle = ref();
      return {
        ...handle,
        refresh: async () => {
          looks += 1;
          if (looks === 2) throw new Error("Not connected");
          return handle.refresh();
        },
      };
    };

    expect((await service.alignSessions(paseo as never)).failed).toEqual([
      { agentId: AGENT, error: expect.stringContaining("Not connected") },
    ]);
    expect(reopened).toEqual([]);
    expect(notes).toEqual([]);
    expect((await service.alignSessions(paseo as never)).reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("looks at the agent again right before reloading it, and waits for the turn the user just started", async () => {
    const { service, store, reopened, paseo, agent } = await setUp(onMarketing(), hit);
    await store.update(full(MAIN));
    // The message arrives while alignment gets ready: the third look is the one just before the reload.
    const { ref } = paseo.agents;
    let looks = 0;
    paseo.agents.ref = () => {
      const handle = ref();
      return {
        ...handle,
        refresh: async () => {
          looks += 1;
          if (looks === 3) agent.lastUserMessageAt = new Date().toISOString();
          return handle.refresh();
        },
      };
    };

    expect((await service.alignSessions(paseo as never)).deferred).toEqual([AGENT]);
    expect(reopened).toEqual([]);
    await service.onTurnEnded(turnEnded, { paseo } as never);
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });
});

describe("a move asked for during a turn", () => {
  const openedAt = "2026-09-23T07:00:00.000Z";
  const WORK = "claude-work";
  const threeAccounts = () => ({
    accounts: [
      account(MAIN, "marketing", "main"),
      account(HELLO, "hello", "managed"),
      account(WORK, "work", "managed"),
    ] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: { [AGENT]: { accountId: MAIN, family: "claude" as const, openedAt } },
  });
  const limit = (): LimitHit => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" });

  it("still happens when the turn ends at a limit and automatic switching is off", async () => {
    const { service, store, reopened, notes, paseo, agent, limitTurn } = await setUp(threeAccounts(), limit);
    service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
    agent.status = "running";
    expect((await service.setAgentAccount(paseo as never, AGENT, WORK)).deferred).toEqual([AGENT]);
    agent.status = "idle";
    await limitTurn();

    const state = await store.read();
    expect(state.accounts.find((entry) => entry.id === MAIN)?.limitedUntil).not.toBeNull();
    expect(state.sessions[AGENT]?.accountId).toBe(WORK);
    expect(reopened).toEqual([AGENT]);
    expect(notes).toEqual([
      expect.objectContaining({ from: "marketing", to: "work", reason: "manual", outcome: "switched" }),
    ]);
  });

  it("goes where it was asked to when automatic switching moves the agent at that limit", async () => {
    const { service, store, reopened, notes, paseo, agent, limitTurn } = await setUp(threeAccounts(), limit);
    agent.status = "running";
    await service.setAgentAccount(paseo as never, AGENT, WORK);
    agent.status = "idle";
    await limitTurn();

    // Hello has the most room by the usual ranking, but the user asked for work.
    const state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(WORK);
    expect(state.bindings[AGENT]).toMatchObject({ accountId: WORK, source: "user" });
    expect(reopened).toEqual([AGENT]);
    expect(notes).toEqual([
      expect.objectContaining({ from: "marketing", to: "work", reason: "limit", outcome: "switched" }),
    ]);
  });

  it("goes where it was asked to with allowLimited, though that account is at its limit", async () => {
    // A pin past the limit, asked for during a turn on another account: that turn's limit must not
    // pin the agent to whichever account has the most room.
    const state = threeAccounts();
    (state.accounts as unknown as StoredAccount[])[2] = {
      ...account(WORK, "work", "managed"),
      limitedUntil: inFuture(),
      limitKind: "budget",
    } as never;
    const { service, store, reopened, notes, sent, paseo, agent, limitTurn } = await setUp(state, limit);
    agent.status = "running";
    await service.setAgentAccount(paseo as never, AGENT, WORK, { allowLimited: true });
    agent.status = "idle";
    await limitTurn();

    const after = await store.read();
    expect(after.sessions[AGENT]?.accountId).toBe(WORK);
    expect(after.bindings[AGENT]).toMatchObject({ accountId: WORK, source: "user", allowLimited: true });
    expect(reopened).toEqual([AGENT]);
    expect(notes).toEqual([
      expect.objectContaining({ from: "marketing", to: "work", reason: "limit", outcome: "switched" }),
    ]);
    // The interrupted turn continues there, and stays there.
    expect(sent).toHaveLength(1);
    expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(WORK);
  });

  it("happens once an agent that was only starting is idle, without a turn", async () => {
    const { service, store, reopened, notes, paseo, agent } = await setUp(threeAccounts(), limit);
    agent.status = "initializing";
    expect((await service.setAgentAccount(paseo as never, AGENT, WORK)).deferred).toEqual([AGENT]);
    agent.status = "idle";
    await service.alignSessions(paseo as never);

    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(WORK);
    expect(notes).toEqual([expect.objectContaining({ to: "work", reason: "manual", outcome: "switched" })]);
  });
});

describe("moves that overlap", () => {
  const openedAt = "2026-09-23T07:00:00.000Z";
  const onMarketing = () => ({
    accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: { [AGENT]: { accountId: MAIN, family: "claude" as const, openedAt } },
  });
  const hit = (): LimitHit => ({ kind: "window", resetsAt: inFuture(), message: "" });

  it("reload an agent once, and note it once", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started = () => {};
    const reloading = new Promise<void>((resolve) => (started = resolve));
    const { service, store, reopened, notes, paseo } = await setUp(onMarketing(), hit, {
      reloading: () => {
        started();
        return gate;
      },
    });
    const picking = service.setAgentAccount(paseo as never, AGENT, HELLO);
    await reloading;
    // The 30-second upkeep comes round while the user's switch is reloading the agent.
    expect((await service.alignSessions(paseo as never)).reopened).toEqual([]);
    release();

    expect((await picking).reopened).toEqual([AGENT]);
    expect(reopened).toEqual([AGENT]);
    expect(notes).toHaveLength(1);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("don't undo a session another reload opened after one that failed", async () => {
    const { service, store, paseo } = await setUp(onMarketing(), hit, { reload: "fails after another" });
    expect((await service.setAgentAccount(paseo as never, AGENT, HELLO)).failed).toHaveLength(1);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });
});

describe("picking an account by hand", () => {
  const openedAt = "2026-09-23T07:00:00.000Z";
  const WORK = "claude-work";
  const threeAccounts = (hello: Partial<StoredAccount> = {}) => ({
    accounts: [
      account(MAIN, "marketing", "main"),
      { ...account(HELLO, "hello", "managed"), ...hello },
      account(WORK, "work", "managed"),
    ] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: { [AGENT]: { accountId: MAIN, family: "claude" as const, openedAt } },
  });
  const limit = (): LimitHit => ({ kind: "window", resetsAt: inFuture(), message: "You've hit your session limit" });

  it("refuses an account at its limit while switching is on, rather than using another without saying so", async () => {
    const { service, store, reopened, paseo } = await setUp(
      threeAccounts({ limitedUntil: inFuture(), limitKind: "window" }),
      limit,
    );
    await expect(service.setAgentAccount(paseo as never, AGENT, HELLO)).rejects.toThrow(/hello is at its limit/);
    expect((await store.read()).bindings[AGENT]).toBeUndefined();
    expect(reopened).toEqual([]);
    expect((await service.view(paseo as never)).autoSwitch).toBe(true); // so the account button can say so too

    // With switching off, the agent goes there and stops at the limit, as the user asked.
    service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
    expect((await service.setAgentAccount(paseo as never, AGENT, HELLO)).reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("goes where the user picked during a failover, and keeps the pick", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let asked = () => {};
    const reading = new Promise<void>((resolve) => (asked = resolve));
    const { service, store, reopened, paseo, limitTurn } = await setUp(threeAccounts(), limit, {
      claude: {
        // Failover reads the full account's usage before it picks where to go.
        usage: async () => {
          asked();
          await gate;
          return { fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null };
        },
      },
    });
    const failing = limitTurn();
    await reading;
    const picking = service.setAgentAccount(paseo as never, AGENT, WORK);
    await vi.waitFor(async () => expect((await store.read()).bindings[AGENT]?.accountId).toBe(WORK));
    release();
    const [, picked] = await Promise.all([failing, picking]);

    const state = await store.read();
    expect(state.bindings[AGENT]).toMatchObject({ accountId: WORK, source: "user" });
    expect(state.sessions[AGENT]?.accountId).toBe(WORK);
    expect(reopened).toEqual([AGENT]);
    expect(picked).toMatchObject({ reopened: [], failed: [], pending: [] }); // failover already moved it there
  });
});

describe("telling the user how a move went", () => {
  const openedAt = "2026-09-23T07:00:00.000Z";
  const onMarketing = () => ({
    accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: { [AGENT]: { accountId: MAIN, family: "claude" as const, openedAt } },
  });
  const hit = (): LimitHit => ({ kind: "window", resetsAt: inFuture(), message: "" });

  it("notes a switch whose reload didn't work, and says the agent moves when its session next starts", async () => {
    const { service, notes, paseo } = await setUp(onMarketing(), hit, { reload: "fails" });
    const summary = await service.setAgentAccount(paseo as never, AGENT, HELLO);
    expect(summary.failed).toEqual([{ agentId: AGENT, error: "Timed out closing previous session during refresh" }]);
    expect(notes).toEqual([
      expect.objectContaining({ from: "marketing", to: "hello", reason: "manual", outcome: "pending" }),
    ]);
    expect(notes[0]?.detail).toBe("Reloading it didn't work: Timed out closing previous session during refresh.");
    expect((await service.view(paseo as never)).agents).toEqual([
      expect.objectContaining({ accountId: HELLO, pendingAccountId: MAIN, waiting: "restart" }),
    ]);
  });

  it("says a busy agent moves when its turn ends", async () => {
    const { service, paseo, agent } = await setUp(onMarketing(), hit);
    agent.status = "running";
    expect((await service.setAgentAccount(paseo as never, AGENT, HELLO)).deferred).toEqual([AGENT]);
    expect((await service.view(paseo as never)).agents).toEqual([
      expect.objectContaining({ accountId: HELLO, pendingAccountId: MAIN, waiting: "turn" }),
    ]);
  });
});

describe("answering before Paseo gives up", () => {
  // Paseo fails an RPC after 30 s but doesn't stop it, so a user who retries could start it twice.
  const openedAt = "2026-09-23T07:00:00.000Z";
  const onMarketing = () => ({
    accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: { [AGENT]: { accountId: MAIN, family: "claude" as const, openedAt } },
  });
  const hit = (): LimitHit => ({ kind: "window", resetsAt: inFuture(), message: "" });

  beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => void vi.useRealTimers());

  it("answers a move that takes long, and finishes it in the background", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started = () => {};
    const reloading = new Promise<void>((resolve) => (started = resolve));
    const { service, store, notes, paseo } = await setUp(onMarketing(), hit, {
      reloading: () => {
        started();
        return gate;
      },
    });
    const answer = service.setAgentAccount(paseo as never, AGENT, HELLO);
    await reloading;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await answer).toMatchObject({ reopened: [], failed: [], pending: [AGENT] });

    release();
    await vi.waitFor(() => expect(notes).toHaveLength(1));
    expect(notes[0]).toMatchObject({ to: "hello", outcome: "switched" });
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("answers removing an account whose agents take long to move", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started = () => {};
    const reloading = new Promise<void>((resolve) => (started = resolve));
    const { service, store, paseo } = await setUp(
      { ...onMarketing(), sessions: { [AGENT]: { accountId: HELLO, family: "claude" as const, openedAt } } },
      hit,
      {
        reloading: () => {
          started();
          return gate;
        },
      },
    );
    const answer = service.remove(paseo as never, HELLO);
    await reloading;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await answer).toEqual({
      affected: 1,
      archived: 0,
      moves: { reopened: [], deferred: [], failed: [], pending: [AGENT], continuedIn: null },
    });

    release();
    await vi.waitFor(async () => expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN));
  });

  it("answers a reset that takes long, and never spends a second one", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let spent = 0;
    const { service, paseo } = await setUp(onMarketing(), hit, {
      claude: {
        redeemReset: async () => {
          spent += 1;
          await gate;
          return { outcome: "reset", message: "Limits reset.", left: 0 };
        },
      },
    });
    const first = service.redeem(paseo as never, HELLO);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await first).toMatchObject({ outcome: "pending" });
    // Paseo had given up on it, so the user tries again.
    expect(await service.redeem(paseo as never, HELLO)).toMatchObject({
      outcome: "pending",
      message: expect.stringMatching(/already being used/),
    });

    release();
    await vi.waitFor(async () => expect((await service.redeem(paseo as never, HELLO)).outcome).toBe("already_used"));
    expect(spent).toBe(1);
  });

  it("doesn't spend a second reset after a restart within the grace", async () => {
    const redeemReset = vi.fn<FamilyAdapter["redeemReset"]>(async () => {
      return { outcome: "reset", message: "Limits reset.", left: 0 };
    });
    const { service, store, paseo } = await setUp(onMarketing(), hit, { claude: { redeemReset } });
    const beforeRedeem = Date.now();
    expect((await redeemNow(service, paseo, HELLO)).outcome).toBe("reset");
    const spentAt = (await store.read()).accounts.find((a) => a.id === HELLO)?.lastResetAt;
    // The persisted stamp is what a restarted service checks (RESET_GRACE_MS): a stamp an hour
    // old would be outside the grace and let the restart below spend a second reset.
    expect(spentAt).toBeDefined();
    expect(Date.parse(required(spentAt))).toBeGreaterThanOrEqual(beforeRedeem);
    expect(Date.parse(required(spentAt))).toBeLessThanOrEqual(Date.now());

    // A fresh service over the same registry has no in-memory record of the spend.
    const restarted = new Service(
      {
        claude: { ...claudeAdapter(hit), redeemReset },
        codex: claudeAdapter(hit),
        pi: absentPi(),
      },
      new StateStore(join(root, "state.json")),
      { resolve: async () => ({ claude: "claude" }) } as unknown as FamilyResolver,
      async () => ({ ok: true as const }),
    );
    services.push(restarted);
    expect((await redeemNow(restarted, paseo, HELLO)).outcome).toBe("already_used");
    expect(redeemReset).toHaveBeenCalledTimes(1);
  });

  it("reuses the persisted claim id after a restart when the first reply was lost", async () => {
    const seen: Array<string | undefined> = [];
    let attempts = 0;
    const redeemReset = vi.fn<FamilyAdapter["redeemReset"]>(async (_home, options) => {
      attempts += 1;
      seen.push(options?.claimId);
      // First attempt: the reply is lost, so the credit may have been spent server-side.
      if (attempts === 1) return { outcome: "error", message: "lost", left: null };
      return { outcome: "already_used", message: "used", left: 0 };
    });
    const { service, store, paseo } = await setUp(onMarketing(), hit, { claude: { redeemReset } });
    expect((await redeemNow(service, paseo, HELLO)).outcome).toBe("error");
    const pending = (await store.read()).accounts.find((a) => a.id === HELLO)?.pendingReset;
    expect(pending?.claimId).toBeTruthy();

    const restarted = new Service(
      {
        claude: { ...claudeAdapter(hit), redeemReset },
        codex: claudeAdapter(hit),
        pi: absentPi(),
      },
      new StateStore(join(root, "state.json")),
      { resolve: async () => ({ claude: "claude" }) } as unknown as FamilyResolver,
      async () => ({ ok: true as const }),
    );
    services.push(restarted);
    // Under the same claim, "already used" is the first attempt's success.
    expect(await redeemNow(restarted, paseo, HELLO)).toMatchObject({
      outcome: "reset",
      message: "The earlier reset on hello went through, so another one wasn't spent.",
    });
    expect(seen).toEqual([pending?.claimId, pending?.claimId]);
    // A definitive reply ends the claim.
    expect(
      (await new StateStore(join(root, "state.json")).read()).accounts.find((a) => a.id === HELLO)?.pendingReset,
    ).toBeUndefined();
  });

  it("keeps a banked reset when its retry identifier cannot be saved", async () => {
    const redeemReset = vi.fn<FamilyAdapter["redeemReset"]>(async () => ({
      outcome: "reset",
      message: "spent",
      left: 0,
    }));
    const { service, store, paseo } = await setUp(onMarketing(), hit, { claude: { redeemReset } });
    vi.spyOn(store, "update").mockRejectedValueOnce(new Error("disk full"));
    await expect(redeemNow(service, paseo, HELLO)).resolves.toMatchObject({ outcome: "error" });
    expect(redeemReset).not.toHaveBeenCalled();
  });

  it("won't spend under a reset claim past its retention window, whatever the reply was", async () => {
    let spent = 0;
    const redeemReset = vi.fn<FamilyAdapter["redeemReset"]>(async () => {
      spent += 1;
      return { outcome: "reset", message: "Limits reset.", left: 0 };
    });
    const reading: UsageRead = {
      fetchedAt: new Date().toISOString(),
      windows: [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: inFuture() }],
      cached: true,
      error: null,
      resets: { available: 1, usableNow: true, blockedReason: null, expiresAt: null, refills: [], label: null },
    };
    const { service, store, paseo } = await setUp(onMarketing(), hit, {
      claude: { redeemReset, usage: async () => ({ ...reading }) },
    });
    // A claim whose reply was lost long ago: the provider no longer dedups its id, so spending
    // under it again could take a second credit if the first attempt landed.
    await store.update((draft) => {
      const target = draft.accounts.find((entry) => entry.id === HELLO);
      if (target)
        target.pendingReset = {
          key: `claude|${HELLO}`,
          claimId: "stale-claim",
          at: new Date(Date.now() - 60 * 60_000).toISOString(),
        };
    });
    expect((await redeemNow(service, paseo, HELLO)).message).toMatch(/didn't get an answer a while ago/);
    expect(redeemReset).not.toHaveBeenCalled();
    expect(spent).toBe(0);
    const pending = async () => (await store.read()).accounts.find((a) => a.id === HELLO)?.pendingReset;
    await service.refreshUsage(HELLO, true, true);
    expect((await pending())?.claimId).toBe("stale-claim");
    reading.cached = false;
    await service.refreshUsage(HELLO, true, true);
    expect(await pending()).toBeUndefined();
    expect(redeemReset).not.toHaveBeenCalled();
    expect((await redeemNow(service, paseo, HELLO)).outcome).toBe("reset");
    expect(redeemReset).toHaveBeenCalledOnce();
  });

  it.each([
    [
      true,
      "Still using the reset on marketing. Its limits show here once it's done, and the agent carries on if a limit stopped it; don't use another.",
    ],
    [false, "Still using the reset on marketing. Its limits show here once it's done; don't use another."],
  ])("says the agent carries on after a slow reset only when Keep going is on (%s)", async (autoContinue, message) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { service, paseo, sent } = await setUp(onMarketing(), hit, {
      claude: {
        redeemReset: async () => {
          await gate;
          return { outcome: "reset", message: "Limits reset.", left: 0 };
        },
      },
      // The agent's last turn did stop at the limit.
      recent: inTurn("t", { type: "assistant_message", text: "You've hit your session limit · resets 3pm" }),
      detectLimit: detectClaudeLimit,
    });
    service.setPreferences(preferences.schema.parse({ autoSwitch: true, autoContinue }));
    const asked = service.redeem(paseo as never, MAIN, AGENT);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await asked).toEqual({ outcome: "pending", message, left: null, continued: false });

    release();
    if (autoContinue) await vi.waitFor(() => expect(sent).toHaveLength(1));
    else {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual([]);
    }
  });

  it("answers a usage refresh that has to renew a sign-in", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { service, paseo } = await setUp(onMarketing(), hit, {
      claude: {
        usage: async () => {
          await gate;
          return { fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null };
        },
      },
    });
    const viewing = service.view(paseo as never, true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await viewing).accounts).toHaveLength(2);
    release();
  });

  it("reads only the account asked for, when one is", async () => {
    const read: Array<string | null> = [];
    const { service, paseo } = await setUp(onMarketing(), hit, {
      claude: {
        identity: async (home) => ({
          signedIn: true,
          email: null,
          organization: null,
          identity: null,
          plan: home ? "max" : "ultra",
        }),
        usage: async (home: string | null) => {
          read.push(home);
          return { fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null };
        },
      },
    });
    const view = await service.view(paseo as never, true, HELLO);
    expect(view.accounts.find((entry) => entry.id === HELLO)?.plan).toBe("max");
    expect(view.accounts.find((entry) => entry.id === MAIN)?.plan).not.toBe("ultra");
    expect(read).toEqual([join(tmpdir(), HELLO)]);
  });
});

describe("a reading past its reset", () => {
  it("renews the sign-in, so an idle account that sat full is read again once it resets", async () => {
    const NOW = Date.parse("2026-10-24T12:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(NOW);
      const store = new StateStore(join(root, "state.json"));
      await store.update((draft) =>
        Object.assign(draft, {
          accounts: [account(MAIN, "main", "main")],
          defaults: { claude: MAIN, codex: null, pi: null },
        }),
      );
      const windows = (weekly: number) => [
        {
          id: "seven_day",
          label: "Weekly",
          usedPercent: weekly,
          resetsAt: new Date(NOW + 72 * 3_600_000).toISOString(),
        },
      ];
      // Like Claude with an expired sign-in: nothing is read unless the CLI renews it first.
      const renewals: boolean[] = [];
      let signedIn = true;
      const usage = async (_home: string | null, options: { renewLogin?: boolean } = {}): Promise<UsageRead> => {
        renewals.push(Boolean(options.renewLogin));
        const fetchedAt = new Date().toISOString();
        if (!signedIn && !options.renewLogin)
          return {
            fetchedAt,
            windows: [],
            error: "Usage shows up after this account is next used.",
            cached: false,
            resets: null,
          };
        return { fetchedAt, windows: windows(signedIn ? 100 : 0), error: null, cached: false, resets: null };
      };
      const claude = { ...claudeAdapter(() => ({ kind: "window", resetsAt: null, message: "" })), usage };
      const service = new Service(
        { claude, codex: { ...claude, family: "codex", portable: false } as FamilyAdapter, pi: absentPi() },
        store,
        { resolve: async () => ({ claude: "claude" as const }) } as unknown as FamilyResolver,
      );
      services.push(service);
      service.setPreferences(preferences.schema.parse({}));
      await service.refreshUsage(MAIN, true);
      signedIn = false;
      vi.setSystemTime(NOW + 3_600_000);
      await service.refreshUsage(MAIN, true);
      vi.setSystemTime(NOW + 73 * 3_600_000);
      await service.refreshUsage(MAIN, true);
      expect(renewals).toEqual([false, false, true]);
      // The renewed reading replaces the stale one, so the card and Up next see the reset.
      const shown = (await service.view(fakePaseo().paseo as never)).accounts.find((entry) => entry.id === MAIN)?.usage;
      expect(shown?.error).toBeNull();
      expect(shown?.windows.map((window) => window.usedPercent)).toEqual([0]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("renewing an expired sign-in in the background", () => {
  const NOW = Date.parse("2026-10-24T12:00:00Z");
  const MINUTE = 60_000;
  const minutesIn = () => (Date.now() - NOW) / MINUTE;
  const fiveHour = (usedPercent: number, resetsAt: number) => ({
    id: "five_hour",
    label: "5-hour",
    usedPercent,
    resetsAt: new Date(resetsAt).toISOString(),
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A service whose one account is the Claude CLI login, read through `usage`. */
  async function setUpAccount(usage: FamilyAdapter["usage"], patch: Partial<StoredAccount> = {}) {
    const store = new StateStore(join(root, "state.json"));
    await store.update((draft) =>
      Object.assign(draft, {
        accounts: [{ ...account(MAIN, "main", "main"), ...patch }],
        defaults: { claude: MAIN, codex: null, pi: null },
      }),
    );
    const claude = { ...claudeAdapter(() => ({ kind: "window", resetsAt: null, message: "" })), usage };
    const service = new Service(
      { claude, codex: { ...claude, family: "codex", portable: false } as FamilyAdapter, pi: absentPi() },
      store,
      { resolve: async () => ({ claude: "claude" as const }) } as unknown as FamilyResolver,
    );
    services.push(service);
    service.setPreferences(preferences.schema.parse({}));
    return { service, store };
  }

  /**
   * An account read full two hours before NOW, in a 5-hour window that reset an hour before NOW.
   * Its sign-in has expired since, and renewing it never works (revoked, offline, or `claude`
   * missing), so the reading stays past its reset. `reads` and `asked` are the minutes after NOW at
   * which it was read, and at which a read asked to renew it.
   */
  async function setUpPastReset(patch: Partial<StoredAccount> = {}) {
    let expired = false;
    const reads: number[] = [];
    const asked: number[] = [];
    const { service, store } = await setUpAccount(async (_home, options = {}) => {
      const fetchedAt = new Date().toISOString();
      if (!expired)
        return { fetchedAt, windows: [fiveHour(100, NOW - 60 * MINUTE)], error: null, cached: false, resets: null };
      reads.push(minutesIn());
      if (options.renewLogin) asked.push(minutesIn());
      return {
        fetchedAt,
        windows: [],
        error: "Usage shows up after this account is next used.",
        cached: false,
        resets: null,
      };
    }, patch);
    vi.setSystemTime(NOW - 120 * MINUTE);
    await service.refreshUsage(MAIN);
    expired = true;
    return { service, store, reads, asked };
  }

  /** A read nobody asked to renew the sign-in for, like the upkeep tick's, `minute` minutes after NOW. */
  async function readAt(service: Service, minute: number) {
    vi.setSystemTime(NOW + minute * MINUTE);
    await service.refreshUsage(MAIN);
  }

  it("asks to renew at most every 30 minutes when renewing never works", async () => {
    const { service, reads, asked } = await setUpPastReset();
    // The default account is read every 5 minutes.
    const minutes = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60];
    for (const minute of minutes) await readAt(service, minute);
    expect(reads).toEqual(minutes);
    expect(asked).toEqual([0, 30, 60]);
  });

  it("doesn't renew a disabled account's sign-in", async () => {
    const { service, store, asked } = await setUpPastReset({ disabled: true });
    for (const minute of [0, 20, 40, 60]) await readAt(service, minute);
    expect(asked).toEqual([]);
    // Enabled again, the next read renews it.
    await store.update((draft) => {
      required(draft.accounts[0]).disabled = false;
    });
    await readAt(service, 65);
    expect(asked).toEqual([65]);
  });

  it("renews a window-limited account with no live reading, so a reset used elsewhere lifts the limit", async () => {
    // The 5-hour window filled 10 minutes before NOW and resets 4 hours after it. The sign-in has
    // expired since, so reads only get Claude Code's cached copy, older than the last live reading,
    // until one renews it. By then a reset used on another machine has emptied the window.
    const resetsAt = NOW + 240 * MINUTE;
    let fresh = true;
    let used = 100;
    const asked: number[] = [];
    const { service, store } = await setUpAccount(async (_home, options = {}) => {
      if (options.renewLogin) {
        asked.push(minutesIn());
        fresh = true;
      }
      if (!fresh)
        return {
          fetchedAt: new Date(NOW - 15 * MINUTE).toISOString(),
          windows: [fiveHour(100, resetsAt)],
          error: null,
          cached: true,
          resets: null,
        };
      return {
        fetchedAt: new Date().toISOString(),
        windows: [fiveHour(used, resetsAt)],
        error: null,
        cached: false,
        resets: null,
      };
    });
    const limitedUntil = async () => required((await store.read()).accounts[0]).limitedUntil;

    await readAt(service, -10); // full, so the reading records the window limit
    expect(await limitedUntil()).not.toBeNull();
    fresh = false;
    await readAt(service, 0); // only the cached copy
    used = 0;
    await readAt(service, 1); // renews and finds room
    expect(await limitedUntil()).toBeNull();
    expect(asked).toEqual([1]);
  });

  it("still renews on every explicit refresh (↻)", async () => {
    const { service, asked } = await setUpPastReset();
    const paseo = fakePaseo().paseo as never;
    await readAt(service, 0);
    for (const minute of [1, 2]) {
      vi.setSystemTime(NOW + minute * MINUTE);
      await service.view(paseo, true);
    }
    // An explicit refresh counts as an attempt too, so the next background renewal waits 30 minutes from it.
    await readAt(service, 30);
    await readAt(service, 32);
    expect(asked).toEqual([0, 1, 2, 32]);
  });
});

describe("the account button's reason row", () => {
  it("names a near weekly reset as why an agent started on its account, only while it's still there", async () => {
    const { service, store } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        bindings: {
          [AGENT]: { accountId: HELLO, source: "balance", at: new Date().toISOString(), selectionReason: "headroom" },
        },
        sessions: {},
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "" }),
    );
    const paseo = fakePaseo().paseo as never;
    const route = async () => (await service.view(paseo)).agents.find((entry) => entry.agentId === AGENT);

    // Most room left is how balancing always picks, so it gets no row.
    expect((await route())?.accountId).toBe(HELLO);
    expect((await route())?.selectionReason).toBeUndefined();

    await store.update((draft) => {
      required(draft.bindings[AGENT]).selectionReason = "weekly_reset";
    });
    expect(await route()).toMatchObject({ accountId: HELLO, selectionReason: "weekly_reset" });

    await store.update((draft) => {
      required(draft.bindings[AGENT]).selectionReason = "weekly_room";
    });
    expect(await route()).toMatchObject({ accountId: HELLO, selectionReason: "weekly_room" });

    // Moved off it for now, so the account the menu shows wasn't picked for its reset.
    await store.update((draft) => {
      required(draft.accounts.find((entry) => entry.id === HELLO)).limitedUntil = inFuture();
    });
    expect((await route())?.accountId).toBe(MAIN);
    expect((await route())?.selectionReason).toBeUndefined();
  });
});

describe("pending placements", () => {
  it("records none for Paseo's helper sessions, which open in no workspace", async () => {
    const { service, paseo } = await setUp(
      {
        accounts: [account(MAIN, "work", "main"), account(HELLO, "personal", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
      },
      () => {
        throw new Error("unused");
      },
    );
    service.setPreferences(preferences.schema.parse({ balanceNewAgents: true }));
    const open = (agentId: string, extra: Record<string, unknown>) =>
      service.onSessionOpen(
        { agentId, provider: "claude", reason: "create", purpose: "interactive", env: {}, ...extra } as never,
        { paseo } as never,
      );
    await open("commit-message", {});
    await open("hidden-helper", { workspaceId: "ws-1", background: true });
    expect(pendingOn(service, MAIN) + pendingOn(service, HELLO)).toBe(0);
    await open("new-agent", { workspaceId: "ws-1" });
    expect(pendingOn(service, MAIN) + pendingOn(service, HELLO)).toBe(1);
  });

  it("uses a compatible backup for new agents only when the requested model has no route", async () => {
    const { service, paseo, store } = await setUp(
      {
        accounts: [account(MAIN, "work", "main"), account(HELLO, "personal", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
      },
      () => {
        throw new Error("unused");
      },
    );
    const listModels = vi.fn(async () => ({ models: [{ id: "sonnet", thinkingOptions: [{ id: "low" }] }] }));
    Object.assign(paseo, { providers: { listModels } });
    const create = async (thinkingOptionId = "low", metadata = {}) => {
      const request = { config: { provider: "claude", cwd: root, model: "opus", thinkingOptionId }, metadata };
      return (await service.onAgentCreate(request as never, { paseo } as never)) ?? request;
    };
    await service.setPriority(MAIN, undefined, undefined, ["opus", "sonnet"]);
    await service.setPriority(HELLO, undefined, undefined, ["opus"]);
    expect((await create()).config.model).toBe("opus");
    service.setPreferences(
      preferences.schema.parse({ modelFallback: { provider: "claude", from: "opus", to: "sonnet" } }),
    );
    expect((await create("low", { "subscriptions.account": MAIN })).config.model).toBe("opus");
    expect(listModels).not.toHaveBeenCalled();
    expect((await create("high")).config.model).toBe("opus");
    const changed = await create();
    expect(changed.config.model).toBe("sonnet");
    await service.onSessionOpen(
      {
        provider: "claude",
        agentId: "new",
        reason: "create",
        purpose: "interactive",
        metadata: changed.metadata,
        env: {},
      } as never,
      { paseo } as never,
    );
    expect((await store.read()).sessions.new?.accountId).toBe(HELLO);
    await service.setNextAgent(HELLO, true);
    expect((await create()).config.model).toBe("opus");
    await service.setNextAgent(HELLO, false);
    await service.setPriority(MAIN, undefined, undefined, []);
    expect((await create()).config.model).toBe("opus");
  });

  it("previews an outage without consuming a one-time pick", async () => {
    const { service, store } = await setUp(
      {
        accounts: [account(MAIN, "work", "main"), account(HELLO, "personal", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
      },
      () => {
        throw new Error("unused");
      },
    );
    await service.setNextAgent(HELLO, true);
    await service.setPriority(HELLO, undefined, undefined, ["Opus", "opus", "gpt-5.4"]);
    const before = structuredClone(await store.read());
    expect(before.accounts.find((a) => a.id === HELLO)?.excludedModels).toEqual(["opus", "gpt-5.4"]);
    expect(await service.previewRoute("claude", "claude-opus-4")).toMatchObject({
      selected: "work",
      reasons: expect.arrayContaining([{ label: "personal", reason: "Model excluded" }]),
    });
    expect((await service.previewRoute("claude", "gpt-5.4-mini")).selected).toBe("personal");
    expect((await service.previewRoute("claude", "GPT-5.4")).selected).toBe("work");
    expect((await service.previewRoute("claude", "")).selected).toBe("personal");
    expect(await service.previewRoute("claude", "", HELLO)).toMatchObject({
      selected: "work",
      reasons: expect.arrayContaining([{ label: "personal", reason: "Simulated unavailable" }]),
    });
    expect(await store.read()).toEqual(before);
    await service.setPriority(HELLO, undefined, undefined, []);
    expect((await service.previewRoute("claude", "claude-opus-4")).selected).toBe("personal");
  });

  it("splits concurrent creates by weight within the first eligible priority", async () => {
    const { service, store, paseo } = await setUp(
      {
        accounts: [account(MAIN, "work", "main"), account(HELLO, "personal", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
      },
      () => {
        throw new Error("unused");
      },
    );
    service.setPreferences(preferences.schema.parse({ balanceNewAgents: true, routingStrategy: "weighted" }));
    await service.setPriority(HELLO, 1);
    await service.setPriority(HELLO, undefined, 2);
    const create = (agentId: string) =>
      service.onSessionOpen(
        {
          agentId,
          provider: "claude",
          reason: "create",
          purpose: "interactive",
          workspaceId: "ws-1",
          env: {},
        } as never,
        { paseo } as never,
      );
    await create("priority");
    expect((await store.read()).sessions.priority?.accountId).toBe(HELLO);
    await service.setPriority(MAIN, 1);
    const ids = ["one", "two", "three"];
    await Promise.all(ids.map(create));
    const { sessions } = await store.read();
    expect(ids.map((id) => sessions[id]?.accountId).sort()).toEqual([MAIN, HELLO, HELLO].sort());
  });

  it("spreads concurrent new agents by pending placements", async () => {
    const { service, store, paseo } = await setUp(
      {
        accounts: [account(MAIN, "work", "main"), account(HELLO, "personal", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
      },
      () => {
        throw new Error("unused");
      },
    );
    service.setPreferences(preferences.schema.parse({ balanceNewAgents: true }));
    const context = { paseo } as never;
    const create = (agentId: string) =>
      service.onSessionOpen(
        {
          agentId,
          provider: "claude",
          reason: "create",
          purpose: "interactive",
          workspaceId: "ws-1",
          env: {},
        } as never,
        context,
      );
    await Promise.all([create("new-a"), create("new-b")]);
    const { sessions } = await store.read();
    expect(new Set([sessions["new-a"]?.accountId, sessions["new-b"]?.accountId])).toEqual(new Set([MAIN, HELLO]));
  });

  it("view names the pacedNext account", async () => {
    const { service, paseo } = await setUp(
      {
        accounts: [account(MAIN, "work", "main"), account(HELLO, "personal", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
      },
      () => {
        throw new Error("unused");
      },
    );
    expect((await service.view(paseo as never)).pacedNext).toBeUndefined();
    service.setPreferences(preferences.schema.parse({ balanceNewAgents: true }));
    await service.onSessionOpen(
      {
        agentId: "new-a",
        provider: "claude",
        reason: "create",
        purpose: "interactive",
        workspaceId: "ws-1",
        env: {},
      } as never,
      { paseo } as never,
    );
    const placed = (await service.view(paseo as never)).accounts.find((a) => a.pace && a.pace.pending > 0)?.id;
    // Exactly one of the two accounts took the balanced agent, and pacedNext names the other.
    expect([MAIN, HELLO]).toContain(placed);
    expect((await service.view(paseo as never)).pacedNext?.claude).toBe(placed === MAIN ? HELLO : MAIN);
  });

  it("logs pace scores for a balanced new agent", async () => {
    const { service, paseo } = await setUp(
      {
        accounts: [account(MAIN, "work", "main"), account(HELLO, "personal", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
      },
      () => {
        throw new Error("unused");
      },
    );
    service.setPreferences(preferences.schema.parse({ balanceNewAgents: true }));
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await service.onSessionOpen(
        {
          agentId: "agent-new",
          provider: "claude",
          reason: "create",
          purpose: "interactive",
          workspaceId: "ws-1",
          env: {},
        } as never,
        { paseo } as never,
      );
      expect(logged.mock.calls.map((call) => String(call[0]))).toContainEqual(
        expect.stringMatching(
          /\[Paseo Subscriptions\] placed agent-new on .*5h .* wk .* score .* gated (yes|no) pending \d+ seen 5h \S+ week room /,
        ),
      );
    } finally {
      logged.mockRestore();
    }
  });
});

describe("an API account's refused key", () => {
  const API = "claude-api";

  it("marks the account and moves the agent to a subscription account", async () => {
    const refused = () => "Invalid API key · Fix external API key";
    const { store, reopened, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), { ...account(API, "gateway", "managed"), auth: "api" }] as never,
        defaults: { claude: API, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: API, family: "claude", openedAt: new Date().toISOString() } },
      },
      () => {
        throw new Error("unused: no limit in this turn");
      },
      { detectLimit: () => null, detectSignOut: refused },
    );
    await limitTurn();
    const state = await store.read();
    // `claude auth status` would still say "logged in" for any key, so the refusal counts.
    expect(state.accounts.find((a) => a.id === API)?.signedIn).toBe(false);
    expect(reopened).toEqual([AGENT]);
    expect(notes.at(-1)).toMatchObject({ from: "gateway", to: "marketing", outcome: "switched" });
  });

  it("takes no completed turn for a refused key, whatever its reply quotes", async () => {
    const reply = "OAuth token has expired for the Gmail sync job, so I added a refresh before each run.";
    const { service, store, paseo, reopened, startTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), { ...account(API, "gateway", "managed"), auth: "api" }] as never,
        defaults: { claude: API, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: API, family: "claude", openedAt: new Date().toISOString() } },
      },
      () => {
        throw new Error("unused: no limit in this turn");
      },
      {
        detectLimit: detectClaudeLimit,
        detectSignOut: detectClaudeSignOut,
        recent: inTurn("t", { type: "user_message", text: "Go on." }, { type: "assistant_message", text: reply }),
      },
    );
    await startTurn();
    await service.onTurnEnded(
      { agent: { id: AGENT, provider: "claude" }, turnId: "t", outcome: { kind: "completed" } } as never,
      { paseo } as never,
    );
    expect((await store.read()).accounts.find((a) => a.id === API)?.signedIn).toBe(true);
    expect(reopened).toEqual([]);
  });

  it("leaves a subscription account alone when its login still checks out", async () => {
    const { store, reopened, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: HELLO, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: new Date().toISOString() } },
      },
      () => {
        throw new Error("unused: no limit in this turn");
      },
      { detectLimit: () => null, detectSignOut: () => "Not logged in · Please run /login" },
    );
    await limitTurn();
    expect((await store.read()).accounts.find((a) => a.id === HELLO)?.signedIn).toBe(true);
    expect(reopened).toEqual([]);
  });
});

describe("forking to the other provider by hand", () => {
  /** A ChatGPT agent out of room, and Claude accounts as given; the fork never gets as far as starting an agent. */
  async function refusal(claude: Array<Record<string, unknown>>) {
    const CODEX_MAIN = MAIN_ACCOUNT_ID.codex;
    const store = new StateStore(join(root, "state.json"));
    await store.update((draft) =>
      Object.assign(draft, {
        accounts: [
          { ...account(CODEX_MAIN, "hello", "main"), family: "codex", limitedUntil: inFuture(), limitKind: "window" },
          ...claude,
        ],
        defaults: { claude: MAIN, codex: CODEX_MAIN, pi: null },
      }),
    );
    const agent = {
      id: AGENT,
      provider: "codex",
      status: "idle",
      title: "Fix the build",
      archivedAt: null,
      labels: {},
    };
    const paseo = {
      config: { get: async () => ({ config: { providers: {} } }) },
      providers: {
        listAvailable: async () => ({
          providers: [
            { provider: "claude", available: true },
            { provider: "codex", available: true },
          ],
        }),
      },
      agents: {
        list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({ refresh: async () => ({ agent }) }),
      },
    };
    const service = new Service(
      {
        claude: claudeAdapter(() => ({ kind: "window", resetsAt: inFuture(), message: "" })),
        codex: {
          ...claudeAdapter(() => ({ kind: "window", resetsAt: null, message: "" })),
          family: "codex",
          portable: false,
        } as FamilyAdapter,
        pi: absentPi(),
      },
      store,
      { resolve: async () => ({ claude: "claude" as const, codex: "codex" as const }) } as unknown as FamilyResolver,
      async () => ({ ok: true as const }),
    );
    return service.forkAgent(paseo as never, AGENT);
  }

  it("says an API account won't take the work over, rather than that every account is at its limit", async () => {
    const limited = { ...account(MAIN, "marketing", "main"), limitedUntil: inFuture(), limitKind: "window" };
    const api = { ...account("claude-api", "gateway", "managed"), auth: "api" };
    await expect(refusal([limited, api])).rejects.toThrow(/only Claude accounts with room use an API key/);
    await expect(refusal([limited])).rejects.toThrow("Every Claude account is at its limit too.");
    // The setting is suggested only where it would let the key take over: one on Anthropic's API.
    const setting = /turn on “Use paid APIs as a last resort”/;
    await expect(
      refusal([limited, { ...api, identity: "api|https://gw.example.com|0123456789abcdef" }]),
    ).rejects.toThrow(/pick it from the agent's account button\.$/);
    await expect(refusal([limited, { ...api, identity: "api|anthropic|0123456789abcdef" }])).rejects.toThrow(setting);
  });
});

describe("an API account at a limit with every other account out", () => {
  it("is never spent a banked reset on automatically, which it doesn't have", async () => {
    const redeemed: Array<string | null> = [];
    const api = { ...account("claude-api", "Gateway", "managed"), auth: "api" as const };
    const main = { ...account(MAIN, "main", "main"), limitedUntil: inFuture(), limitKind: "window" as const };
    const { service, limitTurn } = await setUp(
      {
        accounts: [main as never, api as never],
        defaults: { claude: "claude-api", codex: null, pi: null },
        sessions: { [AGENT]: { accountId: "claude-api", family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } },
      },
      () => ({ kind: "window", resetsAt: inFuture(), message: "429 from the gateway" }),
      {
        claude: {
          redeemReset: async (home: string | null) => {
            redeemed.push(home);
            return { outcome: "reset", message: "Limits reset.", left: 0 };
          },
        },
      },
    );
    service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
    await limitTurn();
    expect(redeemed).toEqual([]);
  });
});

describe("AWS Bedrock as the last resort", () => {
  const window = () => ({ kind: "window" as const, resetsAt: inFuture(), message: "You've hit your session limit" });
  const bedrock = {
    ...account("claude-bedrock", "bedrock", "managed"),
    auth: "api" as const,
    provider: "bedrock" as const,
    identity: "bedrock|eu-central-1|host",
  };
  const onlyMain = {
    accounts: [account(MAIN, "main", "main"), bedrock] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: {},
  };

  it("previews Bedrock as the paid reserve", async () => {
    const { service } = await setUp(
      {
        accounts: [account(MAIN, "main", "main"), bedrock] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      () => null as never,
    );
    service.setPreferences(preferences.schema.parse({ paidApiFallback: true }));
    const { reasons } = await service.previewRoute("claude", "");
    expect(reasons.find(({ label }) => label === bedrock.label)?.reason).toBe("Paid reserve");
  });

  it("isn't used with paid API fallback off (the default): the agent stays at its limit", async () => {
    const { store, reopened, notes, limitTurn } = await setUp(onlyMain, window);
    await limitTurn();
    expect((await store.read()).sessions[AGENT]?.accountId).not.toBe(bedrock.id);
    expect(reopened).toEqual([]);
    expect(notes.at(-1)).toMatchObject({ outcome: "stayed" });
  });

  it("uses Bedrock as a paid fallback until the subscription has room", async () => {
    const { service, store, reopened, notes, limitTurn, paseo } = await setUp(onlyMain, window);
    service.setPreferences(preferences.schema.parse({ paidApiFallback: true }));
    await limitTurn();
    const state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(bedrock.id);
    expect(reopened).toEqual([AGENT]);
    expect(state.bindings[AGENT]?.accountId).not.toBe(bedrock.id);
    expect(notes.at(-1)).toMatchObject({ to: "bedrock", outcome: "switched" });
    expect(notes.at(-1)?.detail).toMatch(/AWS Bedrock, a paid API billed per token/);

    await service.clearLimit(MAIN);
    // Past alignment's one-minute grace period after a turn.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    try {
      await service.alignSessions(paseo as never);
    } finally {
      vi.useRealTimers();
    }
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
    expect(reopened).toEqual([AGENT, AGENT]);
    expect(notes.at(-1)).toMatchObject({ reason: "room", to: "main" });
  });

  it("when the default changes with open agents kept, keeps one on Bedrock as the user's pick only if Bedrock was the default", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const keep = preferences.schema.parse({ paidApiFallback: true, moveAgentsOnDefaultChange: false });
    const at = new Date().toISOString();
    const sessions = { [AGENT]: { accountId: bedrock.id, family: "claude" as const, openedAt: at } };
    const accounts = [account(MAIN, "main", "main"), account(HELLO, "hello", "managed"), bedrock] as never;
    // Bedrock was the default: the user chose it, so the agent stays there.
    const chosen = await setUp({ accounts, defaults: { claude: bedrock.id, codex: null, pi: null }, sessions }, window);
    chosen.service.setPreferences(keep);
    await chosen.service.setDefault(chosen.paseo as never, MAIN);
    expect((await chosen.store.read()).bindings[AGENT]).toMatchObject({ accountId: bedrock.id, source: "user" });
    // Bedrock was only standing in: kept for now, and let go once a subscription can take the agent.
    const standing = await setUp(
      { accounts, defaults: { claude: MAIN, codex: null, pi: null }, sessions, bindings: {} },
      window,
    );
    standing.service.setPreferences(keep);
    await standing.service.setDefault(standing.paseo as never, HELLO);
    expect((await standing.store.read()).bindings[AGENT]).toMatchObject({ accountId: bedrock.id, source: "auto" });
  });

  it("keeps its agents there when it throttles while every subscription is out, rather than sending them back to a limited one", async () => {
    const OTHER = "agent-2";
    const at = new Date().toISOString();
    const { service, store, reopened, notes, paseo } = await setUp(
      {
        ...onlyMain,
        accounts: [
          { ...account(MAIN, "main", "main"), limitedUntil: inFuture(), limitKind: "window", limitedAt: at },
          bedrock,
        ] as never,
        sessions: {
          [AGENT]: { accountId: bedrock.id, family: "claude", openedAt: at },
          [OTHER]: { accountId: bedrock.id, family: "claude", openedAt: at },
        },
      },
      window,
    );
    service.setPreferences(preferences.schema.parse({ paidApiFallback: true }));
    // A second agent, idle on Bedrock, that moving idle agents off a throttled account looks at.
    const agent = required((await paseo.agents.ref().refresh()).agent);
    const other = { ...agent, id: OTHER };
    paseo.agents.list = async () => ({
      entries: [{ agent }, { agent: other }],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    const { ref } = paseo.agents;
    paseo.agents.ref = ((id: string) => {
      const handle = ref();
      return { ...handle, refresh: async () => ({ agent: id === OTHER ? other : agent }) };
    }) as typeof ref;
    const idle = vi.spyOn(service as unknown as { moveIdleAgentsOff: () => Promise<void> }, "moveIdleAgentsOff");
    await service.onTurnEnded(
      {
        agent: { id: AGENT, provider: "claude" },
        turnId: null,
        outcome: { kind: "failed", error: { message: "ThrottlingException: Rate exceeded" } },
      } as never,
      { paseo } as never,
    );
    expect(idle).toHaveBeenCalledTimes(1);
    await required(idle.mock.results[0]).value;
    const state = await store.read();
    expect(state.accounts.find((entry) => entry.id === bedrock.id)?.limitedUntil).not.toBeNull();
    expect(reopened).toEqual([]);
    expect(state.sessions[AGENT]?.accountId).toBe(bedrock.id);
    expect(state.sessions[OTHER]?.accountId).toBe(bedrock.id);
    // The throttled agent's timeline says every account is at its limit; the idle one gets nothing.
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ reason: "exhausted", outcome: "stayed", to: "bedrock" });
  });

  it("leaves an idle agent on a throttled Bedrock at the alignment check while its subscription is out too", async () => {
    const at = new Date().toISOString();
    const until = new Date(Date.now() + 10 * 60_000).toISOString();
    const { service, store, reopened, notes, paseo } = await setUp(
      {
        ...onlyMain,
        accounts: [
          { ...account(MAIN, "main", "main"), limitedUntil: until, limitKind: "window", limitedAt: at },
          { ...bedrock, limitedUntil: until, limitKind: "window", limitedAt: at },
        ] as never,
        sessions: { [AGENT]: { accountId: bedrock.id, family: "claude", openedAt: at } },
      },
      window,
    );
    service.setPreferences(preferences.schema.parse({ paidApiFallback: true }));
    // 30 s later, past the minute after its turn that alignment leaves an agent alone for.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    try {
      await service.alignSessions(paseo as never);
    } finally {
      vi.useRealTimers();
    }
    expect(reopened).toEqual([]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(bedrock.id);
    expect(notes).toEqual([]);
  });

  it("still moves an idle agent back off Bedrock while Bedrock is usable and the subscription has room", async () => {
    const at = new Date().toISOString();
    const { service, store, reopened, notes, paseo } = await setUp(
      { ...onlyMain, sessions: { [AGENT]: { accountId: bedrock.id, family: "claude", openedAt: at } } },
      window,
    );
    service.setPreferences(preferences.schema.parse({ paidApiFallback: true }));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    try {
      await service.alignSessions(paseo as never);
    } finally {
      vi.useRealTimers();
    }
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
    expect(reopened).toEqual([AGENT]);
    expect(notes.at(-1)).toMatchObject({ reason: "room", to: "main" });
  });

  describe("with banked resets used automatically too", () => {
    const redeeming = (outcome: "reset" | "none", calls: Array<string | null>) => ({
      claude: {
        redeemReset: async (home: string | null) => {
          calls.push(home);
          return outcome === "reset"
            ? { outcome, message: "Limits reset.", left: 0 }
            : { outcome, message: "No banked resets.", left: 0 };
        },
      },
    });

    it("spends the free reset first, and doesn't move the agent onto Bedrock", async () => {
      const calls: Array<string | null> = [];
      const { service, store, reopened, notes, limitTurn } = await setUp(onlyMain, window, redeeming("reset", calls));
      service.setPreferences(preferences.schema.parse({ paidApiFallback: true, autoRedeem: true }));
      await limitTurn();
      expect(calls).toHaveLength(1);
      expect((await store.read()).sessions[AGENT]?.accountId).not.toBe(bedrock.id);
      expect(reopened).toEqual([]);
      expect(notes.at(-1)).toMatchObject({ outcome: "reset" });
    });

    it("cancels a queued automatic reset if the user turns it off before the request", async () => {
      const calls: Array<string | null> = [];
      const { service, store, notes, limitTurn } = await setUp(onlyMain, window, redeeming("reset", calls));
      service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
      const update = store.update.bind(store);
      let canceled = false;
      vi.spyOn(store, "update").mockImplementation(async (change) => {
        const state = await update(change);
        if (!canceled && state.accounts.some((entry) => entry.pendingReset)) {
          canceled = true;
          service.setPreferences(preferences.schema.parse({ autoRedeem: false }));
        }
        return state;
      });
      await limitTurn();
      expect(canceled).toBe(true);
      expect(calls).toEqual([]);
      expect((await store.read()).accounts.some((entry) => entry.pendingReset)).toBe(false);
      expect(notes.at(-1)).toMatchObject({ outcome: "stayed" });
    });

    it("does not redeem a banked reset when a capped account also hits a provider limit", async () => {
      const calls: Array<string | null> = [];
      const { service, store, notes, limitTurn } = await setUp(onlyMain, window, {
        ...redeeming("reset", calls),
        usage: () => ({
          fetchedAt: new Date().toISOString(),
          windows: [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: inFuture() }],
          error: null,
          cached: false,
          resets: { available: 1, usableNow: true, blockedReason: null, expiresAt: null, refills: [], label: null },
        }),
      });
      await store.update((draft) => {
        required(draft.accounts.find((entry) => entry.id === MAIN)).quotaCeilings = { five_hour: 80 };
      });
      service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
      await limitTurn();
      expect(calls).toEqual([]);
      expect(notes.at(-1)).toMatchObject({ outcome: "stayed" });
    });

    it("keeps a reset when the requested model would remain blocked", async () => {
      const calls: Array<string | null> = [];
      const { service, store, agent, limitTurn } = await setUp(onlyMain, window, redeeming("reset", calls));
      Object.assign(agent, { model: "claude-opus" });
      await store.update((draft) => {
        required(draft.accounts.find((a) => a.id === MAIN)).modelLimits.opus = {
          until: inFuture(),
          at: new Date().toISOString(),
          source: "turn",
        };
      });
      service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
      await limitTurn();
      expect(calls).toEqual([]);
    });

    it("respects the Opus ceiling when the provider five-hour limit also hits", async () => {
      const calls: Array<string | null> = [];
      const { service, store, notes, limitTurn } = await setUp(onlyMain, window, {
        ...redeeming("reset", calls),
        usage: () => ({
          fetchedAt: new Date().toISOString(),
          windows: [
            { id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: inFuture() },
            { id: "seven_day_opus", label: "Weekly · Opus", usedPercent: 81, resetsAt: inFuture() },
          ],
          error: null,
          cached: false,
          resets: { available: 1, usableNow: true, blockedReason: null, expiresAt: null, refills: [], label: null },
        }),
      });
      await store.update((draft) => {
        required(draft.accounts.find((entry) => entry.id === MAIN)).quotaCeilings = { seven_day_opus: 80 };
      });
      service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
      await limitTurn();
      expect(calls).toEqual([]);
      expect(notes.at(-1)).toMatchObject({ outcome: "stayed" });
    });

    it("moves onto Bedrock only once no reset could be spent", async () => {
      const calls: Array<string | null> = [];
      const { service, store, reopened, notes, limitTurn } = await setUp(onlyMain, window, redeeming("none", calls));
      service.setPreferences(preferences.schema.parse({ paidApiFallback: true, autoRedeem: true }));
      await limitTurn();
      expect(calls).toHaveLength(1);
      expect((await store.read()).sessions[AGENT]?.accountId).toBe(bedrock.id);
      expect(reopened).toEqual([AGENT]);
      expect(notes.at(-1)).toMatchObject({ to: "bedrock", outcome: "switched" });
    });

    /** `MAIN` at its 5-hour limit, whose latest reading shows a banked reset (`usableNow` says whether it can be spent now). */
    async function limitedWithReset(
      usableNow: boolean,
      prefs: Record<string, unknown>,
      accounts: unknown[] = [account(MAIN, "main", "main"), bedrock],
    ) {
      const t = await setUp({ ...onlyMain, accounts: accounts as never }, window);
      t.service.setPreferences(preferences.schema.parse({ paidApiFallback: true, autoRedeem: true, ...prefs }));
      await t.store.update((draft) => {
        Object.assign(required(draft.accounts.find((entry) => entry.id === MAIN)), {
          limitedUntil: inFuture(),
          limitKind: "window",
          limitedAt: new Date().toISOString(),
        });
      });
      const reading: Usage = {
        fetchedAt: new Date().toISOString(),
        windows: [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: null }],
        error: null,
        cached: false,
        credits: null,
        resets: { available: 1, usableNow, blockedReason: null, expiresAt: null, refills: [], label: null },
      };
      (t.service as unknown as { usage: Map<string, Usage> }).usage.set(MAIN, reading);
      const open = async (agentId: string, reason: "create" | "resume" | "refresh") => {
        await t.service.onSessionOpen(
          {
            agentId,
            provider: "claude",
            reason,
            purpose: "interactive",
            env: {},
            workspaceId: "w",
            cwd: root,
            metadata: {},
          } as never,
          { paseo: t.paseo } as never,
        );
      };
      return { ...t, open, reading };
    }

    it("opens a new agent on a limited subscription with a usable banked reset, not on Bedrock", async () => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const t = await limitedWithReset(true, {});
      await t.open("fresh", "create");
      expect((await t.store.read()).sessions.fresh?.accountId).toBe(MAIN);
      // With "Spread new agents across accounts" on too.
      t.service.setPreferences(
        preferences.schema.parse({ paidApiFallback: true, autoRedeem: true, balanceNewAgents: true }),
      );
      await t.open("spread", "create");
      expect((await t.store.read()).sessions.spread?.accountId).toBe(MAIN);
    });

    it("does not route a new agent to a capped subscription for its banked reset", async () => {
      const t = await limitedWithReset(true, {});
      await t.store.update((draft) => {
        required(draft.accounts.find((entry) => entry.id === MAIN)).quotaCeilings = { five_hour: 80 };
      });
      await t.open("fresh", "create");
      expect((await t.store.read()).sessions.fresh?.accountId).toBe(bedrock.id);
    });

    it("routes a new agent to Bedrock when the Opus ceiling rules out spending a reset", async () => {
      const t = await limitedWithReset(true, {});
      t.reading.windows.push({ id: "seven_day_opus", label: "Weekly · Opus", usedPercent: 81, resetsAt: inFuture() });
      await t.store.update((draft) => {
        required(draft.accounts.find((entry) => entry.id === MAIN)).quotaCeilings = { seven_day_opus: 80 };
      });

      await t.open("fresh", "create");

      expect((await t.store.read()).sessions.fresh?.accountId).toBe(bedrock.id);
    });

    it("keeps an existing agent on its limited subscription when it resumes or is aligned, so its next turn spends the reset", async () => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const t = await limitedWithReset(true, {});
      await t.store.update((draft) => {
        draft.bindings[AGENT] = { accountId: MAIN, source: "user", at: new Date().toISOString() };
      });
      for (const reason of ["resume", "refresh"] as const) {
        await t.open(AGENT, reason);
        expect((await t.store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
      }
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
      try {
        await t.service.alignSessions(t.paseo as never);
      } finally {
        vi.useRealTimers();
      }
      expect(t.reopened).toEqual([]);
      expect((await t.store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
    });

    it("still uses Bedrock when the reset can't be spent now, or automatic resets are off", async () => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      for (const [usableNow, autoRedeem] of [
        [false, true],
        [true, false],
      ] as const) {
        const t = await limitedWithReset(usableNow, { autoRedeem });
        await t.open("fresh", "create");
        expect((await t.store.read()).sessions.fresh?.accountId).toBe(bedrock.id);
        await t.store.update((draft) => {
          draft.bindings[AGENT] = { accountId: MAIN, source: "user", at: new Date().toISOString() };
        });
        await t.open(AGENT, "resume");
        expect((await t.store.read()).sessions[AGENT]?.accountId).toBe(bedrock.id);
      }
    });

    it("prefers a subscription with room over one with a banked reset", async () => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const t = await limitedWithReset(true, {}, [
        account(MAIN, "main", "main"),
        account(HELLO, "hello", "managed"),
        bedrock,
      ]);
      await t.open("fresh", "create");
      expect((await t.store.read()).sessions.fresh?.accountId).toBe(HELLO);
    });

    it("still moves to another Claude subscription with room before spending a reset", async () => {
      const calls: Array<string | null> = [];
      const { service, store, limitTurn } = await setUp(
        {
          accounts: [account(MAIN, "main", "main"), account(HELLO, "hello", "managed"), bedrock] as never,
          defaults: { claude: MAIN, codex: null, pi: null },
          sessions: {},
        },
        window,
        redeeming("reset", calls),
      );
      service.setPreferences(preferences.schema.parse({ paidApiFallback: true, autoRedeem: true }));
      await limitTurn();
      expect(calls).toEqual([]);
      expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    });
  });

  // Claude Code runs Auto mode, Paseo's default, on Bedrock.
  describe.each(["auto", "acceptEdits", null])("in the mode %s", (mode) => {
    const ready = async () => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const t = await setUp(onlyMain, window);
      t.agent.currentModeId = mode;
      t.service.setPreferences(preferences.schema.parse({ paidApiFallback: true }));
      return t;
    };
    const limited = () => ({
      limitedUntil: inFuture(),
      limitKind: "window" as const,
      limitedAt: new Date().toISOString(),
    });

    it("takes over a limited agent", async () => {
      const { store, reopened, notes, limitTurn } = await ready();
      await limitTurn();
      expect((await store.read()).sessions[AGENT]).toMatchObject({ accountId: bedrock.id, standIn: true });
      expect(reopened).toEqual([AGENT]);
      expect(notes.at(-1)).toMatchObject({ to: "bedrock", outcome: "switched" });
    });

    it("takes new and resumed agents, and idle ones the check finds on the limited account", async () => {
      const { service, store, reopened, paseo } = await ready();
      await store.update((draft) => {
        Object.assign(required(draft.accounts.find((entry) => entry.id === MAIN)), limited());
        draft.sessions[AGENT] = { accountId: MAIN, family: "claude", openedAt: new Date().toISOString() };
      });
      const open = (agentId: string, reason: "create" | "resume") =>
        service.onSessionOpen(
          {
            agentId,
            provider: "claude",
            reason,
            purpose: "interactive",
            env: {},
            workspaceId: "w",
            cwd: root,
          } as never,
          { paseo } as never,
        );
      await open("fresh", "create");
      await open("resumed", "resume");
      const { sessions } = await store.read();
      expect(sessions.fresh?.accountId).toBe(bedrock.id);
      expect(sessions.resumed?.accountId).toBe(bedrock.id);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
      try {
        await service.alignSessions(paseo as never);
      } finally {
        vi.useRealTimers();
      }
      expect(reopened).toEqual([AGENT]);
      expect((await store.read()).sessions[AGENT]?.accountId).toBe(bedrock.id);
    });
  });

  it("takes over from an account past its monthly spend limit", async () => {
    const { service, store, notes, paseo } = await setUp(onlyMain, window, { detectLimit: detectClaudeLimit });
    service.setPreferences(preferences.schema.parse({ paidApiFallback: true }));
    const message =
      "You've hit your monthly spend limit · raise it at https://claude.ai/settings/usage?from=cc_cli_limit_message · your weekly limit resets Dec 15, 12am (Asia/Singapore)";
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-12T10:00:00Z") });
    try {
      await service.onTurnEnded(
        {
          agent: { id: AGENT, provider: "claude" },
          turnId: "t",
          outcome: { kind: "failed", error: { message } },
        } as never,
        { paseo } as never,
      );
    } finally {
      vi.useRealTimers();
    }
    const state = await store.read();
    expect(state.accounts.find((entry) => entry.id === MAIN)).toMatchObject({
      limitKind: "window",
      limitedUntil: "2026-12-14T16:00:00.000Z",
    });
    expect(state.sessions[AGENT]).toMatchObject({ accountId: bedrock.id, standIn: true });
    expect(state.bindings[AGENT]).toBeUndefined();
    expect(notes.at(-1)).toMatchObject({ to: "bedrock", outcome: "switched" });
  });

  it("isn't used while a subscription account has room, even with it on", async () => {
    const { service, store, notes, limitTurn } = await setUp(
      {
        accounts: [account(MAIN, "main", "main"), account(HELLO, "hello", "managed"), bedrock] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: {},
      },
      window,
    );
    service.setPreferences(preferences.schema.parse({ paidApiFallback: true }));
    await limitTurn();
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    expect(notes.at(-1)?.detail ?? null).toBeNull();
  });
});

describe("one model's limit", () => {
  const OPUS_AGENT = "agent-opus";
  const FABLE_AGENT = "agent-fable";
  const MODEL = { fable: "claude-fable-5-2", opus: "claude-opus-4-1" };
  const fableHit = (): LimitHit => ({
    kind: "window",
    resetsAt: inFuture(),
    message: "You've hit your Fable limit",
    scope: "fable",
  });
  const state = (sessions: StoredState["sessions"] = {}) => ({
    accounts: [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: {
      [AGENT]: { accountId: MAIN, family: "claude" as const, openedAt: "2026-09-23T07:00:00.000Z" },
      ...sessions,
    },
  });
  const accountOf = async (store: StateStore, id: string) =>
    required((await store.read()).accounts.find((entry) => entry.id === id));

  it("notes the latest active reset covering the agent's model", async () => {
    const latest = new Date(Date.now() + 60 * 60_000).toISOString();
    const { service, store, agent, paseo, notes } = await setUp(state(), fableHit);
    (agent as { model?: string }).model = MODEL.fable;
    await store.update((draft) => {
      required(draft.accounts.find(({ id }) => id === MAIN)).modelLimits = {
        fable: { until: inFuture(), at: inPast(), source: "turn" },
        "fable-5": { until: latest, at: inPast(), source: "turn" },
        "fable-2": { until: inPast(), at: inPast(), source: "turn" },
        opus: { until: new Date(Date.now() + 120 * 60_000).toISOString(), at: inPast(), source: "turn" },
      };
    });
    expect((await service.alignSessions(paseo as never)).reopened).toEqual([AGENT]);
    expect(notes.at(-1)).toMatchObject({ reason: "limit", resetsAt: latest });
  });

  it.each([
    ["only Fable while the windows all models share have room", MODEL.fable, 20, "fable"],
    ["the account when they don't", MODEL.fable, 95, "account"],
    ["the account when another model runs into it", MODEL.opus, 20, "account"],
  ])("counts a spend limit against %s", async (_which, model, usedPercent, limited) => {
    const spend = () => ({ kind: "budget" as const, resetsAt: null, message: "You've hit your monthly spend limit" });
    const { service, store, agent, paseo, limitTurn } = await setUp(state(), spend, {
      usage: () => ({
        fetchedAt: new Date().toISOString(),
        windows: [
          { id: "five_hour", label: "5-hour", usedPercent: 10, resetsAt: inFuture() },
          { id: "seven_day", label: "Weekly", usedPercent, resetsAt: inFuture() },
        ],
        error: null,
        cached: false,
        resets: null,
      }),
    });
    // The model it ran before says nothing of this turn.
    Object.assign(agent, { model: model === MODEL.fable ? MODEL.opus : MODEL.fable });
    await service.view(paseo as never);
    Object.assign(agent, { model });
    await service.refreshUsage(MAIN, true);
    await limitTurn();
    const main = await accountOf(store, MAIN);
    expect(main.modelLimits.fable !== undefined).toBe(limited === "fable");
    expect(main.limitKind).toBe(limited === "fable" ? null : "budget");
  });

  it("records a spend limit though Paseo doesn't say which model the agent runs now", async () => {
    const spend = () => ({ kind: "budget" as const, resetsAt: null, message: "You've hit your monthly spend limit" });
    const { service, store, agent, paseo, limitTurn } = await setUp(state(), spend, {
      usage: () => ({
        fetchedAt: new Date().toISOString(),
        windows: [{ id: "seven_day", label: "Weekly", usedPercent: 20, resetsAt: inFuture() }],
        error: null,
        cached: false,
        resets: null,
      }),
    });
    Object.assign(agent, { model: MODEL.fable });
    await service.view(paseo as never);
    await service.refreshUsage(MAIN, true);
    const { agents } = paseo as unknown as { agents: { ref(id: string): { refresh(): Promise<unknown> } } };
    const ref = agents.ref.bind(agents);
    agents.ref = (id) => ({ ...ref(id), refresh: () => new Promise(() => undefined) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      void limitTurn();
      for (let step = 0; step < 100; step += 1) {
        await vi.advanceTimersByTimeAsync(100);
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(async () =>
      expect((await accountOf(store, MAIN)).modelLimits.fable).toMatchObject({ source: "turn" }),
    );
  });

  it("records the limit on the model, leaves the account free, and moves only that agent", async () => {
    const { store, agent, reopened, notes, limitTurn } = await setUp(state(), fableHit);
    (agent as { model?: string }).model = MODEL.fable;
    await limitTurn();
    const main = await accountOf(store, MAIN);
    expect(main.limitedUntil).toBeNull();
    expect(main.modelLimits.fable).toMatchObject({ source: "turn" });
    expect(Date.parse(required(main.modelLimits.fable).until)).toBeGreaterThan(Date.now());
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    expect(notes.at(-1)).toMatchObject({ from: "marketing", to: "hello", outcome: "switched" });
  });

  it("takes an agent whose model Paseo doesn't say to run the model that hit the limit", async () => {
    const { store, reopened, limitTurn } = await setUp(state(), fableHit);
    await limitTurn();
    expect((await accountOf(store, MAIN)).limitedUntil).toBeNull();
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("shares the limit with the other slots signed into the subscription", async () => {
    const { store, limitTurn } = await setUp(
      {
        ...state(),
        accounts: [signedInAs(MAIN), { ...signedInAs(TWIN), identity: signedInAs(MAIN).identity }] as never,
      },
      fableHit,
    );
    await limitTurn();
    const twin = await accountOf(store, TWIN);
    const main = await accountOf(store, MAIN);
    expect(twin.modelLimits.fable).toEqual(main.modelLimits.fable);
    expect(twin.modelLimits.fable).toMatchObject({ source: "turn" });
    expect(twin.limitedUntil).toBeNull();
  });

  it("moves an idle agent of that model off the account, but not one on another model", async () => {
    const idle = (id: string, model: string) => ({
      id,
      provider: "claude",
      status: "idle",
      archivedAt: null,
      lastUserMessageAt: "2026-09-23T07:00:00.000Z",
      model,
    });
    const extra = [idle(OPUS_AGENT, MODEL.opus), idle(FABLE_AGENT, MODEL.fable)];
    const { store, paseo, agent, reopened, limitTurn } = await setUp(state(), fableHit);
    (agent as { model?: string }).model = MODEL.fable;
    const api = paseo.agents as unknown as {
      list: () => Promise<unknown>;
      ref: (id: string) => Record<string, unknown>;
    };
    const ref = api.ref;
    api.list = async () => ({
      entries: [agent, ...extra].map((entry) => ({ agent: entry })),
      pageInfo: { hasMore: false, nextCursor: null },
    });
    api.ref = (id: string) => ({
      ...ref(id),
      refresh: async () => ({ agent: extra.find((entry) => entry.id === id) ?? agent }),
    });
    await limitTurn();
    await vi.waitFor(() => expect(reopened).toContain(FABLE_AGENT));
    expect(reopened).not.toContain(OPUS_AGENT);
    const state2 = await store.read();
    expect(state2.sessions[AGENT]?.accountId).toBe(HELLO);
    expect(state2.bindings[OPUS_AGENT]).toBeUndefined();
  });

  describe("picking an account by hand", () => {
    const limited = () => ({
      ...state(),
      accounts: [
        account(MAIN, "marketing", "main"),
        {
          ...account(HELLO, "hello", "managed"),
          modelLimits: { fable: { until: inFuture(), at: inPast(), source: "turn" } },
        },
      ] as never,
    });

    it("lets an agent on another model pick it, and refuses one on the limited model", async () => {
      const { service, store, agent, paseo } = await setUp(limited(), fableHit);
      (agent as { model?: string }).model = MODEL.opus;
      expect((await service.setAgentAccount(paseo as never, AGENT, HELLO)).reopened).toEqual([AGENT]);
      expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    });

    it("tells the user it is the model's limit", async () => {
      const { service, store, agent, paseo, reopened } = await setUp(limited(), fableHit);
      (agent as { model?: string }).model = MODEL.fable;
      await expect(service.setAgentAccount(paseo as never, AGENT, HELLO)).rejects.toThrow(
        /hello has reached its Fable limit.*another model/,
      );
      expect(reopened).toEqual([]);
      expect((await store.read()).bindings[AGENT]).toBeUndefined();
    });
  });
});

describe("a Claude API key as the last resort", () => {
  const window = () => ({ kind: "window" as const, resetsAt: inFuture(), message: "You've hit your session limit" });
  const keyed = {
    ...account("claude-key", "key", "managed"),
    auth: "api" as const,
    identity: "api|anthropic|0123456789abcdef",
  };
  const onlyMain = {
    accounts: [account(MAIN, "main", "main"), keyed] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: {},
  };

  it("stays at its limit with paid fallback off and shows where to enable it", async () => {
    const { store, reopened, notes, limitTurn } = await setUp(onlyMain, window);
    await limitTurn();
    expect((await store.read()).sessions[AGENT]?.accountId).not.toBe(keyed.id);
    expect(reopened).toEqual([]);
    expect(notes.at(-1)).toMatchObject({
      outcome: "stayed",
      detail: expect.stringContaining("Accounts\u00a0→ Account settings\u00a0→ Limits\u00a0→ Paid fallback"),
    });
  });

  it("with it on, takes a limited agent over in place, says it's billed per use, doesn't pin it there, and leaves once the subscription has room", async () => {
    const { service, store, reopened, notes, limitTurn, paseo } = await setUp(onlyMain, window);
    service.setPreferences(preferences.schema.parse({ paidApiFallback: true }));
    await limitTurn();
    const state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(keyed.id);
    expect(reopened).toEqual([AGENT]);
    expect(state.bindings[AGENT]?.accountId).not.toBe(keyed.id);
    expect(notes.at(-1)).toMatchObject({ to: "key", outcome: "switched" });
    expect(notes.at(-1)?.detail).toMatch(
      /: an API key, billed per use\. It moves back to a Claude account once one has room\./,
    );

    await service.clearLimit(MAIN);
    // Past alignment's one-minute grace period after a turn.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    try {
      await service.alignSessions(paseo as never);
    } finally {
      vi.useRealTimers();
    }
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
  });

  it("with it on, still isn't used when the key goes to another endpoint", async () => {
    const gateway = { ...keyed, identity: "api|https://gw.example.com|0123456789abcdef" };
    const { service, store, reopened, notes, limitTurn } = await setUp(
      { ...onlyMain, accounts: [account(MAIN, "main", "main"), gateway] as never },
      window,
    );
    service.setPreferences(preferences.schema.parse({ autoSwitch: true, paidApiFallback: true }));
    await limitTurn();
    expect((await store.read()).sessions[AGENT]?.accountId).not.toBe(gateway.id);
    expect(reopened).toEqual([]);
    expect(notes.at(-1)).toMatchObject({ outcome: "stayed" });
  });

  it("doesn't say it's there for want of a subscription when the key is where the agent routes anyway", async () => {
    // The key is the default; the agent ran on the CLI login (picked once, say) until that hit its limit.
    const { service, store, notes, limitTurn } = await setUp(
      {
        ...onlyMain,
        defaults: { claude: keyed.id, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } },
      },
      window,
    );
    service.setPreferences(preferences.schema.parse({ autoSwitch: true, paidApiFallback: true }));
    await limitTurn();
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(keyed.id);
    expect(notes.at(-1)).toMatchObject({ to: "key", outcome: "switched" });
    expect(notes.at(-1)?.detail ?? null).toBeNull();
  });

  it("still moves an agent paid fallback put on the key back once the subscription has room, after the setting is turned off", async () => {
    const { service, store, limitTurn, paseo } = await setUp(onlyMain, window);
    service.setPreferences(preferences.schema.parse({ autoSwitch: true, paidApiFallback: true }));
    await limitTurn();
    expect((await store.read()).sessions[AGENT]).toMatchObject({ accountId: keyed.id, standIn: true });

    // Off while the subscription is still out: nothing better to go to, so it stays where it can work.
    service.setPreferences(preferences.schema.parse({ autoSwitch: true }));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    try {
      await service.alignSessions(paseo as never);
      expect((await store.read()).sessions[AGENT]?.accountId).toBe(keyed.id);

      // Then the subscription has room again: alignment takes the agent off the bill, as with Bedrock.
      await service.clearLimit(MAIN);
      vi.setSystemTime(Date.now() + 2 * 60_000);
      await service.alignSessions(paseo as never);
    } finally {
      vi.useRealTimers();
    }
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
  });

  it.each(["auto", "user"] as const)(
    "moves an open agent off a login that switched to an API key unless the user put it there (%s)",
    async (source) => {
      const work = { ...account("claude-work", "work", "managed"), plan: "API key" };
      const { service, store, paseo, notes } = await setUp(
        {
          accounts: [account(MAIN, "main", "main"), work] as never,
          defaults: { claude: MAIN, codex: null, pi: null },
          bindings: { [AGENT]: { accountId: work.id, source, at: "2026-09-23T07:00:00.000Z" } },
          sessions: { [AGENT]: { accountId: work.id, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } },
        },
        window,
      );
      await service.alignSessions(paseo as never);
      expect((await store.read()).sessions[AGENT]?.accountId).toBe(source === "auto" ? MAIN : work.id);
      expect(notes).toMatchObject(source === "auto" ? [{ reason: "room", to: "main", outcome: "switched" }] : []);
    },
  );

  it("still moves an agent kept on the key when the default changed back once the new default has room, after the setting is turned off", async () => {
    // Two subscriptions, both out: the limit puts the agent on the key, and the default then moves to
    // the other subscription with "move agents on default change" off, which keeps it on the key.
    const work = {
      ...account("claude-work", "work", "managed"),
      limitedUntil: inFuture(),
      limitKind: "window" as const,
      limitedAt: new Date().toISOString(),
    };
    const { service, store, limitTurn, paseo } = await setUp(
      { ...onlyMain, accounts: [account(MAIN, "main", "main"), work, keyed] as never },
      window,
    );
    const keep = { autoSwitch: true, moveAgentsOnDefaultChange: false };
    service.setPreferences(preferences.schema.parse({ ...keep, paidApiFallback: true }));
    await limitTurn();
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(keyed.id);
    await service.setDefault(paseo as never, work.id);
    expect((await store.read()).bindings[AGENT]).toMatchObject({ accountId: keyed.id, source: "auto", standIn: true });

    service.setPreferences(preferences.schema.parse(keep));
    await service.clearLimit(work.id);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    try {
      await service.alignSessions(paseo as never);
    } finally {
      vi.useRealTimers();
    }
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(work.id);
  });

  it("still moves an agent kept on the key when the default changed after the setting was turned off, once the new default has room", async () => {
    // As above, with the setting turned off before the default moves: the binding that keeps the agent
    // on the key is still the plugin's, because paid fallback opened its session there.
    const work = {
      ...account("claude-work", "work", "managed"),
      limitedUntil: inFuture(),
      limitKind: "window" as const,
      limitedAt: new Date().toISOString(),
    };
    const { service, store, limitTurn, paseo } = await setUp(
      { ...onlyMain, accounts: [account(MAIN, "main", "main"), work, keyed] as never },
      window,
    );
    const keep = { autoSwitch: true, moveAgentsOnDefaultChange: false };
    service.setPreferences(preferences.schema.parse({ ...keep, paidApiFallback: true }));
    await limitTurn();
    expect((await store.read()).sessions[AGENT]).toMatchObject({ accountId: keyed.id, standIn: true });

    service.setPreferences(preferences.schema.parse(keep));
    await service.setDefault(paseo as never, work.id);
    expect((await store.read()).bindings[AGENT]).toMatchObject({ accountId: keyed.id, source: "auto", standIn: true });
    await service.clearLimit(work.id);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    try {
      await service.alignSessions(paseo as never);
    } finally {
      vi.useRealTimers();
    }
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(work.id);
  });

  it("says why when an agent Paseo Subscriptions bound to the key goes back onto it, with the setting off", async () => {
    // Bound there by an earlier fallback (`standIn`), and every subscription is out again.
    const { service, store, notes, limitTurn } = await setUp(
      {
        ...onlyMain,
        bindings: { [AGENT]: { accountId: keyed.id, source: "auto", at: "2026-09-23T07:00:00.000Z", standIn: true } },
      } as never,
      window,
    );
    service.setPreferences(preferences.schema.parse({ autoSwitch: true }));
    await limitTurn();
    expect((await store.read()).sessions[AGENT]).toMatchObject({ accountId: keyed.id, standIn: true });
    expect(notes.at(-1)?.detail).toMatch(
      /: an API key, billed per use\. It moves back to a Claude account once one has room\./,
    );
  });

  it("with it on, moves an agent off Bedrock onto the key the user picked for it, as on main", async () => {
    // The key is the agent's own route, so it's where the agent belongs, not more of the bill.
    const bedrock = {
      ...account("claude-bedrock", "bedrock", "managed"),
      auth: "api" as const,
      provider: "bedrock" as const,
      identity: "bedrock|eu-central-1|host",
    };
    const { service, store, paseo } = await setUp(
      {
        ...onlyMain,
        accounts: [account(MAIN, "main", "main"), keyed, bedrock] as never,
        bindings: { [AGENT]: { accountId: keyed.id, source: "user", at: "2026-09-23T07:00:00.000Z" } },
        sessions: { [AGENT]: { accountId: bedrock.id, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } },
      } as never,
      window,
    );
    service.setPreferences(preferences.schema.parse({ autoSwitch: true, paidApiFallback: true }));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    try {
      await service.alignSessions(paseo as never);
    } finally {
      vi.useRealTimers();
    }
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(keyed.id);
  });

  it("leaves an agent the user put on the key there when the setting is turned off, as on main", async () => {
    const { service, store, paseo } = await setUp(
      {
        ...onlyMain,
        bindings: { [AGENT]: { accountId: keyed.id, source: "user", at: "2026-09-23T07:00:00.000Z" } },
        sessions: { [AGENT]: { accountId: keyed.id, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } },
      } as never,
      window,
    );
    service.setPreferences(preferences.schema.parse({ autoSwitch: true }));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    try {
      await service.alignSessions(paseo as never);
    } finally {
      vi.useRealTimers();
    }
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(keyed.id);
  });
});

// Every process on an account's home shares its token. One `claude auth status` taken while another
// process renews that token can read as signed out, and the account then stayed signed out until the
// next identity check, 30 minutes later: no agent was routed to it, and its agents moved off.
describe("a sign-out read while the token is being renewed", () => {
  const refused = () => "Failed to authenticate: OAuth session expired and could not be refreshed";
  const signedIn: Identity = {
    signedIn: true,
    email: "hello@example.com",
    plan: "max",
    organization: null,
    identity: "personal|hello@example.com",
  };
  const signedOut: Identity = { signedIn: false, email: null, plan: null, organization: null, identity: null };
  const onHello = () => ({
    accounts: [account(MAIN, "main", "main"), account(HELLO, "hello", "managed")] as never,
    defaults: { claude: HELLO, codex: null, pi: null },
    sessions: { [AGENT]: { accountId: HELLO, family: "claude" as const, openedAt: new Date().toISOString() } },
  });

  it("keeps the account signed in when the second reading says so", async () => {
    const readings = [signedOut, signedIn];
    const { service, store, reopened, limitTurn } = await setUp(onHello(), () => null as never, {
      identity: () => readings.shift() ?? signedIn,
      detectSignOut: refused,
    });
    service.signOutRecheckMs = 0;
    await limitTurn();
    const state = await store.read();
    expect(readings).toEqual([]);
    expect(state.accounts.find((a) => a.id === HELLO)?.signedIn).toBe(true);
    expect(state.sessions[AGENT]?.accountId).toBe(HELLO);
    expect(reopened).toEqual([]);
  });

  it("signs it out and moves the agent when both readings say so", async () => {
    const { service, store, reopened, limitTurn } = await setUp(onHello(), () => null as never, {
      identity: () => signedOut,
      detectSignOut: refused,
    });
    service.signOutRecheckMs = 0;
    await limitTurn();
    const state = await store.read();
    expect(state.accounts.find((a) => a.id === HELLO)?.signedIn).toBe(false);
    expect(state.sessions[AGENT]?.accountId).toBe(MAIN);
    expect(reopened).toEqual([AGENT]);
  });

  it.each(["another agent's stop", "a periodic check"])("moves the agent when %s overlaps its check", async (what) => {
    const { service, store, paseo, sent, reopened, startTurn, failTurn } = await setUp(onHello(), () => null as never, {
      identity: () => signedOut,
      detectSignOut: refused,
    });
    service.signOutRecheckMs = 40;
    const other = "agent-2";
    await store.update((draft) => {
      draft.sessions[other] = { accountId: HELLO, family: "claude", openedAt: new Date().toISOString() };
    });
    await startTurn();
    const first = failTurn();
    await delay(10);
    const second =
      what === "a periodic check"
        ? (service as unknown as { refreshIdentity(id: string): Promise<unknown> }).refreshIdentity(HELLO)
        : service.onTurnEnded(
            {
              agent: { id: other, provider: "claude" },
              turnId: "t2",
              outcome: { kind: "failed", error: { message: refused() } },
            } as never,
            { paseo } as never,
          );
    await Promise.all([first, second]);
    await vi.waitFor(async () => expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN));
    expect((await store.read()).accounts.find((a) => a.id === HELLO)?.signedIn).toBe(false);
    expect(reopened).toContain(AGENT);
    expect(sent.length).toBeGreaterThan(0);
  });

  it.each(["startup", "a periodic check"])(
    "reads the CLI login again before it counts as signed out (%s)",
    async (when) => {
      const readings = [signedOut];
      const main = { ...signedIn, email: "main@example.com", identity: "personal|main@example.com" };
      const { service, store, reopened, paseo } = await setUp(
        {
          accounts: [
            { ...account(MAIN, "main", "main"), email: main.email, identity: main.identity },
            account(HELLO, "hello", "managed"),
          ] as never,
          defaults: { claude: MAIN, codex: null, pi: null },
          sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: new Date().toISOString() } },
        },
        () => null as never,
        { claude: { identity: async (home) => (home === null ? (readings.shift() ?? main) : signedIn) } },
      );
      service.signOutRecheckMs = 0;
      service.attach(paseo as never);
      if (when === "startup") await service.start();
      else await (service as unknown as { refreshIdentity(id: string): Promise<unknown> }).refreshIdentity(MAIN);
      expect(readings).toEqual([]);
      const state = await store.read();
      expect(state.accounts.find((a) => a.id === MAIN)?.signedIn).toBe(true);
      expect(state.sessions[AGENT]?.accountId).toBe(MAIN);
      expect(reopened).toEqual([]);
    },
  );
});

describe("the state contract", () => {
  const oneAccount = () => ({
    accounts: [account(MAIN, "marketing", "main")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: {},
  });

  it("serves version 1 of the state RPC, including unversioned responses", async () => {
    expect(getState.name).toBe("subscriptions.state");
    expect(getState.output).toBe(StateViewSchema);
    const { service, paseo } = await setUp(oneAccount(), () => null as never);
    const view = await service.view(paseo as never);
    expect(view.version).toBe(1);
    expect(StateViewSchema.safeParse(view).success).toBe(true);
    const { version: _dropped, ...unversioned } = view;
    expect(StateViewSchema.parse(unversioned).version).toBe(1);
    expect(StateViewSchema.safeParse({ ...view, version: 2 }).success).toBe(false);
  });
});

// A plugin that stops a session at its own threshold (95% of the week, say) sees the limit coming
// before Paseo Subscriptions does, which sees the account as not out yet, so nothing moves the
// session and it stays stopped while another account has room. `moveBeforeLimit` lets that plugin move this one agent,
// between turns, with the plugin's guards.
describe("what the user or a reset changes while an agent is being moved", () => {
  const session = (accountId: string, openedAt = new Date().toISOString()) => ({
    accountId,
    family: "claude" as const,
    openedAt,
  });
  const windowLimit = () => ({ kind: "window" as const, resetsAt: inFuture(), message: "limit" });

  it("continues the agent after a banked reset although Paseo delivers the turn's end twice", async () => {
    let finish: () => void = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    let asked = 0;
    const { service, sent, paseo } = await setUp(
      {
        accounts: [account(MAIN, "marketing", "main")] as never,
        defaults: { claude: MAIN, codex: null, pi: null } as never,
        sessions: { [AGENT]: session(MAIN) },
      },
      windowLimit,
      {
        claude: {
          redeemReset: async () => {
            asked += 1;
            await gate;
            return { outcome: "reset", message: "Reset used", left: 0 };
          },
        } as never,
      },
    );
    service.setPreferences(preferences.schema.parse({ autoRedeem: true }));
    const context = { paseo } as never;
    const ended = {
      agent: { id: AGENT, provider: "claude" },
      turnId: "t1",
      outcome: { kind: "failed", error: { message: "limit" } },
    } as never;
    await service.onTurnStarted({ id: AGENT, provider: "claude", turnId: "t1" }, context);
    const first = service.onTurnEnded(ended, context);
    await vi.waitFor(() => expect(asked).toBe(1));
    await service.onTurnEnded(ended, context);
    finish();
    await first;
    expect(asked).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it.each(["prepareHome", "env"] as const)(
    "keeps the account the user picks while the session is opening (during %s)",
    async (stage) => {
      let open: () => void = () => {};
      const gate = new Promise<void>((resolve) => (open = resolve));
      let waiting = 0;
      let gated = true;
      const hold = async () => {
        if (!gated) return;
        waiting += 1;
        await gate;
      };
      const { service, store, paseo, agent } = await setUp(
        {
          accounts: [account(MAIN, "main", "main"), account(HELLO, "hello", "managed")] as never,
          defaults: { claude: HELLO, codex: null, pi: null } as never,
          sessions: {},
        },
        windowLimit,
        {
          detectLimit: () => null,
          claude: {
            prepareHome: async () => {
              if (stage === "prepareHome") await hold();
            },
            env: async (home: string | null) => {
              if (stage === "env") await hold();
              return home ? { CLAUDE_CONFIG_DIR: home } : {};
            },
          } as never,
        },
      );
      const context = { paseo } as never;
      agent.status = "initializing";
      const opening = service.onSessionOpen(
        { agentId: AGENT, provider: "claude", reason: "resume", purpose: "interactive", env: {} } as never,
        context,
      );
      await vi.waitFor(() => expect(waiting).toBe(1));
      await service.setAgentAccount(paseo as never, AGENT, MAIN);
      gated = false;
      open();
      await opening;
      agent.status = "idle";
      await service.onTurnStarted({ id: AGENT, provider: "claude", turnId: "t1" }, context);
      await service.onTurnEnded(
        {
          agent: { id: AGENT, provider: "claude" },
          turnId: "t1",
          outcome: { kind: "completed" },
        } as never,
        context,
      );
      expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
    },
  );

  /** Three idle agents beside the one that hits the limit; `during` runs as each reloads. */
  async function withIdleAgents(during: (id: string, service: Service) => Promise<void>) {
    const ids = [AGENT, "idle-1", "idle-2", "idle-3"];
    const t = await setUp(
      {
        accounts: [account(MAIN, "main", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: MAIN, codex: null, pi: null } as never,
        sessions: Object.fromEntries(ids.map((id) => [id, session(MAIN)])),
      },
      windowLimit,
      { opened: (id) => during(id, t.service) },
    );
    const agents = ids.map((id) => ({
      id,
      provider: "claude",
      status: "idle",
      archivedAt: null,
      lastUserMessageAt: "2026-09-23T07:00:00.000Z",
      updatedAt: "2026-09-23T07:00:00.000Z",
      currentModeId: "acceptEdits",
    }));
    const base = t.paseo.agents.ref;
    t.paseo.agents.list = (async () => ({
      entries: agents.map((agent) => ({ agent })),
      pageInfo: { hasMore: false, nextCursor: null },
    })) as never;
    t.paseo.agents.ref = ((id: string) => ({
      ...base(id),
      refresh: async () => ({ agent: agents.find((agent) => agent.id === id) ?? null }),
    })) as never;
    const pass = vi.spyOn(t.service as unknown as { moveIdleAgentsOff: () => Promise<void> }, "moveIdleAgentsOff");
    await t.limitTurn();
    await required(pass.mock.results[0]).value;
    return t;
  }

  it("leaves the other idle agents where they are once their account has room again", async () => {
    const { reopened } = await withIdleAgents(async (id, service) => {
      if (id === "idle-1") await service.clearLimit(MAIN);
    });
    expect(reopened).toEqual([AGENT, "idle-1"]);
  });

  it("reloads no more agents once the plugin stops", async () => {
    let stopped: Promise<void> | undefined;
    const { reopened } = await withIdleAgents(async (id, service) => {
      if (id === "idle-1") stopped = service.stop();
    });
    await stopped;
    expect(reopened).toEqual([AGENT, "idle-1"]);
  });

  it("keeps a move waiting on an agent that reopens while ended sessions are being looked up", async () => {
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    const { service, store, paseo } = await setUp(
      {
        accounts: [account(MAIN, "main", "main"), account(HELLO, "hello", "managed")] as never,
        defaults: { claude: HELLO, codex: null, pi: null } as never,
        sessions: { [AGENT]: session(HELLO, old), other: session(HELLO, old) },
      },
      windowLimit,
      { detectLimit: () => null },
    );
    const context = { paseo } as never;
    const status: Record<string, string> = { [AGENT]: "closed", other: "closed" };
    let answer: () => void = () => {};
    const gate = new Promise<void>((resolve) => (answer = resolve));
    let askedOther = 0;
    const base = paseo.agents.ref;
    paseo.agents.list = (async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } })) as never;
    paseo.agents.ref = ((id: string) => ({
      ...base(id),
      refresh: async () => {
        if (id === "other") {
          askedOther += 1;
          await gate;
        }
        return {
          agent: {
            id,
            provider: "claude",
            archivedAt: null,
            lastUserMessageAt: old,
            updatedAt: old,
            currentModeId: "acceptEdits",
            status: status[id],
          },
        };
      },
    })) as never;
    const check = (service as unknown as { forgetEndedSessions(p: unknown): Promise<void> }).forgetEndedSessions(paseo);
    await vi.waitFor(() => expect(askedOther).toBe(1));
    await service.onSessionOpen(
      { agentId: AGENT, provider: "claude", reason: "resume", purpose: "interactive", env: {} } as never,
      context,
    );
    status[AGENT] = "running";
    await service.onTurnStarted({ id: AGENT, provider: "claude", turnId: "t1" }, context);
    await service.setAgentAccount(paseo as never, AGENT, MAIN);
    answer();
    await check;
    status[AGENT] = "idle";
    await service.onTurnEnded(
      {
        agent: { id: AGENT, provider: "claude" },
        turnId: "t1",
        outcome: { kind: "completed" },
      } as never,
      context,
    );
    const { sessions } = await store.read();
    expect(sessions[AGENT]?.accountId).toBe(MAIN);
    expect(sessions.other).toBeUndefined();
  });
});

describe("a move asked for before the limit", () => {
  const nearly = (extra: Partial<StoredState> = {}) => ({
    accounts: [account(MAIN, "main", "main"), account(HELLO, "seat", "managed")] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: { [AGENT]: { accountId: MAIN, family: "claude" as const, openedAt: new Date().toISOString() } },
    ...extra,
  });
  const unused = () => ({ kind: "window" as const, resetsAt: inFuture(), message: "" });
  const moved = {
    outcome: "moved",
    reason: null,
    retryable: false,
    accountId: HELLO,
    detail: null,
    waitingFor: null,
    backgroundWork: [],
    stopped: [],
  };

  it("moves an idle agent to the named account without pinning it there", async () => {
    const { service, store, reopened, notes, paseo } = await setUp(nearly(), unused);
    expect(await service.moveBeforeLimit(paseo as never, AGENT, HELLO)).toEqual(moved);
    expect(reopened).toEqual([AGENT]);
    const state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(HELLO);
    expect(state.bindings[AGENT]).toMatchObject({ accountId: HELLO, source: "auto" });
    expect(notes.at(-1)).toMatchObject({ from: "main", to: "seat", reason: "near_limit", outcome: "switched" });
  });

  it("says so when it's already there, and does nothing", async () => {
    const { service, reopened, paseo } = await setUp(nearly(), unused);
    expect(await service.moveBeforeLimit(paseo as never, AGENT, MAIN)).toMatchObject({
      outcome: "already",
      reason: null,
      accountId: MAIN,
    });
    expect(reopened).toEqual([]);
  });

  it("answers a busy agent with a retryable wait and writes nothing", async () => {
    const jobs = await setUp(nearly(), unused);
    (jobs.agent as Record<string, unknown>).backgroundWork = { count: 2 };
    expect(await jobs.service.moveBeforeLimit(jobs.paseo as never, AGENT, HELLO)).toMatchObject({
      outcome: "waiting",
      reason: "background_work",
      retryable: true,
      accountId: MAIN,
    });
    expect(jobs.reopened).toEqual([]);
    expect((await jobs.store.read()).bindings[AGENT]).toBeUndefined();
    const busy = await setUp(nearly(), unused);
    busy.agent.status = "running";
    expect(await busy.service.moveBeforeLimit(busy.paseo as never, AGENT, HELLO)).toMatchObject({
      outcome: "waiting",
      reason: "busy_turn",
      waitingFor: "turn",
      retryable: true,
    });
    expect(busy.reopened).toEqual([]);
    expect((await busy.store.read()).bindings[AGENT]).toBeUndefined();
  });

  it("leaves nothing queued behind a wait: the turn ends and the agent stays where it was", async () => {
    const { service, store, reopened, notes, paseo, agent } = await setUp(nearly(), unused);
    agent.status = "running";
    expect((await service.moveBeforeLimit(paseo as never, AGENT, HELLO)).outcome).toBe("waiting");
    agent.status = "idle";
    await service.onTurnEnded(
      { agent: { id: AGENT, provider: "claude" }, turnId: "t", outcome: { kind: "completed" } } as never,
      { paseo } as never,
    );
    await service.alignSessions(paseo as never);
    expect(reopened).toEqual([]);
    expect(notes).toEqual([]);
    const state = await store.read();
    expect(state.sessions[AGENT]?.accountId).toBe(MAIN);
    expect(state.bindings[AGENT]).toBeUndefined();
    // Asked again once idle, it moves.
    expect(await service.moveBeforeLimit(paseo as never, AGENT, HELLO)).toEqual(moved);
  });

  it("doesn't spend the switch guard on asks that wait, so a real limit still moves the agent", async () => {
    const { service, store, reopened, paseo, agent, limitTurn } = await setUp(nearly(), () => ({
      kind: "window" as const,
      resetsAt: inFuture(),
      message: "You've hit your session limit",
    }));
    agent.status = "running";
    for (let ask = 0; ask < 6; ask += 1)
      expect((await service.moveBeforeLimit(paseo as never, AGENT, HELLO)).outcome).toBe("waiting");
    agent.status = "idle";
    await limitTurn();
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  const withJobs = async () => {
    const run = await setUp(nearly(), unused);
    run.work.readable = true;
    run.work.items = [
      { id: "b1", kind: "shell", description: "Run the test suite", command: "bun run test", canStop: true },
    ];
    (run.agent as Record<string, unknown>).backgroundWork = { count: 1 };
    return run;
  };

  it("names background work and stops it before moving when asked", async () => {
    const { service, paseo, reopened, work, notes, store } = await withJobs();
    expect(await service.moveBeforeLimit(paseo as never, AGENT, HELLO)).toEqual({
      outcome: "waiting",
      reason: "background_work",
      retryable: true,
      accountId: MAIN,
      detail: "It has background work running. Ask again once it ends, or with stopBackgroundWork.",
      waitingFor: "background",
      backgroundWork: [{ kind: "shell", description: "Run the test suite", command: "bun run test" }],
      stopped: [],
    });
    expect(reopened).toEqual([]);
    expect((await store.read()).bindings[AGENT]).toBeUndefined();

    const result = await service.moveBeforeLimit(paseo as never, AGENT, HELLO, { stopBackgroundWork: true });
    expect(result).toMatchObject({
      outcome: "moved",
      accountId: HELLO,
      waitingFor: null,
      stopped: [{ kind: "shell", description: "Run the test suite", command: "bun run test" }],
    });
    expect(work.stopped).toEqual(["b1"]);
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    expect(notes.at(-1)).toMatchObject({
      to: "seat",
      reason: "near_limit",
      outcome: "switched",
      detail: "Its background job was stopped to move it.",
    });
  });

  it("isn't held back by heartbeats or the daemon's own jobs, which outlive the move", async () => {
    const daemonWork = [
      { id: "heartbeat:h1", kind: "heartbeat", description: "Check the deploy", canStop: true },
      { id: "daemon:watch:w1", kind: "monitor", description: "Watch the change request" },
    ];
    const only = await withJobs();
    only.work.items = [...daemonWork];
    expect(await only.service.moveBeforeLimit(only.paseo as never, AGENT, HELLO)).toMatchObject({
      outcome: "moved",
      stopped: [],
    });
    expect(only.work.stopped).toEqual([]);
    expect(only.reopened).toEqual([AGENT]);
    // Beside a provider shell, only the shell holds it back, and only the shell is stopped.
    const mixed = await withJobs();
    mixed.work.items = [...daemonWork, ...mixed.work.items];
    expect(await mixed.service.moveBeforeLimit(mixed.paseo as never, AGENT, HELLO)).toMatchObject({
      outcome: "waiting",
      reason: "background_work",
      backgroundWork: [{ kind: "shell", description: "Run the test suite", command: "bun run test" }],
    });
    expect(
      await mixed.service.moveBeforeLimit(mixed.paseo as never, AGENT, HELLO, { stopBackgroundWork: true }),
    ).toMatchObject({ outcome: "moved" });
    expect(mixed.work.stopped).toEqual(["b1"]);
  });

  it("doesn't reload an agent whose turn started while its background work was being stopped", async () => {
    const { service, paseo, reopened, work, agent, store, notes } = await withJobs();
    const backgroundWork = (
      paseo.agents.ref(AGENT) as unknown as { backgroundWork: { stop: (item: { id: string }) => Promise<void> } }
    ).backgroundWork;
    const stop = backgroundWork.stop;
    // The handle is rebuilt for each ref: patch the fake's shared stop through a new ref.
    const ref = paseo.agents.ref;
    paseo.agents.ref = ((id?: string) => {
      const handle = ref(id) as unknown as { backgroundWork?: { stop: (item: { id: string }) => Promise<void> } };
      if (handle.backgroundWork) {
        handle.backgroundWork = {
          ...handle.backgroundWork,
          stop: async (item: { id: string }) => {
            await stop(item);
            agent.status = "running"; // the user sent a message meanwhile
          },
        };
      }
      return handle;
    }) as typeof ref;
    expect(await service.moveBeforeLimit(paseo as never, AGENT, HELLO, { stopBackgroundWork: true })).toMatchObject({
      outcome: "waiting",
      reason: "busy_turn",
      retryable: true,
      accountId: MAIN,
      stopped: [{ kind: "shell", description: "Run the test suite", command: "bun run test" }],
    });
    expect(work.stopped).toEqual(["b1"]);
    expect(reopened).toEqual([]);
    expect(notes).toEqual([]);
    expect((await store.read()).bindings[AGENT]).toBeUndefined();
  });

  it("asking again after a wait isn't counted by the switch guard", async () => {
    const { service, paseo, reopened } = await withJobs();
    for (let ask = 0; ask < 6; ask += 1)
      expect((await service.moveBeforeLimit(paseo as never, AGENT, HELLO)).outcome).toBe("waiting");
    expect((await service.moveBeforeLimit(paseo as never, AGENT, HELLO, { stopBackgroundWork: true })).outcome).toBe(
      "moved",
    );
    expect(reopened).toEqual([AGENT]);
  });

  it("says where the agent landed when the account hit its limit during the reload", async () => {
    const WORK = "claude-work";
    let store!: StateStore;
    const run = await setUp(
      nearly({
        accounts: [
          account(MAIN, "main", "main"),
          account(HELLO, "seat", "managed"),
          account(WORK, "work", "managed"),
        ] as never,
      }),
      unused,
      {
        // Both the target and the account it's leaving reach their limits as it reloads: routing sends it to work.
        reloading: async () => {
          await store.update((draft) => {
            for (const id of [HELLO, MAIN])
              required(draft.accounts.find((entry) => entry.id === id)).limitedUntil = inFuture();
          });
        },
      },
    );
    store = run.store;
    const result = await run.service.moveBeforeLimit(run.paseo as never, AGENT, HELLO);
    expect((await run.store.read()).sessions[AGENT]?.accountId).toBe(WORK);
    expect(result).toMatchObject({ outcome: "refused", reason: "landed_elsewhere", retryable: false, accountId: WORK });
    // The row names where it really went, never the account that couldn't take it.
    expect(run.notes).toEqual([
      expect.objectContaining({ from: "main", to: "work", reason: "near_limit", outcome: "switched" }),
    ]);
  });

  it("says it stayed when the account hit its limit during the reload and routing kept it where it was", async () => {
    let store!: StateStore;
    const run = await setUp(nearly(), unused, {
      reloading: async () => {
        await store.update((draft) => {
          required(draft.accounts.find((entry) => entry.id === HELLO)).limitedUntil = inFuture();
        });
      },
    });
    store = run.store;
    expect(await run.service.moveBeforeLimit(run.paseo as never, AGENT, HELLO)).toMatchObject({
      outcome: "refused",
      reason: "ineligible_target",
      accountId: MAIN,
    });
    expect((await run.store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
    expect(run.notes).toEqual([]);
  });

  it("puts the agent's binding back when the reload fails, so the state and timeline don't show a move", async () => {
    const { service, store, paseo, notes } = await setUp(nearly(), unused, { reload: "fails" });
    expect(await service.moveBeforeLimit(paseo as never, AGENT, HELLO)).toMatchObject({
      outcome: "refused",
      reason: "reload_failed",
      retryable: true,
      accountId: MAIN,
    });
    const state = await store.read();
    expect(state.bindings[AGENT]).toBeUndefined();
    expect(state.sessions[AGENT]?.accountId).toBe(MAIN);
    const route = (await service.view(paseo as never)).agents.find((entry) => entry.agentId === AGENT);
    expect(route).toMatchObject({ accountId: MAIN, pendingAccountId: null });
    expect(notes).toEqual([]);
  });

  it("refuses an API key or gateway key with paid fallback off", async () => {
    for (const keyed of [
      { ...account(HELLO, "key", "managed"), auth: "api", identity: "api|anthropic|0123456789abcdef" },
      { ...account(HELLO, "gateway", "managed"), auth: "api" },
    ]) {
      const run = await setUp(nearly({ accounts: [account(MAIN, "main", "main"), keyed] as never }), unused);
      expect(await run.service.moveBeforeLimit(run.paseo as never, AGENT, HELLO)).toMatchObject({
        outcome: "refused",
        reason: "ineligible_target",
        retryable: false,
      });
      expect(run.reopened).toEqual([]);
      expect((await run.store.read()).bindings[AGENT]).toBeUndefined();
    }
  });

  it("refuses an account that can't take it, a closed agent, one the user pinned, and automatic switching off", async () => {
    const limited = await setUp(
      nearly({
        accounts: [
          account(MAIN, "main", "main"),
          { ...account(HELLO, "seat", "managed"), limitedUntil: inFuture() },
        ] as never,
      }),
      unused,
    );
    expect(await limited.service.moveBeforeLimit(limited.paseo as never, AGENT, HELLO)).toMatchObject({
      outcome: "refused",
      reason: "ineligible_target",
    });
    const closed = await setUp(nearly(), unused);
    closed.agent.status = "closed";
    expect(await closed.service.moveBeforeLimit(closed.paseo as never, AGENT, HELLO)).toMatchObject({
      outcome: "refused",
      reason: "not_open",
    });
    const pinned = await setUp(
      nearly({ bindings: { [AGENT]: { accountId: MAIN, source: "user", at: new Date().toISOString() } } }),
      unused,
    );
    expect(
      await pinned.service.moveBeforeLimit(pinned.paseo as never, AGENT, HELLO, { stopBackgroundWork: true }),
    ).toMatchObject({ outcome: "refused", reason: "user_pinned", detail: "It stays on the account picked for it." });
    const off = await setUp(nearly(), unused);
    off.service.setPreferences(preferences.schema.parse({ autoSwitch: false }));
    expect(await off.service.moveBeforeLimit(off.paseo as never, AGENT, HELLO)).toMatchObject({
      outcome: "refused",
      reason: "auto_switch_off",
    });
    for (const run of [limited, closed, pinned, off]) expect(run.reopened).toEqual([]);
    expect((await pinned.store.read()).bindings[AGENT]).toMatchObject({ accountId: MAIN, source: "user" });
    // Refused before any background work is stopped: the pin is checked ahead of the stop.
    const pinnedWork = await withJobs();
    await pinnedWork.store.update((draft) => {
      draft.bindings[AGENT] = { accountId: MAIN, source: "user", at: new Date().toISOString() };
    });
    expect(
      await pinnedWork.service.moveBeforeLimit(pinnedWork.paseo as never, AGENT, HELLO, {
        stopBackgroundWork: true,
      }),
    ).toMatchObject({ outcome: "refused", reason: "user_pinned", stopped: [] });
    expect(pinnedWork.work.stopped).toEqual([]);
    expect(pinnedWork.reopened).toEqual([]);
  });

  it("keeps the switch guard", async () => {
    const { service, store, paseo } = await setUp(nearly(), unused);
    const back = async () =>
      store.update((draft) => {
        draft.sessions[AGENT] = { accountId: MAIN, family: "claude", openedAt: new Date().toISOString() };
      });
    for (let move = 0; move < 4; move += 1) {
      expect((await service.moveBeforeLimit(paseo as never, AGENT, HELLO)).outcome).toBe("moved");
      await back();
    }
    expect(await service.moveBeforeLimit(paseo as never, AGENT, HELLO)).toMatchObject({
      outcome: "refused",
      reason: "switch_guard",
      retryable: true,
    });
  });
});
