import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { preferences } from "../../shared/preferences";
import { required } from "../../shared/required.test-support";
import type { FamilyAdapter, UsageRead } from "../providers/adapter";
import type { FamilyResolver } from "../providers/families";
import { Service } from "../service";
import { MAIN_ACCOUNT_ID, StateStore, type StoredAccount, type StoredState } from "../storage/state";

let root: string;
let previousHome: string | undefined;
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-pool-features-"));
  previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function stored(
  id: string,
  label: string,
  family: "claude" | "pi" = "claude",
  kind: "main" | "managed" = "managed",
  fields: Partial<StoredAccount> = {},
): StoredAccount {
  return {
    id,
    family,
    label,
    autoLabel: false,
    kind,
    home: kind === "main" ? null : join(root, "homes", id),
    email: "private@example.com",
    plan: null,
    organization: null,
    identity: null,
    signedIn: true,
    disabled: false,
    limitedUntil: null,
    limitKind: null,
    limitedAt: null,
    createdAt: "2026-09-23T00:00:00.000Z",
    ...fields,
  } as StoredAccount;
}

const okUsage = (): UsageRead => ({
  fetchedAt: new Date().toISOString(),
  windows: [{ id: "five_hour", label: "5-hour", usedPercent: 10, resetsAt: null }],
  error: null,
  cached: false,
  resets: null,
});

function makeService(store: StateStore) {
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }) },
    providers: {
      listModels: async () => ({
        models: [
          { id: "opus", isSelectable: true },
          { id: "sonnet", isSelectable: true },
          { id: "haiku", isSelectable: true },
        ],
      }),
    },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({
        refresh: async () => ({ agent: null }),
        timeline: { append: async () => undefined, refetch: async () => ({ entries: [] }) },
        setMetadata: async () => undefined,
      }),
    },
  };
  const claude = {
    family: "claude",
    portable: true,
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async () => undefined,
    env: async (home: string | null) => (home ? { CLAUDE_CONFIG_DIR: home } : {}),
    identity: async () => null,
    usage: async () => okUsage(),
  } as unknown as FamilyAdapter;
  const service = new Service({ claude, codex: claude, pi: claude }, store, {
    resolve: async () => ({ claude: "claude" as const }),
  } as unknown as FamilyResolver);
  services.push(service);
  service.setPreferences(preferences.schema.parse({}));
  service.attach(paseo as never);
  return { service, paseo: paseo as never };
}

async function storeWith(state: Partial<StoredState>): Promise<StateStore> {
  const store = new StateStore(join(await mkdtemp(join(root, "state-")), "state.json"));
  await store.update((draft) => Object.assign(draft, state));
  return store;
}

describe("pool operations, activity feed, chained model fallbacks, and backup restore", () => {
  it("runs bulk family actions and refuses pause_non_default on Pi", async () => {
    const main = stored(MAIN_ACCOUNT_ID.claude, "Main", "claude", "main", {
      limitedUntil: new Date(Date.now() + 3_600_000).toISOString(),
      limitKind: "window",
    });
    const work = stored("claude-work", "Work", "claude", "managed", {
      disabled: true,
      limitedUntil: new Date(Date.now() + 3_600_000).toISOString(),
      limitKind: "window",
    });
    const store = await storeWith({
      accounts: [main, work, stored("pi-1", "Pi", "pi", "managed")],
      defaults: { claude: main.id, codex: null, pi: null },
    });
    const { service, paseo } = makeService(store);

    expect(await service.familyAction(paseo, "claude", "clear_limits")).toMatchObject({ changed: 2 });
    let state = await store.read();
    expect(state.accounts.filter((a) => a.family === "claude").every((a) => a.limitedUntil === null)).toBe(true);

    expect(await service.familyAction(paseo, "claude", "enable_all")).toMatchObject({ changed: 1 });
    state = await store.read();
    expect(state.accounts.find((a) => a.id === work.id)?.disabled).toBe(false);

    expect(await service.familyAction(paseo, "claude", "pause_non_default")).toMatchObject({ changed: 1 });
    state = await store.read();
    expect(state.accounts.find((a) => a.id === main.id)?.disabled).toBe(false);
    expect(state.accounts.find((a) => a.id === work.id)?.disabled).toBe(true);

    await expect(service.familyAction(paseo, "pi", "pause_non_default")).rejects.toThrow("can't be disabled");

    // Activity feed captured clear_limits reset events and leaks no email.
    const feed = service.getActivity(20);
    expect(feed.some((event) => event.kind === "reset" && event.reason === "Cleared family limits")).toBe(true);
    expect(JSON.stringify(feed)).not.toContain("private@example.com");
  });

  it("resolves chained multi-rule model fallbacks without looping and records fallback activity", async () => {
    const main = stored(MAIN_ACCOUNT_ID.claude, "Main", "claude", "main", {
      excludedModels: ["opus", "sonnet"],
    });
    const store = await storeWith({
      accounts: [main],
      defaults: { claude: main.id, codex: null, pi: null },
    });
    const { service, paseo } = makeService(store);
    service.setPreferences({
      ...preferences.schema.parse({}),
      autoSwitch: true,
      modelFallbacks: [
        { provider: "claude", from: "opus", to: "sonnet" },
        { provider: "claude", from: "sonnet", to: "haiku" },
      ],
    });

    const chosen = await service.onAgentCreate(
      { config: { provider: "claude", model: "opus" } } as never,
      { paseo } as never,
    );
    expect(chosen?.config.model).toBe("haiku");
    expect(service.getActivity(5)[0]).toMatchObject({
      kind: "fallback",
      family: "claude",
      reason: "Model fallback opus → haiku",
    });

    // Cycle A -> B -> A terminates cleanly instead of hanging and keeps the requested model.
    service.setPreferences({
      ...preferences.schema.parse({}),
      autoSwitch: true,
      modelFallbacks: [
        { provider: "claude", from: "opus", to: "sonnet" },
        { provider: "claude", from: "sonnet", to: "opus" },
      ],
    });
    const cyclic = await service.onAgentCreate(
      { config: { provider: "claude", model: "opus" } } as never,
      { paseo } as never,
    );
    expect(cyclic?.config.model).toBe("opus");
  });

  it("lists and restores registry backups through Service", async () => {
    const main = stored(MAIN_ACCOUNT_ID.claude, "Main", "claude", "main");
    const extra = stored("claude-extra", "Extra", "claude", "managed");
    const store = await storeWith({
      accounts: [main],
      defaults: { claude: main.id, codex: null, pi: null },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await store.update((draft) => {
      draft.accounts.push(extra);
    });
    const { service, paseo } = makeService(store);

    const backups = await service.listBackups();
    const older = required(backups.find((entry) => entry.accountCount === 1));
    expect(older.removedLabels).toEqual(["Extra"]);

    const restored = await service.restoreBackup(paseo, older.name);
    expect(restored).toEqual({ accounts: 1 });
    expect((await store.read()).accounts.map((a) => a.id)).toEqual([main.id]);
  });
});
