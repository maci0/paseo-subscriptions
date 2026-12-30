import { link, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FamilyAdapter, Identity, LoginHandle } from "../providers/adapter";
import type { FamilyResolver } from "../providers/families";
import { Service } from "../service";
import { absentPi } from "../testing/fakes.test-support";
import { claudeHomeHoldsAccount } from "./homes";
import { chooseHomesDir, chooseImportedHome, chooseImportedPiHome } from "./placement";
import { findAccount, MAIN_ACCOUNT_ID, StateStore, type StoredState } from "./state";

// Added Claude accounts are signed in inside the plugin's homes/, then kept in a folder of the
// user's (~/.claude-config unless they pick another), moved there with their Keychain entry once
// nothing runs on them. Changing the folder moves them all again.

let root: string;
const saved: Record<string, string | undefined> = {};
/** The services a test started, whose moves run on after it unless they're waited for. */
const started: Service[] = [];
const VARIABLES = [
  "PASEO_HOME",
  "ZEROSUB_LAUNCHER_DIR",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CODEX_HOME",
  "GROK_HOME",
  "CURSOR_CONFIG_DIR",
  "XDG_CONFIG_HOME",
];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-placement-"));
  for (const key of VARIABLES) saved[key] = process.env[key];
  process.env.PASEO_HOME = root;
  process.env.ZEROSUB_LAUNCHER_DIR = join(root, "claude-config");
  process.env.CLAUDE_CONFIG_DIR = join(root, "main");
  delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  process.env.CODEX_HOME = join(root, "codex");
  process.env.GROK_HOME = join(root, "grok");
  process.env.XDG_CONFIG_HOME = join(root, "xdg");
  delete process.env.CURSOR_CONFIG_DIR;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(async () => {
  // A move still under way would carry on in the folders the variables point to once they're put back.
  await Promise.all(
    started.splice(0).map(async (service) => {
      await service.placeHomes().catch(() => undefined);
      await service.stop();
    }),
  );
  vi.restoreAllMocks();
  for (const key of VARIABLES) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  // Retry because a background test write may still be pending.
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const homes = () => join(root, "paseo-subscriptions", "data", "homes");
const kept = () => join(root, "claude-config");

interface Fake {
  calls: string[];
  /** Keychain entries, by the home they're for. */
  keychain: Map<string, string>;
  /** Homes Claude Code runs on. */
  inUse: Set<string>;
  signedIn: Set<string>;
  /** Who a signed-in home is signed in as, when not ada@example.com; null for an API key. */
  emails: Map<string, string | null>;
  /** Homes signed in with a Console account's API key. */
  onKey: Set<string>;
  /** Copying a sign-in waits for this while it's set. */
  holdCopy: Promise<void> | null;
  copying: () => void;
  finish: (result: { ok: boolean; message: string | null }) => void;
}

function newFake(): Fake {
  return {
    calls: [],
    keychain: new Map(),
    inUse: new Set(),
    signedIn: new Set(),
    emails: new Map(),
    onKey: new Set(),
    holdCopy: null,
    copying: () => undefined,
    finish: () => undefined,
  };
}

/** The longest sign-in the fake Keychain copies: the real one's fits on a line of `security -i`. */
const LONGEST_SIGN_IN = 1_900;
const TOO_LONG = "its Keychain sign-in is too long to copy without showing it in the process list";

/** A Claude adapter with the real one's rules for moving a sign-in, over an in-memory Keychain. */
function fakeAdapter(fake: Fake): FamilyAdapter {
  return {
    family: "claude",
    portable: true,
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async (home: string, wanted?: () => Promise<boolean>) => {
      if (wanted && !(await wanted())) return;
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "settings.account.json"), "{}");
    },
    env: async (home: string | null) => (home ? { CLAUDE_CONFIG_DIR: home } : {}),
    identity: async (home: string | null): Promise<Identity> => {
      fake.calls.push(`identity ${home}`);
      const signedIn = home !== null && fake.signedIn.has(home);
      const email = !signedIn ? null : fake.emails.has(home) ? (fake.emails.get(home) ?? null) : "ada@example.com";
      const plan = home !== null && fake.onKey.has(home) ? "API key" : null;
      return { signedIn, email, plan, organization: null, identity: email ? `personal|${email}` : null };
    },
    usage: async () => ({ fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null }),
    redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
    login: async (): Promise<LoginHandle> => ({
      progress: { step: "waiting", url: "https://claude.ai/oauth", codeUrl: null, userCode: null, message: null },
      onProgress: () => undefined,
      submitCode: async () => undefined,
      cancel: () => undefined,
      finished: new Promise((resolve) => {
        fake.finish = resolve;
      }),
    }),
    logout: async (home: string) => void fake.calls.push(`logout ${home}`),
    setApi: async (home: string) => {
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "settings.account.json"), '{"env":{"ANTHROPIC_API_KEY":"sk-test"}}');
    },
    homesInUse: async (list: readonly string[]) => {
      fake.calls.push(`scan ${list.join(" ")}`);
      return new Set(list.filter((home) => fake.inUse.has(home)));
    },
    homeStays: async (home: string) => {
      fake.calls.push(`stays ${home}`);
      return (fake.keychain.get(home)?.length ?? 0) > LONGEST_SIGN_IN ? TOO_LONG : null;
    },
    copyCredentials: async (from: string, to: string) => {
      fake.calls.push(`copy ${from} ${to}`);
      fake.copying();
      if (fake.holdCopy) await fake.holdCopy;
      const secret = fake.keychain.get(from);
      if (secret === undefined) return;
      const there = fake.keychain.get(to);
      if (there === secret) return;
      if (there !== undefined) throw new Error(`the Keychain entry for ${to} already holds another one`);
      if (secret.length > LONGEST_SIGN_IN)
        throw new Error(
          `the sign-in is too long to write to the Keychain entry for ${to} without showing it in the process list`,
        );
      fake.keychain.set(to, secret);
    },
    dropCopiedCredentials: async (from: string, to: string) => {
      fake.calls.push(`uncopy ${to}`);
      if (fake.keychain.has(to) && fake.keychain.get(to) === fake.keychain.get(from)) fake.keychain.delete(to);
    },
    holdsAccount: (home: string) => claudeHomeHoldsAccount(home),
    dropOldCredentials: async (from: string, to: string) => {
      fake.calls.push(`drop ${from}`);
      if (!fake.keychain.has(to)) return !fake.keychain.has(from);
      fake.keychain.delete(from);
      return true;
    },
    detectLimit: () => null,
    detectSignOut: () => null,
  } as unknown as FamilyAdapter;
}

const paseo = {
  config: { get: async () => ({ config: { providers: {} } }) },
  agents: {
    list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
    ref: () => ({ refresh: async () => null, setMetadata: async () => undefined }),
  },
} as never;

function start(fake: Fake = newFake()) {
  const store = new StateStore();
  const adapter = fakeAdapter(fake);
  const service = new Service(
    {
      claude: adapter,
      codex: {
        ...adapter,
        family: "codex",
        homesInUse: undefined,
        copyCredentials: undefined,
        dropCopiedCredentials: undefined,
        dropOldCredentials: undefined,
      } as never,
      pi: absentPi(),
    },
    store,
    { resolve: async () => ({ claude: "claude" as const }) } as unknown as FamilyResolver,
  );
  started.push(service);
  return { service, store, fake, adapter };
}

const main = {
  id: MAIN_ACCOUNT_ID.claude,
  family: "claude" as const,
  label: "CLI",
  kind: "main" as const,
  home: null,
  createdAt: "2026-10-29T00:00:00.000Z",
};

function managed(id: string, label: string, home: string) {
  return {
    id,
    family: "claude" as const,
    label,
    autoLabel: false,
    kind: "managed" as const,
    home,
    createdAt: "2026-10-29T00:00:00.000Z",
  };
}

/** A home signed in to an account: what a sync, or Claude Code merely starting on a folder, doesn't make. */
async function makeHome(home: string): Promise<void> {
  await mkdir(home, { recursive: true });
  await Promise.all([
    writeFile(join(home, "settings.account.json"), '{"env":{"FOO":"1"}}'),
    writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "ada@example.com" } })),
  ]);
}

/** Records as a hand-edited registry has them: what's left out takes its default. */
async function seed(state: Record<string, unknown>): Promise<void> {
  await new StateStore().update((draft) => Object.assign(draft, state as Partial<StoredState>));
}

const there = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );

const homeOf = async (store: StateStore, id: string) =>
  (await store.read()).accounts.find((account) => account.id === id)?.home;

describe("a new Claude account", () => {
  it("is signed in inside homes/, then kept in ~/.claude-config under its name, beside its script", async () => {
    const { service, store, fake } = start();
    await seed({ accounts: [main] });
    const login = await service.startLogin("claude", "code");
    const staged = join(homes(), `claude-${login.id}`);
    fake.keychain.set(staged, '{"claudeAiOauth":{"accessToken":"t"}}');
    fake.signedIn.add(staged);
    const copying = new Promise<void>((resolve) => (fake.copying = resolve));
    fake.finish({ ok: true, message: null });

    const placed = join(kept(), "claude-ada");
    await copying;
    await service.placeHomes();
    expect(await homeOf(store, `claude-${login.id}`)).toBe(placed);
    expect(await readFile(join(kept(), "claude-ada.sh"), "utf8")).toContain(`CLAUDE_CONFIG_DIR='${placed}'`);
    expect(await readFile(join(placed, "settings.account.json"), "utf8")).toBe("{}");
    expect(await there(staged)).toBe(false);
    // Its sign-in moved with it.
    expect([...fake.keychain]).toEqual([[placed, '{"claudeAiOauth":{"accessToken":"t"}}']]);
    expect((await store.read()).moves).toEqual({});

    // Kept outside homes/, removing it only takes it out of Paseo Subscriptions.
    const view = await service.view(paseo);
    expect(view.claudeHomes).toEqual({ dir: kept(), isDefault: true });
    expect(view.accounts.find((account) => account.home === placed)).toMatchObject({
      externalHome: true,
      moving: null,
    });
    const id = `claude-${login.id}`;
    await service.setDefault(paseo, id);
    await service.onSessionOpen(
      {
        agentId: "agent-1",
        workspaceId: "work",
        provider: "claude",
        reason: "create",
        purpose: "interactive",
        env: {},
      } as never,
      { paseo } as never,
    );
    const cache = service as unknown as {
      homePlacement: { moved: Map<string, unknown>; routedAt: Map<string, number> };
      pendingOn(id: string, now: number): number;
    };
    expect(cache.homePlacement.routedAt.has(id)).toBe(true);
    expect(cache.pendingOn(id, Date.now())).toBe(1);
    await service.remove(paseo, id);
    expect(cache.homePlacement.moved.has(id)).toBe(false);
    expect(cache.homePlacement.routedAt.has(id)).toBe(false);
    expect(cache.pendingOn(id, Date.now())).toBe(0);
    expect(fake.calls.filter((call) => call.startsWith("logout"))).toEqual([]);
    expect(await there(placed)).toBe(true);
    expect(fake.keychain.has(placed)).toBe(true);
  });

  it("set up with an API key is kept there too", async () => {
    const { service, store } = start();
    await seed({ accounts: [main] });
    const id = await service.addApiAccount({ label: "Gateway", key: "sk-test-123456789", keyKind: "api_key" });
    expect(await homeOf(store, id)).toBe(join(kept(), "claude-gateway"));
    expect(await readdir(homes()).catch(() => [])).toEqual([]);
  });
});

describe("moving an account's home", () => {
  it("waits while Claude Code runs on it, saying why, and moves once that stops", async () => {
    const { service, store, fake } = start();
    const home = join(homes(), "claude-aaaaaaaaaaaa");
    await makeHome(home);
    await seed({ accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", home)] });
    fake.inUse.add(home);

    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(home);
    const waiting = (await service.view(paseo)).accounts.find(
      (account) => account.id === "claude-aaaaaaaaaaaa",
    )?.moving;
    expect(waiting).toEqual({
      to: kept(),
      waiting: "Claude Code runs on it (an agent or a terminal); it moves once that stops",
      error: null,
      stays: null,
    });

    fake.inUse.clear();
    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(join(kept(), "claude-work"));
    expect(
      (await service.view(paseo)).accounts.find((account) => account.id === "claude-aaaaaaaaaaaa")?.moving,
    ).toBeNull();
  });

  it("leaves Grok accounts in homes/, with no move, script or outside folder", async () => {
    const { service, store } = start();
    const home = join(homes(), "claude-aaaaaaaaaaaa");
    const grok = join(homes(), "grok-bbbbbbbbbbbb");
    const cursor = join(homes(), "grok-cccccccccccc");
    await makeHome(home);
    for (const other of [grok, cursor]) await mkdir(other, { recursive: true });
    const other = (id: string, label: string, at: string) => ({ ...managed(id, label, at), family: "grok" as const });
    await seed({
      accounts: [
        main,
        managed("claude-aaaaaaaaaaaa", "Work", home),
        other("grok-bbbbbbbbbbbb", "Grok work", grok),
        other("grok-cccccccccccc", "Grok home", cursor),
      ],
    });

    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(join(kept(), "claude-work"));
    expect(await homeOf(store, "grok-bbbbbbbbbbbb")).toBe(grok);
    expect(await homeOf(store, "grok-cccccccccccc")).toBe(cursor);
    expect(await there(grok)).toBe(true);
    expect(await there(cursor)).toBe(true);
    expect((await store.read()).moves).toEqual({});
    expect((await readdir(kept())).filter((name) => name.endsWith(".sh"))).toEqual(["claude-work.sh"]);
    const others = (await service.view(paseo)).accounts.filter((account) => account.family === "grok");
    expect(others).toHaveLength(2);
    for (const view of others)
      expect(view).toMatchObject({ moving: null, launcher: null, externalHome: false, proxyEditable: false });
  });

  it("gives way to a session routed to the home while it was moving, which opens where the account is, and moves at a later pass", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { service, store, fake } = start();
    const home = join(homes(), "claude-aaaaaaaaaaaa");
    await makeHome(home);
    fake.keychain.set(home, "token");
    await seed({
      accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", home)],
      defaults: { claude: "claude-aaaaaaaaaaaa", codex: null, pi: null },
    });
    let release: () => void = () => undefined;
    fake.holdCopy = new Promise<void>((resolve) => (release = resolve));
    const copying = new Promise<void>((resolve) => (fake.copying = resolve));
    try {
      const placing = service.placeHomes();
      await copying;
      // Answered at once, on the folder the account has until the move is saved.
      const opened = await service.onSessionOpen(
        {
          agentId: "agent-1",
          workspaceId: null,
          provider: "claude",
          cwd: root,
          reason: "create",
          purpose: "interactive",
          env: {},
        } as never,
        { paseo } as never,
      );
      expect(opened?.env.CLAUDE_CONFIG_DIR).toBe(home);

      release();
      await placing;
      expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(home);
      expect(await there(join(home, ".claude.json"))).toBe(true);
      expect(await there(join(kept(), "claude-work"))).toBe(false);
      // The copy of its sign-in went with the move.
      expect([...fake.keychain]).toEqual([[home, "token"]]);
      expect((await store.read()).moves).toEqual({});
      expect(
        (await service.view(paseo)).accounts.find((account) => account.id === "claude-aaaaaaaaaaaa")?.moving?.waiting,
      ).toMatch(/just started/);

      vi.setSystemTime(Date.now() + 31_000);
      fake.holdCopy = null;
      await service.placeHomes();
      expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(join(kept(), "claude-work"));
      expect([...fake.keychain]).toEqual([[join(kept(), "claude-work"), "token"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an account registered and prevents sign-in while its folder move is active or on record", async () => {
    const { service, store, fake } = start();
    const home = join(homes(), "claude-aaaaaaaaaaaa");
    await makeHome(home);
    fake.keychain.set(home, "token");
    await seed({ accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", home)] });
    let release: () => void = () => undefined;
    fake.holdCopy = new Promise<void>((resolve) => (release = resolve));
    const copying = new Promise<void>((resolve) => (fake.copying = resolve));

    const placing = service.placeHomes();
    await copying;
    try {
      await expect(service.startLogin("claude", "code", "claude-aaaaaaaaaaaa")).rejects.toThrow(/being moved/);
      await expect(service.remove(paseo, "claude-aaaaaaaaaaaa")).rejects.toThrow(/folder is being moved/);
    } finally {
      release();
      await placing;
    }
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(join(kept(), "claude-work"));

    // A move a stop left on record that can't be finished yet: nothing makes its old folder again.
    const from = join(kept(), "claude-work");
    const to = join(root, "elsewhere", "claude-work");
    await makeHome(to);
    await rm(from, { recursive: true });
    fake.keychain.set(from, "other");
    fake.keychain.set(to, "clash");
    await store.update((draft) => {
      draft.moves["claude-aaaaaaaaaaaa"] = { from, to, at: "2026-10-29T00:00:00.000Z", family: "claude" };
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(service.startLogin("claude", "code", "claude-aaaaaaaaaaaa")).rejects.toThrow(/being moved/);
    await expect(service.remove(paseo, "claude-aaaaaaaaaaaa")).rejects.toThrow(/folder is being moved/);
    expect((await store.read()).moves["claude-aaaaaaaaaaaa"]).toMatchObject({ from, to });
    expect(await there(from)).toBe(false);
  });

  it("stops moving a home when its account is removed during the process scan", async () => {
    const { service, store, fake, adapter } = start();
    const id = "claude-aaaaaaaaaaaa";
    const home = join(homes(), id);
    await makeHome(home);
    await seed({ accounts: [main, managed(id, "Work", home)] });
    let release!: (inUse: Set<string>) => void;
    const waiting = new Promise<Set<string>>((resolve) => (release = resolve));
    const scan = vi.spyOn(adapter, "homesInUse").mockResolvedValueOnce(new Set()).mockReturnValueOnce(waiting);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const placing = service.placeHomes();
    try {
      await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(2));
      await service.remove(paseo, id);
    } finally {
      release(new Set());
      await placing;
    }
    expect(errors).not.toHaveBeenCalled();
    expect(fake.calls.some((call) => call.startsWith("copy "))).toBe(false);
    expect((await store.read()).moves).toEqual({});
  });

  it("leaves the account where it was when its sign-in can't be copied, and says why", async () => {
    const { service, store, fake } = start();
    const home = join(homes(), "claude-aaaaaaaaaaaa");
    await makeHome(home);
    await seed({ accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", home)] });
    fake.keychain.set(home, "mine");
    fake.keychain.set(join(kept(), "claude-work"), "someone else's");
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(home);
    expect(await there(join(home, "settings.account.json"))).toBe(true);
    expect(fake.keychain.get(home)).toBe("mine");
    expect(fake.keychain.get(join(kept(), "claude-work"))).toBe("someone else's");
    expect((await store.read()).moves).toEqual({});
    expect(
      (await service.view(paseo)).accounts.find((account) => account.id === "claude-aaaaaaaaaaaa")?.moving?.error,
    ).toContain("already holds another one");
  });

  it("leaves an account whose Keychain sign-in is too long to copy where it is, without an error or a try every pass, and moves it once it fits", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { service, store, fake } = start();
    const home = join(homes(), "claude-aaaaaaaaaaaa");
    await makeHome(home);
    // Claude Code's records of MCP servers' sign-ins (`mcpOAuth`) make it this long.
    const long = JSON.stringify({
      claudeAiOauth: { accessToken: "t" },
      mcpOAuth: { "plugin:x": { discoveryState: "x".repeat(LONGEST_SIGN_IN) } },
    });
    fake.keychain.set(home, long);
    await seed({ accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", home)] });
    const logged = vi.mocked(console.log);
    const said = () =>
      logged.mock.calls.filter(([line]) => String(line).includes(`the home of Work stays in ${home}: ${TOO_LONG}`))
        .length;
    const moving = async () =>
      (await service.view(paseo)).accounts.find((account) => account.id === "claude-aaaaaaaaaaaa")?.moving;
    try {
      await service.placeHomes();
      expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(home);
      expect(await there(join(home, ".claude.json"))).toBe(true);
      expect([...fake.keychain]).toEqual([[home, long]]);
      expect((await store.read()).moves).toEqual({});
      expect(await moving()).toEqual({ to: kept(), waiting: null, error: null, stays: TOO_LONG });
      // Asked once nothing ran on it, and not tried: nothing copied, nothing written down.
      expect(fake.calls).toEqual([`scan ${home}`, `stays ${home}`]);
      expect(said()).toBe(1);

      // Passes after that leave it be, without even a look at what runs on it, or asking again for half an hour.
      fake.calls.length = 0;
      vi.setSystemTime(Date.now() + 29 * 60_000);
      await service.placeHomes();
      expect(fake.calls).toEqual([]);
      expect((await moving())?.stays).toBe(TOO_LONG);
      // Then it's asked again, and still stays, which the log already said.
      vi.setSystemTime(Date.now() + 2 * 60_000);
      await service.placeHomes();
      expect(fake.calls).toEqual([`stays ${home}`]);
      expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(home);
      expect(said()).toBe(1);

      // Once the sign-in fits, the next time it's asked, the folder moves with it.
      const short = JSON.stringify({ claudeAiOauth: { accessToken: "t" } });
      fake.keychain.set(home, short);
      vi.setSystemTime(Date.now() + 31 * 60_000);
      await service.placeHomes();
      expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(join(kept(), "claude-work"));
      expect([...fake.keychain]).toEqual([[join(kept(), "claude-work"), short]]);
      expect(await moving()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("finishes a move the plugin stopped in the middle of", async () => {
    const { service, store, fake } = start();
    const from = join(homes(), "claude-aaaaaaaaaaaa");
    const to = join(kept(), "claude-work");
    // The folder had moved, but the registry still had it where it was.
    await makeHome(to);
    fake.keychain.set(from, "token");
    fake.keychain.set(to, "token");
    await seed({
      accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", from)],
      moves: { "claude-aaaaaaaaaaaa": { from, to, at: "2026-10-29T00:00:00.000Z" } },
    });

    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(to);
    expect([...fake.keychain]).toEqual([[to, "token"]]);
    expect((await store.read()).moves).toEqual({});
  });

  it("finishes one that stopped after the folder moved, though a sync made the old folder again meanwhile", async () => {
    const { service, store, fake } = start();
    const from = join(homes(), "claude-aaaaaaaaaaaa");
    const to = join(kept(), "claude-work");
    // Stopped after the rename, before the registry was saved: the sign-in is in `to`, the Keychain
    // entry still under `from`, and an upkeep before the fix made `from` again, empty.
    await makeHome(to);
    await mkdir(from, { recursive: true });
    await writeFile(join(from, "settings.account.json"), "{}");
    fake.keychain.set(from, "token");
    await seed({
      accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", from)],
      moves: { "claude-aaaaaaaaaaaa": { from, to, at: "2026-10-29T00:00:00.000Z", family: "claude" } },
    });

    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(to);
    expect([...fake.keychain]).toEqual([[to, "token"]]);
    expect((await store.read()).moves).toEqual({});
    // The one made again is left for the user, and nothing says to delete the folder with the sign-in.
    expect(await there(from)).toBe(true);
    expect(
      (await service.view(paseo)).accounts.find((account) => account.id === "claude-aaaaaaaaaaaa")?.moving ?? null,
    ).toBeNull();
  });

  it("finishes a move on record before opening a session", async () => {
    const { service, store, fake } = start();
    const from = join(homes(), "claude-aaaaaaaaaaaa");
    const to = join(kept(), "claude-work");
    await makeHome(to);
    fake.keychain.set(from, "token");
    await seed({
      accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", from)],
      defaults: { claude: "claude-aaaaaaaaaaaa", codex: null, pi: null },
      moves: { "claude-aaaaaaaaaaaa": { from, to, at: "2026-10-29T00:00:00.000Z", family: "claude" } },
    });

    const request = {
      agentId: "agent-1",
      workspaceId: null,
      provider: "claude",
      cwd: root,
      reason: "create" as const,
      purpose: "interactive" as const,
      env: {},
      title: null,
      background: false,
      labels: {},
      metadata: {},
      tools: [],
      mcpServers: {},
      capabilities: { tools: false, disabledTools: [], appendSystemPrompt: false, mcpServers: false },
    };
    const opened = await service.onSessionOpen(request, { paseo } as never);
    expect(opened?.env.CLAUDE_CONFIG_DIR).toBe(to);
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(to);
    expect(await there(from)).toBe(false);
    expect([...fake.keychain]).toEqual([[to, "token"]]);
  });

  it("finishes a move on record at startup before the homes are brought in step with main", async () => {
    const { service, store, fake } = start();
    const from = join(homes(), "claude-aaaaaaaaaaaa");
    const to = join(kept(), "claude-work");
    await makeHome(to);
    fake.keychain.set(from, "token");
    // A record of an earlier version, without the family.
    await seed({
      accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", from)],
      moves: { "claude-aaaaaaaaaaaa": { from, to, at: "2026-10-29T00:00:00.000Z" } },
    });
    service.attach(paseo);
    await service.start();
    try {
      // The first upkeep runs in the background.
      await vi.waitFor(async () => expect((await store.read()).moves).toEqual({}), { timeout: 4_000 });
      expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(to);
      // Nothing made the old folder again, so nothing's left over for the user.
      expect(await there(from)).toBe(false);
    } finally {
      await service.stop();
    }
  });

  it("finishes a move on record before an upkeep checks the account, which stays signed in", async () => {
    const { service, store, fake } = start();
    const from = join(homes(), "claude-aaaaaaaaaaaa");
    const to = join(kept(), "claude-work");
    // Stopped after the rename, before the registry was saved: the sign-in is in `to` now.
    await makeHome(to);
    fake.keychain.set(from, "token");
    fake.signedIn.add(to);
    await seed({
      accounts: [main, { ...managed("claude-aaaaaaaaaaaa", "Work", from), signedIn: true, email: "ada@example.com" }],
      moves: { "claude-aaaaaaaaaaaa": { from, to, at: "2026-10-29T00:00:00.000Z", family: "claude" } },
    });

    await (service as unknown as { tick(): Promise<void> }).tick();
    // The checks it set off in the background read the folder the account is in by then.
    await vi.waitFor(() => expect(fake.calls).toContain(`identity ${to}`));
    expect(fake.calls).not.toContain(`identity ${from}`);
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(to);
    expect(findAccount(await store.read(), "claude-aaaaaaaaaaaa")?.signedIn).toBe(true);
  });

  it("keeps the account on the old folder, and says to delete the new one, when only the old one holds the sign-in", async () => {
    const { service, store } = start();
    const from = join(homes(), "claude-aaaaaaaaaaaa");
    const to = join(kept(), "claude-work");
    await makeHome(from);
    await mkdir(to, { recursive: true });
    await seed({
      accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", from)],
      moves: { "claude-aaaaaaaaaaaa": { from, to, at: "2026-10-29T00:00:00.000Z", family: "claude" } },
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(from);
    expect(await there(from)).toBe(true);
    const moving = (await service.view(paseo)).accounts.find((account) => account.id === "claude-aaaaaaaaaaaa")?.moving;
    expect(moving?.error).toContain(`delete ${to}`);
  });

  it("tries one again that stopped before the folder moved", async () => {
    const { service, store, fake } = start();
    const from = join(homes(), "claude-aaaaaaaaaaaa");
    const to = join(kept(), "claude-work");
    await makeHome(from);
    fake.keychain.set(from, "token");
    fake.keychain.set(to, "token");
    await seed({
      accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", from)],
      moves: { "claude-aaaaaaaaaaaa": { from, to, at: "2026-10-29T00:00:00.000Z" } },
    });

    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(to);
    expect([...fake.keychain]).toEqual([[to, "token"]]);
  });

  it("leaves both folders alone when both are there after a stop, and says so", async () => {
    const { service, store } = start();
    const from = join(homes(), "claude-aaaaaaaaaaaa");
    const to = join(kept(), "claude-work");
    await makeHome(from);
    await makeHome(to);
    await seed({
      accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", from)],
      moves: { "claude-aaaaaaaaaaaa": { from, to, at: "2026-10-29T00:00:00.000Z" } },
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(from);
    expect(await there(from)).toBe(true);
    expect(await there(to)).toBe(true);
    const moving = (await service.view(paseo)).accounts.find((account) => account.id === "claude-aaaaaaaaaaaa")?.moving;
    expect(moving?.to).toBe(to);
    expect(moving?.error).toContain("both are there now");
    expect(moving?.error).toContain(`delete ${to}`);

    // Once the unfinished copy is gone, the move starts again.
    await rm(to, { recursive: true });
    await service.placeHomes();
    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(to);
    expect(await there(from)).toBe(false);
  });

  it("keeps the old folder when it's still there after the account moved, and logs it", async () => {
    const { service, store } = start();
    const from = join(homes(), "claude-aaaaaaaaaaaa");
    const to = join(kept(), "claude-work");
    await makeHome(from);
    await makeHome(to);
    await seed({
      accounts: [main, managed("claude-aaaaaaaaaaaa", "Work", to)],
      moves: { "claude-aaaaaaaaaaaa": { from, to, at: "2026-10-29T00:00:00.000Z" } },
    });
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(to);
    expect(await there(from)).toBe(true);
    expect((await store.read()).moves).toEqual({});
    expect(logged.mock.calls.some(([line]) => String(line).includes(`${from} is still there`))).toBe(true);
  });
});

describe("changing where accounts are kept", () => {
  it("moves every account kept before, and any still in homes/, keeping names that are taken apart", async () => {
    const { service, store, fake } = start();
    const elsewhere = join(root, "elsewhere");
    const mine = join(kept(), "claude-mine");
    const fresh = join(homes(), "claude-bbbbbbbbbbbb");
    await makeHome(mine);
    await makeHome(fresh);
    fake.keychain.set(mine, "a");
    fake.keychain.set(fresh, "b");
    // Someone else's folder already has the name.
    await mkdir(join(elsewhere, "claude-mine"), { recursive: true });
    await seed({
      accounts: [main, managed("claude-aaaaaaaaaaaa", "Mine", mine), managed("claude-bbbbbbbbbbbb", "Fresh", fresh)],
    });

    expect(await service.setClaudeHomesDir(elsewhere)).toEqual({ dir: elsewhere, moving: 2 });
    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(join(elsewhere, "claude-mine-aaaaaa"));
    expect(await homeOf(store, "claude-bbbbbbbbbbbb")).toBe(join(elsewhere, "claude-fresh"));
    expect(new Map(fake.keychain)).toEqual(
      new Map([
        [join(elsewhere, "claude-mine-aaaaaa"), "a"],
        [join(elsewhere, "claude-fresh"), "b"],
      ]),
    );
    expect(await there(mine)).toBe(false);
    expect(await readdir(join(elsewhere, "claude-mine"))).toEqual([]);
    const scripts = async () => (await readdir(kept())).filter((name) => name.endsWith(".sh")).sort();
    const starts = async (script: string) =>
      /^export CLAUDE_CONFIG_DIR='(.*)'$/m.exec(await readFile(join(kept(), script), "utf8"))?.[1];
    expect(await scripts()).toEqual(["claude-fresh.sh", "claude-mine.sh"]);
    expect(await starts("claude-mine.sh")).toBe(join(elsewhere, "claude-mine-aaaaaa"));

    // Once nothing's left there, the folder picked before isn't looked at again.
    await service.placeHomes();
    expect((await store.read()).claudeHomes).toEqual({ dir: elsewhere, from: [] });

    // Back to the default: they move back.
    expect(await service.setClaudeHomesDir("")).toEqual({ dir: kept(), moving: 2 });
    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(join(kept(), "claude-mine-aaaaaa"));
    expect(await homeOf(store, "claude-bbbbbbbbbbbb")).toBe(join(kept(), "claude-fresh"));
    expect((await store.read()).claudeHomes.dir).toBeNull();
    // Each account's script follows its home, under the same name.
    expect(await scripts()).toEqual(["claude-fresh.sh", "claude-mine.sh"]);
    expect(await starts("claude-mine.sh")).toBe(join(kept(), "claude-mine-aaaaaa"));
    expect(await starts("claude-fresh.sh")).toBe(join(kept(), "claude-fresh"));
  });

  it("refuses a folder that can't hold accounts", async () => {
    const accounts = [managed("claude-aaaaaaaaaaaa", "Work", join(kept(), "claude-work"))] as never;
    await writeFile(join(root, "a-file"), "");
    await expect(chooseHomesDir("accounts", accounts)).rejects.toThrow("Enter a full path");
    // Its launcher script couldn't be read back, so every pass would write another one.
    await expect(chooseHomesDir(join(root, "two\nlines"), accounts)).rejects.toThrow("line breaks");
    await expect(chooseHomesDir("~", accounts)).rejects.toThrow("not ~ itself");
    await expect(chooseHomesDir(join(root, "paseo-subscriptions", "data", "x"), accounts)).rejects.toThrow(
      "inside Paseo Subscriptions' own folder",
    );
    await expect(chooseHomesDir(join(root, "main", "accounts"), accounts)).rejects.toThrow("a CLI's own folder");
    await expect(chooseHomesDir(join(kept(), "claude-work", "x"), accounts)).rejects.toThrow(
      "inside the folder of Work",
    );
    // The folder itself would have the account's home moved into itself.
    await expect(chooseHomesDir(join(kept(), "claude-work"), accounts)).rejects.toThrow("inside the folder of Work");
    await expect(chooseHomesDir(join(root, "a-file"), accounts)).rejects.toThrow("is a file");
    // An NFD spelling of the folder already holding an account's home is that same folder.
    const nfdHome = join(kept(), "claude-cafe\u0301");
    const nfdAccounts = [managed("claude-aaaaaaaaaaaa", "Work", join(kept(), "claude-caf\u00e9"))] as never;
    await expect(chooseHomesDir(nfdHome, nfdAccounts)).rejects.toThrow("inside the folder of Work");
    expect(await chooseHomesDir(` ${kept()} `, accounts)).toBeNull();
    expect(await chooseHomesDir(join(root, "new", "place"), accounts)).toBe(join(root, "new", "place"));
    expect(await there(join(root, "new", "place"))).toBe(true);
  });

  it("refuses Grok's and Cursor's own folders, which their accounts mirror or share", async () => {
    // ~/.config and Cursor's settings folder stay off limits too (Cursor accounts' homes once mirrored them).
    for (const dir of [
      join(root, "grok", "accounts"),
      join(root, "xdg", "claude-accounts"),
      join(root, "xdg", "cursor", "accounts"),
    ]) {
      await expect(chooseHomesDir(dir, [])).rejects.toThrow("a CLI's own folder");
    }
    process.env.CURSOR_CONFIG_DIR = join(root, "cursor-settings");
    await expect(chooseHomesDir(join(root, "cursor-settings", "accounts"), [])).rejects.toThrow("a CLI's own folder");
  });

  it("doesn't count an account whose folder stays where it is among those that move", async () => {
    const { service, store, fake } = start();
    const stays = join(homes(), "claude-aaaaaaaaaaaa");
    const moves = join(homes(), "claude-bbbbbbbbbbbb");
    await makeHome(stays);
    await makeHome(moves);
    fake.keychain.set(stays, "x".repeat(LONGEST_SIGN_IN + 1));
    fake.inUse.add(moves);
    await seed({
      accounts: [main, managed("claude-aaaaaaaaaaaa", "Long", stays), managed("claude-bbbbbbbbbbbb", "Busy", moves)],
    });
    await service.placeHomes();

    const elsewhere = join(root, "elsewhere");
    expect(await service.setClaudeHomesDir(elsewhere)).toEqual({ dir: elsewhere, moving: 1 });
    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(stays);
    const card = (await service.view(paseo)).accounts.find((account) => account.id === "claude-aaaaaaaaaaaa")?.moving;
    expect(card).toEqual({ to: elsewhere, waiting: null, error: null, stays: TOO_LONG });
    // One waiting for what runs on it isn't asked meanwhile: asking reads its Keychain entry.
    expect(fake.calls).not.toContain(`stays ${moves}`);
  });

  it("leaves accounts kept anywhere else where they are", async () => {
    const { service, store } = start();
    const own = join(root, "somewhere", "claude-own");
    await makeHome(own);
    await seed({ accounts: [main, managed("claude-aaaaaaaaaaaa", "Own", own)] });
    await service.setClaudeHomesDir(join(root, "elsewhere"));
    await service.placeHomes();
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(own);
  });
});

describe("adding a folder that's already signed in", () => {
  it("adds it as it is, where it is, and removing it only takes it out again", async () => {
    const { service, store, fake } = start();
    const folder = join(root, "elsewhere", "claude-mine");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, ".claude.json"), "{}");
    await writeFile(join(folder, "settings.json"), '{"model":"opus"}');
    fake.signedIn.add(folder);
    fake.emails.set(folder, "mine@example.com");
    await seed({ accounts: [main] });

    const id = await service.importAccount(`${folder}/`);
    expect((await store.read()).accounts.find((account) => account.id === id)).toMatchObject({
      home: folder,
      label: "mine",
      email: "mine@example.com",
      kind: "managed",
      auth: "subscription",
      signedIn: true,
    });
    // Neither in homes/ nor in a folder picked before, so it stays put, as it is.
    await service.placeHomes();
    expect(await homeOf(store, id)).toBe(folder);
    expect(await readFile(join(folder, "settings.json"), "utf8")).toBe('{"model":"opus"}');
    expect(await readFile(join(kept(), "claude-mine.sh"), "utf8")).toContain(`CLAUDE_CONFIG_DIR='${folder}'`);
    expect((await service.view(paseo)).accounts.find((account) => account.id === id)).toMatchObject({
      externalHome: true,
    });

    await service.remove(paseo, id);
    expect(fake.calls.filter((call) => call.startsWith("logout"))).toEqual([]);
    expect(await there(folder)).toBe(true);
    // Nothing is even listed for cleanup: the folder is the user's.
    expect((await store.read()).cleanup).toEqual({});
    // So it can be added again the same way.
    const again = await service.importAccount(folder);
    expect(await homeOf(store, again)).toBe(folder);
  });

  it("imports the CLI subscription into an isolated home and keeps one entry enabled", async () => {
    const { service, store, fake } = start();
    const folder = join(root, "elsewhere", "claude-isolated");
    const duplicate = join(root, "elsewhere", "claude-duplicate");
    for (const home of [folder, duplicate]) {
      await makeHome(home);
      await writeFile(join(home, ".claude.json"), "{}");
      fake.signedIn.add(home);
    }
    const limitedUntil = new Date(Date.now() + 60_000).toISOString();
    await seed({
      accounts: [{ ...main, email: "ada@example.com", identity: "personal|ada@example.com", limitedUntil }],
      bindings: { agent: { accountId: main.id, source: "user", at: main.createdAt } },
    });

    const id = await service.importAccount(folder);
    const state = await store.read();
    expect(state.defaults.claude).toBe(id);
    expect(state.bindings.agent?.accountId).toBe(id);
    expect(state.accounts.find((account) => account.id === id)).toMatchObject({
      home: folder,
      disabled: false,
      limitedUntil,
    });
    expect(state.accounts.find((account) => account.id === main.id)).toMatchObject({ signedIn: true, disabled: true });
    await expect(service.importAccount(duplicate)).rejects.toThrow("already added");
    expect(fake.calls.filter((call) => call.startsWith("logout"))).toEqual([]);

    await service.setAccountEnabled(paseo, main.id, true);
    const switchedBack = await store.read();
    expect(switchedBack.defaults.claude).toBe(main.id);
    expect(switchedBack.bindings.agent?.accountId).toBe(main.id);
    expect(switchedBack.accounts.filter((account) => !account.disabled).map((account) => account.id)).toEqual([
      main.id,
    ]);
  });

  it.each([false, true])(
    "restores the CLI routing on removal only if Paseo Subscriptions paused it (manually disabled: %s)",
    async (disabled) => {
      const { service, store, fake } = start();
      const folder = join(root, "elsewhere", "claude-isolated");
      await makeHome(folder);
      fake.signedIn.add(folder);
      const binding = { accountId: main.id, source: "user", at: main.createdAt };
      await seed({
        accounts: [
          { ...main, signedIn: true, email: "ada@example.com", identity: "personal|ada@example.com", disabled },
        ],
        bindings: { agent: binding },
      });

      const id = await service.importAccount(folder);
      expect(findAccount(await store.read(), main.id)?.pausedFor).toBe(disabled ? undefined : id);
      expect((await store.read()).bindings.agent?.accountId).toBe(id);

      await service.remove(paseo, id);
      const state = await store.read();
      expect(findAccount(state, main.id)).toMatchObject({ disabled, signedIn: true });
      expect(findAccount(state, main.id)?.pausedFor).toBeUndefined();
      expect(state.defaults.claude).toBe(disabled ? null : main.id);
      expect(state.bindings.agent).toEqual(disabled ? undefined : binding);
    },
  );

  it("leaves existing matching logins and pins alone during identity refresh", async () => {
    const { service, store, fake } = start();
    const folder = join(root, "elsewhere", "claude-isolated");
    await makeHome(folder);
    fake.signedIn.add(folder);
    const id = "claude-aaaaaaaaaaaa";
    const identity = { signedIn: true, email: "ada@example.com", identity: "personal|ada@example.com" };
    await seed({
      accounts: [
        { ...main, ...identity },
        { ...managed(id, "Isolated", folder), ...identity },
      ],
      bindings: { agent: { accountId: main.id, source: "user", at: main.createdAt } },
    });

    await service.view(paseo, true, id);
    const state = await store.read();
    expect(fake.calls).toContain(`identity ${folder}`);
    expect(state.accounts.filter((account) => !account.disabled).map((account) => account.id)).toEqual([main.id, id]);
    expect(state.defaults.claude).toBeNull();
    expect(state.bindings.agent?.accountId).toBe(main.id);
  });

  it("refuses to import an alias of the CLI login folder", async () => {
    const { service, fake } = start();
    const cli = join(root, "main");
    const alias = join(root, "cli-alias");
    await makeHome(cli);
    await symlink(cli, alias, "junction");
    await expect(service.importAccount(alias)).rejects.toThrow("the CLI login's own folder");
    expect(fake.calls).not.toContain(`identity ${alias}`);
  });

  it("preserves the filesystem spelling of a picked or imported folder", async () => {
    const folder = join(root, "cafe\u0301");
    await makeHome(folder);
    await writeFile(join(folder, "zerosub.json"), "{}");

    await expect(chooseHomesDir(folder, [])).resolves.toBe(folder);
    await expect(chooseImportedHome(folder, [])).resolves.toBe(folder);
    await expect(chooseImportedPiHome(folder, [])).resolves.toBe(folder);
  });

  it("refuses imports within a CLI folder that the account would mirror", async () => {
    const claude = join(root, "main", "custom", "account");
    const pi = join(root, "pi-main", "extensions", "account");
    vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "pi-main"));
    try {
      await makeHome(claude);
      await mkdir(pi, { recursive: true });
      await writeFile(join(pi, "zerosub.json"), "{}");

      await expect(chooseImportedHome(claude, [])).rejects.toThrow("the CLI login's own folder");
      await expect(chooseImportedPiHome(pi, [])).rejects.toThrow("isn't a Pi account's folder");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses a symlink alias of an added account's folder, of a CLI folder, and of Pi's own folder", async () => {
    const work = join(kept(), "claude-work");
    await makeHome(work);
    const accounts = [managed("claude-aaaaaaaaaaaa", "Work", work)] as never;
    const workAlias = join(root, "work-alias");
    await symlink(work, workAlias, "junction");
    await expect(chooseImportedHome(workAlias, accounts)).rejects.toThrow("already added, as Work");
    // A link to the folder holding Work's home would import a folder that holds an account.
    const keptAlias = join(root, "kept-alias");
    await symlink(kept(), keptAlias, "junction");
    await expect(chooseImportedHome(keptAlias, accounts)).rejects.toThrow("holds the folder of Work");
    const cliAlias = join(root, "main-alias");
    await makeHome(join(root, "main"));
    await symlink(join(root, "main"), cliAlias, "junction");
    await expect(chooseHomesDir(cliAlias, accounts)).rejects.toThrow("a CLI's own folder");
    await expect(chooseHomesDir(join(cliAlias, "accounts"), accounts)).rejects.toThrow("a CLI's own folder");
    await expect(chooseHomesDir(workAlias, accounts)).rejects.toThrow("inside the folder of Work");
    // Pi's own folder through a link, with a zerosub.json planted in it.
    const savedPiDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(root, "pi-main");
    try {
      await mkdir(join(root, "pi-main"), { recursive: true });
      await writeFile(join(root, "pi-main", "zerosub.json"), "{}");
      const piAlias = join(root, "pi-alias");
      await symlink(join(root, "pi-main"), piAlias, "junction");
      await expect(chooseImportedPiHome(piAlias, [])).rejects.toThrow("isn't a Pi account's folder");
    } finally {
      if (savedPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = savedPiDir;
    }
    // A link to a folder nothing owns still imports.
    const free = join(root, "elsewhere", "claude-free");
    await makeHome(free);
    const freeAlias = join(root, "free-alias");
    await symlink(free, freeAlias, "junction");
    expect(await chooseImportedHome(freeAlias, accounts)).toBe(freeAlias);
  });

  it.skipIf(process.platform === "darwin").each([
    ["copy", true],
    ["hard link", true],
    ["symbolic link", true],
    ["separate sign-in", true],
    ["copy", false],
    ["hard link", false],
    ["symbolic link", false],
    ["separate sign-in", false],
    ["link to separate sign-in", true],
    ["link to separate sign-in", false],
  ] as const)("checks a Claude import with a %s (saved CLI identity matches: %s)", async (kind, matching) => {
    const { service, store, fake } = start();
    const cli = join(root, "main");
    const folder = join(root, "elsewhere", "claude-isolated");
    await makeHome(cli);
    await makeHome(folder);
    fake.signedIn.add(folder);
    const email = matching ? "ada@example.com" : "previous@example.com";
    await seed({ accounts: [{ ...main, signedIn: true, email, identity: `personal|${email}` }] });
    const cliFile = join(cli, ".credentials.json");
    const importFile = join(folder, ".credentials.json");
    const credentials = (refreshToken: string, accessToken: string) =>
      JSON.stringify({ claudeAiOauth: { refreshToken, accessToken } });
    await writeFile(cliFile, credentials("cli-refresh", "cli-access"));
    switch (kind) {
      case "hard link":
        await link(cliFile, importFile);
        break;
      case "symbolic link":
        await symlink(cliFile, importFile, "file");
        break;
      case "copy":
        await writeFile(importFile, credentials("cli-refresh", "different-access"));
        break;
      case "separate sign-in":
        await writeFile(importFile, credentials("isolated-refresh", "isolated-access"));
        break;
      case "link to separate sign-in": {
        const separate = join(root, "separate-credentials.json");
        await writeFile(separate, credentials("isolated-refresh", "isolated-access"));
        await symlink(separate, importFile, "file");
        break;
      }
    }

    if (kind === "separate sign-in" || (kind === "link to separate sign-in" && !matching)) {
      const id = await service.importAccount(folder);
      expect(findAccount(await store.read(), main.id)?.pausedFor).toBe(matching ? id : undefined);
    } else {
      await expect(service.importAccount(folder)).rejects.toThrow("Use Add account\u00a0→ Claude sign-in");
      expect((await store.read()).accounts).toHaveLength(1);
      expect(findAccount(await store.read(), main.id)?.disabled).toBe(false);
    }
  });

  it("refuses a folder it can't add, saying why", async () => {
    const { service, store, fake } = start();
    const work = join(kept(), "claude-work");
    await makeHome(work);
    const elsewhere = (name: string) => join(root, "elsewhere", name);
    const names = ["out", "api", "console", "twin"];
    for (const name of [...names, "project"]) await mkdir(elsewhere(name), { recursive: true });
    for (const name of names) await writeFile(join(elsewhere(name), ".claude.json"), "{}");
    fake.signedIn.add(elsewhere("console"));
    fake.emails.set(elsewhere("console"), "console@example.com");
    fake.onKey.add(elsewhere("console"));
    fake.signedIn.add(elsewhere("api"));
    fake.emails.set(elsewhere("api"), null);
    fake.signedIn.add(elsewhere("twin"));
    await writeFile(join(root, "a-file"), "");
    await seed({
      accounts: [
        main,
        {
          ...managed("claude-aaaaaaaaaaaa", "Work", work),
          email: "ada@example.com",
          identity: "personal|ada@example.com",
        },
      ],
    });

    const refusal = (input: string) =>
      service.importAccount(input).then(
        () => "added",
        (error: Error) => error.message,
      );
    expect(await refusal("claude-work")).toContain("Enter a full path");
    expect(await refusal(join(root, "nowhere"))).toContain("There's no folder at");
    expect(await refusal(join(root, "a-file"))).toContain("is a file");
    expect(await refusal(join(root, "main"))).toContain("the CLI login's own folder");
    expect(await refusal(work)).toContain("is already added, as Work");
    expect(await refusal(join(work, "projects"))).toContain("inside the folder of Work");
    expect(await refusal(kept())).toContain("holds the folder of Work");
    expect(await refusal(join(root, "paseo-subscriptions", "data"))).toContain("Paseo Subscriptions' own folder");
    expect(await refusal(homes())).toContain("Paseo Subscriptions' own folder");
    expect(await refusal("~")).toContain("isn't a Claude Code folder");
    // Not a folder Claude Code was started with: it isn't even asked, so it writes nothing there.
    expect(await refusal(elsewhere("project"))).toContain("there's no .claude.json in it");
    expect(fake.calls).not.toContain(`identity ${elsewhere("project")}`);
    expect(await readdir(elsewhere("project"))).toEqual([]);
    expect(await refusal(elsewhere("out"))).toContain("isn't signed in");
    expect(await refusal(elsewhere("api"))).toContain("API key or token");
    expect(await refusal(elsewhere("console"))).toContain("API key or token");
    expect(await refusal(elsewhere("twin"))).toContain("already added as “Work”");
    expect((await store.read()).accounts).toHaveLength(2);
  });

  it("takes a removed account's folder kept in homes/ back under its ID, then keeps it where accounts are kept", async () => {
    const { service, store, fake } = start();
    const folder = join(homes(), "claude-aaaaaaaaaaaa");
    await makeHome(folder);
    await writeFile(join(folder, ".claude.json"), "{}");
    fake.signedIn.add(folder);
    fake.keychain.set(folder, "token");
    await seed({
      accounts: [main],
      cleanup: {
        [folder]: {
          family: "claude",
          accountId: "claude-aaaaaaaaaaaa",
          why: "removed",
          at: "2026-10-29T00:00:00.000Z",
        },
      },
    });

    expect(await service.importAccount(folder)).toBe("claude-aaaaaaaaaaaa");
    // No longer cleaned up as a removed account's.
    expect((await store.read()).cleanup).toEqual({});
    expect(await homeOf(store, "claude-aaaaaaaaaaaa")).toBe(join(kept(), "claude-ada"));
    expect([...fake.keychain]).toEqual([[join(kept(), "claude-ada"), "token"]]);
  });
});

it.each(["old", "new"] as const)(
  "settles a move of a signed-out account cut short on another disk once the user deletes the %s folder",
  async (which) => {
    const { service, store } = start();
    const id = "claude-aaaaaaaaaaaa";
    const from = join(homes(), id);
    const to = join(kept(), "claude-work");
    for (const home of [from, to]) {
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "settings.account.json"), "{}");
    }
    await seed({
      accounts: [main, { ...managed(id, "Work", from), signedIn: false }],
      moves: { [id]: { from, to, at: "2026-10-29T00:00:00.000Z", family: "claude" } },
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await service.placeHomes();
    const card = (await service.view(paseo)).accounts.find((account) => account.id === id);
    expect(card?.moving?.error).toContain("Delete the one you don't need");

    await rm(which === "old" ? from : to, { recursive: true });
    await service.placeHomes();
    await service.placeHomes();
    expect((await store.read()).moves).toEqual({});
    expect(await homeOf(store, id)).toBe(to);
    await expect(service.startLogin("claude", "code", id)).resolves.toMatchObject({ step: "waiting" });
  },
);

it("removes an account whose folder is at neither end of a move cut short", async () => {
  const { service, store } = start();
  const id = "claude-aaaaaaaaaaaa";
  await seed({
    accounts: [main, managed(id, "Work", join(homes(), id))],
    moves: {
      [id]: { from: join(homes(), id), to: join(kept(), "claude-work"), at: main.createdAt, family: "claude" },
    },
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await service.placeHomes();
  const card = (await service.view(paseo)).accounts.find((account) => account.id === id);
  expect(card?.moving?.error).toContain("Put one of them back, or remove Work.");
  await service.remove(paseo, id);
  const state = await store.read();
  expect(findAccount(state, id)).toBeUndefined();
  expect(state.moves).toEqual({});
});
