import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageWindow } from "../../shared/model";
import { required } from "../../shared/required.test-support";
import type { FamilyAdapter, LimitHit } from "../providers/adapter";
import type { FamilyResolver } from "../providers/families";
import { Service } from "../service";
import { MAIN_ACCOUNT_ID, StateStore, type StoredState } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";

const MAIN = MAIN_ACCOUNT_ID.claude;
const HELLO = "claude-hello";
const AGENT = "agent-1";

let root: string;
let previousHome: string | undefined;
let previousLaunchers: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-upkeep-"));
  previousHome = process.env.PASEO_HOME;
  previousLaunchers = process.env.ZEROSUB_LAUNCHER_DIR;
  process.env.ZEROSUB_LAUNCHER_DIR = join(root, "launchers");
  process.env.PASEO_HOME = root;
});

afterEach(async () => {
  vi.useRealTimers();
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

const inHours = (hours: number) => new Date(Date.now() + hours * 60 * 60_000).toISOString();

type Seen = { ip: string; country: string | null } | null;

/**
 * A service whose Claude accounts read `windows` as their usage, whose failed turns hit `hit`, and
 * whose requests Anthropic sees come from what `egress` answers.
 */
async function setUp(
  state: Partial<StoredState>,
  options: {
    spacing?: number;
    windows?: () => UsageWindow[] | Promise<UsageWindow[]>;
    hit?: () => LimitHit;
    egress?: (home: string | null) => Promise<Seen>;
  } = {},
) {
  const store = new StateStore(join(root, "state.json"));
  await store.update((draft) => Object.assign(draft, state));
  const adapter = (family: "claude" | "codex"): FamilyAdapter =>
    ({
      family,
      portable: family === "claude",
      usageSpacingMs: options.spacing ?? 0,
      available: async () => ({ ok: true, detail: null }),
      prepareHome: async () => undefined,
      env: async () => ({}),
      identity: async () => null,
      usage: async () => ({
        fetchedAt: new Date().toISOString(),
        windows: (await options.windows?.()) ?? [],
        error: null,
        cached: false,
        resets: null,
      }),
      redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
      login: async () => {
        throw new Error("not in tests");
      },
      logout: async () => undefined,
      detectLimit: (event: { outcome: { kind: string } }) =>
        event.outcome.kind === "failed" ? (options.hit?.() ?? null) : null,
      detectSignOut: () => null,
      ...(family === "claude" && options.egress
        ? { egress: options.egress, proxy: async () => null, setProxy: async () => undefined }
        : {}),
    }) as unknown as FamilyAdapter;
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({
        refresh: async () => null,
        send: async () => undefined,
        timeline: { append: async () => undefined, refetch: async () => ({ entries: [] }) },
      }),
    },
  };
  const service = new Service({ claude: adapter("claude"), codex: adapter("codex"), pi: absentPi() }, store, {
    resolve: async () => ({ claude: "claude" as const }),
  } as unknown as FamilyResolver);
  return { service, store, context: { paseo } as never };
}

it("waits for active upkeep before shutdown returns", async () => {
  const { service } = await setUp({}, {});
  const worker = service as unknown as { tick(): Promise<void>; runUpkeep(): Promise<void> };
  let release!: () => void;
  worker.runUpkeep = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  const running = worker.tick();
  const stopped = vi.fn();
  const shutdown = service.stop().then(stopped);
  await Promise.resolve();
  expect(stopped).not.toHaveBeenCalled();
  release();
  await Promise.all([running, shutdown]);
  expect(stopped).toHaveBeenCalledOnce();
});

it("deletes homes past their week in the trash, at startup and once a day", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const trash = join(root, "paseo-subscriptions", "data", "trash");
  const day = 24 * 60 * 60_000;
  const trashed = async (daysAgo: number) => {
    const name = `claude-${daysAgo}--${new Date(start - daysAgo * day).toISOString().replace(/[:.]/g, "-")}`;
    await mkdir(join(trash, name), { recursive: true });
    return name;
  };
  await trashed(8);
  const recent = await trashed(6.5);
  const { service } = await setUp({}, {});
  const tick = () => (service as unknown as { tick(): Promise<void> }).tick();
  try {
    await tick();
    await vi.waitFor(async () => expect(await readdir(trash)).toEqual([recent]));
    vi.setSystemTime(start + day);
    await tick();
    await vi.waitFor(async () => expect(await readdir(trash)).toEqual([]));
  } finally {
    await service.stop();
  }
});

describe("usage readings", () => {
  const accounts = () => [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never;
  const window = (id: string, label: string, usedPercent: number, resetsAt: string): UsageWindow => ({
    id,
    label,
    usedPercent,
    resetsAt,
  });
  const limitedUntil = async (store: StateStore) =>
    (await store.read()).accounts.find((entry) => entry.id === HELLO)?.limitedUntil ?? null;

  it("waits for provider spacing and the account's refresh interval before scheduling another read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const { service } = await setUp({ accounts: accounts() }, { spacing: 600_000 });
    const worker = service as unknown as { tick(): Promise<void> };
    try {
      await worker.tick();
      const refresh = vi.spyOn(service, "refreshUsage");
      vi.setSystemTime(start + 360_000);
      await worker.tick();
      expect(refresh).not.toHaveBeenCalled();
      vi.setSystemTime(start + 600_000);
      await worker.tick();
      expect(refresh).toHaveBeenCalledExactlyOnceWith(MAIN);
    } finally {
      await service.stop();
    }
  });

  it("goes on after the host's clock was set back, and leaves a sign-in under way alone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const { service } = await setUp({ accounts: accounts() }, { spacing: 600_000 });
    const worker = service as unknown as {
      tick(): Promise<void>;
      logins: Map<string, unknown>;
      cancelLogin(id: string): Promise<void>;
    };
    try {
      await worker.tick();
      const refresh = vi.spyOn(service, "refreshUsage");
      const cancel = vi.spyOn(worker, "cancelLogin").mockResolvedValue(undefined);
      worker.logins.set("login", { family: "claude", view: { startedAt: new Date(start).toISOString() } });
      vi.setSystemTime(start - 8 * 3_600_000);
      await worker.tick();
      expect(refresh).toHaveBeenCalledWith(MAIN);
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      worker.logins.clear();
      await service.stop();
    }
  });

  it("polls a disabled account only after recent activity and still lets it refresh manually", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const egress = vi.fn(async (_home: string | null) => null);
    const windows = vi.fn(() => []);
    const { service, store, context } = await setUp(
      {
        accounts: accounts(),
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: new Date(start).toISOString() } },
      },
      { egress, windows },
    );
    const tick = () => (service as unknown as { tick(): Promise<void> }).tick();
    const refresh = vi.spyOn(service, "refreshUsage");
    const home = account(HELLO, "hello", "managed").home;
    try {
      await store.update((draft) => {
        required(draft.accounts.find((entry) => entry.id === HELLO)).disabled = true;
      });
      await tick();
      await vi.waitFor(() => expect(egress).toHaveBeenCalledWith(null));
      expect(refresh).not.toHaveBeenCalledWith(HELLO);
      expect(egress).not.toHaveBeenCalledWith(home);
      await vi.waitFor(() => expect(windows).toHaveBeenCalledOnce());
      await service.refreshUsage(HELLO, true);
      expect(windows).toHaveBeenCalledTimes(2);

      vi.setSystemTime(start + 4 * 60_000);
      await service.onTurnStarted({ id: AGENT, provider: "claude" }, context);
      await tick();
      await vi.waitFor(() => expect(egress).toHaveBeenCalledWith(home));
      expect(refresh).toHaveBeenCalledWith(HELLO);
    } finally {
      await service.stop();
    }
  });

  it("don't take an account out when only one model's weekly window is full", async () => {
    const { service, store } = await setUp(
      { accounts: accounts() },
      {
        windows: () => [
          window("five_hour", "5-hour", 40, inHours(2)),
          window("seven_day", "Weekly", 70, inHours(100)),
          window("seven_day_opus", "Weekly · Opus", 100, inHours(100)),
          window("weekly_fable", "Weekly · Fable", 100, inHours(100)),
        ],
      },
    );
    await service.refreshUsage(HELLO, true);
    expect(await limitedUntil(store)).toBeNull();
  });

  it("take an account out when one of its own windows is full", async () => {
    const resetsAt = inHours(2);
    const { service, store } = await setUp(
      { accounts: accounts() },
      {
        windows: () => [window("five_hour", "5-hour", 100, resetsAt), window("seven_day", "Weekly", 70, inHours(100))],
      },
    );
    await service.refreshUsage(HELLO, true);
    expect(await limitedUntil(store)).toBe(resetsAt);
  });

  it("keeps the budget limit a turn hit while a full usage reading was pending", async () => {
    let read!: (windows: UsageWindow[]) => void;
    const pending = new Promise<UsageWindow[]>((resolve) => (read = resolve));
    const windows = vi.fn(() => pending);
    const resetsAt = inHours(24);
    const { service, store, context } = await setUp(
      {
        accounts: accounts(),
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } },
      },
      { windows, hit: () => ({ kind: "budget", resetsAt, message: "You're out of extra usage" }) },
    );
    try {
      const refresh = service.refreshUsage(HELLO, true);
      await vi.waitFor(() => expect(windows).toHaveBeenCalledOnce());
      await service.onTurnEnded(
        { agent: { id: AGENT, provider: "claude" }, turnId: "t", outcome: { kind: "failed" } } as never,
        context,
      );
      read([window("five_hour", "5-hour", 100, inHours(2))]);
      await refresh;
      expect((await store.read()).accounts.find((entry) => entry.id === HELLO)).toMatchObject({
        limitedUntil: resetsAt,
        limitKind: "budget",
        limitSource: "turn",
      });
    } finally {
      read([]);
      await service.stop();
    }
  });

  it("time a limit a turn hit by the account's own window, not by a full model window that resets later", async () => {
    const resetsAt = inHours(2);
    const { service, store, context } = await setUp(
      {
        accounts: accounts(),
        defaults: { claude: HELLO, codex: null, pi: null },
        sessions: { [AGENT]: { accountId: HELLO, family: "claude", openedAt: "2026-09-23T07:00:00.000Z" } },
      },
      {
        windows: () => [
          window("five_hour", "5-hour", 100, resetsAt),
          window("seven_day_opus", "Weekly · Opus", 100, inHours(100)),
        ],
        hit: () => ({ kind: "window", resetsAt: null, message: "You've hit your session limit" }),
      },
    );
    await service.onTurnEnded(
      {
        agent: { id: AGENT, provider: "claude" },
        turnId: "t",
        outcome: { kind: "failed", error: { message: "limit" } },
      } as never,
      context,
    );
    expect(await limitedUntil(store)).toBe(resetsAt);
  });
});

describe("the address Anthropic sees an account's requests come from", () => {
  const accounts = () => [account(MAIN, "marketing", "main"), account(HELLO, "hello", "managed")] as never;

  it("is checked at once and then every half hour for each signed-in Claude account, and a failed check keeps the last address", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T12:00:00Z"));
    let answer: () => Promise<Seen> = async () => ({ ip: "203.0.113.7", country: "US" });
    const egress = vi.fn((_home: string | null) => answer());
    const { service, context } = await setUp({ accounts: accounts() }, { egress });
    const tick = () => (service as unknown as { tick(): Promise<void> }).tick();
    const seen = async () =>
      (await service.view((context as { paseo: never }).paseo)).accounts.find((entry) => entry.id === HELLO)?.egress;
    try {
      const first = tick();
      expect(tick()).toBe(first);
      await first;
      await vi.waitFor(async () =>
        expect(await seen()).toEqual({
          ip: "203.0.113.7",
          country: "US",
          checkedAt: "2026-10-28T12:00:00.000Z",
          error: null,
        }),
      );
      expect(egress).toHaveBeenCalledTimes(2);

      vi.setSystemTime(new Date("2026-10-28T12:29:00Z"));
      await tick();
      expect(egress).toHaveBeenCalledTimes(2);

      answer = async () => {
        throw new Error("Proxy connection failed: connect ECONNREFUSED 127.0.0.1:7897");
      };
      vi.setSystemTime(new Date("2026-10-28T12:30:00Z"));
      await tick();
      await vi.waitFor(async () =>
        expect(await seen()).toEqual({
          ip: "203.0.113.7",
          country: "US",
          checkedAt: "2026-10-28T12:00:00.000Z",
          error: "Proxy connection failed: connect ECONNREFUSED 127.0.0.1:7897",
        }),
      );
    } finally {
      await service.stop();
    }
  });

  it("is checked again as soon as the account's proxy changes, and isn't shown once its requests go elsewhere first", async () => {
    let answer: Seen = { ip: "203.0.113.7", country: "US" };
    const egress = vi.fn(async (_home: string | null) => answer);
    const { service, context } = await setUp({ accounts: accounts() }, { egress });
    const seen = async () =>
      (await service.view((context as { paseo: never }).paseo)).accounts.find((entry) => entry.id === HELLO)?.egress ??
      null;
    try {
      await (service as unknown as { tick(): Promise<void> }).tick();
      await vi.waitFor(async () => expect((await seen())?.ip).toBe("203.0.113.7"));
      answer = null;
      await service.setProxy(HELLO, "http://127.0.0.1:2020");
      await vi.waitFor(async () => expect(await seen()).toBeNull());
      expect(egress).toHaveBeenCalledTimes(3);
    } finally {
      await service.stop();
    }
  });
});
