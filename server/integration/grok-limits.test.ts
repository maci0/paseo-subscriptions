import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Family } from "../../shared/model";
import type { FamilyAdapter } from "../providers/adapter";
import type { FamilyResolver } from "../providers/families";
import { GrokAdapter } from "../providers/grok";
import type { Reopener } from "../routing/reopen";
import { Service } from "../service";
import { StateStore, type StoredAccount } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";

// A Grok account whose `grok usage --json` reports a full week takes no new agents while another
// Grok account has room, through the real Grok adapter and a stand-in `grok`. Existing Grok
// conversations never move: their encrypted reasoning is bound to the account (docs/limitations.md).

let root: string;
const KEYS = ["HOME", "PASEO_HOME", "GROK_HOME", "GROK_AUTH_PATH", "XAI_API_KEY"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const EARLIER = new Date(Date.now() - 60_000).toISOString();
const WEEK = new Date(Date.now() + 3 * 86_400_000).toISOString();

const homes = () => join(root, "paseo", "paseo-subscriptions", "data", "homes");

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "zerosub-grok-limits-")));
  for (const key of KEYS) delete process.env[key];
  process.env.PASEO_HOME = join(root, "paseo");
  process.env.HOME = join(root, "me");
  process.env.GROK_HOME = join(root, "grok-cli");
  await mkdir(join(root, "me"), { recursive: true });
  await mkdir(join(root, "grok-cli"), { recursive: true });
  await mkdir(join(root, "paseo"), { recursive: true });
  // Prints the account home's canned report, as `grok usage --json` does for its login.
  const grok = join(root, "bin", "grok");
  await mkdir(join(root, "bin"), { recursive: true });
  await writeFile(
    grok,
    '#!/bin/sh\ncase "$1" in\n  usage) cat "$GROK_HOME/usage.json" ;;\n  --version) echo "grok 0.0.0-test" ;;\n  *) exit 1 ;;\nesac\n',
  );
  await chmod(grok, 0o755);
  await writeFile(
    join(root, "paseo", "config.json"),
    JSON.stringify({ agents: { providers: { grok: { extends: "acp", command: [grok, "agent", "stdio"] } } } }),
  );
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function grokAccount(id: string): StoredAccount {
  return {
    id,
    family: "grok",
    label: id,
    autoLabel: false,
    kind: "managed",
    auth: "subscription",
    home: join(homes(), id),
    email: null,
    plan: null,
    organization: null,
    identity: `grok|personal|${id}`,
    signedIn: true,
    disabled: false,
    limitedUntil: null,
    limitKind: null,
    limitedAt: null,
    modelLimits: {},
    createdAt: EARLIER,
  };
}

async function report(id: string, usedPercent: number): Promise<void> {
  await mkdir(join(homes(), id), { recursive: true });
  await writeFile(
    join(homes(), id, "usage.json"),
    JSON.stringify({ status: "ok", plan: "SuperGrok", period: "weekly", usedPercent, resetsAt: WEEK }),
  );
}

const unavailable = (family: "claude" | "codex"): FamilyAdapter => ({
  ...absentPi(),
  family,
  portable: true,
  available: async () => ({ ok: false, detail: "not installed (test)" }),
});

async function setUp() {
  const store = new StateStore(join(root, "paseo", "paseo-subscriptions", "data", "state.json"));
  const full = grokAccount("grok-full");
  const room = grokAccount("grok-room");
  await report(full.id, 100);
  await report(room.id, 20);
  await store.update((draft) => {
    draft.accounts.push(full, room);
    draft.defaults.grok = full.id;
    // An existing conversation on the full account, opened there before.
    draft.bindings.old = { accountId: full.id, source: "thread", at: EARLIER };
    draft.sessions.old = { accountId: full.id, family: "grok", openedAt: EARLIER };
  });
  const adapters: Partial<Record<Family, FamilyAdapter>> = {
    claude: unavailable("claude"),
    codex: unavailable("codex"),
    pi: absentPi(),
    grok: new GrokAdapter(),
  };
  const reopened: string[] = [];
  const service = new Service(
    adapters as Record<Family, FamilyAdapter>,
    store,
    { resolve: async () => ({ grok: "grok" }) } as unknown as FamilyResolver,
    {
      locate: async () => "/usr/local/bin/paseo",
      reopen: async (id: string) => {
        reopened.push(id);
        return { ok: true as const };
      },
    } as unknown as Reopener,
  );
  const agent = (id: string) => ({ id, provider: "grok", status: "idle", labels: {}, archivedAt: null });
  const paseo = {
    agents: {
      ref: (id: string) => ({ refresh: async () => ({ agent: agent(id) }) }),
      list: async () => ({ entries: [{ agent: agent("old") }], pageInfo: { hasMore: false, nextCursor: null } }),
    },
  };
  const open = async (agentId: string, reason: "create" | "resume" | "refresh") => {
    const routed = await service.onSessionOpen(
      { agentId, provider: "grok", reason, purpose: "interactive", env: {} } as never,
      { paseo } as never,
    );
    return { env: routed?.env, accountId: (await store.read()).sessions[agentId]?.accountId };
  };
  return { service, store, open, full, room, paseo, reopened };
}

describe("a Grok account at its weekly limit", () => {
  it("records the limit from `grok usage --json` and sends new agents to another Grok account", async () => {
    const { service, store, open, full, room } = await setUp();
    await service.refreshUsage(full.id, true);
    const limited = (await store.read()).accounts.find((entry) => entry.id === full.id);
    expect(limited).toMatchObject({ limitKind: "window", limitSource: "reading", limitedUntil: WEEK });
    const fresh = await open("new", "create");
    expect(fresh.accountId).toBe(room.id);
    expect(fresh.env).toMatchObject({ GROK_HOME: room.home, GROK_AUTH_PATH: join(room.home ?? "", "auth.json") });
    await service.stop();
  });

  it("never moves an existing Grok conversation off it, on resume, refresh or the periodic check", async () => {
    const { service, store, open, full, paseo, reopened } = await setUp();
    await service.refreshUsage(full.id, true);
    await service.alignSessions(paseo as never);
    expect(reopened).toEqual([]);
    for (const reason of ["resume", "refresh"] as const) {
      const opened = await open("old", reason);
      expect(opened.accountId, reason).toBe(full.id);
      expect(opened.env?.GROK_HOME, reason).toBe(full.home);
    }
    const state = await store.read();
    expect(state.bindings.old?.accountId).toBe(full.id);
    expect(state.defaults.grok).toBe(full.id);
    await service.stop();
  });

  it("takes new agents again once a reading shows room", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { service, open, full } = await setUp();
      await service.refreshUsage(full.id, true);
      expect((await open("first", "create")).accountId).not.toBe(full.id);
      await report(full.id, 30);
      // A fresh limit is trusted for a while, and reads are spaced, before a reading may lift it.
      vi.setSystemTime(Date.now() + 61 * 60_000);
      await service.refreshUsage(full.id, true);
      expect((await open("second", "create")).accountId).toBe(full.id);
      await service.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
