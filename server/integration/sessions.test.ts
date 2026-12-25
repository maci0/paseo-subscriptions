import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_METADATA_KEY } from "../../shared/model";
import { preferences } from "../../shared/preferences";
import { required } from "../../shared/required.test-support";
import type { FamilyAdapter } from "../providers/adapter";
import type { FamilyResolver } from "../providers/families";
import { Service } from "../service";
import { MAIN_ACCOUNT_ID, StateStore, type StoredState } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";

// Where Paseo Subscriptions records an agent's session must be where it really runs: the account button, the
// 30-second check and failover all go by that record.

const MAIN = MAIN_ACCOUNT_ID.claude;
const HELLO = "claude-hello";
const CODEX_MAIN = MAIN_ACCOUNT_ID.codex;
const CODEX_WORK = "codex-work";
const AGENT = "agent-1";
const EARLIER = "2026-09-23T07:00:00.000Z";

let root: string;
let previousHome: string | undefined;
let previousLaunchers: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-sessions-"));
  previousHome = process.env.PASEO_HOME;
  previousLaunchers = process.env.ZEROSUB_LAUNCHER_DIR;
  process.env.ZEROSUB_LAUNCHER_DIR = join(root, "launchers");
  process.env.PASEO_HOME = root;
});

/** Stop each test service before directory removal to prevent writes into the next test's directory. */
const services: Service[] = [];

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  if (previousLaunchers === undefined) delete process.env.ZEROSUB_LAUNCHER_DIR;
  else process.env.ZEROSUB_LAUNCHER_DIR = previousLaunchers;
  // Retry because a background test write may still be pending.
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function account(id: string, family: "claude" | "codex", label: string, kind: "main" | "managed") {
  return {
    id,
    family,
    label,
    kind,
    home: kind === "main" ? null : join(tmpdir(), id),
    createdAt: "2026-09-23T00:00:00.000Z",
  };
}

const claudeAccounts = () =>
  [account(MAIN, "claude", "marketing", "main"), account(HELLO, "claude", "hello", "managed")] as never;
const codexAccounts = () =>
  [account(CODEX_MAIN, "codex", "chatgpt", "main"), account(CODEX_WORK, "codex", "work", "managed")] as never;

/** Holds routing up where it asks for the account's environment, after it has recorded the session. */
function gate() {
  let reach = () => {};
  let release = () => {};
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  return {
    reached,
    release,
    wait: async () => {
      reach();
      await released;
    },
  };
}

interface Agent {
  id: string;
  provider: "claude" | "codex";
  status: string;
  archivedAt: string | null;
  lastUserMessageAt: string | null;
  activeTurn?: { turnId: string; startedAt: string | null } | null;
  nextTurnPending?: boolean;
  pendingPermissions?: object[];
  backgroundWork?: { count: number };
}

interface Options {
  /** Runs when routing asks for an account's environment. */
  env?: () => Promise<void>;
  prepare?: () => Promise<void>;
  /** Paseo stops waiting for the reload's routing once it has recorded the session, and goes ahead. */
  abandonReload?: boolean;
  /** Agents Paseo finds by ID but leaves out of its list, as it does those in background workspaces. */
  unlisted?: Array<Agent & { internal?: boolean }>;
  /** Agents Paseo can't look up just now. */
  lookupFails?: string[];
  /** Runs while Paseo looks an agent up, before it answers. */
  onLookup?: (id: string) => Promise<void>;
  detectLimit?: FamilyAdapter["detectLimit"];
  /** Every reload fails. */
  reopenFails?: boolean;
}

async function setUp(state: Partial<StoredState>, agents: Agent[], options: Options = {}) {
  const store = new StateStore(join(root, "state.json"));
  await store.update((draft) => Object.assign(draft, state));
  const notes: Array<{ from: string | null; to: string; outcome: string; detail: string | null }> = [];
  /** What was asked of Paseo: lists, lists including archived agents, and each agent looked up. */
  const asked = { archivedLists: 0, lists: 0, lookups: [] as string[] };
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: {
      // Like Paseo, archived agents are only listed when asked for.
      list: async (request?: { filter?: { includeArchived?: boolean } }) => {
        const archived = request?.filter?.includeArchived === true;
        asked.lists += 1;
        if (archived) asked.archivedLists += 1;
        const listed = agents.filter((agent) => archived || !agent.archivedAt);
        return { entries: listed.map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref: (id: string) => ({
        refresh: async () => {
          asked.lookups.push(id);
          await options.onLookup?.(id);
          if (options.lookupFails?.includes(id)) throw new Error("Timeout waiting for message");
          const agent = [...agents, ...(options.unlisted ?? [])].find((entry) => entry.id === id);
          return { agent };
        },
        send: async () => undefined,
        backgroundWork: {
          list: async () => {
            const count = agents.find((entry) => entry.id === id)?.backgroundWork?.count ?? 0;
            return Array.from({ length: count }, (_, index) => ({
              id: `shell-${index}`,
              kind: "shell",
              description: null,
            }));
          },
        },
        timeline: {
          append: async (item: { data: (typeof notes)[number] }) => void notes.push(item.data),
          refetch: async () => ({ entries: [] }),
        },
      }),
    },
  };
  const context = { paseo } as never;
  const open = (agentId: string, reason: "create" | "resume" | "refresh", signal?: AbortSignal, requested?: string) => {
    const provider = agents.find((agent) => agent.id === agentId)?.provider ?? "claude";
    const metadata = requested ? { [ACCOUNT_METADATA_KEY]: requested } : undefined;
    return service.onSessionOpen(
      { agentId, provider, reason, purpose: "interactive", workspaceId: "workspace-1", env: {}, metadata } as never,
      context,
      signal,
    );
  };
  const reopened: string[] = [];
  const background: Array<Promise<unknown>> = [];
  const adapter = (family: "claude" | "codex"): FamilyAdapter =>
    ({
      family,
      portable: family === "claude",
      usageSpacingMs: 0,
      available: async () => ({ ok: true, detail: null }),
      prepareHome: options.prepare ?? (async () => undefined),
      env: async (home: string | null) => {
        await options.env?.();
        return home ? { [family === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]: home } : {};
      },
      identity: async () => null,
      usage: async () => ({
        fetchedAt: new Date().toISOString(),
        windows: [],
        error: null,
        cached: false,
        resets: null,
      }),
      redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
      login: async () => {
        throw new Error("not in tests");
      },
      logout: async () => undefined,
      detectLimit: options.detectLimit ?? (() => null),
      detectSignOut: () => null,
    }) as unknown as FamilyAdapter;
  const reopen = async (_paseo: unknown, agentId: string) => {
    reopened.push(agentId);
    if (!options.abandonReload) {
      await open(agentId, "refresh");
      if (options.reopenFails) return { ok: false as const, error: "reload failed", timedOut: false };
      return { ok: true as const };
    }
    const late = new AbortController();
    const routing = open(agentId, "refresh", late.signal);
    background.push(routing.catch(() => undefined));
    await gated?.reached;
    late.abort();
    gated?.release();
    return { ok: true as const };
  };
  const gated = options.abandonReload ? gate() : undefined;
  if (gated) options.env = gated.wait;
  const service: Service = new Service(
    { claude: adapter("claude"), codex: adapter("codex"), pi: absentPi() },
    store,
    { resolve: async () => ({ claude: "claude" as const, codex: "codex" as const }) } as unknown as FamilyResolver,
    reopen,
  );
  services.push(service);
  service.setPreferences(preferences.schema.parse({}));
  service.attach(paseo as never);
  return { service, store, paseo: paseo as never, open, reopened, notes, background, asked };
}

const live = (id: string, provider: "claude" | "codex" = "claude"): Agent => ({
  id,
  provider,
  status: "idle",
  archivedAt: null,
  lastUserMessageAt: EARLIER,
});

describe("a session that opens without Paseo Subscriptions's answer", () => {
  it("forgets a disabled session when there is no replacement but keeps the binding for reactivation", async () => {
    const { store, open } = await setUp(
      {
        accounts: [{ ...account(HELLO, "claude", "hello", "managed"), disabled: true }] as never,
        bindings: { [AGENT]: { accountId: HELLO, source: "user", at: EARLIER } },
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: EARLIER } },
      },
      [],
    );
    expect(await open(AGENT, "resume")).toBeUndefined();
    const state = await store.read();
    expect(state.sessions[AGENT]).toBeUndefined();
    expect(state.bindings[AGENT]?.accountId).toBe(HELLO);
  });

  it("does not reuse a canceled paid pick when there is no implicit default", async () => {
    const held = gate();
    const pick = { accountId: HELLO, until: new Date(Date.now() + 60_000).toISOString() };
    const { service, store, open } = await setUp(
      {
        accounts: [{ ...account(HELLO, "claude", "hello", "managed"), auth: "api" }] as never,
        nextAgent: { claude: pick, codex: null, pi: null },
      },
      [],
      { prepare: held.wait },
    );
    const opening = open(AGENT, "create");
    await held.reached;
    await service.setNextAgent(HELLO, false);
    held.release();
    await expect(opening).rejects.toThrow("pick changed");
    const state = await store.read();
    expect(state.sessions[AGENT]).toBeUndefined();
    expect(state.bindings[AGENT]).toBeUndefined();
    expect(state.nextAgent.claude).toBeNull();
  });

  it("drops the prepared environment when the selected login is disabled before launch", async () => {
    const held = gate();
    const { store, open } = await setUp({ accounts: claudeAccounts() }, [], { env: held.wait });
    const opening = open(AGENT, "create", undefined, HELLO);
    await held.reached;
    await store.update((draft) => {
      required(draft.accounts.find((a) => a.id === HELLO)).disabled = true;
    });
    held.release();
    await expect(opening).rejects.toThrow("disabled");
    expect((await store.read()).sessions[AGENT]).toBeUndefined();
  });

  it.each(["during home preparation", "during environment setup"])(
    "does not route to an account removed %s",
    async (phase) => {
      const held = gate();
      const managedHome = join(root, "external", "claude-work");
      const { service, store, paseo, open } = await setUp(
        {
          accounts: [
            account(MAIN, "claude", "marketing", "main"),
            { ...account(HELLO, "claude", "hello", "managed"), home: managedHome },
          ] as never,
        },
        [],
        phase === "during home preparation" ? { prepare: held.wait } : { env: held.wait },
      );
      const opening = open(AGENT, "create", undefined, HELLO);
      await held.reached;
      await service.remove(paseo, HELLO);
      held.release();
      await expect(opening).rejects.toThrow("hello was removed while its session was opening.");
      const { sessions, bindings } = await store.read();
      expect(sessions[AGENT]).toBeUndefined();
      expect(bindings[AGENT]).toBeUndefined();
    },
  );

  it.each(["before committing", "after committing", "after the user clears the pick"])(
    "keeps the next pick's intent when routing is abandoned %s",
    async (phase) => {
      const held = gate();
      const pick = { accountId: HELLO, until: new Date(Date.now() + 60_000).toISOString() };
      const { service, store, open } = await setUp(
        { accounts: claudeAccounts(), nextAgent: { claude: pick, codex: null, pi: null } },
        [live(AGENT)],
        phase === "before committing" ? { prepare: held.wait } : { env: held.wait },
      );
      const late = new AbortController();
      const opening = open(AGENT, "create", late.signal);
      await held.reached;
      if (phase === "after the user clears the pick") await service.setNextAgent(HELLO, false);
      late.abort();
      held.release();
      expect(await opening).toBeUndefined();

      const state = await store.read();
      expect(state.bindings[AGENT]).toBeUndefined();
      expect(state.sessions[AGENT]).toBeUndefined();
      expect(state.nextAgent.claude).toEqual(phase === "after the user clears the pick" ? null : pick);
      if (phase !== "after the user clears the pick") {
        expect((await open("fresh", "create"))?.env.CLAUDE_CONFIG_DIR).toBe(join(tmpdir(), HELLO));
        expect((await store.read()).nextAgent.claude).toBeNull();
      }
    },
  );

  it("runs on the CLI login when routing takes too long, and shows the move still to come", async () => {
    const held = gate();
    const { service, store, paseo, open, reopened } = await setUp(
      {
        accounts: claudeAccounts(),
        defaults: { claude: MAIN, codex: null, pi: null },
        bindings: { [AGENT]: { accountId: HELLO, source: "user", at: EARLIER } },
        sessions: {},
      },
      [live(AGENT)],
      { env: held.wait },
    );
    const late = new AbortController();
    const opening = open(AGENT, "resume", late.signal);
    await held.reached;
    late.abort(); // Paseo stopped waiting and opened the session as it was
    held.release();
    expect(await opening).toBeUndefined();

    expect((await store.read()).sessions[AGENT]).toBeUndefined();
    const route = (await service.view(paseo)).agents.find((entry) => entry.agentId === AGENT);
    expect(route).toMatchObject({ accountId: HELLO, pendingAccountId: MAIN });

    // The CLI login works, so nothing moves it unattended: a reload would cancel what it's doing.
    expect((await service.alignSessions(paseo)).reopened).toEqual([]);
    expect(reopened).toEqual([]);

    // Once it can't work there, the 30-second check moves it where it belongs.
    await store.update((draft) => {
      const login = draft.accounts.find((entry) => entry.id === MAIN);
      if (login) login.limitedUntil = new Date(Date.now() + 30 * 60_000).toISOString();
    });
    expect((await service.alignSessions(paseo)).reopened).toEqual([AGENT]);
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("forgets the account it ran on before when routing fails", async () => {
    let failing = false;
    const { store, open } = await setUp(
      {
        accounts: claudeAccounts(),
        defaults: { claude: MAIN, codex: null, pi: null },
        bindings: { [AGENT]: { accountId: HELLO, source: "user", at: EARLIER } },
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: EARLIER } },
      },
      [live(AGENT)],
      {
        env: async () => {
          if (failing) throw new Error("EACCES: permission denied");
        },
      },
    );
    await open(AGENT, "resume");
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    failing = true;
    await expect(open(AGENT, "refresh")).rejects.toThrow(/EACCES/);
    expect((await store.read()).sessions[AGENT]).toBeUndefined();

    failing = false;
    await open(AGENT, "refresh");
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("doesn't count a reload as landed when Paseo opened it before routing answered", async () => {
    const { service, store, paseo, notes, background } = await setUp(
      {
        accounts: claudeAccounts(),
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: EARLIER } },
      },
      [live(AGENT)],
      { abandonReload: true },
    );
    const summary = await service.setAgentAccount(paseo, AGENT, HELLO);
    expect(summary.reopened).toEqual([]);
    expect(summary.failed).toEqual([{ agentId: AGENT, error: expect.stringMatching(/CLI login/) }]);
    expect(notes.at(-1)).toMatchObject({ from: "marketing", to: "hello", outcome: "pending" });
    await Promise.all(background);
    const state = await store.read();
    expect(state.sessions[AGENT]).toBeUndefined();
    expect(state.bindings[AGENT]?.accountId).toBe(HELLO); // destination on session reopen
    const route = (await service.view(paseo)).agents.find((entry) => entry.agentId === AGENT);
    expect(route).toMatchObject({ accountId: HELLO, pendingAccountId: MAIN, waiting: "restart" });
  });

  it("pins a new ChatGPT thread to the CLI login when it starts there", async () => {
    const held = gate();
    const { store, open } = await setUp(
      { accounts: codexAccounts(), defaults: { claude: null, codex: CODEX_WORK, pi: null }, sessions: {} },
      [{ ...live(AGENT, "codex"), lastUserMessageAt: null }],
      { env: held.wait },
    );
    const late = new AbortController();
    const opening = open(AGENT, "create", late.signal);
    await held.reached;
    late.abort();
    held.release();
    await opening;
    let state = await store.read();
    expect(state.bindings[AGENT]).toMatchObject({ accountId: CODEX_MAIN, source: "thread" });
    expect(state.sessions[AGENT]).toBeUndefined();

    // Reopen on the original CLI login.
    await open(AGENT, "resume");
    state = await store.read();
    expect(state.bindings[AGENT]).toMatchObject({ accountId: CODEX_MAIN, source: "thread" });
    expect(state.sessions[AGENT]?.accountId).toBe(CODEX_MAIN);
  });

  it("pins a ChatGPT hand-off to the CLI login when its first open goes unrouted", async () => {
    const held = gate();
    const { service, store, paseo, open, reopened } = await setUp(
      {
        accounts: codexAccounts(),
        defaults: { claude: null, codex: CODEX_MAIN, pi: null },
        // The hand-off pinned the new thread to work before it first opened.
        bindings: { [AGENT]: { accountId: CODEX_WORK, source: "thread", at: EARLIER } },
        sessions: {},
      },
      [{ ...live(AGENT, "codex"), lastUserMessageAt: null }],
      { env: held.wait },
    );
    const late = new AbortController();
    const opening = open(AGENT, "create", late.signal);
    await held.reached;
    late.abort();
    held.release();
    await opening;
    expect((await store.read()).bindings[AGENT]).toMatchObject({ accountId: CODEX_MAIN, source: "thread" });

    // Its history is written on the CLI login, which work can't read, so it stays there.
    expect((await service.alignSessions(paseo)).reopened).toEqual([]);
    expect(reopened).toEqual([]);
    await open(AGENT, "resume");
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(CODEX_MAIN);
  });

  it("pins a ChatGPT thread with no history to the CLI login when a reload of it goes unrouted", async () => {
    const held = gate();
    let slow = false;
    const { store, open } = await setUp(
      {
        accounts: codexAccounts(),
        defaults: { claude: null, codex: CODEX_MAIN, pi: null },
        bindings: { [AGENT]: { accountId: CODEX_WORK, source: "thread", at: EARLIER } },
        sessions: { [AGENT]: { accountId: CODEX_WORK, family: "codex", openedAt: EARLIER } },
      },
      [{ ...live(AGENT, "codex"), lastUserMessageAt: null }],
      { env: async () => (slow ? held.wait() : undefined) },
    );
    await open(AGENT, "resume");
    slow = true;
    const late = new AbortController();
    const opening = open(AGENT, "refresh", late.signal);
    await held.reached;
    late.abort();
    held.release();
    await opening;
    const state = await store.read();
    expect(state.sessions[AGENT]).toBeUndefined();
    expect(state.bindings[AGENT]).toMatchObject({ accountId: CODEX_MAIN, source: "thread" });
  });

  it("leaves a ChatGPT thread with history pinned where its history is when it opens unrouted", async () => {
    const held = gate();
    const { store, open } = await setUp(
      {
        accounts: codexAccounts(),
        defaults: { claude: null, codex: CODEX_MAIN, pi: null },
        bindings: { [AGENT]: { accountId: CODEX_WORK, source: "thread", at: EARLIER } },
        sessions: { [AGENT]: { accountId: CODEX_WORK, family: "codex", openedAt: EARLIER } },
      },
      [live(AGENT, "codex")],
      { env: held.wait },
    );
    const late = new AbortController();
    const opening = open(AGENT, "refresh", late.signal);
    await held.reached;
    late.abort();
    held.release();
    await opening;
    expect((await store.read()).bindings[AGENT]).toMatchObject({ accountId: CODEX_WORK, source: "thread" });
  });
});

describe("reopening an agent with pending work", () => {
  it.each([
    ["an active turn", { activeTurn: { turnId: "turn-1", startedAt: EARLIER } }],
    ["a queued turn", { nextTurnPending: true }],
    ["a permission request", { pendingPermissions: [{}] }],
  ])("waits for %s while the host still reports idle", async (_label, pending) => {
    const agent: Agent = { ...live(AGENT), ...pending };
    const { service, store, paseo, reopened } = await setUp(
      {
        accounts: claudeAccounts(),
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: EARLIER } },
      },
      [agent],
    );
    expect((await service.setAgentAccount(paseo, AGENT, HELLO)).deferred).toEqual([AGENT]);
    expect(reopened).toEqual([]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);

    Object.assign(agent, { activeTurn: null, nextTurnPending: false, pendingPermissions: [] });
    await service.onTurnEnded({ agent, turnId: "turn-1", outcome: { kind: "completed" } } as never, { paseo } as never);
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });
});

describe("a switch the user asked for during a turn", () => {
  it("is still made when Paseo can't look the agent up as the turn ends", async () => {
    const agent: Agent = { ...live(AGENT), activeTurn: { turnId: "turn-1", startedAt: EARLIER } };
    const options: Options = { lookupFails: [] };
    const { service, store, paseo, reopened, notes } = await setUp(
      {
        accounts: claudeAccounts(),
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: EARLIER } },
      },
      [agent],
      options,
    );
    expect((await service.setAgentAccount(paseo, AGENT, HELLO)).deferred).toEqual([AGENT]);
    agent.activeTurn = null;
    options.lookupFails = [AGENT];
    await service.onTurnEnded({ agent, turnId: "turn-1", outcome: { kind: "completed" } } as never, { paseo } as never);
    expect(notes.at(-1)).toMatchObject({ outcome: "pending" });
    expect(notes.at(-1)?.detail).toMatch(/moves on a later try/);

    // The agent has been quiet for a while when the 30-second check runs, first without an answer.
    (service as unknown as { turnAt: Map<string, number> }).turnAt.set(AGENT, Date.now() - 10 * 60_000);
    await service.alignSessions(paseo);
    expect(notes).toHaveLength(1);
    options.lookupFails = [];
    await service.alignSessions(paseo);
    expect(reopened).toEqual([AGENT]);
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
    expect(notes).toHaveLength(2);
    expect(notes.at(-1)).toMatchObject({ outcome: "switched" });
  });
});

describe("a move that waited for background work", () => {
  it("is noted once and left for a while when its reload fails", async () => {
    const agent: Agent = { ...live(AGENT), backgroundWork: { count: 1 } };
    const { service, paseo, reopened, notes } = await setUp(
      {
        accounts: [
          { ...account(MAIN, "claude", "marketing", "main"), signedIn: false },
          account(HELLO, "claude", "hello", "managed"),
        ] as never,
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: EARLIER } },
      },
      [agent],
      { reopenFails: true },
    );
    expect((await service.alignSessions(paseo)).deferred).toEqual([AGENT]);
    agent.backgroundWork = undefined;
    for (let pass = 0; pass < 3; pass += 1) await service.alignSessions(paseo);
    expect(reopened).toEqual([AGENT]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ outcome: "pending" });
  });
});

// A plugin that (re)starts is asked where each running session would open, with the `refresh` a reopen
// sends. Paseo keeps the session while a turn or background work runs, and asks again to reopen it.
describe("a running session Paseo only asks about", () => {
  const RESET = new Date(Date.now() + 60 * 60_000).toISOString();
  const onLimitedMain = (): Partial<StoredState> => ({
    accounts: [
      { ...account(MAIN, "claude", "marketing", "main"), limitedUntil: RESET, limitKind: "window" },
      account(HELLO, "claude", "hello", "managed"),
    ] as never,
    defaults: { claude: MAIN, codex: null, pi: null },
    sessions: { [AGENT]: { accountId: MAIN, family: "claude", openedAt: EARLIER } },
  });
  const turn = { activeTurn: { turnId: "turn-1", startedAt: EARLIER } };
  const work = { backgroundWork: { count: 1 } };

  it.each([
    ["a turn", turn],
    ["background work", work],
  ])("stays recorded where it runs during %s, until it reopens", async (_label, running) => {
    const agent: Agent = { ...live(AGENT), ...running };
    const { store, open } = await setUp(onLimitedMain(), [agent]);
    // The answer still names the new account: that's how Paseo knows to reopen the session later.
    expect((await open(AGENT, "refresh"))?.env.CLAUDE_CONFIG_DIR).toBe(join(tmpdir(), HELLO));
    expect((await store.read()).sessions[AGENT]).toEqual({ accountId: MAIN, family: "claude", openedAt: EARLIER });

    Object.assign(agent, { activeTurn: null, backgroundWork: undefined });
    await open(AGENT, "refresh");
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("puts a limit its turn hits on the account it runs on, not the one it moves to", async () => {
    const agent: Agent = { ...live(AGENT), ...work };
    const { service, store, paseo, open } = await setUp(onLimitedMain(), [agent], {
      detectLimit: () => ({ kind: "window", resetsAt: RESET, message: "You've hit your 5-hour limit" }),
    });
    await open(AGENT, "refresh");
    await service.onTurnEnded({ agent, turnId: "turn-1", outcome: { kind: "failed" } } as never, { paseo } as never);
    const { accounts, sessions } = await store.read();
    expect(accounts.find((entry) => entry.id === MAIN)).toMatchObject({ limitedUntil: RESET, limitSource: "turn" });
    expect(accounts.find((entry) => entry.id === HELLO)?.limitedUntil ?? null).toBeNull();
    expect(sessions[AGENT]?.accountId).toBe(HELLO); // Failover reopened it there.
  });

  // Paseo also keeps a session with a running subagent, which the agent's state doesn't show.
  it("puts the limit on the account it runs on when only a subagent keeps the session", async () => {
    const agent = live(AGENT);
    const { service, store, paseo, open } = await setUp(onLimitedMain(), [agent], {
      detectLimit: () => ({ kind: "window", resetsAt: RESET, message: "You've hit your 5-hour limit" }),
    });
    await open(AGENT, "refresh");
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
    await service.onTurnEnded({ agent, turnId: "turn-1", outcome: { kind: "failed" } } as never, { paseo } as never);
    expect((await store.read()).accounts.find((entry) => entry.id === HELLO)?.limitedUntil ?? null).toBeNull();
  });

  it("keeps the user's pin and counts no placement while its session stays open", async () => {
    const agent: Agent = { ...live(AGENT), ...work };
    const pin = { accountId: MAIN, source: "user" as const, at: EARLIER };
    const { service, store, open } = await setUp({ ...onLimitedMain(), bindings: { [AGENT]: pin } }, [agent]);
    await open(AGENT, "refresh");
    expect((await store.read()).bindings[AGENT]).toEqual(pin);
    const { pendingOn } = service as unknown as { pendingOn(id: string, now: number): number };
    expect(pendingOn.call(service, HELLO, Date.now())).toBe(0);
    // The limit lifts before the work ends, so the session reopens on its pin.
    await store.update((draft) => {
      const main = draft.accounts.find((entry) => entry.id === MAIN);
      if (main) main.limitedUntil = null;
    });
    agent.backgroundWork = undefined;
    await open(AGENT, "refresh");
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
  });

  it("keeps the user's pin when an archived chat is only read", async () => {
    const pin = { accountId: MAIN, source: "user" as const, at: EARLIER };
    const { service, store, paseo } = await setUp({ ...onLimitedMain(), sessions: {}, bindings: { [AGENT]: pin } }, [
      { ...live(AGENT), archivedAt: EARLIER, status: "closed" },
    ]);
    await service.onSessionOpen(
      { agentId: AGENT, provider: "claude", reason: "resume", purpose: "history", workspaceId: "w", env: {} } as never,
      { paseo } as never,
    );
    expect((await store.read()).bindings[AGENT]).toEqual(pin);
  });

  it("is recorded on its new account when a reload is forced over its background work", async () => {
    const { store, open } = await setUp(onLimitedMain(), [{ ...live(AGENT), ...work }]);
    await open(AGENT, "refresh");
    await open(AGENT, "refresh");
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("is recorded on its new account when the message that reopens it is already queued", async () => {
    const { store, open } = await setUp(onLimitedMain(), [
      { ...live(AGENT), status: "running", nextTurnPending: true, activeTurn: null },
    ]);
    // Paseo asks, finds the answer differs, and reopens the session.
    await open(AGENT, "refresh");
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(MAIN);
    await open(AGENT, "refresh");
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("stays recorded where it runs when routing fails", async () => {
    const { store, open } = await setUp(onLimitedMain(), [{ ...live(AGENT), ...work }], {
      env: async () => {
        throw new Error("EACCES: permission denied");
      },
    });
    await expect(open(AGENT, "refresh")).rejects.toThrow(/EACCES/);
    expect((await store.read()).sessions[AGENT]).toEqual({ accountId: MAIN, family: "claude", openedAt: EARLIER });
  });
});

describe("closed agents", () => {
  it("forget where they ran, so one reopened while Paseo Subscriptions is off counts as on the CLI login", async () => {
    const { service, store, paseo } = await setUp(
      {
        accounts: claudeAccounts(),
        defaults: { claude: HELLO, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: EARLIER } },
      },
      [live(AGENT)],
    );
    await service.onAgentClosed(AGENT);
    expect((await store.read()).sessions[AGENT]).toBeUndefined();
    const route = (await service.view(paseo)).agents.find((entry) => entry.agentId === AGENT);
    expect(route).toMatchObject({ accountId: HELLO, pendingAccountId: MAIN });
  });

  it("keep a session that opened after the close", async () => {
    const { service, store, open } = await setUp(
      { accounts: claudeAccounts(), defaults: { claude: HELLO, codex: null, pi: null }, sessions: {} },
      [live(AGENT)],
    );
    const closing = service.onAgentClosed(AGENT);
    await open(AGENT, "resume");
    await closing;
    expect((await store.read()).sessions[AGENT]?.accountId).toBe(HELLO);
  });

  it("left from before Paseo Subscriptions started are forgotten once Paseo says they've closed, without listing archived agents", async () => {
    const { service, store, asked } = await setUp(
      {
        accounts: claudeAccounts(),
        defaults: { claude: HELLO, codex: null, pi: null },
        sessions: {
          closed: { accountId: HELLO, family: "claude", openedAt: EARLIER },
          archived: { accountId: HELLO, family: "claude", openedAt: EARLIER },
          open: { accountId: HELLO, family: "claude", openedAt: EARLIER },
          deleted: { accountId: HELLO, family: "claude", openedAt: EARLIER },
        },
      },
      [
        { ...live("closed"), status: "closed" },
        { ...live("archived"), status: "closed", archivedAt: EARLIER },
        live("open"),
      ],
    );
    // Waits for the upkeep pass start() begins, so nothing of it runs on after the test.
    const target = service as unknown as { tick(): Promise<void> };
    const tick = target.tick.bind(service);
    const ticks: Array<Promise<void>> = [];
    target.tick = () => {
      const run = tick();
      ticks.push(run.catch(() => undefined));
      return run;
    };
    try {
      await service.start();
      await Promise.all(ticks);
      const { sessions } = await store.read();
      expect(sessions.closed).toBeUndefined();
      expect(sessions.archived).toBeUndefined();
      expect(sessions.open?.accountId).toBe(HELLO);
      // One Paseo doesn't know is left for pruning, which forgets agents that are gone.
      expect(sessions.deleted?.accountId).toBe(HELLO);
      // Only the recorded agents that aren't listed as open are looked up.
      expect(asked.archivedLists).toBe(0);
      expect(asked.lookups).toEqual(["archived", "deleted"]);
    } finally {
      await service.stop();
      await Promise.all(ticks);
    }
  });
});

describe("agents Paseo doesn't list", () => {
  it("guards pruning, removal and default changes on a truncated page with no next cursor", async () => {
    const { service, store, paseo } = await setUp(
      {
        accounts: codexAccounts(),
        sessions: { [AGENT]: { family: "claude", accountId: HELLO, openedAt: EARLIER } },
      },
      [],
    );
    Object.assign((paseo as { agents: object }).agents, {
      list: async ({ filter }: { filter?: { includeBackground?: boolean } }) => ({
        entries: [],
        pageInfo: { hasMore: filter?.includeBackground, nextCursor: null },
      }),
    });
    await (service as unknown as { prune(paseo: unknown): Promise<void> }).prune(paseo);
    expect((await store.read()).sessions[AGENT]).toEqual({ family: "claude", accountId: HELLO, openedAt: EARLIER });
    await expect(service.remove(paseo, CODEX_WORK)).rejects.toThrow(/incomplete agent list/);
    await expect(service.setDefault(paseo, CODEX_WORK)).rejects.toThrow(/incomplete agent list/);
  });

  it("keeps a new session and pin written while the missing agent is looked up", async () => {
    const { service, store, paseo } = await setUp(
      {
        sessions: { [AGENT]: { family: "claude", accountId: HELLO, openedAt: EARLIER } },
        bindings: { [AGENT]: { accountId: HELLO, source: "user", at: EARLIER } },
      },
      [],
    );
    const lookup = gate();
    Object.assign((paseo as { agents: object }).agents, {
      ref: () => ({
        refresh: async () => {
          await lookup.wait();
          return { agent: null };
        },
      }),
    });
    const pruning = (service as unknown as { prune(paseo: unknown): Promise<void> }).prune(paseo);
    await lookup.reached;
    await store.update((draft) => {
      required(draft.sessions[AGENT]).openedAt = required(draft.bindings[AGENT]).at = new Date().toISOString();
    });
    lookup.release();
    await pruning;
    const kept = await store.read();
    expect(kept.sessions[AGENT]).toMatchObject({ accountId: HELLO, family: "claude" });
    expect(kept.sessions[AGENT]?.openedAt).not.toBe(EARLIER);
    expect(kept.bindings[AGENT]).toMatchObject({ accountId: HELLO, source: "user" });
    expect(kept.bindings[AGENT]?.at).toBe(kept.sessions[AGENT]?.openedAt);
  });

  it("drops archived agents immediately from the cached routes", async () => {
    const agents = [live(AGENT)];
    const { service, paseo } = await setUp({ accounts: claudeAccounts() }, agents);
    expect((await service.view(paseo)).agents).toHaveLength(1);
    agents.pop();
    await service.onAgentArchived(AGENT);
    expect((await service.view(paseo)).agents).toHaveLength(0);
  });

  it("keep their records while Paseo still knows them, as it does agents in background workspaces", async () => {
    const recorded = (...ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, { accountId: HELLO, family: "claude" as const, openedAt: EARLIER }]));
    const bound = (...ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, { accountId: HELLO, source: "user" as const, at: EARLIER }]));
    const { service, store, paseo } = await setUp(
      {
        accounts: claudeAccounts(),
        defaults: { claude: MAIN, codex: null, pi: null },
        sessions: recorded("background", "gone", "helper", "unsure"),
        bindings: bound("background", "gone", "helper", "unsure"),
      },
      [live("open")],
      { unlisted: [live("background"), { ...live("helper"), internal: true }], lookupFails: ["unsure"] },
    );
    await (service as unknown as { prune(paseo: unknown): Promise<void> }).prune(paseo);
    const { sessions, bindings } = await store.read();
    // Gone, or one of Paseo's hidden helpers: forgotten. Still there, or no answer yet: kept.
    expect(Object.keys(sessions).sort()).toEqual(["background", "unsure"]);
    expect(Object.keys(bindings).sort()).toEqual(["background", "unsure"]);
  });
});

// A host can keep tens of thousands of archived agents, and paging through them all keeps Paseo busy.
// So only open agents are listed, and the others with a record looked up by ID.
describe("archived agents", () => {
  const PRUNE_GAP = 6 * 60 * 60_000;
  const DAY = 24 * 60 * 60_000;
  const bound = (...ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, { accountId: HELLO, source: "user" as const, at: EARLIER }]));
  const recorded = (...ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, { accountId: HELLO, family: "claude" as const, openedAt: EARLIER }]));
  const archived = (id: string): Agent => ({ ...live(id), status: "closed", archivedAt: EARLIER });
  const prune = (service: Service, paseo: unknown) =>
    (service as unknown as { prune(paseo: unknown): Promise<void> }).prune(paseo);
  const forgetEnded = (service: Service, paseo: unknown) =>
    (service as unknown as { forgetEndedSessions(paseo: unknown): Promise<void> }).forgetEndedSessions(paseo);
  const switching = (service: Service) => (service as unknown as { switching: Map<string, Promise<void>> }).switching;
  const accounts = () => ({ accounts: claudeAccounts(), defaults: { claude: MAIN, codex: null, pi: null } });
  const member = { accountId: HELLO, identity: null, email: null, seen: {} };
  /** A task whose first tab, `root`, handed off to `tab` and may have sent it its prompt. */
  const handedOff = () => ({
    root: {
      activeAgentId: "tab",
      members: { root: member },
      pending: { agentId: "tab", messageId: "handoff-1", seen: {}, stage: "sending" as const },
    },
  });

  /** Runs `test` with the clock stopped; `moveTo(ms)` moves it to `ms` past where it started. */
  async function onClock(run: (moveTo: (ms: number) => void) => Promise<void>): Promise<void> {
    const start = Date.parse("2026-12-01T00:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    try {
      await run((ms) => vi.setSystemTime(start + ms));
    } finally {
      vi.useRealTimers();
    }
  }

  it("keep their records when pruning lists only open agents, and a deleted one's go", async () => {
    const { service, store, paseo, asked } = await setUp(
      { ...accounts(), bindings: bound("open", "archived", "deleted") },
      [live("open"), archived("archived")],
    );
    await prune(service, paseo);
    expect(asked.archivedLists).toBe(0);
    expect(asked.lookups).toEqual(["archived", "deleted"]);
    expect(Object.keys((await store.read()).bindings).sort()).toEqual(["archived", "open"]);
  });

  it("aren't looked up again by every pruning pass, only a day later", async () => {
    const { service, paseo, asked } = await setUp({ ...accounts(), bindings: bound("archived") }, [
      archived("archived"),
    ]);
    // The service scans for Codex speeds as it starts.
    await vi.waitFor(() => expect(asked.lists).toBe(1));
    asked.lists = 0;
    await onClock(async (moveTo) => {
      await prune(service, paseo);
      moveTo(PRUNE_GAP);
      await prune(service, paseo);
      moveTo(DAY - PRUNE_GAP);
      await prune(service, paseo);
      expect(asked.lookups).toEqual(["archived"]);
      moveTo(DAY);
      await prune(service, paseo);
      expect(asked.lookups).toEqual(["archived", "archived"]);
      // One page of open agents a pass, however many archived ones the host keeps.
      expect(asked.lists).toBe(4);
      expect(asked.archivedLists).toBe(0);
    });
  });

  it("are looked up afresh after they've been open again, so one deleted since goes", async () => {
    await onClock(async (moveTo) => {
      const agents = [archived("restored")];
      const { service, store, paseo, asked } = await setUp({ ...accounts(), bindings: bound("restored") }, agents);
      await prune(service, paseo);
      Object.assign(required(agents[0]), { status: "idle", archivedAt: null });
      moveTo(PRUNE_GAP);
      await prune(service, paseo);
      expect(asked.lookups).toEqual(["restored"]);
      agents.length = 0;
      moveTo(2 * PRUNE_GAP);
      await prune(service, paseo);
      expect(asked.lookups).toEqual(["restored", "restored"]);
      expect((await store.read()).bindings).toEqual({});
    });
  });

  it("are looked up at most a page's worth a pass, the rest in the passes after", async () => {
    await onClock(async (moveTo) => {
      const ids = Array.from({ length: 250 }, (_, index) => `archived-${index}`);
      const { service, store, paseo, asked } = await setUp(
        { ...accounts(), bindings: bound(...ids) },
        ids.map(archived),
      );
      await prune(service, paseo);
      expect(asked.lookups).toHaveLength(200);
      moveTo(PRUNE_GAP);
      await prune(service, paseo);
      expect([...asked.lookups].sort()).toEqual([...ids].sort());
      moveTo(2 * PRUNE_GAP);
      await prune(service, paseo);
      expect(asked.lookups).toHaveLength(250);
      expect(Object.keys((await store.read()).bindings)).toHaveLength(250);
    });
  });

  it("wait for a later pass once Paseo can't say about one, which then waits behind the rest", async () => {
    await onClock(async (moveTo) => {
      const { service, store, paseo, asked } = await setUp(
        { ...accounts(), bindings: bound("unsure", "deleted", "archived") },
        [archived("unsure"), archived("archived")],
        { lookupFails: ["unsure"] },
      );
      await prune(service, paseo);
      expect(asked.lookups).toEqual(["unsure"]);
      expect(Object.keys((await store.read()).bindings).sort()).toEqual(["archived", "deleted", "unsure"]);
      moveTo(PRUNE_GAP);
      await prune(service, paseo);
      expect(asked.lookups).toEqual(["unsure", "deleted", "archived", "unsure"]);
      expect(Object.keys((await store.read()).bindings).sort()).toEqual(["archived", "unsure"]);
    });
  });

  it("keep a finished task on record while its hand-off may have reached one, until that one is deleted", async () => {
    await onClock(async (moveTo) => {
      const agents = [archived("root"), archived("tab")];
      const { service, store, paseo } = await setUp({ ...accounts(), continuations: handedOff() }, agents);
      await prune(service, paseo);
      expect(Object.keys((await store.read()).continuations)).toEqual(["root"]);
      agents.splice(1);
      moveTo(DAY);
      await prune(service, paseo);
      expect((await store.read()).continuations).toEqual({});
    });
  });

  it.each<[string, Options]>([
    ["is in a background workspace", { unlisted: [live("tab")] }],
    ["can't be looked up just now", { lookupFails: ["tab"] }],
  ])("keep a finished task on record while the tab its hand-off may have reached %s", async (_, options) => {
    const { service, store, paseo } = await setUp(
      { ...accounts(), continuations: handedOff() },
      [archived("root")],
      options,
    );
    await prune(service, paseo);
    expect(Object.keys((await store.read()).continuations)).toEqual(["root"]);
  });

  it.each<[string, (service: Service, store: StateStore) => Promise<unknown>]>([
    // Never settles, like a hand-off still under way.
    [
      "a switch starts on one of its tabs",
      async (service) => void switching(service).set("root", new Promise<void>(() => undefined)),
    ],
    [
      "a hand-off adds a tab to it",
      (_, store) =>
        store.update((draft) => {
          required(draft.continuations.root).members.next = member;
        }),
    ],
  ])("keep a finished task on record when, while Paseo is being asked, %s", async (_, change) => {
    let during: (() => Promise<unknown>) | undefined;
    const { service, store, paseo } = await setUp(
      {
        ...accounts(),
        bindings: bound("root"),
        continuations: { root: { activeAgentId: "root", members: { root: member } } },
      },
      [archived("root")],
      { onLookup: async () => void (await during?.()) },
    );
    during = () => change(service, store);
    try {
      await prune(service, paseo);
      expect(Object.keys((await store.read()).continuations)).toEqual(["root"]);
    } finally {
      switching(service).delete("root");
    }
  });

  it("left from before Paseo Subscriptions started are asked about again at the next upkeep when Paseo can't say", async () => {
    const lookupFails = ["archived"];
    const { service, store, paseo, asked } = await setUp(
      { ...accounts(), sessions: recorded("archived") },
      [archived("archived")],
      { lookupFails },
    );
    await forgetEnded(service, paseo);
    expect((await store.read()).sessions.archived).toBeDefined();
    lookupFails.length = 0;
    await forgetEnded(service, paseo);
    expect((await store.read()).sessions.archived).toBeUndefined();
    await forgetEnded(service, paseo); // Once a run.
    expect(asked.lookups).toEqual(["archived", "archived"]);
    expect(asked.archivedLists).toBe(0);
  });

  it("left from before Paseo Subscriptions started are left as they are once Paseo can't say about them a few times", async () => {
    const { service, store, paseo, asked } = await setUp(
      { ...accounts(), sessions: recorded("unsure", "deleted", "archived") },
      [archived("unsure"), archived("archived")],
      { lookupFails: ["unsure"] },
    );
    for (let upkeep = 0; upkeep < 5; upkeep += 1) await forgetEnded(service, paseo);
    // Asked about after the others once Paseo couldn't say, so they're answered; then given up on.
    expect(asked.lookups).toEqual(["unsure", "deleted", "archived", "unsure", "deleted", "unsure", "deleted"]);
    // One Paseo doesn't know is left for pruning, which forgets agents that are gone.
    expect(Object.keys((await store.read()).sessions).sort()).toEqual(["deleted", "unsure"]);
  });
});

describe("ChatGPT threads with history", () => {
  it("go back to their own account when their session opened without Paseo Subscriptions", async () => {
    const { service, store, paseo, reopened } = await setUp(
      {
        accounts: codexAccounts(),
        defaults: { claude: null, codex: CODEX_MAIN, pi: null },
        bindings: { [AGENT]: { accountId: CODEX_WORK, source: "thread", at: EARLIER } },
        sessions: {},
      },
      [live(AGENT, "codex")],
    );
    expect((await service.alignSessions(paseo)).reopened).toEqual([AGENT]);
    expect(reopened).toEqual([AGENT]);
    const state = await store.read();
    expect(state.bindings[AGENT]).toMatchObject({ accountId: CODEX_WORK, source: "thread" });
    expect(state.sessions[AGENT]?.accountId).toBe(CODEX_WORK);
  });

  it("stay where Paseo Subscriptions opened them when they gained history while waiting to move", async () => {
    const { service, store, paseo, reopened } = await setUp(
      {
        accounts: codexAccounts(),
        defaults: { claude: null, codex: CODEX_MAIN, pi: null },
        bindings: { [AGENT]: { accountId: CODEX_WORK, source: "thread", at: EARLIER } },
        sessions: { [AGENT]: { accountId: CODEX_MAIN, family: "codex", openedAt: EARLIER } },
      },
      [live(AGENT, "codex")],
    );
    expect((await service.alignSessions(paseo)).reopened).toEqual([]);
    expect(reopened).toEqual([]);
    expect((await store.read()).bindings[AGENT]).toMatchObject({ accountId: CODEX_MAIN, source: "thread" });
  });
});
