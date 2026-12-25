import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX_FAST_METADATA_KEY } from "../../shared/model";
import { preferences } from "../../shared/preferences";
import { required } from "../../shared/required.test-support";
import type { SwitchRow } from "../../shared/timeline";
import type { AgentTimelineItem, FamilyAdapter } from "../providers/adapter";
import type { CodexSpeedState } from "../providers/codex-fast";
import type { FamilyResolver } from "../providers/families";
import { detectCodexLimit, detectCodexSignOut } from "../providers/limits";
import { Service } from "../service";
import { MAIN_ACCOUNT_ID, StateStore, type StoredAccount, StoredAccountSchema } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";

type PaseoApi = PluginHookContext["paseo"];
type Create = Parameters<ReturnType<PaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
type Snapshot = NonNullable<Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>>["agent"];
type Entry = { item: AgentTimelineItem; timestamp: string; seqStart: number; seqEnd: number; turnId?: string };

const LIMIT = "You've hit your usage limit. Try again at 3:45 PM.";
const CREDITS = "Your workspace is out of credits. Add credits to continue.";
const SPEND_CAP = "You hit your spend cap. Try again later.";
const DECRYPT = "invalid_encrypted_content: organization_id mismatch";
const FAST_CONTROLS = [
  {
    type: "select" as const,
    key: "service_tier",
    label: "Speed",
    choices: [
      { value: "default", label: "Standard" },
      { value: "priority", label: "Fast" },
    ],
  },
];

let savedHome: string | undefined;
let savedPaseo: string | undefined;
const services: Service[] = [];
const dirs: string[] = [];

beforeEach(() => {
  savedHome = process.env.CODEX_HOME;
  savedPaseo = process.env.PASEO_HOME;
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  if (savedHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedHome;
  if (savedPaseo === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = savedPaseo;
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true, maxRetries: 5 })));
});

function account(id: string, identity: string, home: string | null, kind: "main" | "managed"): StoredAccount {
  return StoredAccountSchema.parse({
    id,
    family: "codex",
    label: id.toUpperCase(),
    kind,
    home,
    identity,
    email: `${id}@example.com`,
    createdAt: "2026-10-01T00:00:00.000Z",
  });
}

async function setup(
  options: {
    sameConversation?: boolean;
    identityA?: string;
    identityB?: string;
    linkSessions?: boolean;
    reload?: "works" | "fails";
    /** How each reload in turn comes out, instead of `reload`. Those after the last work. */
    reloads?: Array<"works" | "fails" | "times out" | "times out unasked">;
    failoverRetries?: number;
    /** Adds a third account of the workspace. */
    third?: boolean;
    /** The thread runs on the CLI login, and nothing is recorded for it. */
    unrecorded?: boolean;
    autoContinue?: boolean;
    speed?: "managed" | "manual";
    speedWriteFails?: boolean;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "zerosub-same-conversation-"));
  dirs.push(dir);
  process.env.CODEX_HOME = join(dir, "codex");
  process.env.PASEO_HOME = dir;
  const main = join(dir, "codex");
  const homeB = join(dir, "b");
  await mkdir(join(main, "sessions"), { recursive: true });
  await mkdir(homeB, { recursive: true });
  if (options.linkSessions === false) await mkdir(join(homeB, "sessions"), { recursive: true });
  else await symlink(join(main, "sessions"), join(homeB, "sessions"));

  const a = account("a", options.identityA ?? "chatgpt|ws|a@example.com", null, "main");
  const b = account("b", options.identityB ?? "chatgpt|ws|b@example.com", homeB, "managed");
  const homeC = join(dir, "c");
  await mkdir(homeC, { recursive: true });
  await symlink(join(main, "sessions"), join(homeC, "sessions"));
  const c = account("c", "chatgpt|ws|c@example.com", homeC, "managed");
  if (options.unrecorded) a.id = MAIN_ACCOUNT_ID.codex;
  if (options.speed) a.codexFastUntil = "2099-12-31";
  const store = new StateStore(join(dir, "state.json"));
  await store.update((draft) => {
    draft.accounts = options.third ? [a, b, c] : [a, b];
    draft.defaults.codex = options.unrecorded ? "b" : "a";
    if (options.unrecorded) return;
    draft.bindings.root = { accountId: "a", source: "thread", at: "2026-10-01T00:00:00.000Z" };
    draft.sessions.root = { accountId: "a", family: "codex", openedAt: "2026-10-01T00:00:00.000Z" };
    draft.continuations.root = {
      activeAgentId: "root",
      members: { root: { accountId: "a", identity: a.identity, email: a.email, seen: {} } },
    };
  });

  const agents = new Map<string, Snapshot & CodexSpeedState>();
  const timelines = new Map<string, Entry[]>();
  let clock = 0;
  function addAgent(id: string, values: Partial<Snapshot & CodexSpeedState> = {}) {
    const agent = {
      id,
      provider: "codex",
      model: "synthetic-model",
      title: "Fix the build",
      cwd: dir,
      workspaceId: "workspace-1",
      status: "idle",
      currentModeId: "full-access",
      thinkingOptionId: "high",
      labels: {},
      features: [{ type: "toggle", id: "fast_mode", value: true, label: "Fast" }],
      archivedAt: null,
      lastUserMessageAt: "2026-10-01T00:00:00.000Z",
      pendingPermissions: [],
      ...values,
    } as Snapshot & CodexSpeedState;
    agents.set(id, agent);
    timelines.set(id, []);
    return agent;
  }
  function add(id: string, item: AgentTimelineItem, turnId = "accepted-turn") {
    const entries = required(timelines.get(id));
    const seq = entries.length + 1;
    entries.push({
      item,
      timestamp: new Date(1_700_000_000_000 + clock++ * 1000).toISOString(),
      seqStart: seq,
      seqEnd: seq,
      turnId,
    });
    if (item.type === "user_message") required(agents.get(id)).lastUserMessageAt = required(entries.at(-1)).timestamp;
  }
  addAgent(
    "root",
    options.speed
      ? {
          controls: FAST_CONTROLS,
          options: { service_tier: "priority" },
          metadata: options.speed === "managed" ? { [CODEX_FAST_METADATA_KEY]: true } : {},
        }
      : {},
  );
  add("root", { type: "user_message", text: "Repair the build." });
  add("root", { type: "assistant_message", text: "The parser has been repaired." });

  const created: Create[] = [];
  const sent: Array<{ id: string; text: string }> = [];
  const speedEvents: Array<{ kind: "setOptions" | "send"; id: string; tier: unknown; accountId?: string }> = [];
  const notes: SwitchRow[] = [];
  let releaseSpeedScan = () => {};
  const speedScan = new Promise<void>((resolve) => {
    releaseSpeedScan = resolve;
  });
  const create = vi.fn(async (request: Create) => {
    created.push(request);
    addAgent(required(request.agentId), {
      labels: request.labels,
      title: request.title,
      currentModeId: request.config.modeId ?? null,
      lastUserMessageAt: null,
    });
    const binding = (await store.read()).bindings[required(request.agentId)];
    await store.update((draft) => {
      draft.sessions[required(request.agentId)] = {
        accountId: binding?.accountId ?? "b",
        family: "codex",
        openedAt: "now",
      };
    });
  });
  const refetch = async (
    id: string,
    options: { direction?: string; cursor?: { epoch: string; seq: number }; limit?: number },
  ) => {
    const all = timelines.get(id) ?? [];
    const eligible = all.filter(
      (entry) => options.direction !== "before" || entry.seqStart < required(options.cursor).seq,
    );
    const entries = eligible.slice(-(options.limit ?? 500));
    return {
      epoch: "epoch-1",
      window: { minSeq: 1, maxSeq: all.length, nextSeq: all.length + 1 },
      entries,
      startCursor: entries.length ? { epoch: "epoch-1", seq: required(entries[0]).seqStart } : null,
      endCursor: entries.length ? { epoch: "epoch-1", seq: required(entries.at(-1)).seqEnd } : null,
      hasOlder: eligible.length > entries.length,
      gap: false,
      staleCursor: false,
    };
  };
  const paseo = {
    providers: { listModels: async () => ({ models: [{ id: "synthetic-model", isDefault: true }] }) },
    workspaces: { ref: () => ({ agents: { create } }) },
    agents: {
      create,
      list: async (request?: { filter?: { includeBackground?: boolean } }) => {
        // A slow background scan must not be needed to make the carry-on safe.
        if (options.speed && request?.filter?.includeBackground) await speedScan;
        return { entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false } };
      },
      ref: (id: string) => ({
        refresh: async () => (agents.has(id) ? { agent: structuredClone(agents.get(id)) } : null),
        setOptions: async (patch: { service_tier: "fast" | "default" }) => {
          if (options.speedWriteFails) throw new Error("speed unavailable");
          await new Promise<void>((resolve) => setImmediate(resolve));
          const agent = required(agents.get(id));
          agent.options = {
            ...agent.options,
            ...patch,
            service_tier: patch.service_tier === "fast" ? "priority" : patch.service_tier,
          };
          speedEvents.push({ kind: "setOptions", id, tier: agent.options.service_tier });
        },
        setMetadata: async (patch: Record<string, true | null>) => {
          const agent = required(agents.get(id));
          agent.metadata = { ...agent.metadata, ...patch };
        },
        send: async (text: string) => {
          const event = {
            kind: "send" as const,
            id,
            tier: agents.get(id)?.options?.service_tier,
            accountId: undefined as string | undefined,
          };
          speedEvents.push(event);
          event.accountId = (await store.read()).sessions[id]?.accountId;
          sent.push({ id, text });
        },
        timeline: {
          refetch: (refetchOptions: Parameters<typeof refetch>[1]) => refetch(id, refetchOptions),
          append: async (item: { data: SwitchRow }) => {
            // Paseo has no timeline to add to until a closed agent's session is open.
            if ((agents.get(id)?.status as string) === "closed") throw new Error(`Unknown agent '${id}'`);
            notes.push(item.data);
          },
        },
      }),
    },
  } as unknown as PaseoApi;

  const reopened: string[] = [];
  let service: Service;
  const reopen = async (_paseo: unknown, id: string) => {
    reopened.push(id);
    const how = options.reloads ? options.reloads[reopened.length - 1] : options.reload;
    // Before Paseo asked where to open the session, which stays as it is.
    if (how === "times out unasked")
      return { ok: false as const, error: "Timeout waiting for message", timedOut: true };
    await service.onSessionOpen(
      { agentId: id, provider: "codex", reason: "refresh", purpose: "interactive", env: {} } as never,
      { paseo } as never,
    );
    if (how === "fails") return { ok: false as const, error: "reload failed", timedOut: false };
    if (how === "times out") return { ok: false as const, error: "Timeout waiting for message", timedOut: true };
    return { ok: true as const };
  };
  const adapter = {
    family: "codex",
    portable: false,
    usageSpacingMs: 0,
    detectLimit: detectCodexLimit,
    detectSignOut: detectCodexSignOut,
    env: async (home: string | null) => (home ? { CODEX_HOME: home } : {}),
    prepareHome: async () => undefined,
    identity: async () => null,
    usage: async () => ({
      fetchedAt: new Date().toISOString(),
      windows: options.speed
        ? [
            {
              id: "secondary",
              label: "Weekly",
              minutes: 10_080,
              usedPercent: 20,
              resetsAt: new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString(),
            },
          ]
        : [],
      error: null,
      cached: false,
      resets: null,
    }),
    redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
  } as unknown as FamilyAdapter;
  service = new Service(
    { codex: adapter, claude: adapter, pi: absentPi() },
    store,
    { resolve: async () => ({ codex: "codex" as const }) } as unknown as FamilyResolver,
    reopen,
  );
  services.push(service);
  service.failoverReloadWaitMs = 1;
  service.setPreferences(
    preferences.schema.parse({
      codexSameConversation: options.sameConversation === true,
      autoContinue: options.autoContinue,
      failoverRetries: options.failoverRetries,
    }),
  );
  if (options.speed) await service.refreshUsage(a.id);

  /** Ends a turn of `root` whose own rows are `rows`. */
  const endTurn = (message: string, kind: "failed" | "completed" = "failed", rows: AgentTimelineItem[] = []) => {
    const turnId = `turn-${clock++}`;
    for (const item of rows) add("root", item, turnId);
    return service.onTurnEnded(
      {
        agent: { id: "root", provider: "codex" },
        turnId,
        outcome: kind === "failed" ? { kind, error: { message } } : { kind },
      } as never,
      { paseo } as never,
    );
  };

  return {
    service,
    store,
    paseo,
    created,
    sent,
    notes,
    reopened,
    agents,
    add,
    endTurn,
    a,
    b,
    speedEvents,
    releaseSpeedScan,
  };
}

describe("a login on an API key", () => {
  const onKey = (t: Awaited<ReturnType<typeof setup>>, id: string) =>
    t.store.update((draft) => {
      Object.assign(required(draft.accounts.find((entry) => entry.id === id)), { plan: "API key", email: null });
    });

  it("doesn't share its thread with its earlier ChatGPT workspace", async () => {
    const t = await setup({ sameConversation: true });
    await onKey(t, "a");
    await t.endTurn("Quota exceeded. Check your plan and billing details.");
    expect(t.reopened).toEqual([]);
    expect(t.created).toHaveLength(1);
  });

  it.each([
    [false, 0],
    [true, 1],
  ])("takes a limited ChatGPT agent's work by itself only with paid fallback on (%s)", async (paid, tabs) => {
    const t = await setup();
    await onKey(t, "b");
    t.service.setPreferences(preferences.schema.parse({ paidApiFallback: paid }));
    await t.endTurn(LIMIT);
    expect(t.created).toHaveLength(tabs);
  });
});

describe("Codex same-conversation failover", () => {
  it.each(["limit", "manual"] as const)("keeps the new tab for a %s switch when the option is off", async (reason) => {
    const t = await setup();
    if (reason === "limit") await t.endTurn(LIMIT);
    else await t.service.setAgentAccount(t.paseo, "root", "b");
    expect(t.reopened).toEqual([]);
    expect(t.created).toHaveLength(1);
    const state = await t.store.read();
    expect(state.bindings.root).toMatchObject({ accountId: "a", source: "thread" });
    expect(state.continuations.root?.members.root).toMatchObject({ accountId: "a", email: "a@example.com" });
    expect(t.notes.at(-1)?.outcome).toBe("continued");
    expect(t.notes.at(-1)?.sameConversation).toBeUndefined();
  });

  it("reloads the same agent for two members of one workspace and updates the chain in that write", async () => {
    const t = await setup({ sameConversation: true });
    await t.endTurn(LIMIT);
    expect(t.reopened).toEqual(["root"]);
    expect(t.created).toEqual([]);
    expect(t.sent.map((entry) => entry.id)).toEqual(["root"]);
    const state = await t.store.read();
    expect(state.bindings.root).toMatchObject({ accountId: "b", source: "auto" });
    expect(state.sessions.root?.accountId).toBe("b");
    expect(state.continuations.root?.members.root).toMatchObject({
      accountId: "b",
      identity: "chatgpt|ws|b@example.com",
      email: "b@example.com",
    });
    expect(Object.keys(state.continuations.root?.members ?? {})).toEqual(["root"]);
    expect(t.notes.at(-1)).toMatchObject({ outcome: "switched", sameConversation: true, to: "B", continued: true });
  });

  it("keeps a manual switch in this tab and waits for the next message", async () => {
    const t = await setup({ sameConversation: true });
    expect(await t.service.setAgentAccount(t.paseo, "root", "b")).toMatchObject({
      reopened: ["root"],
      continuedIn: null,
    });
    expect((await t.store.read()).sessions.root?.accountId).toBe("b");
    expect(t.notes.at(-1)).toMatchObject({ reason: "manual", sameConversation: true, continued: false });
    expect(t.sent).toEqual([]);
    expect(t.created).toEqual([]);
  });

  it("falls back after a manual switch when the first turn cannot resume", async () => {
    const t = await setup({ sameConversation: true, autoContinue: false });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await t.endTurn(DECRYPT);
    expect((await t.store.read()).sessions.root?.accountId).toBe("a");
    expect(t.created).toHaveLength(1);
    expect(t.notes.at(-1)).toMatchObject({ reason: "manual", outcome: "continued", resetsAt: null });
  });

  it("uses Standard before carrying on after a spend-cap switch to an account not opted into Fast", async () => {
    const t = await setup({ sameConversation: true, speed: "managed" });
    try {
      expect(t.a.codexFastUntil).toBe("2099-12-31");
      expect(t.b.codexFastUntil).toBeUndefined();
      expect((await t.paseo.agents.ref("root").refresh())?.agent).toMatchObject({
        options: { service_tier: "priority" },
        metadata: { [CODEX_FAST_METADATA_KEY]: true },
      });
      await t.endTurn(SPEND_CAP);
      expect(t.reopened).toEqual(["root"]);
      expect(t.created).toEqual([]);
      expect(t.speedEvents).toEqual([
        { kind: "setOptions", id: "root", tier: "default" },
        { kind: "send", id: "root", tier: "default", accountId: "b" },
      ]);
    } finally {
      t.releaseSpeedScan();
    }
  });

  it("preserves user-selected Fast when switching to an account not opted into Fast", async () => {
    const t = await setup({ sameConversation: true, speed: "manual" });
    try {
      expect((await t.paseo.agents.ref("root").refresh())?.agent).toMatchObject({
        options: { service_tier: "priority" },
        metadata: {},
      });
      await t.endTurn(SPEND_CAP);
      expect(t.reopened).toEqual(["root"]);
      expect(t.created).toEqual([]);
      expect(t.speedEvents).toEqual([{ kind: "send", id: "root", tier: "priority", accountId: "b" }]);
    } finally {
      t.releaseSpeedScan();
    }
  });

  it("keeps the account switch but skips carry-on when managed Fast cannot be reset", async () => {
    const t = await setup({ sameConversation: true, speed: "managed", speedWriteFails: true });
    try {
      await t.endTurn(SPEND_CAP);
      expect((await t.store.read()).sessions.root?.accountId).toBe("b");
      expect(t.created).toEqual([]);
      expect(t.sent).toEqual([]);
      expect(t.notes.at(-1)).toMatchObject({
        outcome: "switched",
        continued: false,
        detail: expect.stringContaining("speed unavailable"),
      });
    } finally {
      t.releaseSpeedScan();
    }
  });

  it("opens a new tab when the workspace is out of credits", async () => {
    const t = await setup({ sameConversation: true });
    await t.endTurn(CREDITS);
    expect(t.reopened).toEqual([]);
    expect(t.created).toHaveLength(1);
    expect((await t.store.read()).bindings.root?.accountId).toBe("a");
  });

  it("opens a new tab for another workspace or an email-only key", async () => {
    const other = await setup({ sameConversation: true, identityB: "chatgpt|other|b@example.com" });
    await other.endTurn(LIMIT);
    expect(other.created).toHaveLength(1);
    expect(other.reopened).toEqual([]);

    const email = await setup({
      sameConversation: true,
      identityA: "chatgpt-email|a@example.com|ws",
      identityB: "chatgpt-email|b@example.com|ws",
    });
    await email.endTurn(LIMIT);
    expect(email.created).toHaveLength(1);
    expect(email.reopened).toEqual([]);
  });

  it("opens a new tab when the other home does not link sessions", async () => {
    const t = await setup({ sameConversation: true, linkSessions: false });
    await t.endTurn(LIMIT);
    expect(t.reopened).toEqual([]);
    expect(t.created).toHaveLength(1);
    expect((await t.store.read()).sessions.root?.accountId).toBe("a");
  });

  it("puts the binding back and opens a new tab when the reload fails", async () => {
    const t = await setup({ sameConversation: true, reload: "fails" });
    await t.endTurn(LIMIT);
    expect(t.reopened).toEqual(["root"]);
    expect(t.created).toHaveLength(1);
    const state = await t.store.read();
    expect(state.bindings.root).toMatchObject({ accountId: "a", source: "thread" });
    expect(state.continuations.root?.members.root?.accountId).toBe("a");
    expect(state.sessions.root?.accountId).toBe("a");
  });

  it("opens no second tab when Paseo doesn't confirm the reload in time", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out"], failoverRetries: 0 });
    await t.endTurn(LIMIT);
    expect(t.created).toEqual([]);
    expect(t.sent).toEqual([]);
    const state = await t.store.read();
    expect(state.bindings.root).toMatchObject({ accountId: "b", source: "auto" });
    expect(state.continuations.root?.members.root?.accountId).toBe("b");
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]).toMatchObject({ to: "B", outcome: "pending", continued: false });
    expect(t.notes[0]?.detail).toMatch(/didn't confirm the reload in time/);
    // The reload landed after all, and B can't read the thread.
    await t.endTurn(DECRYPT);
    expect((await t.store.read()).sessions.root?.accountId).toBe("a");
  });

  it.each(["times out", "times out unasked"] as const)(
    "tries the reload again when it %s, and carries the thread on once it lands",
    async (how) => {
      const t = await setup({ sameConversation: true, reloads: [how, how] });
      await t.endTurn(LIMIT);
      expect(t.reopened).toHaveLength(3);
      expect(t.created).toEqual([]);
      expect(t.sent.map((entry) => entry.id)).toEqual(["root"]);
      expect((await t.store.read()).sessions.root?.accountId).toBe("b");
      expect(t.notes).toMatchObject([{ to: "B", outcome: "switched", sameConversation: true, continued: true }]);
    },
  );

  it("opens a new tab when Paseo refuses the reload after one that timed out", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out", "fails", "times out"] });
    await t.endTurn(LIMIT);
    expect(t.reopened).toHaveLength(2);
    expect(t.created).toHaveLength(1);
    const state = await t.store.read();
    expect(state.sessions.root?.accountId).toBe("a");
    expect(state.bindings.root).toMatchObject({ accountId: "a", source: "thread" });
    expect(t.notes.at(-1)).toMatchObject({ outcome: "continued", to: "B" });
  });

  it.each(["limit", "manual"] as const)("moves the thread later when its %s reload never landed", async (reason) => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    if (reason === "limit") await t.endTurn(LIMIT);
    else await t.service.setAgentAccount(t.paseo, "root", "b");
    expect(t.notes.at(-1)).toMatchObject({ outcome: "pending", to: "B" });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
    await t.service.alignSessions(t.paseo);
    clock.mockRestore();
    const state = await t.store.read();
    expect(state.sessions.root?.accountId).toBe("b");
    expect(state.bindings.root?.accountId).toBe("b");
    expect(t.created).toEqual([]);
  });

  it("hands off at the next limit when no reload ever landed", async () => {
    const t = await setup({
      sameConversation: true,
      reloads: ["times out unasked", "fails", "fails"],
      failoverRetries: 0,
    });
    await t.endTurn(LIMIT);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
    await t.service.alignSessions(t.paseo);
    clock.mockRestore();
    expect((await t.store.read()).bindings.root?.accountId).not.toBe("b");
    expect(t.notes.at(-1)).toMatchObject({ outcome: "stayed", detail: expect.stringContaining("didn't work") });
    await t.store.update((draft) => {
      for (const entry of draft.accounts) entry.limitedUntil = null;
    });
    t.add("root", { type: "user_message", text: "Go on." });
    await t.endTurn(LIMIT);
    expect(t.created).toHaveLength(1);
  });

  it.each([
    [
      "the user switched on before a turn",
      async (t: Awaited<ReturnType<typeof setup>>) => {
        await t.service.setAgentAccount(t.paseo, "root", "b");
        await t.service.setAgentAccount(t.paseo, "root", "c");
      },
    ],
    [
      "the first turn there hit a limit too",
      async (t: Awaited<ReturnType<typeof setup>>) => {
        await t.endTurn(LIMIT);
        await t.endTurn(LIMIT);
      },
    ],
  ])("goes back to the account that last read the thread when %s", async (_name, move) => {
    const t = await setup({ sameConversation: true, third: true });
    await move(t);
    expect(t.reopened).toHaveLength(2);
    expect((await t.store.read()).sessions.root?.accountId).not.toBe("a");
    await t.endTurn(DECRYPT);
    const state = await t.store.read();
    expect(state.sessions.root?.accountId).toBe("a");
    expect(state.bindings.root).toMatchObject({ accountId: "a", source: "thread" });
    expect(state.continuations.root?.members.root?.accountId).toBe("a");
  });

  it("goes back to the CLI login, not the default account, when nothing was recorded for the thread", async () => {
    const t = await setup({ sameConversation: true, unrecorded: true });
    await t.endTurn(LIMIT);
    expect((await t.store.read()).sessions.root?.accountId).toBe("b");
    await t.endTurn(DECRYPT);
    expect((await t.store.read()).sessions.root?.accountId).toBe(MAIN_ACCOUNT_ID.codex);
  });

  it("still watches the next turn after the user stopped the first", async () => {
    const t = await setup({ sameConversation: true });
    await t.endTurn(LIMIT);
    await t.service.onTurnEnded(
      { agent: { id: "root", provider: "codex" }, turnId: "stopped", outcome: { kind: "canceled" } } as never,
      { paseo: t.paseo } as never,
    );
    await t.endTurn(DECRYPT);
    expect((await t.store.read()).sessions.root?.accountId).toBe("a");
  });

  it("tries the way back again when its reload fails", async () => {
    const t = await setup({ sameConversation: true, autoContinue: false, reloads: ["works", "fails", "fails"] });
    await t.endTurn(LIMIT);
    await t.endTurn(DECRYPT);
    expect((await t.store.read()).sessions.root?.accountId).toBe("b");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 2 * 60_000);
    try {
      await t.service.alignSessions(t.paseo);
      expect(t.reopened).toHaveLength(3);
      clock.mockReturnValue(now + 31 * 60_000);
      await t.service.alignSessions(t.paseo);
    } finally {
      clock.mockRestore();
    }
    expect(t.reopened).toHaveLength(4);
    const state = await t.store.read();
    expect(state.sessions.root?.accountId).toBe("a");
    expect(state.bindings.root).toMatchObject({ accountId: "a", source: "thread" });
  });

  it("goes back after the user's next turn when one was already queued", async () => {
    const t = await setup({ sameConversation: true, autoContinue: false });
    await t.endTurn(LIMIT);
    const root = required(t.agents.get("root"));
    root.status = "running";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let ended = false;
      const ending = t.endTurn(DECRYPT).finally(() => {
        ended = true;
      });
      while (!ended) {
        await vi.advanceTimersByTimeAsync(300);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await ending;
    } finally {
      vi.useRealTimers();
    }
    expect((await t.store.read()).sessions.root?.accountId).toBe("b");
    root.status = "idle";
    await t.endTurn(DECRYPT);
    const state = await t.store.read();
    expect(state.sessions.root?.accountId).toBe("a");
    expect(state.continuations.root?.members.root?.accountId).toBe("a");
  });

  it("keeps the switch once a turn succeeds, and still goes back after a failure that says nothing of the thread", async () => {
    const stayed = await setup({ sameConversation: true });
    await stayed.endTurn(LIMIT);
    // An earlier turn's failure is still on the page read for this one.
    stayed.add("root", { type: "assistant_message", text: `[System Error] ${DECRYPT}` });
    await stayed.endTurn("done", "completed", [
      { type: "user_message", text: "Carry on." },
      { type: "assistant_message", text: "The parser has been repaired." },
    ]);
    expect(stayed.reopened).toEqual(["root"]);
    expect(stayed.created).toEqual([]);
    expect((await stayed.store.read()).sessions.root?.accountId).toBe("b");
    await stayed.endTurn(DECRYPT);
    expect(stayed.created).toEqual([]);
    expect((await stayed.store.read()).bindings.root?.accountId).toBe("b");

    const other = await setup({ sameConversation: true });
    await other.endTurn(LIMIT);
    await other.endTurn("connection reset");
    expect((await other.store.read()).bindings.root?.accountId).toBe("b");
    expect(other.created).toEqual([]);
    await other.endTurn(DECRYPT);
    expect(other.created).toHaveLength(1);
    expect((await other.store.read()).bindings.root?.accountId).toBe("a");
    expect((await other.store.read()).sessions.root?.accountId).toBe("a");
  });

  it("still pins the agent back when this turn's own row reports the decrypt failure", async () => {
    const t = await setup({ sameConversation: true });
    await t.endTurn(LIMIT);
    await t.endTurn("Codex stopped", "failed", [
      { type: "user_message", text: "Carry on." },
      { type: "assistant_message", text: `[System Error] ${DECRYPT}` },
    ]);
    expect(t.reopened).toEqual(["root", "root"]);
    expect(t.created).toHaveLength(1);
    expect((await t.store.read()).bindings.root?.accountId).toBe("a");
  });

  it.each([
    ["on", true, 1, { outcome: "continued", continued: true, detail: "B could not resume this thread." }],
    ["off", false, 0, { outcome: "stayed", continued: false, detail: "New ChatGPT agents will use B." }],
  ])(
    "pins the agent back and hands off as today when the resume fails, with Keep going after a switch %s",
    async (_name, autoContinue, tabs, row) => {
      const t = await setup({ sameConversation: true, autoContinue });
      await t.endTurn(LIMIT);
      await t.endTurn(DECRYPT);
      expect(t.reopened).toEqual(["root", "root"]);
      expect(t.created).toHaveLength(tabs);
      const state = await t.store.read();
      expect(state.bindings.root).toMatchObject({ accountId: "a", source: "thread" });
      expect(state.sessions.root?.accountId).toBe("a");
      expect(state.continuations.root?.members.root).toMatchObject({ accountId: "a", email: "a@example.com" });
      expect(t.notes.at(-1)).toMatchObject(row);
      if (autoContinue) {
        await t.endTurn(LIMIT);
        expect(t.reopened).toEqual(["root", "root"]);
        expect(t.created).toHaveLength(1);
      }
    },
  );
});

describe("a move that isn't confirmed", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const stateFile = () => new StateStore(join(required(process.env.PASEO_HOME), "state.json"));
  const place = async () => {
    const { sessions, bindings, continuations } = await stateFile().read();
    return {
      session: sessions.root?.accountId,
      binding: bindings.root?.accountId,
      chain: continuations.root?.members.root?.accountId,
    };
  };
  /** Paseo opens the agent's session again, for its next message. */
  const open = (t: Setup, service = t.service) =>
    service.onSessionOpen(
      { agentId: "root", provider: "codex", reason: "resume", purpose: "interactive", env: {} } as never,
      { paseo: t.paseo } as never,
    );
  /** The checks made `minutes` from now, each list entry one of them. */
  const checkAfter = async (t: Setup, ...minutes: number[]) => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now");
    for (const later of minutes) {
      clock.mockReturnValue(start + later * 60_000);
      await t.service.alignSessions(t.paseo);
    }
    clock.mockRestore();
  };
  const onA = { session: "a", binding: "a", chain: "a" };
  const onB = { session: "b", binding: "b", chain: "b" };

  it.each(["manual", "limit"] as const)("stays where it runs once a second %s try is refused", async (reason) => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked", "fails"], failoverRetries: 0 });
    for (const _ of [1, 2]) {
      t.add("root", { type: "user_message", text: "Go on." });
      if (reason === "manual") await t.service.setAgentAccount(t.paseo, "root", "b");
      else await t.endTurn(LIMIT);
    }
    expect(t.reopened).toHaveLength(2);
    expect(await place()).toEqual(onA);
    // Paseo closed the old session before the reload failed.
    await t.service.onAgentClosed("root");
    await open(t);
    expect(await place()).toEqual(onA);
  });

  it.each([
    ["a third account", "c"],
    ["the first account", "a"],
  ])("settles on the account of the last switch when the way to %s is refused later", async (_name, target) => {
    const t = await setup({
      sameConversation: true,
      third: true,
      reloads: ["works", "times out unasked", "fails", "fails", "fails"],
      failoverRetries: 0,
    });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await t.service.setAgentAccount(t.paseo, "root", target);
    await checkAfter(t, 31, 62);
    expect(await place()).toEqual(onB);
    expect(t.notes.at(-1)).toMatchObject({ outcome: "stayed" });
  });

  it("is given up when the user picks the account the thread runs on", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await t.service.setAgentAccount(t.paseo, "root", "a");
    await checkAfter(t, 31);
    expect(await place()).toEqual(onA);
    expect(t.reopened).toHaveLength(1);
  });

  it("is noted once it lands", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.endTurn(LIMIT);
    await checkAfter(t, 31);
    expect(await place()).toEqual(onB);
    expect(t.notes.at(-1)).toMatchObject({ outcome: "switched", to: "B" });
  });

  it.each([
    ["at once", []],
    ["later", ["times out unasked" as const]],
  ])("is one switch when it lands %s", async (_when, reloads) => {
    const t = await setup({ sameConversation: true, reloads, failoverRetries: 0 });
    const { switchGuard } = t.service as unknown as { switchGuard: { note(agentId: string, at: number): void } };
    const note = vi.spyOn(switchGuard, "note");
    await t.endTurn(LIMIT);
    await checkAfter(t, 31);
    expect(await place()).toEqual(onB);
    expect(note).toHaveBeenCalledOnce();
  });

  it("goes to the picked account in a new tab when a retry is refused", async () => {
    const t = await setup({
      sameConversation: true,
      third: true,
      reloads: ["times out unasked", "times out unasked", "fails"],
      failoverRetries: 1,
    });
    // Failover's own choice.
    await t.store.update((draft) => {
      required(draft.accounts.find(({ id }) => id === "c")).priority = 1;
    });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    t.add("root", { type: "user_message", text: "Go on." });
    await t.endTurn(LIMIT);
    expect(t.reopened).toHaveLength(3);
    expect(t.created).toHaveLength(1);
    expect(t.notes.at(-1)).toMatchObject({ to: "B" });
  });

  it("is over once it landed and its account hits a limit too", async () => {
    const t = await setup({ sameConversation: true, third: true, reloads: ["times out"], failoverRetries: 0 });
    await t.store.update((draft) => {
      const c = required(draft.accounts.find(({ id }) => id === "c"));
      c.identity = "chatgpt|ws2|c@example.com";
      required(draft.accounts.find(({ id }) => id === "b")).priority = 9;
    });
    for (const _ of [1, 2]) {
      t.add("root", { type: "user_message", text: "Go on." });
      await t.endTurn(LIMIT);
    }
    expect(t.created).toHaveLength(1);
    const noted = t.notes.length;
    await checkAfter(t, 31);
    expect(t.notes).toHaveLength(noted);
  });

  it("is over once a turn completed there and its account hits a limit too", async () => {
    const t = await setup({ sameConversation: true, third: true, reloads: ["times out"], failoverRetries: 0 });
    await t.store.update((draft) => {
      required(draft.accounts.find(({ id }) => id === "b")).priority = 1;
      const c = required(draft.accounts.find(({ id }) => id === "c"));
      c.identity = "chatgpt|ws2|c@example.com";
      c.priority = 9;
    });
    t.add("root", { type: "user_message", text: "Go on." });
    await t.endTurn(LIMIT);
    await t.endTurn("done", "completed", [{ type: "user_message", text: "Go on." }]);
    t.add("root", { type: "user_message", text: "Go on." });
    await t.endTurn(LIMIT);
    expect(t.created).toHaveLength(1);
    const noted = t.notes.length;
    await checkAfter(t, 31);
    expect(t.notes.map(({ from, to, outcome }) => `${from}>${to} ${outcome}`)).toHaveLength(noted);
  });

  it.each([0, 1, 3])("isn't tried again at once after the setting's %i retries", async (failoverRetries) => {
    const t = await setup({
      sameConversation: true,
      reloads: Array.from({ length: failoverRetries + 2 }, () => "times out unasked" as const),
      failoverRetries,
    });
    await t.endTurn(LIMIT);
    expect(t.reopened).toHaveLength(failoverRetries + 1);
    expect((await place()).session).toBe("a");
  });

  it.each(["manual", "limit"] as const)("keeps its way back over a turn on the old account (%s)", async (reason) => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    if (reason === "manual") await t.service.setAgentAccount(t.paseo, "root", "b");
    else await t.endTurn(LIMIT);
    await t.endTurn("done", "completed", [
      { type: "user_message", text: "Go on." },
      { type: "assistant_message", text: "Done." },
    ]);
    await checkAfter(t, 31);
    expect(await place()).toEqual(onB);
    await t.endTurn(DECRYPT);
    expect(await place()).toEqual(onA);
    expect(t.created).toHaveLength(1);
  });

  it.each(["idle close", "unconfirmed reload Paseo gave up on"])("keeps its way back over an %s", async (how) => {
    const t = await setup({
      sameConversation: true,
      reloads: how === "idle close" ? ["works"] : ["times out unasked"],
      failoverRetries: 0,
    });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await t.service.onAgentClosed("root");
    await open(t);
    expect(await place()).toEqual(onB);
    await t.endTurn(DECRYPT);
    expect(await place()).toEqual(onA);
    expect(t.created).toHaveLength(1);
  });

  /** The plugin restarted: what it only kept in memory is gone. */
  const restarted = async (t: Setup) => {
    await t.service.stop();
    const { adapters, families } = t.service as unknown as Record<"adapters" | "families", never>;
    const next: Service = new Service(adapters, stateFile(), families, async (_paseo: unknown, id: string) => {
      t.reopened.push(id);
      await open(t, next);
      return { ok: true as const };
    });
    services.push(next);
    next.setPreferences(preferences.schema.parse({ codexSameConversation: true }));
    return next;
  };

  it("keeps its way back over a plugin restart", async () => {
    const t = await setup({ sameConversation: true });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    const next = await restarted(t);
    await open(t, next);
    expect(await place()).toEqual(onB);
    t.add("root", { type: "user_message", text: "Go on." }, "after-restart");
    await next.onTurnEnded(
      {
        agent: { id: "root", provider: "codex" },
        turnId: "after-restart",
        outcome: { kind: "failed", error: { message: DECRYPT } },
      } as never,
      { paseo: t.paseo } as never,
    );
    expect(await place()).toEqual(onA);
    expect(t.created).toHaveLength(1);
  });

  it("is dropped by a plugin restart, and the thread stays with the account it runs on", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await checkAfter({ ...t, service: await restarted(t) }, 31);
    expect(await place()).toEqual(onA);
    expect(t.notes.at(-1)).toMatchObject({ outcome: "stayed", to: "B", detail: expect.stringContaining("restarted") });
  });

  it("opens a new tab from then on when the other account couldn't read the thread", async () => {
    const t = await setup({ sameConversation: true });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await t.endTurn(DECRYPT);
    expect(t.reopened).toHaveLength(2);
    await t.endTurn("done", "completed", [{ type: "user_message", text: "Go on." }]);
    await t.endTurn(LIMIT);
    expect(t.reopened).toHaveLength(2);
    expect(await place()).toEqual(onA);
  });

  it("opens a new tab after a plugin restart too when the other account couldn't read the thread", async () => {
    const t = await setup({ sameConversation: true });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await t.endTurn(DECRYPT);
    expect(t.reopened).toHaveLength(2);
    const next = await restarted(t);
    await open(t, next);
    t.add("root", { type: "user_message", text: "Go on." }, "after-restart");
    await next.onTurnEnded(
      {
        agent: { id: "root", provider: "codex" },
        turnId: "after-restart",
        outcome: { kind: "failed", error: { message: LIMIT } },
      } as never,
      { paseo: t.paseo } as never,
    );
    expect(t.reopened).toHaveLength(2);
    expect(await place()).toEqual(onA);
  });

  it("leaves the thread on the account picked while the failed turn was being read", async () => {
    const t = await setup({ sameConversation: true, third: true });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    const inner = t.service as unknown as { readTurn: (...args: unknown[]) => Promise<unknown> };
    const readTurn = inner.readTurn.bind(t.service);
    vi.spyOn(inner, "readTurn").mockImplementationOnce(async (...args) => {
      const turn = await readTurn(...args);
      await t.service.setAgentAccount(t.paseo, "root", "c");
      return turn;
    });
    await t.endTurn(DECRYPT);
    expect(await place()).toEqual({ session: "c", binding: "c", chain: "c" });
    expect(t.created).toEqual([]);
  });

  it("goes back in a record made after the move too, with what was done in the other tab", async () => {
    const t = await setup({ sameConversation: true, third: true });
    await t.store.update((draft) => {
      draft.continuations = {};
      required(draft.accounts.find(({ id }) => id === "c")).identity = "chatgpt|other|c@example.com";
    });
    await t.endTurn(LIMIT);
    await t.service.setAgentAccount(t.paseo, "root", "c");
    const other = required(required(t.created[0]).agentId);
    t.add(other, { type: "user_message", text: "Rename the parser to lexer." });
    t.add(other, { type: "assistant_message", text: "Renamed the parser to lexer." });
    t.add("root", { type: "user_message", text: "Now run the tests." });
    await t.endTurn(DECRYPT);
    expect(await place()).toEqual(onA);
    expect(t.sent.at(-1)?.text).toContain("Renamed the parser to lexer.");
  });

  it("names the account the thread goes back to when Paseo doesn't confirm that reload", async () => {
    const t = await setup({ sameConversation: true, reloads: ["works", "times out unasked"] });
    await t.store.update((draft) => {
      draft.continuations = {};
    });
    await t.endTurn(LIMIT);
    t.add("root", { type: "user_message", text: "Go on." });
    await t.endTurn(DECRYPT);
    expect(await place()).toEqual(onA);
  });

  it("goes back when the account it was moved to is removed after the agent was archived", async () => {
    const t = await setup({ sameConversation: true, third: true });
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(required(process.env.PASEO_HOME), "launchers"));
    try {
      await t.store.update((draft) => {
        draft.defaults.codex = "c";
      });
      await t.service.setAgentAccount(t.paseo, "root", "b");
      const root = required(t.agents.get("root"));
      t.agents.delete("root");
      await t.service.onAgentArchived("root");
      await t.service.remove(t.paseo, "b");
      t.agents.set("root", root);
      await open(t);
      expect(await place()).toEqual(onA);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["goes ahead when another account is turned off", "c", "b"],
    ["is given up when its account is turned off", "b", "a"],
  ])("%s", async (_name, off, lands) => {
    const t = await setup({ sameConversation: true, third: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await t.service.setAccountEnabled(t.paseo, off, false);
    await checkAfter(t, 31);
    expect((await place()).session).toBe(lands);
  });

  it("shows as waiting for the next session until it's tried again", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    expect((await t.service.view(t.paseo)).agents[0]?.waiting).toBe("restart");
  });

  it("is noted once it lands after its last retry found the agent busy", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 1 });
    const root = required(t.agents.get("root"));
    const inner = t.service as unknown as { reopen: (paseo: unknown, id: string) => Promise<unknown> };
    const reopen = inner.reopen;
    vi.spyOn(inner, "reopen").mockImplementationOnce(async (paseo, id) => {
      const result = await reopen(paseo, id);
      root.status = "initializing";
      return result;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let ended = false;
      const ending = t.endTurn(LIMIT).finally(() => {
        ended = true;
      });
      while (!ended) {
        await vi.advanceTimersByTimeAsync(300);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await ending;
    } finally {
      vi.useRealTimers();
    }
    expect(t.notes.at(-1)).toMatchObject({ outcome: "pending" });
    root.status = "idle";
    await checkAfter(t, 2);
    expect(await place()).toEqual(onB);
    expect(t.notes.at(-1)).toMatchObject({ outcome: "switched", to: "B" });
  });

  /** Paseo closed the idle agent's session. */
  const close = async (t: Setup) => {
    await t.service.onAgentClosed("root");
    required(t.agents.get("root")).status = "closed" as never;
  };
  /** The session Paseo opened for the next message starts its turn. */
  const begin = async (t: Setup) => {
    required(t.agents.get("root")).status = "running" as never;
    await t.service.onTurnStarted({ id: "root", provider: "codex", turnId: "next" }, { paseo: t.paseo } as never);
  };
  /** Paseo asks where the open chat's session goes, before it reloads it for a reason of its own. */
  const refresh = (t: Setup, service: Service = t.service) =>
    service.onSessionOpen(
      { agentId: "root", provider: "codex", reason: "refresh", purpose: "interactive", env: {} } as never,
      { paseo: t.paseo } as never,
    );

  it("is made at the next message when Paseo has closed the idle agent", async () => {
    const t = await setup({ sameConversation: true });
    await close(t);
    await t.service.setAgentAccount(t.paseo, "root", "b");
    expect(t.created).toEqual([]);
    expect(t.reopened).toEqual([]);
    await open(t);
    expect(await place()).toEqual(onB);
    await begin(t);
    expect(t.notes).toMatchObject([{ outcome: "switched", sameConversation: true, to: "B" }]);
    required(t.agents.get("root")).status = "idle";
    await t.endTurn(DECRYPT);
    expect(t.created).toHaveLength(1);
  });

  it("is given up when the user picks the account a closed agent came from", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await close(t);
    await t.service.setAgentAccount(t.paseo, "root", "a");
    expect(t.created).toEqual([]);
    expect(await place()).toMatchObject({ binding: "a", chain: "a" });
  });

  it.each(["times out", "times out unasked"] as const)(
    "doesn't count as landed when its reload %s and Paseo then closes the chat",
    async (how) => {
      const t = await setup({ sameConversation: true, reloads: [how], failoverRetries: 0 });
      await t.service.setAgentAccount(t.paseo, "root", "b");
      required(t.agents.get("root")).status = "closed" as never;
      await t.service.onAgentClosed("root");
      await t.store.update((draft) => {
        required(draft.accounts.find(({ id }) => id === "b")).signedIn = false;
      });
      await t.service.onSessionOpen(
        { agentId: "root", provider: "codex", reason: "resume", purpose: "interactive", env: {} } as never,
        { paseo: t.paseo } as never,
      );
      expect((await t.store.read()).sessions.root?.accountId).toBe("a");
    },
  );

  describe("asked for while its chat is closed", () => {
    const signOut = (t: Setup, id: string) =>
      t.store.update((draft) => {
        required(draft.accounts.find((entry) => entry.id === id)).signedIn = false;
      });

    it("leaves no note when it's taken back before the next message", async () => {
      const t = await setup({ sameConversation: true });
      await close(t);
      await t.service.setAgentAccount(t.paseo, "root", "b");
      await t.service.setAgentAccount(t.paseo, "root", "a");
      await open(t);
      await begin(t);
      expect(await place()).toEqual(onA);
      expect(t.notes).toEqual([]);
    });

    it("notes only the account the next message opened on", async () => {
      const t = await setup({ sameConversation: true, third: true });
      await t.service.setAgentAccount(t.paseo, "root", "b");
      await close(t);
      await t.service.setAgentAccount(t.paseo, "root", "c");
      await t.service.setAgentAccount(t.paseo, "root", "a");
      await open(t);
      await begin(t);
      expect(t.notes).toMatchObject([
        { from: "A", to: "B", outcome: "switched" },
        { from: "B", to: "A", outcome: "switched" },
      ]);
    });

    it("notes only that the thread stays when the other account signs out", async () => {
      const t = await setup({ sameConversation: true });
      await close(t);
      await t.service.setAgentAccount(t.paseo, "root", "b");
      await signOut(t, "b");
      await open(t);
      await begin(t);
      expect(await place()).toEqual(onA);
      expect(t.notes).toMatchObject([{ outcome: "stayed", to: "B" }]);
    });

    it.each(["before", "after"])("goes back to the account it last ran on when it closed %s the pick", async (when) => {
      const reloads = when === "before" ? undefined : (["works", "times out unasked"] as const);
      const t = await setup({
        sameConversation: true,
        third: true,
        autoContinue: false,
        failoverRetries: 0,
        reloads: reloads && [...reloads],
      });
      await t.endTurn(LIMIT);
      expect(await place()).toEqual(onB);
      if (when === "before") await close(t);
      await t.service.setAgentAccount(t.paseo, "root", "c");
      if (when === "after") await close(t);
      await signOut(t, "c");
      await open(t);
      await begin(t);
      expect(await place()).toEqual(onB);
    });
  });

  it("isn't noted as still to come once it's noted as made", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out"], failoverRetries: 0 });
    // Paseo has closed the old session, and is still starting the new one when the reload times out.
    const inner = t.service as unknown as { reopen(paseo: unknown, id: string): Promise<unknown> };
    const { reopen } = inner;
    const root = required(t.agents.get("root"));
    inner.reopen = async (...args) => {
      const result = await reopen(...args);
      Object.assign(root, { status: "closed" });
      return result;
    };
    await t.endTurn(LIMIT);
    root.status = "idle";
    await checkAfter(t, 31);
    await begin(t);
    expect(t.notes).toMatchObject([{ outcome: "switched", to: "B" }]);
  });

  describe("whose chat Paseo has closed when the reload ends", () => {
    /** Paseo closes the chat's session before it opens the new one, so it's still closed when reload `nth` ends. */
    const closesOn = (t: Setup, nth: number) => {
      const inner = t.service as unknown as { reopen(paseo: unknown, id: string): Promise<{ timedOut?: boolean }> };
      const { reopen } = inner;
      inner.reopen = async (...args) => {
        const result = await reopen(...args);
        if (t.reopened.length !== nth) return result;
        required(t.agents.get("root")).status = "closed" as never;
        if (!result.timedOut) await t.service.onAgentClosed("root");
        return result;
      };
    };
    const idle = (t: Setup) => {
      required(t.agents.get("root")).status = "idle" as never;
    };
    const rows = (t: Setup) => t.notes.map(({ from, to, outcome }) => `${from}>${to} ${outcome}`);

    it("is noted as made when the first turn there starts, before the next switch", async () => {
      const t = await setup({ sameConversation: true, third: true, reloads: ["times out"] });
      closesOn(t, 1);
      await t.service.setAgentAccount(t.paseo, "root", "b");
      idle(t);
      await begin(t);
      expect(rows(t)).toEqual(["A>B switched"]);
      idle(t);
      await t.service.setAgentAccount(t.paseo, "root", "c");
      expect(rows(t)).toEqual(["A>B switched", "B>C switched"]);
    });

    it("is noted and counted once when a limit asked for it", async () => {
      const t = await setup({ sameConversation: true, reloads: ["times out"], failoverRetries: 0 });
      const { switchGuard } = t.service as unknown as { switchGuard: { note(agentId: string, at: number): void } };
      const note = vi.spyOn(switchGuard, "note");
      closesOn(t, 1);
      await t.endTurn(LIMIT);
      idle(t);
      await begin(t);
      idle(t);
      await checkAfter(t, 31);
      expect(rows(t)).toEqual(["A>B switched"]);
      expect(note).toHaveBeenCalledOnce();
    });

    it("keeps the account that is starting on record when its retry finds the chat still closed", async () => {
      const t = await setup({ sameConversation: true, reloads: ["times out"], failoverRetries: 1 });
      closesOn(t, 1);
      await t.endTurn(LIMIT);
      expect(t.reopened).toHaveLength(1);
      expect((await place()).session).toBe("b");
    });

    describe("between two tries", () => {
      /** Hits the limit on `a` with one retry left; `between` runs once the first reload timed out. */
      const hitLimit = async (between: (t: Setup) => Promise<void>) => {
        const t = await setup({ sameConversation: true, reloads: ["times out"], failoverRetries: 1 });
        closesOn(t, 1);
        const inner = t.service as unknown as { reopenAgent(...args: unknown[]): Promise<unknown> };
        const reopenAgent = inner.reopenAgent.bind(t.service);
        let first = true;
        inner.reopenAgent = async (...args) => {
          const result = await reopenAgent(...args);
          if (first) {
            first = false;
            await between(t);
          }
          return result;
        };
        return t;
      };

      it.each(["signs out", "is no longer needed"])(
        "stays when Paseo gives up on it and its account %s",
        async (why) => {
          const t = await hitLimit(({ service }) => service.onAgentClosed("root"));
          await t.endTurn(LIMIT);
          if (why === "signs out")
            await t.store.update((draft) => {
              required(draft.accounts.find(({ id }) => id === "b")).signedIn = false;
            });
          else await t.service.clearLimit("a");
          await open(t);
          await begin(t);
          expect({ place: await place(), rows: rows(t) }).toEqual({ place: onA, rows: ["A>B stayed"] });
        },
      );

      it("is made once a message opened the chat there", async () => {
        const t = await hitLimit(async (t) => {
          await open(t);
          await begin(t);
        });
        const { switchGuard } = t.service as unknown as { switchGuard: { note(agentId: string, at: number): void } };
        const note = vi.spyOn(switchGuard, "note");
        await t.endTurn(LIMIT);
        expect(rows(t)).toEqual(["A>B switched"]);
        idle(t);
        await t.endTurn("done", "completed", [{ type: "user_message", text: "Go on." }]);
        await checkAfter(t, 31);
        expect({ place: await place(), rows: rows(t) }).toEqual({ place: onB, rows: ["A>B switched"] });
        expect(note).toHaveBeenCalledOnce();
        expect(t.reopened).toHaveLength(1);
      });
    });

    it("stays on the account it last ran on when the way to the next one fails", async () => {
      const t = await setup({
        sameConversation: true,
        third: true,
        reloads: ["works", "fails"],
        failoverRetries: 0,
        autoContinue: false,
      });
      closesOn(t, 2);
      await t.endTurn(LIMIT);
      expect(await place()).toEqual(onB);
      t.add("root", { type: "user_message", text: "Go on." });
      await t.endTurn(LIMIT);
      await open(t);
      await begin(t);
      expect(rows(t)).toEqual(["A>B switched", "B>C stayed"]);
      expect(await place()).toEqual(onB);
    });

    it.each(["message", "check"])("goes back when asked before it has opened, at the next %s", async (next) => {
      const t = await setup({ sameConversation: true, reloads: ["times out"], failoverRetries: 0 });
      closesOn(t, 1);
      await t.service.setAgentAccount(t.paseo, "root", "b");
      await t.service.setAgentAccount(t.paseo, "root", "a");
      idle(t);
      if (next === "message") {
        await begin(t);
        idle(t);
        await t.endTurn("done", "completed", [{ type: "user_message", text: "Go on." }]);
      }
      await checkAfter(t, 5);
      expect(await place()).toEqual(onA);
      expect(t.notes.at(-1)).toMatchObject({ from: "B", to: "A", outcome: "switched", detail: null });
    });
  });

  it("leaves nothing to finish once its account couldn't read the thread", async () => {
    const t = await setup({
      sameConversation: true,
      reloads: ["times out", "times out unasked", "works"],
      failoverRetries: 0,
    });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await t.endTurn(DECRYPT);
    // The way back is tried once more at once.
    expect(await place()).toEqual(onA);
    await checkAfter(t, 31);
    expect(t.notes).toMatchObject([
      { from: "A", to: "B", outcome: "pending" },
      { from: "A", to: "B", outcome: "continued" },
    ]);
  });

  it.each(["by hand", "at a limit"])("is given up when the work goes on in another tab %s", async (how) => {
    const t = await setup({ sameConversation: true, third: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    // Another workspace's account, so the thread can't move to it.
    await t.store.update((draft) => {
      required(draft.accounts.find(({ id }) => id === "c")).identity = "chatgpt|other|c@example.com";
      if (how === "at a limit") required(draft.accounts.find(({ id }) => id === "b")).signedIn = false;
    });
    if (how === "by hand") await t.service.setAgentAccount(t.paseo, "root", "c");
    else await t.endTurn(LIMIT);
    expect(t.created).toHaveLength(1);
    await checkAfter(t, 31);
    expect(await place()).toMatchObject({ session: "a", binding: "a" });
    expect(t.reopened).toHaveLength(1);
  });

  it.each([true, false])(
    "goes to the account the user picked at a limit, not the roomiest (keep going: %s)",
    async (on) => {
      const t = await setup({
        sameConversation: true,
        third: true,
        autoContinue: on,
        reloads: ["times out unasked"],
        failoverRetries: 0,
      });
      await t.store.update((draft) => {
        const c = required(draft.accounts.find(({ id }) => id === "c"));
        Object.assign(c, { identity: "chatgpt|other|c@example.com", priority: 1 });
      });
      await t.service.setAgentAccount(t.paseo, "root", "b");
      t.add("root", { type: "user_message", text: "Go on." });
      await t.endTurn(LIMIT);
      expect(await place()).toEqual(onB);
      expect(t.created).toHaveLength(0);
    },
  );

  it.each([
    ["signs out", { signedIn: false }],
    ["reaches its limit", { limitedUntil: new Date(Date.now() + 5 * 3_600_000).toISOString(), limitKind: "window" }],
  ])("is dropped when the other account %s before the next try", async (_name, change) => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await t.store.update((draft) => {
      Object.assign(required(draft.accounts.find(({ id }) => id === "b")), change);
    });
    await checkAfter(t, 31);
    expect(await place()).toEqual(onA);
    expect(t.reopened).toHaveLength(1);
    expect(t.notes.at(-1)).toMatchObject({ outcome: "stayed", detail: "B can't take it now." });
  });

  it("is dropped when the limit it left has lifted before the next try", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.endTurn(LIMIT);
    expect(await place()).toMatchObject({ session: "a", binding: "b" });
    await t.service.clearLimit("a");
    await checkAfter(t, 31);
    expect(await place()).toEqual(onA);
    expect(t.notes.at(-1)).toMatchObject({ outcome: "stayed", detail: "A has room again." });
  });

  it.each(["manual", "limit"] as const)("is noted as made when its %s reload landed late", async (reason) => {
    const t = await setup({ sameConversation: true, reloads: ["times out"], failoverRetries: 0 });
    if (reason === "manual") await t.service.setAgentAccount(t.paseo, "root", "b");
    else await t.endTurn(LIMIT);
    expect(t.notes.at(-1)).toMatchObject({ outcome: "pending", to: "B" });
    await checkAfter(t, 31, 62);
    expect(t.reopened).toHaveLength(1);
    expect(t.notes.slice(1)).toMatchObject([{ outcome: "switched", to: "B" }]);
  });

  it.each([
    ["is disabled", (t: Setup) => t.service.setAccountEnabled(t.paseo, "b", false)],
    [
      "is signed out when the default changes",
      async (t: Setup) => {
        await t.store.update((draft) => {
          required(draft.accounts.find(({ id }) => id === "b")).signedIn = false;
        });
        await t.service.setDefault(t.paseo, "c");
      },
    ],
  ])("says that the thread stays when the other account %s", async (_what, change) => {
    const t = await setup({ sameConversation: true, third: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await change(t);
    await checkAfter(t, 31);
    expect(await place()).toEqual(onA);
    expect(t.notes).toMatchObject([
      { outcome: "pending", to: "B" },
      { outcome: "stayed", to: "B", detail: "B can't take it now." },
    ]);
  });

  it.each([
    ["signs out", { signedIn: false }],
    ["is disabled", { disabled: true }],
    ["hits its limit", { limitedUntil: new Date(Date.now() + 5 * 3_600_000).toISOString(), limitKind: "window" }],
  ])("is dropped when the chat was closed and the other account %s", async (_what, change) => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await close(t);
    await t.store.update((draft) => {
      Object.assign(required(draft.accounts.find(({ id }) => id === "b")), change);
    });
    await open(t);
    expect(await place()).toEqual(onA);
    await begin(t);
    expect(t.notes.at(-1)).toMatchObject({ outcome: "stayed", detail: "B can't take it now." });
  });

  it.each([
    ["signs out", { signedIn: false }],
    ["is disabled", { disabled: true }],
    ["hits its limit", { limitedUntil: new Date(Date.now() + 5 * 3_600_000).toISOString(), limitKind: "window" }],
  ])("is dropped when Paseo reloads the open chat itself and the other account %s", async (_what, change) => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await refresh(t);
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await t.store.update((draft) => {
      Object.assign(required(draft.accounts.find(({ id }) => id === "b")), change);
    });
    await refresh(t);
    expect(await place()).toEqual(onA);
    expect(t.notes.at(-1)).toMatchObject({ outcome: "stayed", detail: "B can't take it now." });
  });

  it.each(["its next message", "a reload of Paseo's own"])("says so when %s makes it", async (how) => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await refresh(t);
    await t.endTurn(LIMIT);
    expect(t.notes).toMatchObject([{ outcome: "pending", to: "B" }]);
    if (how === "its next message") {
      await close(t);
      await open(t);
    } else await refresh(t);
    expect(await place()).toEqual(onB);
    await begin(t);
    await checkAfter(t, 31);
    expect(t.notes.slice(1)).toMatchObject([{ outcome: "switched", to: "B" }]);
  });

  it("isn't noted as made after a pick of the first account canceled it and the other was picked by hand", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    const { switchGuard } = t.service as unknown as { switchGuard: { note(agentId: string, at: number): void } };
    const counted = vi.spyOn(switchGuard, "note");
    await t.endTurn(LIMIT);
    await close(t);
    await t.service.clearLimit("a");
    await t.service.setAgentAccount(t.paseo, "root", "a");
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await open(t);
    expect(await place()).toEqual(onB);
    await begin(t);
    expect(t.notes.slice(1)).toMatchObject([{ outcome: "switched", reason: "manual", to: "B" }]);
    expect(counted).not.toHaveBeenCalled();
  });

  it("stays when the account it goes to is picked by hand in the closed chat", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.endTurn(LIMIT);
    await close(t);
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await t.service.clearLimit("a");
    await open(t);
    expect(await place()).toEqual(onB);
    await begin(t);
    expect(t.notes.slice(1)).toMatchObject([{ outcome: "switched", reason: "manual", to: "B" }]);
  });

  it("is dropped by a plugin restart when the next message comes before the first check", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await t.store.update((draft) => {
      required(draft.bindings.root).at = new Date(Date.now() - 60_000).toISOString();
    });
    const next = await restarted(t);
    await refresh(t, next);
    expect(await place()).toEqual(onA);
    await refresh(t, next);
    expect(await place()).toEqual(onA);
    expect(t.notes.slice(1)).toMatchObject([
      { outcome: "stayed", to: "B", detail: "Paseo Subscriptions restarted before the move was made." },
    ]);
  });

  it("stays on the other account while its model is out on the first, also after a restart", async () => {
    const t = await setup({ sameConversation: true, autoContinue: false });
    await t.endTurn(
      "You've hit your usage limit for synthetic-model. Switch to another model now, or try again at 3:45 PM.",
    );
    expect(await place()).toEqual(onB);
    expect(Object.keys((await t.store.read()).accounts[0]?.modelLimits ?? {})).toHaveLength(1);
    await close(t);
    await open(t, await restarted(t));
    expect(await place()).toEqual(onB);
  });

  it("adds no row from an account to itself", async () => {
    const t = await setup({ sameConversation: true });
    await t.endTurn(LIMIT);
    await t.service.clearLimit("a");
    await t.endTurn(LIMIT);
    expect(await place()).toEqual(onA);
    const { length } = t.notes;
    for (const _ of [1, 2]) {
      await close(t);
      await open(t);
      await begin(t);
    }
    expect(t.notes.slice(length)).toEqual([]);
  });

  describe("that landed before its chat was closed", () => {
    it("stays made when the first account has room again", async () => {
      const t = await setup({ sameConversation: true, autoContinue: false });
      await t.endTurn(LIMIT);
      expect(t.notes).toMatchObject([{ outcome: "switched", to: "B" }]);
      await close(t);
      await t.service.clearLimit("a");
      expect((await t.service.view(t.paseo)).agents).toMatchObject([{ accountId: "b" }]);
      await open(t);
      await begin(t);
      expect(await place()).toEqual(onB);
      expect(t.notes).toHaveLength(1);
    });

    it.each(["c", "a"])("is where the next one starts (to %s)", async (target) => {
      const t = await setup({ sameConversation: true, third: true, failoverRetries: 0 });
      await t.service.setAgentAccount(t.paseo, "root", "b");
      await close(t);
      await t.service.setAgentAccount(t.paseo, "root", target);
      await open(t);
      await begin(t);
      expect((await place()).session).toBe(target);
      expect(t.notes).toMatchObject([
        { outcome: "switched", from: "A", to: "B" },
        { outcome: "switched", from: "B", to: target.toUpperCase() },
      ]);
    });
  });

  it("is dropped when a closed chat's work is moved to a third account", async () => {
    const t = await setup({ sameConversation: true, third: true, reloads: ["times out unasked"], failoverRetries: 0 });
    await t.store.update((draft) => {
      required(draft.accounts.find(({ id }) => id === "c")).identity = "chatgpt|other|c@example.com";
    });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    await close(t);
    await t.service.setAgentAccount(t.paseo, "root", "c");
    expect(t.created).toHaveLength(1);
    await open(t);
    expect(await place()).toMatchObject({ session: "a", binding: "a" });
    await begin(t);
    expect(t.notes.at(-1)).toMatchObject({ from: "A", to: "C" });
  });

  it.each([
    ["on the CLI login", "a"],
    ["closed, last on an added account", "b"],
  ])("is dropped once the chat, %s, continues on Claude", async (_where, on) => {
    const t = await setup({
      sameConversation: true,
      third: true,
      reloads: on === "a" ? ["times out unasked"] : ["works", "times out unasked"],
      failoverRetries: 0,
    });
    if (on === "b") {
      await t.service.setAgentAccount(t.paseo, "root", "b");
      await t.endTurn("done", "completed", [{ type: "user_message", text: "Go on." }]);
    }
    await t.service.setAgentAccount(t.paseo, "root", "c");
    if (on === "b") await close(t);
    const inner = t.service as unknown as { forkToOtherProvider(): Promise<unknown> };
    vi.spyOn(inner, "forkToOtherProvider").mockResolvedValue({
      fork: { agentId: "claude-1", title: "Fix the build (continued on Claude)" },
      to: "Claude",
      toFamily: "claude",
      toProvider: null,
      delivery: "sent",
    });
    await t.service.forkAgent(t.paseo, "root");
    const { length } = t.reopened;
    await checkAfter(t, 31);
    await open(t);
    expect(await place()).toEqual(on === "a" ? onA : onB);
    if (on === "b") await begin(t);
    expect(t.notes.at(-1)).toMatchObject({ outcome: "continued", from: on.toUpperCase() });
    expect(t.reopened).toHaveLength(length);
  });

  describe("back to the account that can read the thread", () => {
    const lateBack = ["works", "times out unasked", "times out unasked"] as const;

    it.each(["restart", "disable"])("still goes there after a %s", async (how) => {
      const t = await setup({ sameConversation: true, reloads: [...lateBack] });
      await t.service.setAgentAccount(t.paseo, "root", "b");
      await t.endTurn(DECRYPT);
      expect(await place()).toMatchObject({ session: "b", binding: "a" });
      if (how === "restart") await checkAfter({ ...t, service: await restarted(t) }, 1);
      else {
        await t.service.setAccountEnabled(t.paseo, "a", false);
        await t.service.setAccountEnabled(t.paseo, "a", true);
        await checkAfter(t, 31);
      }
      expect(await place()).toEqual(onA);
    });

    it.each(["thread", "balance", "user"] as const)("counts as there for a pick (%s)", async (source) => {
      const t = await setup({ sameConversation: true, autoContinue: false, reloads: [...lateBack] });
      await t.store.update((draft) => {
        required(draft.bindings.root).source = source;
      });
      await t.endTurn(LIMIT);
      await t.endTurn(DECRYPT);
      expect(await place()).toMatchObject({ session: "b", binding: "a" });
      await t.store.update((draft) => {
        for (const account of draft.accounts) account.limitedUntil = null;
      });
      await t.service.setAgentAccount(t.paseo, "root", "a");
      expect(t.created).toHaveLength(0);
      await t.service.setAgentAccount(t.paseo, "root", "b");
      expect(t.created).toHaveLength(1);
    });
  });

  it("isn't one of the four switches in ten minutes when the user asked for it", async () => {
    const t = await setup({ sameConversation: true });
    for (const id of ["b", "a", "b", "a"]) await t.service.setAgentAccount(t.paseo, "root", id);
    t.add("root", { type: "user_message", text: "Go on." });
    await t.endTurn(LIMIT);
    expect(await place()).toEqual(onB);
  });

  it("is made when Paseo lands the first reload before it refuses the one of a second pick", async () => {
    const t = await setup({ sameConversation: true, reloads: ["times out unasked", "fails"], failoverRetries: 0 });
    await t.service.setAgentAccount(t.paseo, "root", "b");
    const inner = t.service as unknown as { reopen(paseo: unknown, id: string): Promise<unknown> };
    const { reopen } = inner;
    inner.reopen = async (...args) => {
      await refresh(t);
      return reopen(...args);
    };
    await t.service.setAgentAccount(t.paseo, "root", "b");
    expect(await place()).toEqual(onB);
    expect(t.created).toEqual([]);
    await checkAfter(t, 31);
    expect(t.notes.slice(1)).toMatchObject([{ outcome: "switched", from: "A", to: "B" }]);
  });

  it("keeps the account the thread runs on until it lands", async () => {
    const t = await setup({
      sameConversation: true,
      third: true,
      reloads: ["works", "times out unasked"],
      failoverRetries: 0,
    });
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(required(process.env.PASEO_HOME), "launchers"));
    try {
      await t.service.setAgentAccount(t.paseo, "root", "c");
      await t.service.setAgentAccount(t.paseo, "root", "b");
      await expect(t.service.remove(t.paseo, "c")).rejects.toThrow("still runs on C");
      expect(await place()).toMatchObject({ session: "c", binding: "b" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the account it would go back to", async () => {
    const t = await setup({ sameConversation: true, third: true });
    vi.stubEnv("ZEROSUB_LAUNCHER_DIR", join(required(process.env.PASEO_HOME), "launchers"));
    try {
      await t.service.setAgentAccount(t.paseo, "root", "c");
      await t.endTurn("done", "completed", [{ type: "user_message", text: "Go on." }]);
      await t.service.setAgentAccount(t.paseo, "root", "b");
      await expect(t.service.remove(t.paseo, "c")).rejects.toThrow();
      await t.endTurn(DECRYPT);
      expect(await place()).toEqual({ session: "c", binding: "c", chain: "c" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
