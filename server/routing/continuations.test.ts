import { required } from "../../shared/required.test-support";
import "../testing/atomic-writes.test-support";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX_FAST_METADATA_KEY, HANDOFF_ACCOUNT_METADATA_KEY } from "../../shared/model";
import { preferences } from "../../shared/preferences";
import type { SwitchRow } from "../../shared/timeline";
import type { AgentTimelineItem, FamilyAdapter } from "../providers/adapter";
// biome-ignore lint/performance/noNamespaceImport: vi.spyOn needs the real module namespace to intercept copyAntigravityConversation.
import * as antigravity from "../providers/antigravity";
import { AntigravityAdapter } from "../providers/antigravity";
import type { FamilyResolver } from "../providers/families";
import { Service } from "../service";
import { StateStore, StoredAccountSchema, salvageState } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";
import {
  byTime,
  CodexContinuations,
  fitInstructions,
  matchesTransfer,
  readUpdates,
  sentDigestOf,
  transferMarker,
} from "./continuations";

type PaseoApi = PluginHookContext["paseo"];
type Create = Parameters<ReturnType<PaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
type Snapshot = NonNullable<Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>>["agent"];
type Entry = { item: AgentTimelineItem; timestamp: string; seqStart: number; seqEnd: number; turnId?: string };
let dir: string;
/** Services created by this test, stopped at teardown. */
const services: Service[] = [];
let previousLaunchers: string | undefined;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "zerosub-continuations-"));
  previousLaunchers = process.env.ZEROSUB_LAUNCHER_DIR;
  process.env.ZEROSUB_LAUNCHER_DIR = join(dir, "launchers");
});
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  if (previousLaunchers === undefined) delete process.env.ZEROSUB_LAUNCHER_DIR;
  else process.env.ZEROSUB_LAUNCHER_DIR = previousLaunchers;
  // Retry because a background test write may still be pending.
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function setup(family: "codex" | "antigravity" = "codex") {
  const path = join(dir, "state.json");
  let store = new StateStore(path);
  const accounts = ["a", "b", "c"].map((id) =>
    StoredAccountSchema.parse({
      id,
      family,
      label: id.toUpperCase(),
      kind: "managed",
      home: join(dir, id),
      identity: `chatgpt|${id}`,
      email: `${id}@example.invalid`,
      createdAt: "2026-10-01T00:00:00Z",
    }),
  );
  await store.update((draft) => {
    draft.accounts = accounts;
    draft.defaults[family] = "a";
    draft.bindings.root = { accountId: "a", source: "thread", at: "now" };
    draft.sessions.root = { accountId: "a", family, openedAt: "now" };
  });
  const agents = new Map<string, Snapshot>();
  const timelines = new Map<string, Entry[]>();
  const epochs = new Map<string, string>();
  let clock = 0;
  function addAgent(id: string, values: Partial<Snapshot> = {}) {
    const agent = {
      id,
      provider: family,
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
      lastUserMessageAt: "2026-10-01T00:00:00Z",
      pendingPermissions: [],
      ...values,
    } as Snapshot;
    agents.set(id, agent);
    timelines.set(id, []);
    epochs.set(id, "epoch-1");
    return agent;
  }
  function add(id: string, item: AgentTimelineItem) {
    const entries = required(timelines.get(id));
    const seq = entries.length + 1;
    entries.push({
      item,
      timestamp: new Date(1_700_000_000_000 + clock++ * 1000).toISOString(),
      seqStart: seq,
      seqEnd: seq,
      turnId: "accepted-turn",
    });
    if (item.type === "user_message") required(agents.get(id)).lastUserMessageAt = required(entries.at(-1)).timestamp;
  }
  addAgent("root");
  add("root", { type: "user_message", text: "Repair the build; preserve the public API." });
  add("root", { type: "assistant_message", text: "The parser has been repaired; tests still need work." });
  const created: Create[] = [];
  let seededCounter = 0;
  const sent: Array<{ id: string; text: string }> = [];
  const notes: Array<{ agentId: string; row: SwitchRow }> = [];
  const create = vi.fn(async (request: Create) => {
    created.push(request);
    const binding = required((await store.read()).bindings[required(request.agentId)]);
    // Assert the real routing prerequisite: pre-binding exists before create can open a session.
    expect(binding.accountId, `pre-binding for ${request.agentId}`).toBeTruthy();
    addAgent(required(request.agentId), {
      labels: request.labels,
      title: request.title,
      currentModeId: request.config.modeId ?? null,
      lastUserMessageAt: null,
    });
    await store.update((draft) => {
      draft.sessions[required(request.agentId)] = { accountId: binding.accountId, family, openedAt: "now" };
    });
    if (request.prompt)
      add(required(request.agentId), {
        type: "user_message",
        text: request.prompt,
        clientMessageId: request.clientMessageId,
      });
  });
  const send = vi.fn(async (id: string, text: string, options?: { messageId?: string }) => {
    sent.push({ id, text });
    add(id, { type: "user_message", text, clientMessageId: options?.messageId });
  });
  const refetch = vi.fn(
    async (id: string, options: { direction?: string; cursor?: { epoch: string; seq: number }; limit?: number }) => {
      const all = timelines.get(id);
      if (!all) throw new Error("missing timeline");
      const eligible = all.filter(
        (entry) => options.direction !== "before" || entry.seqEnd < required(options.cursor).seq,
      );
      const entries = eligible.slice(-(options.limit ?? 500));
      const epoch = required(epochs.get(id));
      return {
        epoch,
        window: { minSeq: 1, maxSeq: all.length, nextSeq: all.length + 1 },
        entries,
        startCursor: entries.length ? { epoch, seq: required(entries[0]).seqStart } : null,
        endCursor: entries.length ? { epoch, seq: required(entries.at(-1)).seqEnd } : null,
        hasOlder: eligible.length > entries.length,
        gap: false,
        staleCursor: false,
      };
    },
  );
  const paseo = {
    providers: { listModels: async () => ({ models: [{ id: "synthetic-model", isDefault: true }] }) },
    workspaces: { ref: () => ({ agents: { create } }) },
    agents: {
      create,
      list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false } }),
      ref: (id: string) => ({
        refresh: async () => (agents.has(id) ? { agent: structuredClone(agents.get(id)) } : null),
        send: (text: string, options?: { messageId?: string }) => send(id, text, options),
        setMetadata: async () => undefined,
        timeline: {
          refetch: (options: Parameters<typeof refetch>[1]) => refetch(id, options),
          append: async (item: { data: SwitchRow }) => {
            notes.push({ agentId: id, row: item.data });
          },
        },
      }),
    },
  } as unknown as PaseoApi;
  const manager = new CodexContinuations(store, () => `seeded-${seededCounter++}`);
  const switchTo = (id: string, account: string, runner = manager) =>
    runner.continue(paseo, id, required(accounts.find((a) => a.id === account)), "you switched accounts", "user");
  const adapter = {
    family: "codex",
    portable: false,
    usageSpacingMs: 0,
    detectLimit: () => ({ kind: "budget", resetsAt: new Date(Date.now() + 60_000).toISOString(), message: "limit" }),
    detectSignOut: () => null,
    env: async (home: string) => ({ CODEX_HOME: home }),
    prepareHome: async () => {},
    redeemReset: async () => ({ outcome: "reset", message: "Synthetic reset", left: 0 }),
  } as unknown as FamilyAdapter;
  const service = (antigravity = new AntigravityAdapter()) => {
    const made = new Service({ codex: adapter, claude: adapter, pi: absentPi(), antigravity }, store, {
      resolve: async () => ({ [family]: family }),
    } as unknown as FamilyResolver);
    services.push(made);
    return made;
  };
  const restart = () => {
    store = new StateStore(path);
    return new CodexContinuations(store, () => `seeded-${seededCounter++}`);
  };
  return {
    path,
    get store() {
      return store;
    },
    accounts,
    agents,
    addAgent,
    timelines,
    epochs,
    add,
    created,
    sent,
    notes,
    create,
    send,
    refetch,
    paseo,
    switchTo,
    manager,
    service,
    restart,
  };
}

it.each(["manual", "automatic", "rollback"] as const)("handles an Antigravity same-tab %s switch", async (mode) => {
  const t = await setup("antigravity");
  const adapter = new AntigravityAdapter();
  vi.spyOn(adapter, "usage").mockResolvedValue({
    fetchedAt: new Date().toISOString(),
    windows: [],
    cached: false,
    resets: null,
    error: null,
  });
  const service = t.service(adapter);
  const root = required(t.agents.get("root"));
  const sessionId = "7747ca9c-b8f8-4d73-8a25-3276c9cc53a3";
  root.runtimeInfo = { provider: "antigravity", sessionId };
  const copy = vi.spyOn(antigravity, "copyAntigravityConversation").mockResolvedValue(true);
  const ref = t.paseo.agents.ref.bind(t.paseo.agents);
  const refs = vi.spyOn(t.paseo.agents, "ref").mockImplementation(
    (id) =>
      ({
        ...ref(id),
        async reload() {
          const agentId = typeof id === "string" ? id : id.id;
          await service.onSessionOpen(
            {
              agentId,
              workspaceId: root.workspaceId ?? null,
              provider: "antigravity",
              cwd: dir,
              reason: "refresh",
              purpose: "interactive",
              env: {},
              title: null,
              background: false,
              labels: {},
              metadata: {},
              tools: [],
              mcpServers: {},
              capabilities: { tools: false, disabledTools: [], appendSystemPrompt: false, mcpServers: false },
            },
            { paseo: t.paseo } as never,
          );
          const account = (await t.store.read()).sessions[agentId]?.accountId;
          root.runtimeInfo = {
            provider: "antigravity",
            sessionId: mode === "rollback" && account === "b" ? "changed" : sessionId,
          };
          return null;
        },
      }) as ReturnType<typeof ref>,
  );
  try {
    if (mode === "automatic") {
      root.status = "running";
      setTimeout(() => {
        root.status = "idle";
      }, 30);
      await service.onTurnEnded(
        {
          agent: root,
          turnId: "quota-turn",
          outcome: { kind: "failed", error: { message: "The quota has been exceeded." } },
        } as never,
        { paseo: t.paseo } as never,
      );
      expect(t.sent.at(-1)?.id).toBe("root");
    } else {
      const result = await service.setAgentAccount(t.paseo, "root", "b");
      expect(result.reopened).toEqual(mode === "rollback" ? [] : ["root"]);
    }
    expect(copy).toHaveBeenCalledWith(sessionId, join(dir, "a"), join(dir, "b"));
    expect((await t.store.read()).sessions.root?.accountId).toBe(mode === "rollback" ? "a" : "b");
    expect(t.created).toHaveLength(mode === "rollback" ? 1 : 0);
    expect(root.runtimeInfo.sessionId).toBe(sessionId);
  } finally {
    refs.mockRestore();
    copy.mockRestore();
  }
});

it("stops an Antigravity switch if a different native conversation opens during the copy", async () => {
  const t = await setup("antigravity");
  const root = required(t.agents.get("root"));
  root.runtimeInfo = { provider: "antigravity", sessionId: "7747ca9c-b8f8-4d73-8a25-3276c9cc53a3" };
  const copy = vi.spyOn(antigravity, "copyAntigravityConversation").mockImplementation(async () => {
    root.runtimeInfo = { provider: "antigravity", sessionId: "c0fe52d5-7ca6-4066-86f7-da61e14aacf4" };
    return true;
  });
  try {
    await expect(t.service().setAgentAccount(t.paseo, "root", "b")).rejects.toThrow("original chat changed");
    const state = await t.store.read();
    expect(state.bindings.root?.accountId).toBe("a");
    expect(state.sessions.root?.accountId).toBe("a");
    expect(t.created).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
  } finally {
    copy.mockRestore();
  }
});

it("continues an Antigravity chat on the selected account without changing its original binding", async () => {
  const t = await setup("antigravity");
  const result = await t.service().setAgentAccount(t.paseo, "root", "b");
  expect(t.created).toHaveLength(1);
  const request = required(t.created[0]);
  expect(request.config.provider).toBe("antigravity/synthetic-model");
  expect(request.prompt).toBeUndefined();
  expect(t.sent).toHaveLength(1);
  expect(t.sent[0]?.id).toBe(request.agentId);
  expect(t.sent[0]?.text).toContain('your Antigravity account "B"');
  expect(t.sent[0]?.text).toContain("Repair the build; preserve the public API.");
  const state = await t.store.read();
  expect(state.bindings.root?.accountId).toBe("a");
  expect(state.bindings[required(result.continuedIn).agentId]?.accountId).toBe("b");
  expect(t.notes.at(-1)?.row).toMatchObject({ family: "antigravity", outcome: "continued" });
});

it("does not send Antigravity history to a tab opened on the wrong account", async () => {
  const t = await setup("antigravity");
  t.create.mockImplementationOnce(async (request) => {
    await t.store.update((draft) => {
      draft.sessions[required(request.agentId)] = { accountId: "a", family: "antigravity", openedAt: "now" };
    });
  });
  await expect(t.service().setAgentAccount(t.paseo, "root", "b")).rejects.toThrow("not ready on B");
  expect(t.sent).toHaveLength(0);
});

it("automatically continues an Antigravity chat after its model hits a quota", async () => {
  const t = await setup("antigravity");
  const adapter = new AntigravityAdapter();
  vi.spyOn(adapter, "usage").mockResolvedValue({
    fetchedAt: new Date().toISOString(),
    windows: [],
    cached: false,
    resets: null,
    error: null,
  });
  const service = t.service(adapter);
  await service.onTurnEnded(
    {
      agent: t.agents.get("root"),
      turnId: "quota-turn",
      outcome: { kind: "failed", error: { message: "The quota has been exceeded." } },
    } as never,
    { paseo: t.paseo } as never,
  );
  expect(t.created).toHaveLength(1);
  expect(t.sent[0]?.text).toContain("its Antigravity account");
  const state = await t.store.read();
  expect(state.accounts[0]?.modelLimits).toHaveProperty("synthetic-model");
  expect(state.accounts[0]?.limitedUntil).toBeNull();
  expect(state.bindings[required(t.created[0]?.agentId)]?.accountId).toBe("b");
  expect(t.notes.at(-1)?.row).toMatchObject({ reason: "limit", outcome: "continued" });
});

describe("Codex account continuations", () => {
  it("starts a hand-off from Paseo Subscriptions's Fast at Standard and names its account for the create hook", async () => {
    const t = await setup();
    const root = required(t.agents.get("root"));
    Object.assign(root, {
      features: [{ type: "select", id: "service_tier", value: "priority", label: "Speed" }],
      metadata: { [CODEX_FAST_METADATA_KEY]: true },
    });
    await t.switchTo("root", "b");
    expect(required(t.created[0]).config).toEqual({
      provider: "codex/synthetic-model",
      modeId: "full-access",
      thinkingOptionId: "high",
      featureValues: {},
    });
    expect((t.created[0] as { metadata?: unknown }).metadata).toEqual({ [HANDOFF_ACCOUNT_METADATA_KEY]: "b" });
  });

  it("reuses A/B/A/B tabs and sends current instructions and progress without recursive transcripts", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    expect(required(t.created[0]).config).toEqual({
      provider: "codex/synthetic-model",
      modeId: "full-access",
      thinkingOptionId: "high",
      featureValues: { fast_mode: true },
    });
    t.add(b.agentId, { type: "user_message", text: "Only change the test now. Keep the parser." });
    t.add(b.agentId, { type: "assistant_message", text: "Added the regression test; it passes." });
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    const updateA = required(t.sent.at(-1)).text;
    expect(updateA).toContain("Only change the test now");
    expect(updateA).toContain("Added the regression test");
    expect(updateA).toContain("git status and diff");
    expect(updateA).not.toContain("Repair the build");
    t.add("root", { type: "assistant_message", text: "Committed the tested change." });
    expect((await t.switchTo("root", "b")).agentId).toBe(b.agentId);
    expect(t.created).toHaveLength(1);
    expect(required(t.sent.at(-1)).text).toContain("Committed the tested change");
    expect(required(t.sent.at(-1)).text).not.toContain("The parser has been repaired");
    expect(required(t.sent.at(-1)).text).not.toContain("Added the regression test");
    expect(required(t.sent.at(-1)).text.length).toBeLessThan(updateA.length + 100);
    const persisted = await readFile(t.path, "utf8");
    expect(persisted).not.toContain("Repair the build");
    expect(persisted).not.toContain("regression test");
    expect((await t.store.read()).bindings.root?.accountId).toBe("a");
    expect((await t.store.read()).bindings[b.agentId]?.source).toBe("user");
  });

  it("reuses tabs for an agent in a workspace subfolder", async () => {
    const t = await setup();
    required(t.agents.get("root")).cwd = join(dir, "packages", "app");
    // As in the SDK, a workspace's new agent starts in the workspace's own directory.
    const b = await t.switchTo("root", "b");
    expect(required(t.agents.get(b.agentId)).cwd).toBe(dir);
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    expect((await t.switchTo("root", "b")).agentId).toBe(b.agentId);
    expect(t.created).toHaveLength(1);
  });

  it("keeps an intermediate account's instructions across a three-account round trip", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.add(b.agentId, { type: "user_message", text: "Use the compatibility API." });
    const c = await t.switchTo(b.agentId, "c");
    t.add(c.agentId, { type: "assistant_message", text: "Compatibility checks are green." });
    expect((await t.switchTo(c.agentId, "a")).agentId).toBe("root");
    expect(required(t.sent.at(-1)).text).toContain("Use the compatibility API");
    expect(required(t.sent.at(-1)).text).toContain("Compatibility checks are green");
    expect(t.created).toHaveLength(2);
  });

  it("persists reuse and watermarks across a plugin restart", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.add(b.agentId, { type: "assistant_message", text: "Latest work after restart." });
    const restarted = t.restart();
    expect((await t.switchTo(b.agentId, "a", restarted)).agentId).toBe("root");
    expect(t.created).toHaveLength(1);
    expect(required(t.sent.at(-1)).text).toContain("Latest work after restart");
  });

  it("replays a hand-off byte-for-byte from a pinned instant and seeded ids", async () => {
    const t = await setup();
    const at = Date.parse("2026-10-01T12:00:00.000Z");
    let counter = 0;
    const manager = new CodexContinuations(t.store, () => `seeded-${counter++}`);
    const b = await manager.continue(
      t.paseo,
      "root",
      required(t.accounts.find((a) => a.id === "b")),
      "you switched accounts",
      "user",
      undefined,
      at,
    );
    expect(b.agentId).toBe("seeded-0");
    const state = await t.store.read();
    expect(state.bindings[b.agentId]?.at).toBe("2026-10-01T12:00:00.000Z");
  });

  it("replays the same handoff twice from one seed with an empty diff", async () => {
    const run = async () => {
      const t = await setup();
      const at = Date.parse("2026-10-01T12:00:00.000Z");
      let counter = 0;
      const manager = new CodexContinuations(t.store, () => `seeded-${counter++}`);
      const b = await manager.continue(
        t.paseo,
        "root",
        required(t.accounts.find((a) => a.id === "b")),
        "you switched accounts",
        "user",
        undefined,
        at,
      );
      const state = await t.store.read();
      return JSON.stringify({
        agentId: b.agentId,
        created: t.created,
        sent: t.sent,
        bindings: state.bindings[b.agentId],
        continuations: state.continuations,
      });
    };
    // The DST evidence pair: same seed, same pinned instant, byte-identical outputs.
    expect(await run()).toBe(await run());
  });

  it("isolates independent tasks in the same workspace and account", async () => {
    const t = await setup();
    const first = await t.switchTo("root", "b");
    t.addAgent("independent");
    t.add("independent", { type: "user_message", text: "A different task." });
    await t.store.update((draft) => {
      draft.bindings.independent = { accountId: "a", source: "thread", at: "now" };
    });
    const second = await t.switchTo("independent", "b");
    expect(second.agentId).not.toBe(first.agentId);
    expect(required(t.sent.at(-1)).text).not.toContain("Repair the build");
  });

  it("deduplicates concurrent manual and automatic switch requests", async () => {
    const t = await setup();
    const target = required(t.accounts[1]);
    const [a, b] = await Promise.all([
      t.switchTo("root", "b"),
      t.manager.continue(t.paseo, "root", target, "its account reached a limit", "auto"),
    ]);
    expect(a.agentId).toBe(b.agentId);
    expect(t.created).toHaveLength(1);
    // As in the daemon, an accepted message starts a turn in its tab.
    const send = required(t.send.getMockImplementation());
    t.send.mockImplementation(async (id, text, options) => {
      await send(id, text, options);
      required(t.agents.get(id)).status = "running";
    });
    const results = await Promise.allSettled([t.switchTo(a.agentId, "a"), t.switchTo(a.agentId, "c")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(t.sent).toHaveLength(2);
    expect(t.created).toHaveLength(1);
  });

  it.each(["archived", "deleted", "workspace", "provider", "identity", "member", "binding"])(
    "creates a replacement for a %s target without moving its old thread",
    async (reason) => {
      const t = await setup();
      const b = await t.switchTo("root", "b");
      const original = required(t.agents.get("root"));
      if (reason === "archived") original.archivedAt = "2026-10-01T00:00:00Z";
      if (reason === "workspace") original.workspaceId = "another-workspace";
      if (reason === "provider") original.provider = "another-codex-provider";
      if (reason === "identity")
        await t.store.update((draft) => {
          required(draft.accounts[0]).identity = "chatgpt|replacement";
        });
      // Another member of the same ChatGPT workspace.
      if (reason === "member")
        await t.store.update((draft) => {
          required(draft.accounts[0]).identity = "chatgpt|a|someone-else@example.invalid";
        });
      if (reason === "binding")
        await t.store.update((draft) => {
          required(draft.bindings.root).accountId = "c";
        });
      if (reason === "deleted") {
        // History can still be read from the persisted timeline after the tab disappears.
        t.agents.delete("root");
      }
      const result = await t.switchTo(b.agentId, "a");
      expect(result.agentId).not.toBe("root");
      expect(t.created).toHaveLength(2);
      expect(t.agents.get("root")?.archivedAt).toBe(reason === "deleted" ? undefined : original.archivedAt);
    },
  );

  it.each(["before", "during"])(
    "reuses a tab recorded under the workspace-only key when the account's key gains its email %s the switch",
    async (when) => {
      const t = await setup();
      // As on 1.4.0, the task's record keeps the workspace-only key chatgpt|a.
      const b = await t.switchTo("root", "b");
      const upgrade = () =>
        t.store.update((draft) => {
          required(draft.accounts[0]).identity = "chatgpt|a|a@example.invalid";
        });
      if (when === "before") await upgrade();
      else {
        const read = required(t.refetch.getMockImplementation());
        t.refetch.mockImplementationOnce(async (...args) => {
          await upgrade();
          return read(...args);
        });
      }
      expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
      expect(t.created).toHaveLength(1);
    },
  );

  it("leaves a source with a queued turn in its current tab", async () => {
    const t = await setup();
    required(t.agents.get("root")).nextTurnPending = true;
    await expect(t.switchTo("root", "b")).rejects.toThrow(/wait for the current agent to stop/i);
    expect(t.create).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
  });

  it.each(["running", "initializing", "permission", "queued"])(
    "does not start another copy while the destination is %s",
    async (status) => {
      const t = await setup();
      const b = await t.switchTo("root", "b");
      if (status === "permission") required(t.agents.get("root")).pendingPermissions = [{}] as never;
      else if (status === "queued") required(t.agents.get("root")).nextTurnPending = true;
      else required(t.agents.get("root")).status = status as Snapshot["status"];
      await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/working|permission/);
      expect(t.created).toHaveLength(1);
      expect(t.sent).toHaveLength(1);
    },
  );

  it.each(["disabled", "signedOut", "limited", "removed"])(
    "rejects a destination account that becomes %s",
    async (reason) => {
      const t = await setup();
      await t.store.update((draft) => {
        if (reason === "disabled") required(draft.accounts[1]).disabled = true;
        if (reason === "signedOut") required(draft.accounts[1]).signedIn = false;
        if (reason === "limited")
          required(draft.accounts[1]).limitedUntil = new Date(Date.now() + 60_000).toISOString();
        if (reason === "removed") draft.accounts.splice(1, 1);
      });
      await expect(t.switchTo("root", "b")).rejects.toThrow(/no longer available/);
      expect(t.created).toHaveLength(0);
    },
  );

  it("counts a limit hand-off when its tab opens, excluding canceled and disabled hand-offs", async () => {
    const pending = (service: Service) =>
      ["a", "b", "c"].reduce(
        (sum, id) =>
          sum + (service as unknown as { pendingOn(id: string, now: number): number }).pendingOn(id, Date.now()),
        0,
      );
    const t = await setup();
    const service = t.service();
    const limit = { agent: t.agents.get("root"), turnId: "limit-turn", outcome: { kind: "failed" } };
    service.setPreferences(preferences.schema.parse({ balanceNewAgents: true }));
    await service.onTurnEnded(
      { ...limit, turnId: "canceled-turn", outcome: { kind: "canceled" } } as never,
      { paseo: t.paseo } as never,
    );
    expect(t.created).toHaveLength(0);
    expect(pending(service)).toBe(0);
    service.setPreferences(preferences.schema.parse({ balanceNewAgents: true, autoContinue: false }));
    await service.onTurnEnded(limit as never, { paseo: t.paseo } as never);
    expect(t.created).toHaveLength(0);
    expect(pending(service)).toBe(0);
    service.setPreferences(preferences.schema.parse({ balanceNewAgents: true }));
    await service.onTurnEnded({ ...limit, turnId: "limit-turn-2" } as never, { paseo: t.paseo } as never);
    expect(t.created).toHaveLength(1);
    expect(pending(service)).toBe(0);
    const tab = required(t.created[0]?.agentId);
    await service.onSessionOpen(
      {
        agentId: tab,
        provider: "codex",
        reason: "create",
        purpose: "interactive",
        workspaceId: "workspace-1",
        env: {},
      } as never,
      { paseo: t.paseo } as never,
    );
    expect(pending(service)).toBe(1);
  });

  it("continues an account-limit turn in error status into an available account's existing error-status tab", async () => {
    const t = await setup();
    const service = t.service();
    const b = required((await service.setAgentAccount(t.paseo, "root", "b")).continuedIn);
    t.add(b.agentId, { type: "user_message", text: "Current user correction before the limit." });
    required(t.agents.get("root")).status = "error";
    required(t.agents.get(b.agentId)).status = "error";
    await service.onTurnEnded(
      { agent: t.agents.get(b.agentId), turnId: "failed-turn", outcome: { kind: "failed" } } as never,
      { paseo: t.paseo } as never,
    );
    expect(t.sent.at(-1)).toMatchObject({
      id: "root",
      text: expect.stringContaining("Current user correction before the limit"),
    });
    expect(t.created).toHaveLength(1);
  });

  it("deduplicates public manual switching against cross-provider and automatic triggers", async () => {
    const t = await setup();
    const service = t.service();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const create = required(t.create.getMockImplementation());
    t.create.mockImplementationOnce(async (request) => {
      started();
      await gate;
      await create(request);
    });
    const switching = service.setAgentAccount(t.paseo, "root", "b");
    await entered;
    await expect(service.forkAgent(t.paseo, "root")).rejects.toThrow(/already switching/);
    // The limit waits for the switch, which continues the task once: failover then finds it continued.
    const limited = service.onTurnEnded(
      { agent: t.agents.get("root"), turnId: "limit-turn", outcome: { kind: "failed" } } as never,
      { paseo: t.paseo } as never,
    );
    await vi.waitFor(async () =>
      expect(
        required((await t.store.read()).accounts.find((account) => account.id === "a")).limitedUntil,
      ).not.toBeNull(),
    );
    release();
    await switching;
    await limited;
    expect(t.created).toHaveLength(1);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(required((await t.store.read()).accounts.find((account) => account.id === "a")).limitedUntil).not.toBeNull();
    expect(required((await t.store.read()).accounts.find((account) => account.id === "b")).limitedUntil).toBeNull();
  });

  it.each([
    ["finishes it", null, { outcome: "continued", to: "B", continued: true }],
    [
      "says so when it can't finish it",
      new Error("The workspace is gone"),
      { outcome: "stayed", to: "B", detail: "Couldn't continue on B: The workspace is gone" },
    ],
  ])("answers a switch before Paseo gives up, and %s in the background", async (_, failure, row) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const t = await setup();
      const service = t.service();
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const create = required(t.create.getMockImplementation());
      t.create.mockImplementationOnce(async (request) => {
        started();
        await gate;
        if (failure) throw failure;
        await create(request);
      });
      const switching = service.setAgentAccount(t.paseo, "root", "b");
      await entered;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await switching).toMatchObject({ pending: ["root"], continuedIn: null });
      expect(t.notes).toEqual([]);

      release();
      await vi.waitFor(() => expect(t.notes.at(-1)).toMatchObject({ agentId: "root", row }));
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("does not send a snapshot made before a newer source instruction", async () => {
    const t = await setup();
    const read = required(t.refetch.getMockImplementation());
    t.refetch.mockImplementationOnce(async (...args) => {
      const page = await read(...args);
      t.add("root", { type: "user_message", text: "Pause this task." });
      return page;
    });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/changed during the handoff/);
    expect(t.send).not.toHaveBeenCalled();
    expect(t.created).toHaveLength(0);
  });

  it("does not advance discarded watermarks when falling back to the source handoff", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    const c = await t.switchTo(b.agentId, "c");
    const before = required((await t.store.read()).continuations.root?.members[b.agentId]).seen.root;
    t.add("root", { type: "assistant_message", text: "A late parked-tab update." });
    await t.store.update((draft) => {
      required(draft.continuations.root).members.deleted = { accountId: "a", identity: null, email: null, seen: {} };
    });
    await t.switchTo(c.agentId, "b");
    expect(required((await t.store.read()).continuations.root?.members[b.agentId]).seen.root).toEqual(before);
    expect(required(t.sent.at(-1)).text).toContain("An earlier tab is unavailable or moved");
  });

  it("returns to deltas after replacing deleted history, without losing the task for a new account", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.agents.delete("root");
    t.timelines.delete("root");
    const a = await t.switchTo(b.agentId, "a");
    await t.switchTo(a.agentId, "b");
    t.add(b.agentId, { type: "assistant_message", text: "Only this progress is new now." });
    await t.switchTo(b.agentId, "a");
    expect(required(t.sent.at(-1)).text).toContain("Only this progress is new now");
    expect(required(t.sent.at(-1)).text).not.toContain("Repair the build");
    expect(required(t.sent.at(-1)).text).not.toContain("An earlier tab is unavailable or moved");
    await t.switchTo(a.agentId, "c");
    expect(required(t.sent.at(-1)).text).toContain("Repair the build");
    expect(t.created).toHaveLength(3); // B, replacement A and first C.
  });

  it("retains the inherited original task after a downgrade discarded reuse metadata and the original tab is gone", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.agents.delete("root");
    t.timelines.delete("root");
    await t.store.update((draft) => {
      draft.continuations = {};
    });
    const restarted = t.restart();
    const a = await t.switchTo(b.agentId, "a", restarted);
    expect(required(t.sent.at(-1)).text).toContain("Repair the build");
    await t.switchTo(a.agentId, "b", restarted);
    t.add(b.agentId, { type: "assistant_message", text: "New progress after re-upgrading." });
    await t.switchTo(b.agentId, "a", restarted);
    expect(required(t.sent.at(-1)).text).toContain("New progress after re-upgrading");
    expect(required(t.sent.at(-1)).text).not.toContain("Repair the build");
  });

  it("blocks uncertain failed dispatches until the user archives the destination", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.send.mockRejectedValueOnce(new Error("disconnected"));
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/disconnected/);
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/could not be confirmed/);
    expect(t.send).toHaveBeenCalledTimes(2);
    required(t.agents.get("root")).archivedAt = "2026-10-01T00:00:00Z";
    expect((await t.switchTo(b.agentId, "a")).agentId).not.toBe("root");
  });

  it("stops when timeline reading fails instead of starting with stale context", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.refetch.mockRejectedValueOnce(new Error("timeline unavailable"));
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/timeline unavailable/);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("does not create a continuation with missing task instructions", async () => {
    const t = await setup();
    t.timelines.set("root", []);
    await expect(t.switchTo("root", "b")).rejects.toThrow(/instructions/);
    expect(t.created).toHaveLength(0);
    expect(t.send).not.toHaveBeenCalled();
  });

  it("shortens very long instructions instead of refusing the handoff", async () => {
    const t = await setup();
    for (let i = 0; i < 30; i++) t.add("root", { type: "user_message", text: `Pasted log ${i}: ${"x".repeat(5_000)}` });
    t.add("root", { type: "user_message", text: "Latest: only fix the flaky test." });
    const b = await t.switchTo("root", "b");
    const prompt = required(t.sent.at(-1)).text;
    expect(required(t.sent.at(-1)).id).toBe(b.agentId);
    expect(prompt).toContain("Repair the build; preserve the public API.");
    expect(prompt).toContain("Latest: only fix the flaky test.");
    expect(prompt).toMatch(/\[… \d+ earlier instructions omitted to fit this update …\]/);
    expect(prompt.length).toBeLessThan(70_000);
  });

  it("reopens a closed destination through the same SDK send without changing its pin", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    required(t.agents.get("root")).status = "closed";
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    expect((await t.store.read()).bindings.root?.accountId).toBe("a");
    expect(t.created).toHaveLength(1);
  });

  it("does not continue in a tab with a different permission mode", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    required(t.agents.get(b.agentId)).currentModeId = "auto";
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/different permission mode/);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("switches back to a parked tab the user typed in, sending only the other tab's updates", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.add(b.agentId, { type: "assistant_message", text: "B finished the parser." });
    t.add("root", { type: "user_message", text: "Also update the changelog." });
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    expect(required(t.sent.at(-1)).text).toContain("B finished the parser");
    expect(required(t.sent.at(-1)).text).not.toContain("Also update the changelog");
    expect(t.created).toHaveLength(1);
  });

  it("lets a parked tab the user typed in take the task over", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.add(b.agentId, { type: "assistant_message", text: "B finished the parser." });
    t.add("root", { type: "user_message", text: "Also update the changelog." });
    const ref = vi.spyOn(t.paseo.agents, "ref");
    expect(await t.manager.continuesElsewhere(t.paseo, "root")).toBeNull();
    expect(ref.mock.calls.map(([id]) => id)).toEqual(["root", b.agentId]);
    expect((await t.manager.continuesElsewhere(t.paseo, b.agentId))?.agentId).toBe("root");
    expect((await t.switchTo("root", "b")).agentId).toBe(b.agentId);
    expect(required(t.sent.at(-1)).text).toContain("Also update the changelog");
    expect(required(t.sent.at(-1)).text).not.toContain("B finished the parser");
    expect(t.created).toHaveLength(1);
  });

  it("doesn't let a tab moved to another workspace take the task over", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    required(t.agents.get("root")).workspaceId = "another-workspace";
    t.add("root", { type: "user_message", text: "Work on something else here." });
    expect(await t.manager.continuesElsewhere(t.paseo, b.agentId)).toBeNull();
    const c = await t.manager.continue(t.paseo, b.agentId, required(t.accounts[2]), "a limit", "auto");
    expect(required(t.sent.at(-1)).id).toBe(c.agentId);
    expect(required(t.sent.at(-1)).text).not.toContain("Work on something else here");
  });

  it("fails over automatically from a parked tab the user typed in", async () => {
    const t = await setup();
    const service = t.service();
    const b = required((await service.setAgentAccount(t.paseo, "root", "b")).continuedIn);
    t.add("root", { type: "user_message", text: "Also update the changelog." });
    await service.onTurnEnded(
      { agent: t.agents.get("root"), turnId: "limit-turn", outcome: { kind: "failed" } } as never,
      { paseo: t.paseo } as never,
    );
    expect(required(t.sent.at(-1)).text).toContain("Also update the changelog");
    expect([b.agentId, required(t.created.at(-1)).agentId]).toContain(required(t.sent.at(-1)).id);
    expect(await t.manager.continuesElsewhere(t.paseo, "root")).not.toBeNull();
  });

  it("lets the user switch from a parked tab without waking it", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.add(b.agentId, { type: "assistant_message", text: "B finished the parser." });
    const c = await t.switchTo("root", "c");
    expect(c.agentId).not.toBe(b.agentId);
    expect(required(t.sent.at(-1)).text).toContain("B finished the parser");
    expect(t.sent.map(({ id }) => id)).not.toContain("root");
    await expect(t.manager.continue(t.paseo, b.agentId, required(t.accounts[0]), "a limit", "auto")).rejects.toThrow(
      /now continues in/,
    );
  });

  it("retries failed creation using its reserved ID, with no work dispatched before creation", async () => {
    const t = await setup();
    t.create.mockRejectedValueOnce(new Error("creation failed"));
    await expect(t.switchTo("root", "b")).rejects.toThrow(/creation failed/);
    const reserved = required((await t.store.read()).continuations.root?.pending).agentId;
    expect(t.send).not.toHaveBeenCalled();
    const restarted = t.restart();
    expect((await t.switchTo("root", "b", restarted)).agentId).toBe(reserved);
    expect(required(t.created[0]).prompt).toBeUndefined();
    expect(required(t.created[0]).idempotencyKey).toBe(reserved);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("uses a new reservation when Paseo permanently rejects the create key", async () => {
    const t = await setup();
    let rejected: string | undefined;
    const create = required(t.create.getMockImplementation());
    t.create.mockImplementation(async (request) => {
      rejected ??= required(request.idempotencyKey);
      if (request.idempotencyKey !== rejected) return create(request);
      const error = "agent_request_outcome_unknown";
      request.onEvent?.({
        kind: "agent",
        idempotencyKey: rejected,
        revision: 2,
        phase: "failed",
        workspaceId: "workspace-1",
        agentId: request.agentId ?? null,
        error,
        outcomeUnknown: true,
      });
      throw new Error(error);
    });
    await expect(t.switchTo("root", "b")).rejects.toThrow("agent_request_outcome_unknown");
    expect(t.send).not.toHaveBeenCalled();
    expect((await t.switchTo("root", "b", t.restart())).agentId).not.toBe(rejected);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("doesn't mistake a rejected submitted prompt for accepted delivery", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.send.mockImplementationOnce(async (id, text, options) => {
      t.add(id, { type: "user_message", text, clientMessageId: options?.messageId });
      delete required(t.timelines.get(id)?.at(-1)).turnId;
      throw new Error("prompt rejected");
    });
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/prompt rejected/);
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/could not be confirmed/);
    expect(t.send).toHaveBeenCalledTimes(2);
  });

  it("waits for a busy pending destination instead of suggesting its archive", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.send.mockRejectedValueOnce(new Error("disconnected"));
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/disconnected/);
    required(t.agents.get("root")).status = "running";
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/may still be starting/);
    expect(t.send).toHaveBeenCalledTimes(2);
  });

  it("can retarget a failed unstarted creation to another account", async () => {
    const t = await setup();
    t.create.mockRejectedValueOnce(new Error("creation failed"));
    await expect(t.switchTo("root", "b")).rejects.toThrow(/creation failed/);
    const c = await t.switchTo("root", "c");
    expect(required((await t.store.read()).bindings[c.agentId]).accountId).toBe("c");
    expect(t.created).toHaveLength(1);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("keeps a late unstarted creation available after retargeting", async () => {
    const t = await setup();
    const create = required(t.create.getMockImplementation());
    t.create.mockImplementationOnce(async (request) => {
      await create(request);
      throw new Error("lost create reply");
    });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/lost create reply/);
    const earlierB = required(t.created[0]).agentId;
    const c = await t.switchTo("root", "c");
    expect((await t.switchTo(c.agentId, "b")).agentId).toBe(earlierB);
    expect(t.created).toHaveLength(2);
    expect(required(t.sent.at(-1)).text).toContain("Repair the build");
  });

  it("recovers a recent receipt without resending or rereading a long old timeline", async () => {
    const t = await setup();
    for (let i = 0; i < 600; i++) t.add("root", { type: "assistant_message", text: `Old progress ${i}` });
    const b = await t.switchTo("root", "b");
    t.send.mockImplementationOnce(async (id, text, options) => {
      t.add(id, { type: "user_message", text, clientMessageId: options?.messageId });
      throw new Error("lost reply");
    });
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/lost reply/);
    t.refetch.mockClear();
    expect((await t.switchTo(b.agentId, "a", t.restart())).agentId).toBe("root");
    expect(t.refetch).toHaveBeenCalledTimes(1);
    expect(t.send).toHaveBeenCalledTimes(2);
    expect((await new StateStore(t.path).read()).continuations.root?.pending).toBeUndefined();
  });

  it("records a parked tab's limit but does not resume it after a reset, and says why once", async () => {
    const t = await setup();
    const service = t.service();
    const log = vi.spyOn(console, "log");
    await service.setAgentAccount(t.paseo, "root", "b");
    const b = required(t.created[0]?.agentId);
    const limit = { agent: t.agents.get("root"), turnId: "parked-limit", outcome: { kind: "failed" } };
    await service.onTurnEnded(limit as never, { paseo: t.paseo } as never);
    expect(required((await t.store.read()).accounts[0]).limitedUntil).not.toBeNull();
    expect(t.send).toHaveBeenCalledTimes(1);
    const skipped = t.notes.filter(({ agentId, row }) => agentId === "root" && row.outcome === "stayed");
    expect(skipped).toHaveLength(1);
    expect(required(skipped[0]).row.detail).toContain(`continues in “${required(t.agents.get(b)).title}”`);
    expect(
      log.mock.calls.some(([line]) =>
        String(line).includes(`not switching root automatically: its task continues in ${b}`),
      ),
    ).toBe(true);
    await service.onTurnEnded({ ...limit, turnId: "parked-limit-2" } as never, { paseo: t.paseo } as never);
    expect(t.notes.filter(({ agentId, row }) => agentId === "root" && row.outcome === "stayed")).toHaveLength(1);
    log.mockRestore();
    vi.useFakeTimers();
    try {
      expect((await service.redeem(t.paseo, "a", "root")).continued).toBe(false);
      expect(t.send).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("resumes a tab after a reset once the tab its task moved to is archived", async () => {
    const t = await setup();
    const service = t.service();
    await service.setAgentAccount(t.paseo, "root", "b");
    const b = required(t.created[0]?.agentId);
    await service.onTurnEnded(
      { agent: t.agents.get("root"), turnId: "parked-limit", outcome: { kind: "failed" } } as never,
      { paseo: t.paseo } as never,
    );
    required(t.agents.get(b)).archivedAt = "2026-10-02T00:00:00Z";
    expect(await t.manager.continuesElsewhere(t.paseo, "root")).toBeNull();
    const notes = t.notes.length;
    vi.useFakeTimers();
    try {
      expect((await service.redeem(t.paseo, "a", "root")).continued).toBe(true);
      expect(required(t.sent.at(-1)).id).toBe("root");
      expect(t.notes.slice(notes).some(({ row }) => row.detail?.includes("continues in"))).toBe(false);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("fails over automatically once the tab its task moved to is archived", async () => {
    const t = await setup();
    const service = t.service();
    const b = required((await service.setAgentAccount(t.paseo, "root", "b")).continuedIn);
    required(t.agents.get(b.agentId)).archivedAt = "2026-10-02T00:00:00Z";
    await service.onTurnEnded(
      { agent: t.agents.get("root"), turnId: "limit-turn", outcome: { kind: "failed" } } as never,
      { paseo: t.paseo } as never,
    );
    expect(required((await t.store.read()).accounts[0]).limitedUntil).not.toBeNull();
    expect(t.send).toHaveBeenCalledTimes(2);
    expect(["root", b.agentId]).not.toContain(required(t.sent.at(-1)).id);
    expect(t.notes.some(({ agentId, row }) => agentId === "root" && row.outcome === "stayed")).toBe(false);
  });

  it("resumes after a reset when an automatic hand-off couldn't create its tab", async () => {
    const t = await setup();
    const service = t.service();
    t.create.mockRejectedValueOnce(new Error("creation failed"));
    await service.onTurnEnded(
      { agent: t.agents.get("root"), turnId: "limit-turn", outcome: { kind: "failed" } } as never,
      { paseo: t.paseo } as never,
    );
    expect(required((await t.store.read()).continuations.root).pending?.stage).toBe("creating");
    expect(t.notes.some(({ agentId, row }) => agentId === "root" && row.detail?.includes("creation failed"))).toBe(
      true,
    );
    expect(await t.manager.continuesElsewhere(t.paseo, "root")).toBeNull();
    const notes = t.notes.length;
    vi.useFakeTimers();
    try {
      expect((await service.redeem(t.paseo, "a", "root")).continued).toBe(true);
      expect(required(t.sent.at(-1)).id).toBe("root");
      expect(t.notes.slice(notes).some(({ row }) => row.detail?.includes("continues in"))).toBe(false);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(["rejected", "checked"])(
    "fails over again after an automatic hand-off's creation was %s",
    async (failure) => {
      const t = await setup();
      const service = t.service();
      const create = required(t.create.getMockImplementation());
      if (failure === "rejected") t.create.mockRejectedValueOnce(new Error("creation failed"));
      else {
        // The tab is made, but its account is disabled before the prompt can go.
        t.create.mockImplementationOnce(async (request) => {
          await create(request);
          await t.store.update((draft) => {
            required(draft.accounts[1]).disabled = true;
          });
        });
      }
      const limit = { agent: t.agents.get("root"), outcome: { kind: "failed" } };
      await service.onTurnEnded({ ...limit, turnId: "limit-1" } as never, { paseo: t.paseo } as never);
      expect(t.send).not.toHaveBeenCalled();
      expect(await t.manager.continuesElsewhere(t.paseo, "root")).toBeNull();
      await service.onTurnEnded({ ...limit, turnId: "limit-2" } as never, { paseo: t.paseo } as never);
      expect(t.send).toHaveBeenCalledTimes(1);
      const next = required(t.created.at(-1)?.agentId);
      expect(required(t.sent[0]).id).toBe(next);
      expect(required((await t.store.read()).bindings[next]).accountId).toBe(failure === "rejected" ? "b" : "c");
      expect(required((await t.store.read()).continuations.root).pending).toBeUndefined();
      expect((await t.manager.continuesElsewhere(t.paseo, "root"))?.agentId).toBe(next);
    },
  );

  it("doesn't let an archived destination of an unconfirmed send hold the task", async () => {
    const t = await setup();
    const service = t.service();
    const b = await t.switchTo("root", "b");
    t.send.mockRejectedValueOnce(new Error("disconnected"));
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/disconnected/);
    expect((await t.manager.continuesElsewhere(t.paseo, b.agentId))?.agentId).toBe("root");
    required(t.agents.get("root")).archivedAt = "2026-10-02T00:00:00Z";
    expect(await t.manager.continuesElsewhere(t.paseo, b.agentId)).toBeNull();
    await service.onTurnEnded(
      { agent: t.agents.get(b.agentId), turnId: "limit-turn", outcome: { kind: "failed" } } as never,
      { paseo: t.paseo } as never,
    );
    expect(t.send).toHaveBeenCalledTimes(3);
    expect(["root", b.agentId]).not.toContain(required(t.sent.at(-1)).id);
    expect(required((await t.store.read()).continuations.root).pending).toBeUndefined();
  });

  it("prunes a finished task whose last hand-off never created its tab", async () => {
    const t = await setup();
    const service = t.service();
    t.create.mockRejectedValueOnce(new Error("creation failed"));
    await expect(t.switchTo("root", "b")).rejects.toThrow(/creation failed/);
    required(t.agents.get("root")).archivedAt = "2026-10-02T00:00:00Z";
    await (service as unknown as { prune(paseo: PaseoApi): Promise<void> }).prune(t.paseo);
    expect((await t.store.read()).continuations.root).toBeUndefined();
  });

  it("records a limit even when looking up the task's other tabs fails", async () => {
    const t = await setup();
    const service = t.service();
    const b = required((await service.setAgentAccount(t.paseo, "root", "b")).continuedIn);
    const ref = t.paseo.agents.ref;
    t.paseo.agents.ref = ((id: string) =>
      id === b.agentId
        ? {
            ...ref(id),
            refresh: async () => {
              throw new Error("daemon unreachable");
            },
          }
        : ref(id)) as typeof ref;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await service.onTurnEnded(
        { agent: t.agents.get("root"), turnId: "limit-turn", outcome: { kind: "failed" } } as never,
        { paseo: t.paseo } as never,
      );
      expect(required((await t.store.read()).accounts[0]).limitedUntil).not.toBeNull();
      expect(
        error.mock.calls.some(([line]) => String(line).includes("could not find where root's task continues")),
      ).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it("allows an explicit retry after an uncertain destination was deleted", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.send.mockRejectedValueOnce(new Error("disconnected"));
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/disconnected/);
    t.agents.delete("root");
    t.timelines.delete("root");
    expect((await t.switchTo(b.agentId, "a")).agentId).not.toBe("root");
    expect(required(t.sent.at(-1)).text).toContain("Repair the build");
  });

  it("stops on a gap in the first timeline page even when older pages are available", async () => {
    const t = await setup();
    const read = required(t.refetch.getMockImplementation());
    t.refetch.mockImplementationOnce(async (...args) => ({ ...(await read(...args)), gap: true, hasOlder: true }));
    await expect(t.switchTo("root", "b")).rejects.toThrow(/history has a gap/);
    expect(t.send).not.toHaveBeenCalled();
  });

  it("rechecks the destination binding after collecting its update", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    const read = required(t.refetch.getMockImplementation());
    t.refetch.mockImplementationOnce(async (...args) => {
      await t.store.update((draft) => {
        required(draft.bindings.root).accountId = "c";
      });
      return read(...args);
    });
    await expect(t.switchTo(b.agentId, "a")).rejects.toThrow(/changed during the handoff/);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("stops if the account becomes unavailable while creating its tab, then reuses that unstarted tab", async () => {
    const t = await setup();
    const create = required(t.create.getMockImplementation());
    t.create.mockImplementationOnce(async (request) => {
      await create(request);
      await t.store.update((draft) => {
        required(draft.accounts[1]).disabled = true;
      });
    });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/changed while its tab was being created/);
    expect(t.send).not.toHaveBeenCalled();
    const reserved = required(t.created[0]).agentId;
    await t.store.update((draft) => {
      required(draft.accounts[1]).disabled = false;
    });
    expect((await t.switchTo("root", "b")).agentId).toBe(reserved);
    expect(t.created).toHaveLength(1);
  });

  it("waits for a new tab that is still initializing after creation", async () => {
    const t = await setup();
    let initializing!: () => void;
    const observed = new Promise<void>((resolve) => {
      initializing = resolve;
    });
    const ref = t.paseo.agents.ref.bind(t.paseo.agents);
    const mock = vi.spyOn(t.paseo.agents, "ref").mockImplementation((id) => {
      const handle = ref(id);
      return {
        ...handle,
        async refresh() {
          const result = await handle.refresh();
          if (result?.agent?.status === "initializing") initializing();
          return result;
        },
      };
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const create = required(t.create.getMockImplementation());
      t.create.mockImplementationOnce(async (request) => {
        await create(request);
        const agent = required(t.agents.get(required(request.agentId)));
        agent.status = "initializing";
        setTimeout(() => {
          agent.status = "idle";
        }, 400);
      });
      const switching = t.switchTo("root", "b");
      await observed;
      expect(t.sent).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(600);
      const b = await switching;
      expect(t.sent).toHaveLength(1);
      expect(required(t.sent[0]).id).toBe(b.agentId);
      expect(required((await t.store.read()).continuations.root).pending).toBeUndefined();
    } finally {
      mock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("doesn't send a handoff when creation opened the target on a different account", async () => {
    const t = await setup();
    const create = required(t.create.getMockImplementation());
    t.create.mockImplementationOnce(async (request) => {
      await create(request);
      await t.store.update((draft) => {
        required(draft.sessions[required(request.agentId)]).accountId = "c";
      });
    });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/changed while its tab was being created/);
    expect(t.send).not.toHaveBeenCalled();
  });

  it.each(["message", "workspace"])("doesn't take over a reserved tab changed by a %s before retry", async (change) => {
    const t = await setup();
    const create = required(t.create.getMockImplementation());
    t.create.mockImplementationOnce(async (request) => {
      await create(request);
      throw new Error("lost create reply");
    });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/lost create reply/);
    const id = required(t.created[0]?.agentId);
    if (change === "message") t.add(id, { type: "user_message", text: "A new task in this tab." });
    else required(t.agents.get(id)).workspaceId = "another-workspace";
    await expect(t.switchTo("root", "b")).rejects.toThrow(/archive it before retrying/);
    expect(t.send).not.toHaveBeenCalled();
    expect(t.created).toHaveLength(1);
  });

  it("adopts an older destination when the first switch after upgrade starts in the original tab", async () => {
    const t = await setup();
    const list = vi.spyOn(t.paseo.agents, "list");
    t.addAgent("legacy-b", { labels: { "zerosub.continued-from": "root" } });
    await t.store.update((draft) => {
      draft.bindings["legacy-b"] = { accountId: "b", source: "thread", at: "now" };
    });
    expect((await t.switchTo("root", "b")).agentId).toBe("legacy-b");
    expect(t.created).toHaveLength(0);
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ filter: { includeArchived: true, workspaceId: "workspace-1" } }),
    );
  });

  it("paginates updates so early user corrections in a busy interval are not lost", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    t.add(b.agentId, { type: "user_message", text: "Do not publish anything." });
    for (let i = 0; i < 510; i++) t.add(b.agentId, { type: "assistant_message", text: `Progress ${i}` });
    await t.switchTo(b.agentId, "a");
    expect(required(t.sent.at(-1)).text).toContain("Do not publish anything");
    expect(t.refetch.mock.calls.some(([, options]) => options.direction === "before")).toBe(true);
  });

  it("leaves an existing task alone when the next adoption page is unreachable", async () => {
    const t = await setup();
    vi.spyOn(t.paseo.agents, "list").mockResolvedValue({ entries: [], pageInfo: { hasMore: true } } as never);
    await expect(t.switchTo("root", "b")).rejects.toThrow("Couldn't find all existing continuation tabs.");
    expect(t.create).not.toHaveBeenCalled();
    expect((await t.store.read()).continuations.root).toBeUndefined();
  });

  it("conservatively rereads a replaced timeline epoch", async () => {
    const t = await setup();
    const b = await t.switchTo("root", "b");
    await t.switchTo(b.agentId, "a");
    t.epochs.set("root", "epoch-2");
    t.timelines.set("root", []);
    t.add("root", { type: "user_message", text: "Replacement history with a newer instruction." });
    await t.switchTo("root", "b");
    expect(required(t.sent.at(-1)).text).toContain("Replacement history with a newer instruction");
  });

  it("adopts the existing continuation label on older state without merging unrelated tasks", async () => {
    const t = await setup();
    t.addAgent("legacy-b", { labels: { "zerosub.continued-from": "root" } });
    t.add("legacy-b", {
      type: "user_message",
      text: "This task is continuing from an earlier Codex session that stopped because a limit. OLD FULL COPY",
    });
    t.add("legacy-b", { type: "assistant_message", text: "Work since the legacy handoff." });
    await t.store.update((draft) => {
      draft.bindings["legacy-b"] = { accountId: "b", source: "user", at: "now" };
    });
    expect((await t.switchTo("legacy-b", "a")).agentId).toBe("root");
    expect(t.created).toHaveLength(0);
    expect(required(t.sent.at(-1)).text).toContain("Work since the legacy handoff");
    expect(required(t.sent.at(-1)).text).not.toContain("OLD FULL COPY");
    expect(salvageState({ accounts: [], bindings: {}, sessions: {} }).state.continuations).toEqual({});
  });
});

describe("Codex continuations of a sub-agent", () => {
  const PARENT = "paseo.parent-agent-id";
  const FROM = "subscriptions.continued-from";

  /** Makes root a sub-agent of a lead agent with a task and a ChatGPT tab of its own. */
  async function withLead(t: Awaited<ReturnType<typeof setup>>) {
    required(t.agents.get("root")).labels = { [PARENT]: "lead" };
    t.addAgent("lead", { title: "Lead the release" });
    t.add("lead", { type: "user_message", text: "Split the release work between sub-agents." });
    await t.store.update((draft) => {
      draft.bindings.lead = { accountId: "a", source: "thread", at: "now" };
      draft.sessions.lead = { accountId: "a", family: "codex", openedAt: "now" };
    });
  }

  it("creates its new tab under the same parent, and keeps the two tasks apart", async () => {
    const t = await setup();
    await withLead(t);
    const b = await t.switchTo("root", "b");
    expect(required(t.created[0]).labels).toEqual({ [FROM]: "root", [PARENT]: "lead" });
    // The lead has no parent, so its own continuation gets none.
    const lead = await t.switchTo("lead", "c");
    expect(required(t.created[1]).labels).toEqual({ [FROM]: "lead" });
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    expect(t.created).toHaveLength(2);
    const { continuations } = await t.store.read();
    expect(Object.keys(required(continuations.root).members).sort()).toEqual(["root", b.agentId].sort());
    expect(Object.keys(required(continuations.lead).members).sort()).toEqual(["lead", lead.agentId].sort());
  });

  it("creates it under the tab where the parent's own task carries on", async () => {
    const t = await setup();
    await withLead(t);
    const lead = await t.switchTo("lead", "c");
    const b = await t.switchTo("root", "b");
    expect(required(t.created.at(-1)).labels).toEqual({ [FROM]: "root", [PARENT]: lead.agentId });
    // Typing in the lead's first tab takes its task back there, so the next tab goes under it.
    t.add("lead", { type: "user_message", text: "Back here: hold the release." });
    const c = await t.switchTo(b.agentId, "c");
    expect(t.created.at(-1)).toMatchObject({ agentId: c.agentId, labels: { [FROM]: b.agentId, [PARENT]: "lead" } });
  });

  it("goes back to the parent itself once the tab its task moved to is archived", async () => {
    const t = await setup();
    await withLead(t);
    const lead = await t.switchTo("lead", "c");
    required(t.agents.get(lead.agentId)).archivedAt = "2026-10-02T00:00:00Z";
    await t.switchTo("root", "b");
    expect(required(t.created.at(-1)).labels).toEqual({ [FROM]: "root", [PARENT]: "lead" });
  });

  it.each(["archived", "deleted"])("creates it without a parent when the parent is %s", async (reason) => {
    const t = await setup();
    await withLead(t);
    if (reason === "archived") required(t.agents.get("lead")).archivedAt = "2026-10-02T00:00:00Z";
    else t.agents.delete("lead");
    await t.switchTo("root", "b");
    expect(required(t.created[0]).labels).toEqual({ [FROM]: "root" });
  });

  it("follows a parent that Paseo Subscriptions continued on the other provider", async () => {
    const t = await setup();
    await withLead(t);
    t.addAgent("old-fork", { provider: "claude", labels: { [FROM]: "lead" }, archivedAt: "2026-10-02T00:00:00Z" });
    t.addAgent("lead-on-claude", { provider: "claude", labels: { [FROM]: "lead" } });
    await t.switchTo("root", "b");
    expect(required(t.created[0]).labels).toEqual({ [FROM]: "root", [PARENT]: "lead-on-claude" });
  });

  it("keeps the original parent if its OpenCode fork moved to another workspace", async () => {
    const t = await setup();
    await withLead(t);
    t.addAgent("lead-on-opencode", {
      provider: "opencode",
      labels: { [FROM]: "lead" },
      workspaceId: "another-workspace",
    });
    await t.switchTo("root", "b");
    expect(required(t.created[0]).labels).toEqual({ [FROM]: "root", [PARENT]: "lead" });
  });

  it("stops at a loop in the continuation records", async () => {
    const t = await setup();
    await withLead(t);
    required(t.agents.get("lead")).labels = { [FROM]: "lead-on-claude" };
    t.addAgent("lead-on-claude", { provider: "claude", labels: { [FROM]: "lead" } });
    // Lookups wait on the daemon like real ones, so an endless walk times out instead of starving the test's timer.
    const ref = t.paseo.agents.ref;
    t.paseo.agents.ref = ((id: string) => ({
      ...ref(id),
      refresh: () => new Promise((resolve) => setImmediate(resolve)).then(() => ref(id).refresh()),
    })) as typeof ref;
    await t.switchTo("root", "b");
    expect(required(t.created[0]).labels).toEqual({ [FROM]: "root", [PARENT]: "lead" });
  });

  it("goes ahead without a parent when the parent can't be looked up", async () => {
    const t = await setup();
    await withLead(t);
    const ref = t.paseo.agents.ref;
    t.paseo.agents.ref = ((id: string) =>
      id === "lead"
        ? {
            ...ref(id),
            refresh: async () => {
              throw new Error("daemon unreachable");
            },
          }
        : ref(id)) as typeof ref;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const b = await t.switchTo("root", "b");
      expect(required(t.created[0]).labels).toEqual({ [FROM]: "root" });
      expect(required(t.sent.at(-1)).id).toBe(b.agentId);
      expect(error.mock.calls.some(([line]) => String(line).includes("couldn't look up the parent of root"))).toBe(
        true,
      );
    } finally {
      error.mockRestore();
    }
  });

  it.each(["archived", "continued in another tab"])(
    "keeps the parent a failed creation reserved when the parent is %s before the retry",
    async (change) => {
      const t = await setup();
      await withLead(t);
      // As in Paseo, a creation is recorded under its key before it runs, and a retry must repeat it exactly.
      const create = required(t.create.getMockImplementation());
      const recorded = new Map<string, string>();
      let failNext = true;
      t.create.mockImplementation(async (request) => {
        const fingerprint = JSON.stringify(request);
        if (
          recorded.has(required(request.idempotencyKey)) &&
          recorded.get(required(request.idempotencyKey)) !== fingerprint
        )
          throw new Error("agent_request_key_conflict");
        recorded.set(required(request.idempotencyKey), fingerprint);
        if (failNext && request.labels?.[FROM] === "root") {
          failNext = false;
          throw new Error("creation failed");
        }
        await create(request);
      });
      await expect(t.switchTo("root", "b")).rejects.toThrow(/creation failed/);
      expect(required((await t.store.read()).continuations.root).pending).toMatchObject({
        stage: "creating",
        parent: "lead",
      });
      // A new creation wouldn't use the lead now, but this one already has.
      if (change === "archived") required(t.agents.get("lead")).archivedAt = "2026-10-02T00:00:00Z";
      else await t.switchTo("lead", "c");
      const b = await t.switchTo("root", "b");
      expect(required(t.created.find((request) => request.agentId === b.agentId)).labels).toEqual({
        [FROM]: "root",
        [PARENT]: "lead",
      });
      expect(required((await t.store.read()).continuations.root).pending).toBeUndefined();
    },
  );

  it("reserves a new agent once the source changed after a failed creation", async () => {
    const t = await setup();
    const create = required(t.create.getMockImplementation());
    const recorded = new Map<string, string>();
    let failNext = true;
    t.create.mockImplementation(async (request) => {
      const key = required(request.idempotencyKey);
      const fingerprint = JSON.stringify(request);
      if ((recorded.get(key) ?? fingerprint) !== fingerprint) throw new Error("agent_request_key_conflict");
      recorded.set(key, fingerprint);
      if (failNext) {
        failNext = false;
        throw new Error("creation failed");
      }
      await create(request);
    });
    await expect(t.switchTo("root", "b")).rejects.toThrow(/creation failed/);
    const reserved = required(required((await t.store.read()).continuations.root).pending).agentId;
    required(t.agents.get("root")).title = "Renamed since";
    await expect(t.switchTo("root", "b")).rejects.toThrow(/task changed since .* Try again\./);
    const b = await t.switchTo("root", "b");
    expect(b.agentId).not.toBe(reserved);
    expect(t.created).toHaveLength(1);
    expect(t.sent).toHaveLength(1);
    expect(required((await t.store.read()).continuations.root).pending).toBeUndefined();
  });

  let nextMessage = 0;
  function agentMessage(
    text: string,
    options: { event?: string; id?: string; title?: string; legacy?: boolean } = {},
  ): AgentTimelineItem {
    const { event = "message", id = "lead", title = "Lead the release", legacy = false } = options;
    return {
      type: "tool_call",
      callId: `paseo-agent-message:${id}-${++nextMessage}`,
      name: "agent_message",
      status: "completed",
      error: null,
      ...(!legacy
        ? {
            agentMessage: {
              event,
              sender: { id, ...(title ? { title } : {}) },
              text,
            },
          }
        : {}),
      detail: { type: "plain_text", text, icon: "bot" },
    } as AgentTimelineItem;
  }

  function heartbeat(text: string): AgentTimelineItem {
    return {
      type: "tool_call",
      callId: "paseo-system:nightly-check",
      name: "heartbeat",
      status: "completed",
      error: null,
      detail: { type: "plain_text", text, icon: "sparkles" },
    } as AgentTimelineItem;
  }

  it("continues a sub-agent whose instructions came only from its orchestrator, across tabs and fallback", async () => {
    const t = await setup();
    await withLead(t);
    // Paseo projects agent-to-agent prompts as tool_call items and leaves lastUserMessageAt null.
    t.timelines.set("root", []);
    required(t.agents.get("root")).lastUserMessageAt = null;
    t.add("root", agentMessage("Implement the parser for the new wire format."));
    t.add("root", { type: "assistant_message", text: "Lexer is done; parser AST next." });

    const b = await t.switchTo("root", "b");
    const firstHandoff = required(t.sent.at(-1)).text;
    expect(firstHandoff).toContain(
      "<user-updates>\nFrom Lead the release (lead):\nImplement the parser for the new wire format.\n</user-updates>",
    );
    expect(firstHandoff).toContain(
      "<progress-updates>\nAssistant: Lexer is done; parser AST next.\n</progress-updates>",
    );
    expect(firstHandoff).not.toContain("[agent_message]");

    t.add(b.agentId, agentMessage("Skip benchmarks; only unit tests."));
    t.add(b.agentId, { type: "assistant_message", text: "Unit tests added." });
    expect((await t.switchTo(b.agentId, "a")).agentId).toBe("root");
    const returnHandoff = required(t.sent.at(-1)).text;
    expect(returnHandoff).toContain(
      "<user-updates>\nFrom Lead the release (lead):\nSkip benchmarks; only unit tests.\n</user-updates>",
    );
    expect(returnHandoff).toContain("<progress-updates>\nAssistant: Unit tests added.\n</progress-updates>");
    expect(returnHandoff).not.toContain("Implement the parser for the new wire format.");

    // If the original tab is gone, switching from B to a fresh C keeps the earlier handoff as origin.
    t.agents.delete("root");
    await t.switchTo(b.agentId, "c");
    const fallbackHandoff = required(t.sent.at(-1)).text;
    expect(fallbackHandoff).toContain("Implement the parser for the new wire format.");
    expect(fallbackHandoff).toContain("Skip benchmarks; only unit tests.");
  });

  it("reads legacy agent_message envelopes without provenance and scheduled heartbeat prompts", async () => {
    const t = await setup();
    t.timelines.set("root", []);
    required(t.agents.get("root")).lastUserMessageAt = null;
    t.add("root", agentMessage("Audit the migration scripts.", { legacy: true }));
    t.add("root", { type: "assistant_message", text: "Checked 3 of 5 scripts." });
    await t.switchTo("root", "b");
    expect(required(t.sent.at(-1)).text).toContain("<user-updates>\nAudit the migration scripts.\n</user-updates>");

    t.addAgent("scheduled", { lastUserMessageAt: null, title: "Nightly check" });
    await t.store.update((draft) => {
      draft.bindings.scheduled = { accountId: "a", source: "thread", at: "now" };
      draft.sessions.scheduled = { accountId: "a", family: "codex", openedAt: "now" };
    });
    t.add("scheduled", heartbeat("Run the nightly regression check and open a summary."));
    t.add("scheduled", { type: "assistant_message", text: "Suite started." });
    await t.switchTo("scheduled", "b");
    expect(required(t.sent.at(-1)).text).toContain(
      "<user-updates>\nRun the nightly regression check and open a summary.\n</user-updates>",
    );
  });

  it("keeps child finish notifications in progress updates, and still refuses a fresh switch with no task instructions", async () => {
    const t = await setup();
    t.timelines.set("root", []);
    required(t.agents.get("root")).lastUserMessageAt = null;
    t.add("root", agentMessage("   "));
    t.add(
      "root",
      agentMessage("Agent sub-1 (Parser) finished.\n\n<agent-response>\nAll 14 parser tests pass.\n</agent-response>", {
        event: "finished",
        id: "sub-1",
        title: "Parser",
      }),
    );
    await expect(t.switchTo("root", "b")).rejects.toThrow(/Couldn't read the task's instructions/);

    t.add("root", { type: "user_message", text: "Coordinate the parser and CLI changes." });
    await t.switchTo("root", "b");
    const handoff = required(t.sent.at(-1)).text;
    expect(handoff).toContain("<user-updates>\nCoordinate the parser and CLI changes.\n</user-updates>");
    expect(handoff).toContain("[agent_message: finished from Parser (sub-1)]\n  Agent sub-1 (Parser) finished.");
    expect(handoff).toContain("All 14 parser tests pass.");
  });
});

describe("transfer receipts", () => {
  it("matches a receipt whose stored text was recomposed to NFC", () => {
    const messageId = "zerosub-handoff-test";
    const sent = `cafe\u0301 resume\n${transferMarker(messageId)}`;
    const stored = sent.normalize("NFC");
    expect(stored).not.toBe(sent);
    const entry = { item: { type: "user_message" as const, text: stored } };
    expect(matchesTransfer(entry, messageId, sentDigestOf(sent))).toBe(true);
    expect(matchesTransfer(entry, messageId, sentDigestOf("a different prompt"))).toBe(false);
  });
});

describe("ordering merged updates", () => {
  const update = (text: string, timestamp: string, agentId: string, seq: number) => ({
    item: { type: "user_message" as const, text },
    timestamp,
    agentId,
    seq,
  });

  it("breaks equal timestamps by agent then sequence, whatever the read order", () => {
    const same = "2026-01-01T00:00:00.000Z";
    const updates = [
      update("b-late-seq", same, "tab-b", 9),
      update("a", same, "tab-a", 5),
      update("b-early-seq", same, "tab-b", 3),
      update("earlier", "2025-12-31T23:59:59.000Z", "tab-c", 1),
    ];
    const texts = (list: typeof updates) =>
      byTime([...list]).map((entry) => (entry.item.type === "user_message" ? entry.item.text : ""));
    expect(texts(updates)).toEqual(["earlier", "a", "b-early-seq", "b-late-seq"]);
    expect(texts([...updates].reverse())).toEqual(texts(updates));
  });
});

describe("fitting pending instructions", () => {
  it("keeps them all when they fit", () => {
    expect(fitInstructions(["one", "two"])).toBe("one\n\ntwo");
  });

  it("keeps the start and end of one oversized message", () => {
    const text = fitInstructions([`START ${"x".repeat(100_000)} END`], 10_000);
    expect(text.length).toBeLessThanOrEqual(10_000);
    expect(text).toMatch(/^START/);
    expect(text).toMatch(/END$/);
    expect(text).toContain("omitted");
  });

  it("keeps the first and the latest instruction even when the latest alone is too long", () => {
    const text = fitInstructions(["ORIGINAL", "middle", `LATEST ${"y".repeat(50_000)} TAIL`], 10_000);
    expect(text.length).toBeLessThanOrEqual(10_000);
    expect(text).toMatch(/^ORIGINAL/);
    expect(text).toContain("[… 1 earlier instruction omitted to fit this update …]");
    expect(text).not.toContain("middle");
    expect(text).toMatch(/TAIL$/);
  });
});

describe("reading a source's updates", () => {
  it("returns pages in ascending order, skipping the watermark and stopping at a receipt", async () => {
    const epoch = "e1";
    const entry = (seq: number, clientMessageId?: string) => ({
      seqStart: seq,
      seqEnd: seq,
      turnId: "turn",
      item: { type: "user_message", text: `Message ${seq}`, clientMessageId },
    });
    const page = (seq: number, ...entries: ReturnType<typeof entry>[]) => ({
      epoch,
      window: { maxSeq: 10 },
      entries,
      startCursor: { epoch, seq },
      hasOlder: true,
      gap: false,
      staleCursor: false,
    });
    const refetch = vi
      .fn()
      .mockResolvedValueOnce(page(9, entry(9), entry(10)))
      .mockResolvedValueOnce(page(6, entry(6), entry(7, "receipt"), entry(8)));
    const paseo = { agents: { ref: () => ({ timeline: { refetch } }) } } as unknown as PaseoApi;
    const result = await readUpdates(paseo, "source", { epoch, seq: 6 }, "receipt");
    expect(result.mark).toEqual({ epoch, seq: 10 });
    expect(result.entries.map(({ seqEnd }) => seqEnd)).toEqual([7, 8, 9, 10]);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it("refuses older history it can't page instead of treating the scan as complete", async () => {
    // Older rows exist past the watermark, but the page gives no cursor to reach them.
    const page = {
      epoch: "e1",
      window: { maxSeq: 900 },
      hasOlder: true,
      startCursor: null,
      gap: false,
      staleCursor: false,
      entries: [{ item: { type: "user_message", text: "STOP" }, seqStart: 400, seqEnd: 900 }],
    };
    const paseo = { agents: { ref: () => ({ timeline: { refetch: async () => page } }) } } as unknown as PaseoApi;
    await expect(readUpdates(paseo, "source", { epoch: "e1", seq: 5 })).rejects.toThrow(/complete handoff history/);
  });

  it("refuses an older page that overlaps the current page", async () => {
    const page = {
      epoch: "e1",
      window: { maxSeq: 8 },
      hasOlder: true,
      startCursor: { epoch: "e1", seq: 8 },
      gap: false,
      staleCursor: false,
      entries: [{ item: { type: "user_message", text: "STOP" }, seqStart: 8, seqEnd: 8 }],
    };
    const refetch = vi
      .fn()
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ ...page, hasOlder: false });
    const paseo = { agents: { ref: () => ({ timeline: { refetch } }) } } as unknown as PaseoApi;
    await expect(readUpdates(paseo, "source")).rejects.toThrow(/history changed/);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it("refuses to roll back a saved watermark in the same timeline epoch", async () => {
    const page = {
      epoch: "e1",
      window: { maxSeq: 8 },
      hasOlder: false,
      startCursor: null,
      gap: false,
      staleCursor: false,
      entries: [],
    };
    const paseo = { agents: { ref: () => ({ timeline: { refetch: async () => page } }) } } as unknown as PaseoApi;
    await expect(readUpdates(paseo, "source", { epoch: "e1", seq: 10 })).rejects.toThrow(/history changed/);
  });
});
