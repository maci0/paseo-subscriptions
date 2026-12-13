import { required } from "../../shared/required.test-support";
import { mkdir, mkdtemp, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FamilyAdapter, LoginHandle } from "../providers/adapter";
import type { FamilyResolver } from "../providers/families";
import { ProgressEmitter } from "../providers/adapter";
import type { Reopener } from "../routing/reopen";
// biome-ignore lint/performance/noNamespaceImport: vi.spyOn needs the real module namespace to intercept saveReadings.
import * as readings from "../usage/readings";
import { Service } from "../service";
import { StateStore, type StoredState } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";

let root: string;
let previousHome: string | undefined;
/** Services created by this test, stopped at teardown. */
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-cleanup-"));
  previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  // Stop before restoring PASEO_HOME so pending readings stay in the test folder.
  await Promise.all(services.splice(0).map((service) => service.stop()));
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const homes = () => join(root, "paseo-subscriptions", "data", "homes");
const home = (name: string) => join(homes(), name);
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** A sign-in that ends however the test says. */
class FakeLogin extends ProgressEmitter implements LoginHandle {
  finish!: (result: { ok: boolean; message: string | null }) => void;
  readonly finished = new Promise<{ ok: boolean; message: string | null }>((resolve) => (this.finish = resolve));
  async submitCode(): Promise<void> {}
  cancel(): void {
    this.finish({ ok: false, message: "canceled" });
  }
}

async function setUp(
  state: Partial<StoredState>,
  options: {
    portable?: boolean;
    signedIn?: (home: string | null) => boolean;
    apiKey?: (home: string) => boolean;
    signingOut?: (store: StateStore) => Promise<void>;
  } = {},
) {
  const store = new StateStore(join(root, "paseo-subscriptions", "data", "state.json"));
  await store.update((draft) => Object.assign(draft, state));
  const loggedOut: string[] = [];
  const logins: FakeLogin[] = [];
  const adapter: FamilyAdapter = {
    family: "claude",
    portable: options.portable ?? true,
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async (path: string) => void (await mkdir(path, { recursive: true })),
    env: async () => ({}),
    identity: async (path: string | null) => ({
      signedIn: options.signedIn?.(path) ?? false,
      email: null,
      plan: null,
      organization: null,
      identity: null,
    }),
    api: async (path: string | null) => (path && options.apiKey?.(path) ? { keyHint: "abcd", baseUrl: null } : null),
    usage: async () => ({ fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null }),
    redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
    login: async () => {
      const login = new FakeLogin();
      logins.push(login);
      return login;
    },
    logout: async (path: string) => {
      loggedOut.push(path);
      await options.signingOut?.(store);
    },
    detectLimit: () => null,
    detectSignOut: () => null,
  };
  const paseo = {
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({ refresh: async () => null }),
    },
  };
  const service = new Service(
    { claude: adapter, codex: { ...adapter, family: "codex" }, pi: absentPi() },
    store,
    { resolve: async () => ({ claude: "claude" as const }) } as unknown as FamilyResolver,
    { locate: async () => null } as unknown as Reopener,
  );
  services.push(service);
  return { service, store, loggedOut, logins, adapter, paseo: paseo as never };
}

const account = (id: string) => ({
  id,
  family: "claude" as const,
  label: id,
  kind: "managed" as const,
  home: home(id),
  createdAt: "2026-10-01T00:00:00Z",
});

describe("cleaning up homes", () => {
  it("never signs out or deletes a home just because the registry doesn't list its account", async () => {
    await mkdir(home("claude-aaaaaaaaaaaa"), { recursive: true });
    // A damaged or hand-edited registry that lost the account.
    const { service, loggedOut, paseo } = await setUp({ accounts: [] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await service.cleanUpHomes(paseo);
    expect(loggedOut).toEqual([]);
    expect(await exists(home("claude-aaaaaaaaaaaa"))).toBe(true);
    expect(await service.strayHomes()).toEqual(["claude-aaaaaaaaaaaa"]);
    errors.mockRestore();
  });

  it("reports stray homes without logging personal data in their names", async () => {
    await mkdir(home("zoe@example.com"), { recursive: true });
    await mkdir(home("claude-aaaaaaaaaaaa"), { recursive: true });
    const { service } = await setUp({ accounts: [] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const notices = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await service.start();
      const strayLines = [...errors.mock.calls, ...notices.mock.calls]
        .flat()
        .filter((line): line is string => typeof line === "string" && line.includes("no account uses"));
      expect(strayLines).toHaveLength(1);
      expect(strayLines[0]).not.toContain("zoe@example.com");
      expect(strayLines[0]).not.toContain("zoe");
    } finally {
      await service.stop();
      errors.mockRestore();
      notices.mockRestore();
    }
  });

  it("lists stray homes in name order, not directory order", async () => {
    await mkdir(home("claude-zzzzzzzzzzzz"), { recursive: true });
    await mkdir(home("claude-aaaaaaaaaaaa"), { recursive: true });
    const { service } = await setUp({ accounts: [] });
    expect(await service.strayHomes()).toEqual(["claude-aaaaaaaaaaaa", "claude-zzzzzzzzzzzz"]);
  });

  it("signs out and deletes a removed account's home", async () => {
    await mkdir(home("claude-aaaaaaaaaaaa"), { recursive: true });
    const { service, store, loggedOut, paseo } = await setUp({ accounts: [account("claude-aaaaaaaaaaaa")] as never });
    await service.remove(paseo, "claude-aaaaaaaaaaaa");
    await service.cleanUpHomes(paseo);
    expect(loggedOut).toEqual([home("claude-aaaaaaaaaaaa")]);
    expect(await exists(home("claude-aaaaaaaaaaaa"))).toBe(false);
    expect((await store.read()).cleanup).toEqual({});
  });

  it.each(["binding", "session"])(
    "keeps a nonportable account when a %s arrives during the agent scan",
    async (kind) => {
      const accountId = "claude-aaaaaaaaaaaa";
      const { service, store, loggedOut } = await setUp(
        { accounts: [account(accountId)] as never },
        { portable: false },
      );
      const agent = { id: "agent-1", provider: "claude", status: "idle", lastUserMessageAt: "2026-10-01T00:00:00Z" };
      const paseo = {
        agents: {
          list: async () => {
            await store.update((draft) => {
              if (kind === "binding") {
                draft.bindings[agent.id] = { accountId, source: "thread", at: agent.lastUserMessageAt };
              } else {
                draft.sessions[agent.id] = { accountId, family: "claude", openedAt: agent.lastUserMessageAt };
              }
            });
            return { entries: [{ agent }], pageInfo: { hasMore: false, nextCursor: null } };
          },
          ref: () => ({ refresh: async () => ({ agent }) }),
        },
      };
      await expect(service.remove(paseo as never, accountId)).rejects.toThrow(/just opened or switched/);
      const state = await store.read();
      expect(state.accounts[0]?.id).toBe(accountId);
      expect(state.cleanup).toEqual({});
      expect(loggedOut).toEqual([]);
    },
  );

  it("counts a portable session recorded just before removal commits", async () => {
    const accountId = "claude-aaaaaaaaaaaa";
    const { service, store, paseo } = await setUp({ accounts: [account(accountId)] as never });
    const update = store.update.bind(store);
    vi.spyOn(store, "update").mockImplementationOnce(async (remove) => {
      await update((draft) => {
        draft.sessions["agent-1"] = { accountId, family: "claude", openedAt: "2026-10-01T00:00:00Z" };
      });
      return update(remove);
    });
    await expect(service.remove(paseo, accountId)).resolves.toMatchObject({ affected: 1 });
    await service.cleanUpHomes(paseo);
  });

  it("never signs out or deletes a home when the agent check itself fails", async () => {
    await mkdir(home("claude-aaaaaaaaaaaa"), { recursive: true });
    const { service, store, loggedOut } = await setUp({
      cleanup: {
        [home("claude-aaaaaaaaaaaa")]: { family: "claude", accountId: "claude-aaaaaaaaaaaa", why: "removed", at: "x" },
      },
      sessions: { "agent-1": { accountId: "claude-aaaaaaaaaaaa", family: "claude", openedAt: "x" } } as never,
    });
    // Paseo cannot say whether the account's last agent still runs: a failed lookup is not "gone".
    const paseo = {
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({
          refresh: async (): Promise<never> => {
            throw new Error("paseo unavailable");
          },
        }),
      },
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await service.cleanUpHomes(paseo as never);
      expect(loggedOut).toEqual([]);
      expect(await exists(home("claude-aaaaaaaaaaaa"))).toBe(true);
      expect((await store.read()).cleanup).toHaveProperty(home("claude-aaaaaaaaaaaa"));
      expect(errors.mock.calls.flat().join(" ")).toContain("keeping its home");
    } finally {
      errors.mockRestore();
    }
  });

  it.each([
    [
      "an account uses it again",
      (draft: StoredState): void => void draft.accounts.push(account("claude-aaaaaaaaaaaa") as never),
    ],
    ["its entry is gone", (draft: StoredState): void => void delete draft.cleanup[home("claude-aaaaaaaaaaaa")]],
  ] as const)("never signs out or deletes a home when, while it waited, %s", async (_, change) => {
    await mkdir(home("claude-aaaaaaaaaaaa"), { recursive: true });
    const { service, store, loggedOut } = await setUp({
      cleanup: {
        [home("claude-aaaaaaaaaaaa")]: { family: "claude", accountId: "claude-aaaaaaaaaaaa", why: "removed", at: "x" },
      },
      sessions: { "agent-1": { accountId: "claude-aaaaaaaaaaaa", family: "claude", openedAt: "x" } } as never,
    });
    // The registry changes while Paseo checks whether the account's last agent still runs.
    const paseo = {
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({
          refresh: async (): Promise<null> => {
            await store.update(change);
            return null;
          },
        }),
      },
    };
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await service.cleanUpHomes(paseo as never);
    expect(loggedOut).toEqual([]);
    expect(await exists(home("claude-aaaaaaaaaaaa"))).toBe(true);
  });

  it("never deletes a home an account uses again by the time it's signed out", async () => {
    await mkdir(home("claude-aaaaaaaaaaaa"), { recursive: true });
    const { service, store, paseo } = await setUp(
      {
        cleanup: {
          [home("claude-aaaaaaaaaaaa")]: {
            family: "claude",
            accountId: "claude-aaaaaaaaaaaa",
            why: "removed",
            at: "x",
          },
        },
      },
      {
        signingOut: async (store) => {
          await store.update((draft) => void draft.accounts.push(account("claude-aaaaaaaaaaaa") as never));
        },
      },
    );
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await service.cleanUpHomes(paseo);
    expect(await exists(home("claude-aaaaaaaaaaaa"))).toBe(true);
    expect((await store.read()).cleanup).toEqual({});
  });

  it("never signs out or deletes a listed path that isn't one of its own homes", async () => {
    const elsewhere = join(root, "elsewhere", "claude-aaaaaaaaaaaa");
    const victim = join(root, "paseo-subscriptions", "data", "victim");
    await mkdir(elsewhere, { recursive: true });
    await mkdir(victim, { recursive: true });
    await mkdir(home("claude-bbbbbbbbbbbb"), { recursive: true });
    // Starts with the homes folder, but resolves to `zerosub/victim`.
    const traversal = [home("claude-bbbbbbbbbbbb"), "..", "..", "victim"].join(sep);
    const removed = (accountId: string) => ({ family: "claude" as const, accountId, why: "removed" as const, at: "x" });
    const { service, store, loggedOut, paseo } = await setUp({
      cleanup: { [elsewhere]: removed("claude-aaaaaaaaaaaa"), [traversal]: removed("claude-bbbbbbbbbbbb") },
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await service.cleanUpHomes(paseo);
    expect(loggedOut).toEqual([]);
    expect(await exists(elsewhere)).toBe(true);
    expect(await exists(victim)).toBe(true);
    expect((await store.read()).cleanup).toEqual({});
    errors.mockRestore();
  });

  describe("a removed account's folder kept outside homes/", () => {
    const outside = () => join(root, "elsewhere", "claude-work");
    const kept = () => ({ ...account("claude-aaaaaaaaaaaa"), home: outside() });

    it("stays signed in unless the user asks to sign it out", async () => {
      await mkdir(outside(), { recursive: true });
      const { service, store, loggedOut, paseo } = await setUp({ accounts: [kept()] as never });
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      await service.remove(paseo, "claude-aaaaaaaaaaaa");
      await service.cleanUpHomes(paseo);
      expect(loggedOut).toEqual([]);
      expect(await exists(outside())).toBe(true);
      expect((await store.read()).cleanup).toEqual({});
    });

    it("is signed out when asked, and never deleted", async () => {
      await mkdir(outside(), { recursive: true });
      const { service, store, loggedOut, paseo } = await setUp({ accounts: [kept()] as never });
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      await service.remove(paseo, "claude-aaaaaaaaaaaa", true);
      expect((await store.read()).cleanup[outside()]).toMatchObject({ why: "removed", signOutOnly: true });
      await service.cleanUpHomes(paseo);
      expect(loggedOut).toEqual([outside()]);
      expect(await exists(outside())).toBe(true);
      expect((await store.read()).cleanup).toEqual({});
    });

    it("keeps its folder even once signing out keeps failing", async () => {
      await mkdir(outside(), { recursive: true });
      const { service, store, paseo } = await setUp(
        { accounts: [kept()] as never },
        { signingOut: async () => Promise.reject(new Error("no network")) },
      );
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      await service.remove(paseo, "claude-aaaaaaaaaaaa", true);
      for (let pass = 0; pass < 5; pass++) await service.cleanUpHomes(paseo);
      expect(await exists(outside())).toBe(true);
      expect((await store.read()).cleanup).toEqual({});
    });

    it("gives up, keeping its folder, when it still reads as signed in after signing out", async () => {
      await mkdir(outside(), { recursive: true });
      // `claude auth logout` failing on Linux, say, without throwing.
      const { service, store, loggedOut, paseo } = await setUp(
        { accounts: [kept()] as never },
        { signedIn: () => true },
      );
      const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      await service.remove(paseo, "claude-aaaaaaaaaaaa", true);
      for (let pass = 0; pass < 2; pass++) await service.cleanUpHomes(paseo);
      expect((await store.read()).cleanup[outside()]).toMatchObject({ signOutOnly: true });
      expect(logs.mock.calls.flat().join("\n")).not.toContain(`signed out ${outside()}`);
      await service.cleanUpHomes(paseo);
      expect(loggedOut).toEqual([outside(), outside(), outside()]);
      expect(logs.mock.calls.flat().join("\n")).toContain(
        `gave up signing out ${outside()}, so its sign-in may still be valid; its folder stays`,
      );
      expect(await exists(outside())).toBe(true);
      expect((await store.read()).cleanup).toEqual({});
    });

    it("records nothing to sign out for a Claude API account, whose key is in the folder", async () => {
      await mkdir(outside(), { recursive: true });
      const { service, store, loggedOut, paseo } = await setUp({ accounts: [{ ...kept(), auth: "api" }] as never });
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      await service.remove(paseo, "claude-aaaaaaaaaaaa", true);
      expect((await store.read()).cleanup).toEqual({});
      await service.cleanUpHomes(paseo);
      expect(loggedOut).toEqual([]);
      expect(await exists(outside())).toBe(true);
    });

    it("never signs out the CLI login through its path or a symlink", async () => {
      const previous = process.env.CLAUDE_CONFIG_DIR;
      const cli = join(root, "elsewhere", "claude-main");
      const link = join(root, "elsewhere", "claude-link");
      const malformed = home("claude-aaaa");
      process.env.CLAUDE_CONFIG_DIR = cli;
      try {
        await mkdir(cli, { recursive: true });
        await mkdir(join(root, "elsewhere"), { recursive: true });
        await symlink(cli, link);
        // Removed with "Also sign it out": nothing is recorded.
        const { service, store, loggedOut, paseo } = await setUp({ accounts: [{ ...kept(), home: link }] as never });
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        await service.remove(paseo, "claude-aaaaaaaaaaaa", true);
        expect((await store.read()).cleanup).toEqual({});
        await symlink(join(root, "elsewhere"), homes(), "junction");
        await mkdir(malformed);
        await store.update((draft) => {
          const removal = { family: "claude", accountId: "claude-aaaaaaaaaaaa", why: "removed", at: "x" } as const;
          draft.cleanup[link] = { ...removal, signOutOnly: true };
          draft.cleanup[cli] = draft.cleanup[link];
          draft.cleanup[home("claude-main")] = removal;
          draft.cleanup[home("claude-link")] = removal;
          draft.cleanup[malformed] = { ...removal, why: "unfinished", signOutOnly: true };
        });
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        await service.cleanUpHomes(paseo);
        expect(loggedOut).toEqual([]);
        expect(await exists(cli)).toBe(true);
        expect(await exists(malformed)).toBe(true);
        expect((await store.read()).cleanup).toEqual({});
      } finally {
        if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = previous;
      }
    });
  });

  it("drops the entry, signing nothing out, once an account uses the home again", async () => {
    await mkdir(home("claude-aaaaaaaaaaaa"), { recursive: true });
    const { service, store, loggedOut, paseo } = await setUp({
      accounts: [account("claude-aaaaaaaaaaaa")] as never,
      cleanup: {
        [home("claude-aaaaaaaaaaaa")]: { family: "claude", accountId: "claude-aaaaaaaaaaaa", why: "removed", at: "x" },
      },
    });
    await service.cleanUpHomes(paseo);
    expect(loggedOut).toEqual([]);
    expect((await store.read()).cleanup).toEqual({});
  });

  it("deletes unfinished homes without a sign-in or with an API key, keeping signed-in homes", async () => {
    const noSignIn = home("claude-aaaaaaaaaaaa");
    const signedIn = home("claude-bbbbbbbbbbbb");
    const apiKey = home("claude-cccccccccccc");
    await Promise.all([noSignIn, signedIn, apiKey].map((path) => mkdir(path, { recursive: true })));
    const unfinished = (id: string) => ({
      family: "claude" as const,
      accountId: id,
      why: "unfinished" as const,
      at: "x",
    });
    const { service, store, loggedOut, paseo } = await setUp(
      {
        cleanup: {
          [noSignIn]: unfinished("claude-aaaaaaaaaaaa"),
          [signedIn]: unfinished("claude-bbbbbbbbbbbb"),
          [apiKey]: unfinished("claude-cccccccccccc"),
        },
      },
      { signedIn: (path) => path === signedIn || path === apiKey, apiKey: (path) => path === apiKey },
    );
    await service.cleanUpHomes(paseo);
    expect(loggedOut).toEqual([apiKey]);
    expect(await exists(noSignIn)).toBe(false);
    expect(await exists(signedIn)).toBe(true);
    expect(await exists(apiKey)).toBe(false);
    expect((await store.read()).cleanup).toEqual({});
  });

  it("finishes an older usage write before flushing the latest reading on stop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const id = "claude-aaaaaaaaaaaa";
    const { service } = await setUp({ accounts: [account(id) as never] });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const save = vi.spyOn(readings, "saveReadings").mockResolvedValue().mockReturnValueOnce(pending);
    await service.refreshUsage(id, true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(save).toHaveBeenCalledOnce();
    await service.refreshUsage(id, true);
    const stopped = service.stop();
    await vi.advanceTimersByTimeAsync(0);
    const writes = save.mock.calls.length;
    release();
    await stopped;
    expect(writes).toBe(1);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("cancels a sign-in handle that arrives after shutdown", async () => {
    const { service, adapter } = await setUp({});
    const handle = new FakeLogin();
    const cancel = vi.spyOn(handle, "cancel");
    vi.spyOn(adapter, "login").mockImplementationOnce(async () => {
      await service.stop();
      return handle;
    });
    const login = await service.startLogin("claude", "browser");
    expect(cancel).toHaveBeenCalledOnce();
    expect(login.step).toBe("canceled");
    await expect(service.startLogin("claude", "browser")).rejects.toThrow("plugin stopped");
  });

  it("cancels pending cleanup on stop and leaves the unfinished home for the next run", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { service, store, paseo } = await setUp({});
    service.attach(paseo);
    const login = await service.startLogin("claude", "browser");
    await service.cancelLogin(login.id);
    const cleanup = vi.spyOn(service, "cleanUpHomes").mockResolvedValue();
    await service.stop();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(cleanup).not.toHaveBeenCalled();
    cleanup.mockRestore();
    const read = vi.spyOn(store, "read");
    await service.cleanUpHomes(paseo);
    await expect(service.startLogin("codex", "browser")).rejects.toThrow("plugin stopped");
    expect(read).not.toHaveBeenCalled();
    expect(Object.keys((await store.read()).cleanup)).toHaveLength(1);
  });

  it("lists a new sign-in for cleanup until its account is saved, and cleans up one that failed", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let signedIn = false;
    const { service, store, logins, loggedOut, paseo } = await setUp({}, { signedIn: () => signedIn });
    service.attach(paseo);
    const first = await service.startLogin("claude", "browser");
    const firstHome = required(Object.keys((await store.read()).cleanup)[0]);
    expect((await store.read()).cleanup[firstHome]).toMatchObject({
      why: "unfinished",
      accountId: `claude-${first.id}`,
    });
    required(logins[0]).finish({ ok: false, message: "nope" });
    await vi.waitFor(async () => expect((await service.view(paseo)).logins[0]?.step).toBe("failed"));
    await service.cleanUpHomes(paseo);
    expect(loggedOut).toEqual([]);
    vi.setSystemTime(Date.now() + 3_100);
    await service.cleanUpHomes(paseo);
    expect(loggedOut).toEqual([firstHome]);
    expect(await readdir(homes())).toEqual([]);

    await service.startLogin("claude", "browser");
    const secondHome = required(Object.keys((await store.read()).cleanup)[0]);
    signedIn = true;
    required(logins[1]).finish({ ok: true, message: null });
    // Signed in fine: the account is saved and its home is off the list.
    await vi.waitFor(async () =>
      expect((await store.read()).accounts.some((entry) => entry.home === secondHome)).toBe(true),
    );
    expect((await store.read()).cleanup).toEqual({});
  });
});
