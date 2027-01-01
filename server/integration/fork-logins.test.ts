// Test plugin reauthentication separately from upstream cleanup.

import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Family } from "../../shared/model";
import { nextActions } from "../../shared/planning";
import { required } from "../../shared/required.test-support";
import { dueAlerts } from "../alerts";
import type { FamilyAdapter, Identity, LoginHandle } from "../providers/adapter";
import type { FamilyResolver } from "../providers/families";
import { chooseAccount } from "../routing/selection";
import { Service } from "../service";
import { MAIN_ACCOUNT_ID, StateStore, type StoredState } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";
import type { ApiUsageStore } from "../usage/api-usage";

let root: string;
let previousHome: string | undefined;
let previousLaunchers: string | undefined;
/** Services created by this test, stopped at teardown. */
const services: Service[] = [];
/** Waits until `check` passes: an identity check that a later one overtakes changes nothing. */
const settled = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 30_000 });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-logins-"));
  previousHome = process.env.PASEO_HOME;
  previousLaunchers = process.env.ZEROSUB_LAUNCHER_DIR;
  process.env.ZEROSUB_LAUNCHER_DIR = join(root, "launchers");
  process.env.PASEO_HOME = root; // the registry, its backups and the homes all land here
});

afterEach(async () => {
  // Stopping saves a pending reading now, while PASEO_HOME is still this test's folder.
  await Promise.all(services.splice(0).map((service) => service.stop()));
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  if (previousLaunchers === undefined) delete process.env.ZEROSUB_LAUNCHER_DIR;
  else process.env.ZEROSUB_LAUNCHER_DIR = previousLaunchers;
  // Retry because a background test write may still be pending.
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const homes = () => join(root, "paseo-subscriptions", "data", "homes");

interface Fake {
  mainSignedIn?: boolean;
  identityKey?: string;
  signOuts: string[];
  /** Which homes `identity` reports as signed in. */
  signedIn: Set<string>;
  /** Settles the sign-in in progress. */
  finish: (result: { ok: boolean; message: string | null }) => void;
}

/** A sign-in adapter that records what it is asked to do and makes separate homes. */
function fakeAdapter(fake: Fake, family: Family): FamilyAdapter {
  return {
    family,
    portable: family === "claude",
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async (home: string) => {
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "settings.account.json"), "{}");
    },
    env: async () => ({}),
    identity: async (home: string | null): Promise<Identity> => {
      const signedIn = home === null ? fake.mainSignedIn === true : fake.signedIn.has(home);
      return {
        signedIn,
        email: signedIn ? "new@example.com" : null,
        plan: null,
        organization: null,
        identity: signedIn ? (fake.identityKey ?? "personal|new@example.com") : null,
      };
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
    logout: async (home: string) => void fake.signOuts.push(home),
    detectLimit: () => null,
    detectSignOut: () => null,
  } as unknown as FamilyAdapter;
}

/** Paseo, with agents in the given states. */
function fakePaseo(statuses: Record<string, string> = {}, family: Family = "claude") {
  return {
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: (id: string) => ({
        refresh: async () =>
          statuses[id]
            ? { agent: { id, provider: family, status: statuses[id], archivedAt: null, lastUserMessageAt: null } }
            : null,
      }),
    },
  } as never;
}

/** A service on the registry in `$PASEO_HOME`, as the plugin makes it on (re)start. */
function start(fake: Fake = newFake(), family: Family = "claude") {
  const store = new StateStore();
  const adapter = fakeAdapter(fake, family);
  let seeded = 0;
  const service = new Service(
    { claude: adapter, codex: adapter, pi: absentPi(), [family]: adapter },
    store,
    { resolve: async () => ({ [family]: family }) } as unknown as FamilyResolver,
    undefined,
    undefined,
    undefined,
    () => `00000000000${seeded++}`,
  );
  services.push(service);
  const finish = vi.spyOn(service as unknown as { finishLogin(): Promise<void> }, "finishLogin");
  async function completeLogin() {
    const next = finish.mock.results.length;
    fake.finish({ ok: true, message: null });
    await Promise.resolve(); // The service receives the sign-in result in a promise callback.
    expect(finish.mock.results).toHaveLength(next + 1);
    await required(finish.mock.results[next]).value;
  }
  return { service, store, fake, completeLogin };
}

function newFake(): Fake {
  return { signOuts: [], signedIn: new Set(), finish: () => undefined };
}

function managed(id: string, home: string) {
  return {
    id,
    family: "claude" as const,
    label: id,
    kind: "managed" as const,
    home,
    createdAt: "2026-10-27T00:00:00.000Z",
  };
}

const main = {
  id: MAIN_ACCOUNT_ID.claude,
  family: "claude" as const,
  label: "CLI",
  kind: "main" as const,
  home: null,
  createdAt: "2026-10-27T00:00:00.000Z",
};

/** A home with an account's own settings in it. */
async function makeHome(home: string): Promise<void> {
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "settings.account.json"), '{"env":{"ANTHROPIC_API_KEY":"sk-keep"}}');
}

async function exists(path: string): Promise<boolean> {
  return readdir(path).then(
    () => true,
    () => false,
  );
}

async function seed(state: Partial<StoredState>): Promise<void> {
  await new StateStore().update((draft) => Object.assign(draft, state));
}
const external = () => join(root, "claude-config", "claude-mine");

it("adds a new Claude sign-in in its own home even if the CLI already uses that subscription", async () => {
  await seed({ accounts: [{ ...main, email: "new@example.com", identity: "personal|new@example.com" }] as never });
  const { service, store, fake, completeLogin } = start({ ...newFake(), mainSignedIn: true });
  const login = await service.startLogin("claude", "code");
  // The seeded counter mints the sign-in id (and the account id it becomes), so a replay is
  // byte-for-byte.
  expect(login.id).toBe("000000000000");
  const home = join(homes(), `claude-${login.id}`);
  fake.signedIn.add(home);
  await completeLogin();
  expect((await service.view(fakePaseo())).logins.find((entry) => entry.id === login.id)?.step).toBe("done");
  const state = await store.read();
  expect(state.accounts.find((account) => account.id === main.id)).toMatchObject({ disabled: true, signedIn: true });
  expect(state.accounts.find((account) => account.id === state.defaults.claude)).toMatchObject({
    kind: "managed",
    home,
    disabled: false,
  });
  expect(fake.signOuts).toEqual([]);
});

it.each([
  ["codex", "chatgpt|workspace|new@example.com"],
  ["grok", "grok|team|member"],
  ["antigravity", "antigravity|new@example.com"],
] as const)("adds a matching %s login without moving its existing conversations", async (family, identity) => {
  const cli = { ...main, id: MAIN_ACCOUNT_ID[family], family, email: "new@example.com", identity };
  const thread = { accountId: cli.id, family, openedAt: cli.createdAt };
  await seed({
    accounts: [cli] as never,
    bindings: { pinned: { accountId: cli.id, source: "thread", at: cli.createdAt } },
    sessions: { recorded: thread },
  });
  const { service, store, fake, completeLogin } = start(
    { ...newFake(), mainSignedIn: true, identityKey: identity },
    family,
  );
  const paseo = fakePaseo({ pinned: "idle", recorded: "idle" }, family);
  const signIn = async (step: "done" | "failed") => {
    const login = await service.startLogin(family, "code");
    fake.signedIn.add(join(homes(), `${family}-${login.id}`));
    await completeLogin();
    const result = (await service.view(paseo)).logins.find((entry) => entry.id === login.id);
    expect(result?.step).toBe(step);
    return result;
  };

  const added = required((await signIn("done"))?.accountId);
  const paired = await store.read();
  expect(paired.defaults[family]).toBe(added);
  expect(paired.accounts.find((account) => account.id === cli.id)).toMatchObject({
    disabled: true,
    pausedFor: added,
    signedIn: true,
  });
  expect(paired.accounts.find((account) => account.id === added)).toMatchObject({
    disabled: false,
    home: join(homes(), added),
    signedIn: true,
  });

  const route = (agentId: string, reason: "create" | "resume") =>
    chooseAccount(paired, {
      agentId,
      family,
      reason,
      now: Date.now(),
      autoSwitch: true,
      balanceNewAgents: false,
      portable: false,
      usageOf: () => null,
    })?.account.id;
  expect(route("new", "create")).toBe(added);
  for (const id of ["pinned", "recorded", "never-routed"]) expect(route(id, "resume")).toBe(cli.id);

  expect((await signIn("failed"))?.message).toContain("already added");
  await service.setAccountEnabled(paseo, cli.id, true);
  expect((await store.read()).accounts.find((account) => account.id === added)?.pausedFor).toBe(cli.id);
  await service.setAccountEnabled(paseo, added, true);
  await service.remove(paseo, added);
  const restored = await store.read();
  expect(restored.defaults[family]).toBe(cli.id);
  expect(restored.accounts.find((account) => account.id === cli.id)).toMatchObject({ disabled: false, signedIn: true });
  expect(restored.bindings.pinned?.accountId).toBe(cli.id);
  expect(restored.bindings.recorded?.accountId).toBe(cli.id);
  expect(fake.signOuts).not.toContain(null);
});

describe("the CLI login a paired account stood in for", () => {
  const inner = (service: Service) =>
    service as unknown as { refreshIdentity(id: string): Promise<void>; signOutRecheckMs: number };
  const cliOf = async (store: StateStore) => (await store.read()).accounts.find(({ id }) => id === main.id);
  const cli = { ...main, signedIn: true, email: "new@example.com", identity: "personal|new@example.com" };
  const added = async (id: string, email = `${id}@example.com`) => {
    const home = join(homes(), id);
    await makeHome(home);
    return { ...managed(id, home), signedIn: true, email, identity: `personal|${email}` };
  };
  const pair = async (setup: ReturnType<typeof start>) => {
    const { id } = await setup.service.startLogin("claude", "code");
    setup.fake.signedIn.add(join(homes(), `claude-${id}`));
    await setup.completeLogin();
    return `claude-${id}`;
  };

  it("is enabled again after CLI logins were hidden and shown in between", async () => {
    const other = await added("claude-x");
    await seed({ accounts: [cli, other] as never });
    const setup = start({ ...newFake(), mainSignedIn: true });
    const { service, store } = setup;
    await service.setCliLoginsHidden(fakePaseo(), true);
    const partner = await pair(setup);
    await service.setCliLoginsHidden(fakePaseo(), false);
    await service.remove(fakePaseo(), partner);
    await service.remove(fakePaseo(), other.id);
    expect((await cliOf(store))?.disabled).toBe(false);
  });

  it("is enabled again when it was signed out as the partner was removed", async () => {
    await seed({ accounts: [cli] as never });
    const setup = start({ ...newFake(), mainSignedIn: true });
    const { service, store, fake } = setup;
    inner(service).signOutRecheckMs = 0;
    const partner = await pair(setup);
    fake.mainSignedIn = false;
    await inner(service).refreshIdentity(main.id);
    await service.remove(fakePaseo(), partner);
    fake.mainSignedIn = true;
    await inner(service).refreshIdentity(main.id);
    expect((await cliOf(store))?.disabled).toBe(false);
  });

  it("stays out of use while CLI logins are hidden", async () => {
    const partner = await added("claude-x", "new@example.com");
    const other = await added("claude-y");
    await seed({
      accounts: [{ ...cli, disabled: true, pausedFor: partner.id }, partner, other] as never,
      defaults: { claude: partner.id } as never,
      pausedCliLogins: [],
      bindings: { agent: { accountId: partner.id, source: "auto", at: main.createdAt } },
    });
    const { service, store } = start({ ...newFake(), mainSignedIn: true });
    await service.remove(fakePaseo({ agent: "idle" }), partner.id);
    expect((await cliOf(store))?.disabled).toBe(true);
    const state = await store.read();
    for (const [agentId, reason] of [["agent", "resume"] as const, ["new", "create"] as const])
      expect(
        chooseAccount(state, {
          agentId,
          family: "claude",
          reason,
          now: Date.now(),
          autoSwitch: true,
          balanceNewAgents: false,
          portable: true,
          usageOf: () => null,
        })?.account.id,
      ).toBe(other.id);
  });

  it("lets the added account paused for it back in when someone else signs in to it", async () => {
    const partner = await added("claude-x", "new@example.com");
    await seed({
      accounts: [{ ...cli, disabled: true, pausedFor: partner.id }, partner] as never,
      defaults: { claude: partner.id } as never,
    });
    const { service, store, fake } = start({ ...newFake(), mainSignedIn: true });
    inner(service).signOutRecheckMs = 0;
    const partnerNow = async () => (await store.read()).accounts.find(({ id }) => id === partner.id);
    await service.setAccountEnabled(fakePaseo(), main.id, true);
    expect(await partnerNow()).toMatchObject({ disabled: true, pausedFor: main.id });
    fake.identityKey = "personal|other@example.com";
    await inner(service).refreshIdentity(main.id);
    expect((await partnerNow())?.disabled).toBe(false);
    expect((await partnerNow())?.pausedFor).toBeUndefined();
  });

  it.each([
    ["is paused for it", (partner: string) => ({ pausedFor: partner })],
    ["was disabled by hand", () => ({})],
  ])("reminds once of the renewal and the banked reset it reports too when it %s", async (_how, paused) => {
    const partner = await added("claude-x", "new@example.com");
    await seed({
      accounts: [{ ...cli, disabled: true, ...paused(partner.id) }, partner] as never,
      defaults: { claude: partner.id } as never,
    });
    const { service, fake } = start({ ...newFake(), mainSignedIn: true });
    fake.signedIn.add(required(partner.home));
    const { claude } = (service as unknown as { adapters: { claude: FamilyAdapter } }).adapters;
    const read = claude.identity.bind(claude);
    const day = new Date();
    day.setDate(day.getDate() + 1);
    const tomorrow = [day.getFullYear(), day.getMonth() + 1, day.getDate()]
      .map((part) => String(part).padStart(2, "0"))
      .join("-");
    claude.identity = async (home) => ({ ...(await read(home)), billing: { date: tomorrow, estimated: false } });
    let left = 1;
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    claude.usage = async () => ({
      fetchedAt: new Date().toISOString(),
      windows: [],
      error: null,
      cached: false,
      resets: left
        ? { available: left, usableNow: true, blockedReason: null, expiresAt, refills: [], label: null }
        : null,
      fableResets: 1,
      checkResetsInClaude: true,
    });
    claude.redeemReset = async () => {
      left = 0;
      return { outcome: "reset", message: "Limits reset.", left };
    };
    await inner(service).refreshIdentity(main.id);
    await inner(service).refreshIdentity(partner.id);
    // One typed on the entry that's out of use stays quiet too.
    const { apiUsage } = service as unknown as { apiUsage: ApiUsageStore };
    await apiUsage.setPlan(main.id, { kind: "renewal", date: tomorrow, estimated: false });
    const paseo = fakePaseo();
    service.attach(paseo);
    await service.view(paseo, true);
    // The family's header adds up what its cards say.
    const { accounts } = await service.view(fakePaseo());
    expect(accounts.map(({ usage }) => usage?.fableResets)).toEqual([undefined, 1]);
    expect(accounts.map(({ usage }) => usage?.checkResetsInClaude)).toEqual([undefined, true]);
    const due = async () => {
      const { accounts, prefs } = required(await service.alertInputs());
      return dueAlerts(accounts, prefs, Date.now()).map(({ key }) => key.split(":").slice(0, 2).join(":"));
    };
    expect(await due()).toEqual([`reset:${partner.id}`, `renewal:${partner.id}`]);
    expect((await service.redeem(fakePaseo(), partner.id)).outcome).toBe("reset");
    expect(await due()).toEqual([`renewal:${partner.id}`]);
  });

  it("takes no renewal date while its partner is in use, whose card shows it", async () => {
    const partner = await added("claude-x", "new@example.com");
    await seed({ accounts: [{ ...cli, disabled: true, pausedFor: partner.id }, partner] as never });
    const { service } = start({ ...newFake(), mainSignedIn: true });
    const plan = { kind: "renewal" as const, date: "2027-02-03", estimated: false };
    await expect(service.setPlan(main.id, plan)).rejects.toThrow(`Set the date on ${partner.label}`);
    await service.setPlan(main.id, null);
    await service.setPlan(partner.id, plan);
    expect((await service.view(fakePaseo())).accounts.map(({ planSettings }) => planSettings)).toEqual([
      undefined,
      plan,
    ]);
  });

  it("drops the renewal date typed for the subscription it no longer uses", async () => {
    await seed({ accounts: [{ ...cli, email: "old@example.com", identity: "personal|old@example.com" }] as never });
    const { service } = start({ ...newFake(), mainSignedIn: true });
    await service.setPlan(main.id, { kind: "renewal", date: "2027-02-03", estimated: false });
    await inner(service).refreshIdentity(main.id);
    await settled(async () => {
      const card = (await service.view(fakePaseo())).accounts.find(({ id }) => id === main.id);
      expect(card).toMatchObject({ email: "new@example.com" });
      expect(card?.planSettings).toBeUndefined();
    });
  });

  it.each([
    ["is in use", (partner: string) => ({ disabled: true, pausedFor: partner }), {}],
    ["was paused for it", () => ({}), { disabled: true, pausedFor: main.id }],
    ["is in use while it's on an API key", () => ({ plan: "API key" }), {}],
  ])(
    "leaves its renewal date to the added account that %s when someone else signs in to it",
    async (_how, mine, theirs) => {
      const partner = await added("claude-x", "new@example.com");
      const plan = { kind: "renewal" as const, date: "2027-02-03", estimated: false };
      await seed({
        accounts: [
          { ...cli, ...mine(partner.id) },
          { ...partner, ...theirs },
        ] as never,
        defaults: { claude: partner.id } as never,
      });
      const { service, fake } = start({ ...newFake(), mainSignedIn: true });
      fake.signedIn.add(required(partner.home));
      const { apiUsage } = service as unknown as { apiUsage: ApiUsageStore };
      await apiUsage.setPlan(main.id, plan);
      const { claude } = (service as unknown as { adapters: { claude: FamilyAdapter } }).adapters;
      const read = claude.identity.bind(claude);
      claude.identity = async (home) => ({
        ...(await read(home)),
        ...(home === null && { email: "z@example.com", identity: "personal|z@example.com" }),
      });
      await inner(service).refreshIdentity(main.id);
      await vi.waitFor(async () => {
        const { accounts } = await service.view(fakePaseo());
        expect(accounts.map(({ email, planSettings }) => [email, planSettings])).toEqual([
          ["z@example.com", undefined],
          ["new@example.com", plan],
        ]);
      });
    },
  );

  it("keeps the renewal date typed for it when its login names an organization for the first time", async () => {
    await seed({ accounts: [cli] as never });
    const { service, store } = start({ ...newFake(), mainSignedIn: true, identityKey: "org-1|new@example.com" });
    await service.setPlan(main.id, { kind: "renewal", date: "2027-02-03", estimated: false });
    const { apiUsage } = service as unknown as { apiUsage: ApiUsageStore };
    const setPlan = vi.spyOn(apiUsage, "setPlan");
    await inner(service).refreshIdentity(main.id);
    expect((await cliOf(store))?.identity).toBe("org-1|new@example.com");
    expect(setPlan).not.toHaveBeenCalled();
  });

  it.each([
    ["claude", "org-1|new@example.com"],
    ["codex", "chatgpt|ws|new@example.com"],
    ["grok", "grok|team|member"],
  ] as const)(
    "is paused when a terminal sign-in to %s gives it an added account's subscription",
    async (family, key) => {
      const id = MAIN_ACCOUNT_ID[family];
      const old = { email: "old@example.com", identity: key.replace(/[^|]+$/, "old@example.com") };
      const partner = { ...(await added(`${family}-x`, "new@example.com")), family, identity: key };
      await seed({
        accounts: [{ ...main, ...old, id, family, signedIn: true }, partner] as never,
        defaults: { [family]: id } as never,
      });
      const { service, store } = start({ ...newFake(), mainSignedIn: true, identityKey: key }, family);
      await inner(service).refreshIdentity(id);
      const state = await store.read();
      expect(state.accounts).toMatchObject([
        { id, email: "new@example.com", disabled: true, pausedFor: partner.id },
        { id: partner.id, disabled: false },
      ]);
      expect(state.defaults[family]).toBe(partner.id);
    },
  );

  it.each([
    ["claude", "org-1|new@example.com"],
    ["codex", "chatgpt|ws|new@example.com"],
    ["grok", "grok|team|member"],
  ] as const)("is paused when its first terminal sign-in to %s is to an added account's", async (family, key) => {
    const id = MAIN_ACCOUNT_ID[family];
    const partner = { ...(await added(`${family}-x`, "new@example.com")), family, identity: key };
    await seed({ accounts: [{ ...main, id, family, signedIn: false }, partner] as never });
    const { service, store } = start({ ...newFake(), mainSignedIn: true, identityKey: key }, family);
    await inner(service).refreshIdentity(id);
    expect((await store.read()).accounts).toMatchObject([
      { id, disabled: true, pausedFor: partner.id },
      { id: partner.id, disabled: false },
    ]);
  });

  it.each([
    ["paused for the first", { disabled: true, pausedFor: "claude-x" }, {}],
    ["in use instead of the first", {}, { disabled: true, pausedFor: main.id }],
    ["in use beside the first", {}, {}],
  ])(
    "is paused when a terminal sign-in moves it from one added account's subscription to another's (%s)",
    async (_how, cliState, firstState) => {
      const first = { ...(await added("claude-x", "old@example.com")), ...firstState };
      const second = await added("claude-y", "new@example.com");
      const old = { email: "old@example.com", identity: "personal|old@example.com" };
      await seed({ accounts: [{ ...cli, ...old, ...cliState }, first, second] as never });
      const { service, store } = start({ ...newFake(), mainSignedIn: true });
      await inner(service).refreshIdentity(main.id);
      expect((await store.read()).accounts).toMatchObject([
        { id: main.id, email: "new@example.com", disabled: true, pausedFor: second.id },
        { id: first.id, disabled: false },
        { id: second.id, disabled: false },
      ]);
    },
  );

  describe("when the two name their organization for the first time", () => {
    const orders = [
      ["the CLI login", [main.id, "claude-x"]],
      ["the added account", ["claude-x", main.id]],
    ] as const;
    const check = async (order: readonly string[], paused: "cli" | "added", partnerKey: string) => {
      const partner = await added("claude-x", "new@example.com");
      await seed({
        accounts: [
          { ...cli, ...(paused === "cli" ? { disabled: true, pausedFor: partner.id } : {}) },
          { ...partner, ...(paused === "added" ? { disabled: true, pausedFor: cli.id } : {}) },
        ] as never,
      });
      const { service, store } = start({ ...newFake(), mainSignedIn: true });
      const { claude } = (service as unknown as { adapters: { claude: FamilyAdapter } }).adapters;
      claude.identity = async (home) => ({
        signedIn: true,
        email: "new@example.com",
        plan: null,
        organization: null,
        identity: home ? partnerKey : "org-1|new@example.com",
      });
      for (const id of order) await inner(service).refreshIdentity(id);
      return (await store.read()).accounts.map(({ disabled, pausedFor }) => [disabled ?? false, pausedFor]);
    };

    it.each(orders)("stay paired if it's the same (%s first)", async (_, order) => {
      expect(await check(order, "cli", "org-1|new@example.com")).toEqual([
        [true, "claude-x"],
        [false, undefined],
      ]);
      expect(await check(order, "added", "org-1|new@example.com")).toEqual([
        [false, undefined],
        [true, main.id],
      ]);
    });

    it.each(orders)("are both in use if it isn't (%s first)", async (_, order) => {
      const both = [
        [false, undefined],
        [false, undefined],
      ];
      expect(await check(order, "cli", "org-2|new@example.com")).toEqual(both);
      expect(await check(order, "added", "org-2|new@example.com")).toEqual(both);
    });
  });

  describe("when it switches to an API key", () => {
    const id = MAIN_ACCOUNT_ID.codex;
    const who = { email: "new@example.com", identity: "chatgpt|ws|new@example.com", plan: "plus", planVerified: true };
    const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const setUp = async (cliState: object, partnerState: object) => {
      const partner = { ...(await added("codex-x")), family: "codex", ...who, ...partnerState };
      await seed({
        accounts: [{ ...main, id, family: "codex", signedIn: true, ...who, ...cliState }, partner] as never,
        defaults: { codex: partner.id } as never,
      });
      const setup = start({ ...newFake(), mainSignedIn: true }, "codex");
      const { codex } = (setup.service as unknown as { adapters: { codex: FamilyAdapter } }).adapters;
      const subscription: Identity = {
        signedIn: true,
        organization: null,
        planSource: "live",
        email: who.email,
        identity: who.identity,
        plan: who.plan,
      };
      const key: Identity = { signedIn: true, email: null, plan: "API key", organization: null, identity: null };
      const none: Identity = { signedIn: false, email: null, plan: null, organization: null, identity: null };
      const reads = { cli: key, added: subscription, key, subscription, none };
      codex.identity = async (home) => (home ? reads.added : reads.cli);
      await inner(setup.service).refreshIdentity(id);
      return { ...setup, reads };
    };

    it("is enabled without disabling the ChatGPT account", async () => {
      const { service, store } = await setUp({ disabled: true, pausedFor: "codex-x" }, {});
      await service.setAccountEnabled(fakePaseo({}, "codex"), id, true);
      await inner(service).refreshIdentity(id);
      const state = await store.read();
      expect(state.accounts).toMatchObject([
        { plan: "API key", disabled: false },
        { plan: "plus", disabled: false },
      ]);
      expect(state.defaults.codex).toBe("codex-x");
    });

    it("doesn't share the ChatGPT account's limit", async () => {
      const { service, store } = await setUp({}, { disabled: true, pausedFor: id });
      const [, partner] = (await store.read()).accounts;
      const { markLimited } = service as unknown as { markLimited(...args: unknown[]): Promise<unknown> };
      await markLimited.call(service, partner, until, "window", "turn");
      expect((await store.read()).accounts.map(({ limitedUntil }) => limitedUntil ?? null)).toEqual([null, until]);
    });

    it("brings back the ChatGPT account paused for it, which takes its renewal date again", async () => {
      const { service, store } = await setUp({}, { disabled: true, pausedFor: id });
      const [cliLogin, partner] = (await store.read()).accounts;
      expect(cliLogin).toMatchObject({ plan: "API key", disabled: false });
      expect(partner).toMatchObject({ plan: "plus", disabled: false });
      expect(partner?.pausedFor).toBeUndefined();
      await expect(
        service.setPlan("codex-x", { kind: "renewal", date: "2027-02-03", estimated: false }),
      ).resolves.not.toThrow();
    });

    it("leaves the renewal date typed for the subscription to the account brought back", async () => {
      const { service } = await setUp({}, { disabled: true, pausedFor: id });
      const plan = { kind: "renewal" as const, date: "2027-02-03", estimated: false };
      // Typed on the CLI login before it switched.
      const { apiUsage } = service as unknown as { apiUsage: ApiUsageStore };
      await apiUsage.setPlan(id, plan);
      const { accounts } = await service.view(fakePaseo({}, "codex"));
      expect(accounts.map((entry) => [entry.plan, entry.planSettings])).toEqual([
        ["API key", undefined],
        ["plus", plan],
      ]);
    });

    it("isn't held back by the ChatGPT login's limit, nor that one by the key's", async () => {
      const limit = { limitedUntil: until, limitKind: "window", limitSource: "turn", limitedAt: main.createdAt };
      const other = { email: "other@example.com", identity: "chatgpt|ws|other@example.com" };
      const { service, store, reads } = await setUp(limit, other);
      const cliLimit = async () => (await store.read()).accounts[0]?.limitedUntil ?? null;
      expect(await cliLimit()).toBeNull();
      await store.update((draft) => void Object.assign(required(draft.accounts[0]), limit, { limitKind: "budget" }));
      await inner(service).refreshIdentity(id);
      expect(await cliLimit()).toBe(until);
      reads.cli = reads.subscription;
      await inner(service).refreshIdentity(id);
      expect(await cliLimit()).toBeNull();
    });

    it.each([
      ["stays out of use", "removed", {}],
      ["stays out of use beside one at its limit", "removed", { limitedUntil: until, limitKind: "window" }],
      ["comes back without another account", "removed", null],
      ["stays out of use", "signed out", {}],
      ["comes back without another account", "signed out", null],
    ] as const)("%s when the account it was paused for is %s", async (_what, how, another) => {
      const { service, store, reads } = await setUp({ disabled: true, pausedFor: "codex-x" }, {});
      const other = { ...(await added("codex-y")), family: "codex" as const, identity: "chatgpt|ws|y@example.com" };
      if (another)
        await store.update(
          (draft) => void draft.accounts.push({ ...required(draft.accounts[1]), ...other, ...another } as never),
        );
      if (how === "removed") await service.remove(fakePaseo({}, "codex"), "codex-x");
      else {
        inner(service).signOutRecheckMs = 0;
        reads.added = reads.none;
        await inner(service).refreshIdentity("codex-x");
      }
      const [cliLogin] = (await store.read()).accounts;
      expect(cliLogin).toMatchObject({ id, plan: "API key", disabled: !!another });
      expect(cliLogin?.pausedFor).toBe(another ? "codex-y" : undefined);
    });

    it("gives back the default it got while the added account was signed out", async () => {
      const { service, store, reads } = await setUp({ disabled: true, pausedFor: "codex-x" }, {});
      const both = async () => (await store.read()).accounts.map(({ disabled, pausedFor }) => [disabled, pausedFor]);
      inner(service).signOutRecheckMs = 0;
      reads.cli = reads.subscription;
      await inner(service).refreshIdentity(id);
      reads.added = reads.none;
      await inner(service).refreshIdentity("codex-x");
      expect((await store.read()).defaults.codex).toBe(id);
      reads.added = reads.subscription;
      await inner(service).refreshIdentity("codex-x");
      expect(await both()).toEqual([
        [false, undefined],
        [true, id],
      ]);
      reads.cli = reads.key;
      await inner(service).refreshIdentity(id);
      expect(await both()).toEqual([
        [false, undefined],
        [false, undefined],
      ]);
      expect((await store.read()).defaults.codex).toBe("codex-x");
    });

    it("shows no Fast mode date, which nobody could clear there", async () => {
      const { service, store } = await setUp(
        { codexFastUntil: "2099-12-31" },
        { identity: "chatgpt|ws|z@example.com" },
      );
      expect((await store.read()).accounts[0]).toMatchObject({ plan: "API key" });
      await expect(service.setCodexFastUntil(fakePaseo({}, "codex"), id, "")).rejects.toThrow(/ChatGPT subscription/);
      const view = await service.view(fakePaseo({}, "codex"));
      expect(view.accounts.find((entry) => entry.id === id)?.codexFastUntil).toBeUndefined();
    });

    it("leaves the ChatGPT account's limit and usage alone when it switches back", async () => {
      const limit = { limitedUntil: until, limitKind: "window", limitSource: "reading", limitedAt: main.createdAt };
      const { service, store, reads } = await setUp({ disabled: true, pausedFor: "codex-x" }, limit);
      const { usage } = service as unknown as { usage: Map<string, unknown> };
      usage.set("codex-x", { fetchedAt: new Date().toISOString(), windows: [] });
      reads.cli = reads.subscription;
      await inner(service).refreshIdentity(id);
      expect((await store.read()).accounts).toMatchObject([{ plan: "plus" }, { plan: "plus", limitedUntil: until }]);
      expect(usage.has("codex-x")).toBe(true);
    });
  });

  describe.each(["claude", "codex"] as const)("two entries of one %s subscription", (family) => {
    const id = MAIN_ACCOUNT_ID[family];
    const settings = { quotaCeilings: { five_hour: 50 }, excludedModels: ["opus"] };
    const paused = { disabled: true, pausedFor: `${family}-x` };
    const identityOf = (email: string) => (family === "codex" ? `chatgpt|ws|${email}` : `personal|${email}`);
    const loginOf = (email: string) => ({ email, identity: identityOf(email), plan: "plus" });
    /** The CLI login and `x` share a subscription; `y`, if there, has another. */
    const setUp = async (cliState: object, addedState: object, { withY = false, inUse = `${family}-x` } = {}) => {
      const entry = async (name: string, email: string) => ({
        ...(await added(`${family}-${name}`, email)),
        ...loginOf(email),
        family,
      });
      const x = { ...(await entry("x", "new@example.com")), ...addedState };
      const y = await entry("y", "y@example.com");
      await seed({
        accounts: [
          { ...main, ...loginOf("new@example.com"), id, family, signedIn: true, ...cliState },
          x,
          ...(withY ? [y] : []),
        ] as never,
        defaults: { [family]: inUse } as never,
      });
      const setup = start({ ...newFake(), mainSignedIn: true }, family);
      const adapter = (setup.service as unknown as { adapters: Record<string, FamilyAdapter> }).adapters[family];
      const none: Identity = { signedIn: false, email: null, plan: null, organization: null, identity: null };
      const reads = {
        none,
        key: { ...none, signedIn: true, plan: "API key" },
        subscription: { ...none, ...loginOf("new@example.com"), signedIn: true, planSource: "live" as const },
        other: { ...none, ...loginOf("z@example.com"), signedIn: true, planSource: "live" as const },
        y: { ...none, ...loginOf("y@example.com"), signedIn: true, planSource: "live" as const },
      };
      let next: Identity = reads.subscription;
      required(adapter).identity = async () => next;
      inner(setup.service).signOutRecheckMs = 0;
      return {
        ...setup,
        x: x.id,
        y: y.id,
        /** Checks an entry's sign-in, which reads as `read`. */
        check: async (accountId: string, read: keyof typeof reads) => {
          next = reads[read];
          await inner(setup.service).refreshIdentity(accountId);
        },
        entry: async (accountId: string) =>
          required((await setup.store.read()).accounts.find((account) => account.id === accountId)),
      };
    };
    const kept = ({ quotaCeilings, excludedModels }: { quotaCeilings?: object; excludedModels?: string[] }) => ({
      quotaCeilings,
      excludedModels,
    });
    const nothing = { quotaCeilings: undefined, excludedModels: undefined };

    it("keep a removed quota maximum and skipped model removed at the next check", async () => {
      const { service, x, check, entry } = await setUp({ ...paused, ...settings }, settings);
      (service as unknown as { usage: Map<string, unknown> }).usage.set(x, {
        fetchedAt: new Date().toISOString(),
        windows: [{ id: "five_hour", label: "5-hour", usedPercent: 10, resetsAt: null, minutes: 300 }],
      });
      await service.setQuotaCeiling(x, "five_hour", 100);
      await service.setPriority(x, undefined, undefined, []);
      await check(x, "subscription");
      expect(kept(await entry(x))).toEqual(nothing);
    });

    it.each(["hidden", "key", "other"] as const)(
      "leave their maximums and skipped models to the added one when the CLI login is out of use (%s)",
      async (why) => {
        const { service, x, check, entry } = await setUp(settings, { disabled: true, pausedFor: id }, { inUse: id });
        if (why === "hidden") await service.setCliLoginsHidden(fakePaseo({}, family), true);
        else await check(id, why);
        expect(await entry(x)).toMatchObject({ disabled: false, ...settings });
        // They were the subscription's, not the next person's.
        if (why === "other") expect(kept(await entry(id))).toEqual(nothing);
      },
    );

    it("keep the CLI login's own maximum when someone else signs in to it", async () => {
      const own = { quotaCeilings: { five_hour: 70 } };
      const { check, entry } = await setUp({ ...paused, ...own }, settings);
      await check(id, "other");
      expect(kept(await entry(id))).toEqual({ ...nothing, ...own });
    });

    it("don't make an entry the default that's signed out or on an API key", async () => {
      const signedOut = await setUp(paused, {});
      await signedOut.check(signedOut.x, "none");
      expect((await signedOut.store.read()).defaults[family]).toBe(id);
      await signedOut.check(id, "key");
      expect((await signedOut.store.read()).defaults[family]).toBe(id);

      const onKey = await setUp(paused, {});
      await onKey.check(id, "key");
      await onKey.check(onKey.x, "key");
      await onKey.check(onKey.x, "subscription");
      expect((await onKey.store.read()).defaults[family]).toBe(onKey.x);
    });

    it("give the default to the one in use when the default account is removed", async () => {
      const { service, x, y } = await setUp(paused, {}, { withY: true, inUse: `${family}-y` });
      await service.remove(fakePaseo({}, family), y);
      const { accounts } = await service.view(fakePaseo({}, family));
      expect(accounts.filter(({ isDefault }) => isDefault).map((account) => account.id)).toEqual([x]);
    });

    it.each([
      ["removed", "removed"],
      ["removed", "signed out"],
      ["signed out", "removed"],
      ["signed out", "signed out"],
    ] as const)(
      "bring back the CLI login on an API key once every other account is gone (first %s, then %s)",
      async (first, second) => {
        const { service, x, y, check, entry } = await setUp(paused, {}, { withY: true });
        const end = (accountId: string, how: "removed" | "signed out") =>
          how === "removed" ? service.remove(fakePaseo({}, family), accountId) : check(accountId, "none");
        await check(id, "key");
        await end(x, first);
        await check(y, "y");
        expect(await entry(id)).toMatchObject({ disabled: true, pausedFor: y });
        await end(y, second);
        expect((await entry(id)).disabled).toBe(false);
        expect((await entry(id)).pausedFor).toBeUndefined();
      },
    );

    it("bring back the CLI login once it leaves its API key for a subscription nobody else has", async () => {
      const { service, x, check, entry } = await setUp(paused, {}, { withY: true });
      await check(id, "key");
      await service.remove(fakePaseo({}, family), x);
      await check(id, "subscription");
      expect(await entry(id)).toMatchObject({ plan: "plus", disabled: false });
    });

    it("don't put an added login on an API key in the CLI login's place", async () => {
      const { service, x, check, entry } = await setUp({}, { disabled: true, pausedFor: id }, { inUse: id });
      await check(x, "key");
      await service.setCliLoginsHidden(fakePaseo({}, family), true);
      expect((await entry(id)).disabled).toBe(false);
      expect(await entry(x)).toMatchObject({ disabled: true, pausedFor: id });
    });
  });

  it("offers Paseo no usage source for an added login on an API key", async () => {
    const partner = { ...(await added("claude-x", "new@example.com")), plan: "API key" };
    await seed({ accounts: [cli, partner] as never });
    const { service } = start({ ...newFake(), mainSignedIn: true });
    expect(await service.managedUsageAccounts()).toEqual([]);
    const { store } = service as unknown as { store: StateStore };
    await store.update((draft) => void Object.assign(required(draft.accounts[1]), { plan: "max" }));
    expect(await service.managedUsageAccounts()).toHaveLength(1);
  });

  describe("when it switches to an Anthropic API key", () => {
    const window = { id: "five_hour", label: "5-hour", usedPercent: 80, resetsAt: null, minutes: 300 };
    const setUp = async () => {
      const partner = { ...(await added("claude-x", "new@example.com")), plan: "max" };
      await seed({
        accounts: [{ ...cli, plan: "max", disabled: true, pausedFor: partner.id }, partner] as never,
        defaults: { claude: partner.id } as never,
      });
      const setup = start({ ...newFake(), mainSignedIn: true });
      const { claude } = (setup.service as unknown as { adapters: { claude: FamilyAdapter } }).adapters;
      const none = { email: null, plan: null, organization: null, identity: null };
      const plan: Identity = { ...none, signedIn: true, email: "new@example.com", plan: "pro", planSource: "fallback" };
      const subscription: Identity = { ...plan, identity: "personal|new@example.com" };
      const reads = {
        cli: { ...none, signedIn: true, plan: "API key" } as Identity,
        added: { ...subscription, plan: "max" } as Identity,
        subscription,
        none: { ...none, signedIn: false } as Identity,
      };
      claude.identity = async (home) => (home ? reads.added : reads.cli);
      const usage = vi.fn(async () => ({
        fetchedAt: new Date().toISOString(),
        windows: [window],
        error: null,
        cached: false,
        resets: null,
      }));
      claude.usage = usage;
      await inner(setup.service).refreshIdentity(main.id);
      return { ...setup, partner, reads, usage };
    };

    it("doesn't take the subscription's place, nor its default", async () => {
      const { service, store, partner, reads } = await setUp();
      const other = await added("claude-y");
      await store.update((draft) => void draft.accounts.push(other as never));
      inner(service).signOutRecheckMs = 0;
      reads.added = reads.none;
      await inner(service).refreshIdentity(partner.id);
      const state = await store.read();
      expect(state.accounts).toMatchObject([
        { id: main.id, plan: "API key", disabled: true },
        { id: partner.id, signedIn: false },
        { id: "claude-y" },
      ]);
      expect(state.defaults.claude).toBe(partner.id);
    });

    it("shows no usage of the subscription it's still signed in to", async () => {
      const { service, usage } = await setUp();
      await service.refreshUsage(main.id, true);
      expect(usage).not.toHaveBeenCalled();
      const shown = async () =>
        (await service.view(fakePaseo())).accounts.find((account) => account.id === main.id)?.usage;
      expect(await shown()).toMatchObject({ windows: [], error: null });
    });

    it("is a subscription again once it runs on a token that names no plan", async () => {
      const { service, store, reads, usage } = await setUp();
      // What `claude auth status` says with `CLAUDE_CODE_OAUTH_TOKEN` set: signed in, no account and no plan.
      reads.cli = { ...reads.none, signedIn: true };
      await inner(service).refreshIdentity(main.id);
      await service.refreshUsage(main.id, true);
      expect((await store.read()).accounts.find(({ id }) => id === main.id)?.plan).toBeNull();
      expect(usage).toHaveBeenCalledOnce();
    });

    it("pairs again when it's back, without changing the other one's plan", async () => {
      const { service, store, partner, reads, usage } = await setUp();
      reads.cli = reads.subscription;
      await service.refreshUsage(main.id, true, false, true);
      expect((await store.read()).accounts).toMatchObject([
        { id: main.id, plan: "pro", disabled: true, pausedFor: partner.id },
        { id: partner.id, plan: "max", disabled: false },
      ]);
      await service.refreshUsage(main.id, true);
      expect(usage).toHaveBeenCalledTimes(1);
    });
  });

  it("hands the default to its partner when it stays paused after CLI logins were hidden", async () => {
    const partner = await added("claude-x", "new@example.com");
    await seed({
      accounts: [cli, partner, await added("claude-y")] as never,
      defaults: { claude: cli.id } as never,
    });
    const { service, store } = start({ ...newFake(), mainSignedIn: true });
    await service.setCliLoginsHidden(fakePaseo(), true);
    await service.setCliLoginsHidden(fakePaseo(), false);
    expect(await cliOf(store)).toMatchObject({ disabled: true, pausedFor: partner.id });
    expect((await store.read()).defaults.claude).toBe(partner.id);
  });

  it("leaves the added account's plan and limit alone once it holds an API key", async () => {
    const who = { email: "new@example.com", identity: "chatgpt|ws|new@example.com", plan: "plus", planVerified: true };
    const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const limit = { limitedUntil: until, limitKind: "window", limitSource: "reading", limitedAt: main.createdAt };
    const partner = { ...(await added("codex-x")), ...who, ...limit, family: "codex" };
    const id = MAIN_ACCOUNT_ID.codex;
    const paused = { ...main, ...who, id, family: "codex", signedIn: true, disabled: true, pausedFor: partner.id };
    await seed({ accounts: [paused, partner] as never });
    const { service, store } = start(newFake(), "codex");
    const { codex } = (service as unknown as { adapters: { codex: FamilyAdapter } }).adapters;
    codex.identity = async () => ({
      signedIn: true,
      email: null,
      plan: "API key",
      organization: null,
      identity: null,
    });
    await inner(service).refreshIdentity(id);
    expect((await store.read()).accounts).toMatchObject([
      { id, plan: "API key" },
      { id: partner.id, plan: "plus", limitedUntil: until },
    ]);
  });

  it("comes back when shown again while its partner is signed out", async () => {
    const partner = { ...(await added("claude-x", "new@example.com")), signedIn: false };
    await seed({ accounts: [cli, partner, await added("claude-y")] as never });
    const { service, store } = start({ ...newFake(), mainSignedIn: true });
    await service.setCliLoginsHidden(fakePaseo(), true);
    expect((await cliOf(store))?.disabled).toBe(true);
    await service.setCliLoginsHidden(fakePaseo(), false);
    expect((await cliOf(store))?.disabled).toBe(false);
  });

  it.each([
    ["another account is there", true],
    ["it's the only other one", false],
  ])("hands over to the account paused for it when it's hidden and %s", async (_what, another) => {
    const partner = { ...(await added("claude-x", "new@example.com")), disabled: true, pausedFor: main.id };
    await seed({ accounts: [cli, partner, ...(another ? [await added("claude-y")] : [])] as never });
    const { service, store } = start({ ...newFake(), mainSignedIn: true });
    await service.setCliLoginsHidden(fakePaseo(), true);
    const [hidden, shown] = (await store.read()).accounts;
    expect([hidden?.disabled, shown?.disabled, shown?.pausedFor]).toEqual([true, false, undefined]);
  });

  describe("when the one in use signs out", () => {
    const setUp = async (paused: "cli" | "added", hidden = false) => {
      const partner = await added("claude-x", "new@example.com");
      await seed({
        accounts: [
          { ...cli, ...(paused === "cli" ? { disabled: true, pausedFor: partner.id } : {}) },
          { ...partner, ...(paused === "added" ? { disabled: true, pausedFor: main.id } : {}) },
        ] as never,
        defaults: { claude: paused === "cli" ? partner.id : main.id } as never,
        ...(hidden && { pausedCliLogins: [] }),
      });
      const setup = start({ ...newFake(), mainSignedIn: paused === "cli" });
      if (paused === "added") setup.fake.signedIn.add(partner.home);
      inner(setup.service).signOutRecheckMs = 0;
      return { ...setup, partner, out: paused === "cli" ? partner.id : main.id };
    };

    it.each(["cli", "added"] as const)(
      "is replaced by the other one, and stays paused for it (%s paused)",
      async (paused) => {
        const { service, store, fake, partner, out } = await setUp(paused);
        await settled(async () => {
          await inner(service).refreshIdentity(out);
          expect((await store.read()).accounts.find(({ id }) => id === out)?.signedIn).toBe(false);
        });
        const other = paused === "cli" ? main.id : partner.id;
        const expected = [
          { id: other, signedIn: true, disabled: false },
          { id: out, disabled: true, pausedFor: other },
        ];
        const state = await store.read();
        expect(state.accounts).toEqual(expect.arrayContaining(expected.map((entry) => expect.objectContaining(entry))));
        expect(state.defaults.claude).toBe(other);
        // Signing it in again in a terminal changes nothing.
        fake.mainSignedIn = true;
        fake.signedIn.add(partner.home);
        await inner(service).refreshIdentity(out);
        expect((await store.read()).accounts).toEqual(
          expect.arrayContaining(expected.map((entry) => expect.objectContaining({ ...entry, signedIn: true }))),
        );
      },
    );

    describe.each(["cli", "added"] as const)("and then the other one too (%s paused)", (paused) => {
      const bothOut = async () => {
        const setup = await setUp(paused);
        const { service, store, fake, partner, out } = setup;
        const check = async (id: string, signedIn: boolean) => {
          await settled(async () => {
            await inner(service).refreshIdentity(id);
            expect((await store.read()).accounts.find((entry) => entry.id === id)?.signedIn).toBe(signedIn);
          });
        };
        await check(out, false);
        fake.mainSignedIn = false;
        fake.signedIn.clear();
        await check(paused === "cli" ? main.id : partner.id, false);
        const signIn = () => {
          if (paused === "cli") fake.signedIn.add(partner.home);
          else fake.mainSignedIn = true;
        };
        const inUse = async () => {
          const entry = (await store.read()).accounts.find(({ id }) => id === out);
          return entry?.signedIn && !entry.disabled && !entry.pausedFor;
        };
        return { ...setup, check, signIn, inUse };
      };

      it("is in use again once it's signed in on its card", async () => {
        const { service, out, completeLogin, signIn, inUse } = await bothOut();
        await service.startLogin("claude", "code", out);
        signIn();
        await completeLogin();
        expect(await inUse()).toBe(true);
      });

      it("is in use again once it's signed in in a terminal", async () => {
        const { out, check, signIn, inUse } = await bothOut();
        signIn();
        await check(out, true);
        expect(await inUse()).toBe(true);
      });
    });

    it("leaves its quota maximums and skipped models to the one that takes its place, unless that has its own", async () => {
      const { service, store, out } = await setUp("cli");
      await store.update((draft) => {
        required(draft.accounts.find(({ id }) => id === main.id)).excludedModels = ["haiku"];
        Object.assign(required(draft.accounts.find(({ id }) => id === out)), {
          quotaCeilings: { five_hour: 50 },
          excludedModels: ["opus"],
        });
      });
      await settled(async () => {
        await inner(service).refreshIdentity(out);
        expect((await store.read()).defaults.claude).toBe(main.id);
      });
      expect((await store.read()).accounts.find(({ id }) => id === main.id)).toMatchObject({
        quotaCeilings: { five_hour: 50 },
        excludedModels: ["haiku"],
      });
    });

    it("leaves the renewal date typed for the subscription to the one that takes its place", async () => {
      const { service, partner, out } = await setUp("cli");
      service.attach(fakePaseo());
      const day = new Date(Date.now() + 86_400_000);
      const date = [day.getFullYear(), day.getMonth() + 1, day.getDate()]
        .map((part) => String(part).padStart(2, "0"))
        .join("-");
      const plan = { kind: "renewal" as const, date, estimated: false };
      await service.setPlan(partner.id, plan);
      const shown = async () => {
        const { accounts } = await service.view(fakePaseo());
        const { prefs } = required(await service.alertInputs());
        return {
          alerts: dueAlerts(accounts, prefs, Date.now()).map(({ key }) => key.split(":").slice(0, 2).join(":")),
          next: nextActions(accounts, Date.now()).length,
          dates: accounts.map(({ planSettings }) => planSettings?.kind === "renewal" && planSettings.date),
        };
      };
      expect(await shown()).toEqual({ alerts: [`renewal:${partner.id}`], next: 1, dates: [false, date] });
      await settled(async () => {
        await inner(service).refreshIdentity(out);
        expect(await shown()).toEqual({ alerts: [`renewal:${main.id}`], next: 1, dates: [date, false] });
      });
      // Its card changes and clears it.
      await service.setPlan(main.id, { ...plan, date: "2027-02-03" });
      expect((await shown()).dates).toEqual(["2027-02-03", false]);
      await service.setPlan(main.id, null);
      expect(await shown()).toEqual({ alerts: [], next: 0, dates: [false, false] });
    });

    it("leaves it the renewal date also when it's removed", async () => {
      const { service, partner } = await setUp("cli");
      const plan = { kind: "renewal" as const, date: "2027-02-03", estimated: false };
      await service.setPlan(partner.id, plan);
      await service.remove(fakePaseo(), partner.id);
      expect((await service.view(fakePaseo())).accounts.map(({ planSettings }) => planSettings)).toEqual([plan]);
    });

    it.each(["hidden", "disabled by hand"])("leaves it the renewal date also while it's %s", async (how) => {
      const partner = await added("claude-x", "new@example.com");
      const other = await added("claude-y", "other@example.com");
      const hidden = how === "hidden";
      await seed({
        accounts: [
          { ...cli, disabled: true, ...(hidden && { pausedFor: partner.id }) },
          partner,
          { ...other, identity: "personal|other@example.com" },
        ] as never,
        defaults: { claude: partner.id } as never,
        ...(hidden && { pausedCliLogins: [main.id] }),
      });
      const { service, store } = start({ ...newFake(), mainSignedIn: true });
      const plan = { kind: "renewal" as const, date: "2027-02-03", estimated: false };
      await service.setPlan(partner.id, plan);
      await service.remove(fakePaseo(), partner.id);
      if (hidden) await service.setCliLoginsHidden(fakePaseo(), false);
      else await service.setAccountEnabled(fakePaseo(), main.id, true);
      expect((await store.read()).accounts.find(({ id }) => id === main.id)?.disabled).toBe(false);
      const { accounts } = await service.view(fakePaseo());
      expect(accounts.find(({ id }) => id === main.id)?.planSettings).toEqual(plan);
    });

    it("isn't replaced by a hidden CLI login until that's shown again", async () => {
      const { service, store, partner } = await setUp("cli", true);
      await inner(service).refreshIdentity(partner.id);
      await settled(async () => {
        await inner(service).refreshIdentity(partner.id);
        expect((await store.read()).accounts[1]?.signedIn).toBe(false);
      });
      expect((await cliOf(store))?.disabled).toBe(true);
      await service.setCliLoginsHidden(fakePaseo(), false);
      await inner(service).refreshIdentity(partner.id);
      expect((await cliOf(store))?.disabled).toBe(false);
    });
  });

  it("sends a reset request its removed partner got no answer to again under the same claim", async () => {
    const partner = await added("claude-x", "new@example.com");
    await seed({
      accounts: [{ ...cli, disabled: true, pausedFor: partner.id }, partner] as never,
      defaults: { claude: partner.id } as never,
    });
    const { service } = start({ ...newFake(), mainSignedIn: true });
    const claims: unknown[] = [];
    const { claude } = (service as unknown as { adapters: { claude: FamilyAdapter } }).adapters;
    claude.redeemReset = async (_home, options) => {
      claims.push(options?.claimId);
      return { outcome: "error", message: "The reset request didn't finish.", left: null };
    };
    await service.redeem(fakePaseo(), partner.id);
    await service.remove(fakePaseo(), partner.id);
    await service.redeem(fakePaseo(), main.id);
    expect(claims).toHaveLength(2);
    expect(claims[1]).toBe(claims[0]);
  });

  it("starts with no reset refused or used when someone else signs in to it", async () => {
    await seed({ accounts: [{ ...cli, email: "old@example.com", identity: "personal|old@example.com" }] as never });
    const { service } = start({ ...newFake(), mainSignedIn: true });
    const { resetRefusedAt, lastRedeemAt } = service as unknown as Record<string, Map<string, number>>;
    for (const times of [resetRefusedAt, lastRedeemAt]) required(times).set(main.id, Date.now());
    await inner(service).refreshIdentity(main.id);
    expect([...required(resetRefusedAt).keys(), ...required(lastRedeemAt).keys()]).toEqual([]);
  });
});

it("pairs existing Antigravity entries when the user selects a new default", async () => {
  const family = "antigravity";
  const identity = "antigravity|new@example.com";
  const cli = { ...main, id: MAIN_ACCOUNT_ID[family], family, signedIn: true, identity };
  const added = {
    ...managed("antigravity-existing", join(homes(), "antigravity-existing")),
    family,
    signedIn: true,
    identity,
  };
  await seed({ accounts: [cli, added] as never });
  const { service, store } = start({ ...newFake(), mainSignedIn: true, identityKey: identity }, family);

  await service.setDefault(fakePaseo(), added.id);
  const state = await store.read();
  expect(state.defaults.antigravity).toBe(added.id);
  expect(state.accounts.find((account) => account.id === cli.id)).toMatchObject({
    disabled: true,
    pausedFor: added.id,
    signedIn: true,
  });
  expect(state.accounts.find((account) => account.id === added.id)?.disabled).toBe(false);
});

it("does not pair ChatGPT sign-ins when the workspace could not be verified", async () => {
  const identity = "chatgpt-email|new@example.com|plus";
  const cli = {
    ...main,
    id: MAIN_ACCOUNT_ID.codex,
    family: "codex" as const,
    email: "new@example.com",
    identity: "chatgpt|workspace|new@example.com",
  };
  await seed({ accounts: [cli] as never });
  const { service, store, fake, completeLogin } = start(
    { ...newFake(), mainSignedIn: true, identityKey: identity },
    "codex",
  );
  const login = await service.startLogin("codex", "code");
  fake.signedIn.add(join(homes(), `codex-${login.id}`));
  await completeLogin();
  expect((await service.view(fakePaseo())).logins.find((entry) => entry.id === login.id)?.step).toBe("failed");
  expect((await store.read()).accounts).toMatchObject([{ id: cli.id, disabled: false }]);
});

describe("signing an account in again as someone else", () => {
  it.each([
    // Outside homes/, Claude accounts are kept since #69. Kept signed in as someone else, the
    // next identity check would adopt that login, maybe as a second account on one subscription.
    ["kept outside homes/", external],
    ["in homes/", () => join(homes(), "claude-work01")],
  ])("signs out the login it just wrote, wherever the home is (%s)", async (_, where) => {
    const home = where();
    await makeHome(home);
    const account = {
      ...managed("claude-work01", home),
      email: "old@example.com",
      identity: "personal|old@example.com",
    };
    await seed({ accounts: [main, account] as never });
    const { service, store, fake, completeLogin } = start();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const login = await service.startLogin("claude", "code", account.id);
    fake.signedIn.add(home);
    await completeLogin();
    const view = (await service.view(fakePaseo())).logins.find((entry) => entry.id === login.id);
    expect(view?.step).toBe("failed");

    expect(fake.signOuts).toEqual([home]);
    expect(view?.message).toContain("You signed in as new@example.com, but this is old@example.com.");
    expect(await exists(home)).toBe(true);
    // Its home holds no login now, so nothing is routed to it.
    expect((await store.read()).accounts.find(({ id }) => id === account.id)?.signedIn).toBe(false);
  });

  it("signs out a duplicate login on an account that has no identity stored", async () => {
    const home = join(homes(), "claude-work01");
    await makeHome(home);
    const who = { email: "new@example.com", identity: "personal|new@example.com" };
    await seed({
      accounts: [
        main,
        { ...managed("claude-other", join(homes(), "claude-other")), ...who, signedIn: true },
        { ...managed("claude-work01", home), signedIn: false },
      ] as never,
    });
    const { service, store, fake, completeLogin } = start();
    const login = await service.startLogin("claude", "code", "claude-work01");
    fake.signedIn.add(home);
    await completeLogin();
    const view = (await service.view(fakePaseo())).logins.find((entry) => entry.id === login.id);
    expect(view).toMatchObject({ step: "failed", message: expect.stringContaining("already added") });
    expect(fake.signOuts).toEqual([home]);
    expect((await store.read()).accounts.at(-1)).toMatchObject({ signedIn: false, identity: null });
  });

  it("doesn't hand the account over when the sign-in is canceled while it's verified", async () => {
    const home = join(homes(), "claude-work01");
    await makeHome(home);
    const who = { email: "old@example.com", identity: "personal|old@example.com" };
    await seed({ accounts: [main, { ...managed("claude-work01", home), ...who, signedIn: true }] as never });
    const { service, store, fake, completeLogin } = start();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const login = await service.startLogin("claude", "code", "claude-work01");
    // The CLI has written the other person's login by the time the dialog is closed.
    fake.signedIn.add(home);
    const { claude } = (service as unknown as { adapters: { claude: FamilyAdapter } }).adapters;
    const { identity } = claude;
    claude.identity = async (...args) => {
      claude.identity = identity;
      const read = await identity(...args);
      await service.cancelLogin(login.id);
      return read;
    };
    await completeLogin();
    expect((await store.read()).accounts.at(-1)).toMatchObject({ ...who, signedIn: false });
  });
});

describe("an account whose login key changed", () => {
  const ada = { email: "new@example.com", identity: "chatgpt|ws1|new@example.com" };
  const signedIn = (id: string, who: object) => ({ ...managed(id, join(homes(), id)), ...who, signedIn: true });

  it.each([
    ["the CLI login has the same workspace", () => ({ ...main, ...ada, signedIn: true })],
    [
      "another account has another one",
      () => signedIn("codex-two", { ...ada, identity: "chatgpt|ws2|new@example.com" }),
    ],
  ])("renews when Codex can't tell the workspace and %s", async (_, other) => {
    const account = { ...signedIn("codex-one", ada), family: "codex" };
    await makeHome(account.home);
    await seed({ accounts: [{ ...other(), family: "codex" }, account] as never });
    const { service, store, fake, completeLogin } = start(newFake(), "codex");
    fake.identityKey = ada.identity;
    fake.signedIn.add(account.home);
    const login = await service.startLogin("codex", "browser", account.id);
    fake.identityKey = "chatgpt-email|new@example.com|plus";
    await completeLogin();
    const view = (await service.view(fakePaseo({}, "codex"))).logins.find((entry) => entry.id === login.id);
    expect(view).toMatchObject({ step: "done", message: null });
    expect(fake.signOuts).toEqual([]);
    expect((await store.read()).accounts.at(-1)).toMatchObject({ ...ada, signedIn: true });
  });

  it("keeps its login when another account turns out to have the same one", async () => {
    const who = { email: "new@example.com", identity: "org-1|new@example.com" };
    const account = signedIn("claude-one", who);
    await makeHome(account.home);
    await seed({ accounts: [main, signedIn("claude-two", who), account] as never });
    const { service, store, fake, completeLogin } = start();
    fake.identityKey = who.identity;
    const login = await service.startLogin("claude", "code", account.id);
    fake.signedIn.add(account.home);
    await completeLogin();
    const view = (await service.view(fakePaseo())).logins.find((entry) => entry.id === login.id);
    expect(view).toMatchObject({ step: "failed", message: expect.stringContaining("already added") });
    expect(fake.signOuts).toEqual([]);
    expect((await store.read()).accounts.at(-1)?.signedIn).toBe(true);
  });

  it("takes the organization its CLI didn't report before, but no other person's login", async () => {
    const account = signedIn("claude-one", { email: "new@example.com", identity: "personal|new@example.com" });
    await makeHome(account.home);
    await seed({ accounts: [main, account] as never });
    const { service, store, fake, completeLogin } = start();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const stored = async () => (await store.read()).accounts.at(-1);
    fake.signedIn.add(account.home);
    fake.identityKey = "org-1|new@example.com";
    const login = await service.startLogin("claude", "code", account.id);
    await completeLogin();
    const view = (await service.view(fakePaseo())).logins.find((entry) => entry.id === login.id);
    expect(view?.step).toBe("done");
    expect(await stored()).toMatchObject({ signedIn: true, identity: "org-1|new@example.com" });

    fake.identityKey = "org-2|new@example.com";
    await service.view(fakePaseo(), true, account.id);
    expect(await stored()).toMatchObject({ signedIn: false, identity: "org-1|new@example.com" });
  });

  it.each([
    ["set", 100, null],
    ["lift", 5, new Date(Date.now() + 3 * 3_600_000).toISOString()],
  ])("doesn't %s the CLI login's limit by the usage of someone else's login in its folder", async (_, used, until) => {
    const who = { email: "old@example.com", identity: "org-1|old@example.com" };
    const limit = until
      ? { limitedUntil: until, limitKind: "window", limitedAt: new Date(Date.now() - 3_600_000).toISOString() }
      : {};
    const account = signedIn("claude-one", { ...who, ...limit });
    await makeHome(account.home);
    await seed({ accounts: [{ ...main, ...who, ...limit, signedIn: true }, account] as never });
    const { service, store, fake } = start();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    fake.signedIn.add(account.home);
    const { claude } = (service as unknown as { adapters: { claude: FamilyAdapter } }).adapters;
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    claude.usage = async () => ({
      fetchedAt: new Date().toISOString(),
      windows: [{ id: "five_hour", label: "5-hour", usedPercent: used, resetsAt }],
      error: null,
      cached: false,
      resets: null,
    });
    await service.view(fakePaseo(), true, account.id);
    // Signed out by now, so its folder isn't asked for usage at all.
    await service.refreshUsage(account.id, true);
    expect((await store.read()).accounts).toMatchObject([
      { kind: "main", limitedUntil: until },
      { id: account.id, signedIn: false },
    ]);
    expect(service.cachedUsage(account.id)).toBeUndefined();
  });
});

describe("a sign-in into an account that's being removed", () => {
  const work = () => managed("claude-work01", join(homes(), "claude-work01"));
  const stepOf = async (service: ReturnType<typeof start>["service"], id: string) =>
    (await service.view(fakePaseo())).logins.find((entry) => entry.id === id);

  it("is canceled by the removal, and never adds the account back", async () => {
    await makeHome(work().home);
    await seed({ accounts: [main, work()] as never });
    const { service, store, fake, completeLogin } = start();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const login = await service.startLogin("claude", "code", work().id);
    await service.remove(fakePaseo(), work().id);
    expect((await stepOf(service, login.id))?.step).toBe("canceled");

    fake.signedIn.add(work().home);
    await completeLogin();
    expect((await store.read()).accounts.map((account) => account.id)).toEqual([main.id]);
    expect((await stepOf(service, login.id))?.step).toBe("canceled");
  });

  it("that's removed as the sign-in is saved says so, and stays removed", async () => {
    await makeHome(work().home);
    await seed({ accounts: [main, work()] as never });
    const { service, store, fake, completeLogin } = start();
    const login = await service.startLogin("claude", "code", work().id);
    const update = store.update.bind(store);
    vi.spyOn(store, "update").mockImplementationOnce((change) =>
      update((draft) => {
        draft.accounts = draft.accounts.filter((account) => account.id !== work().id);
        change(draft);
      }),
    );

    fake.signedIn.add(work().home);
    await completeLogin();
    expect(await stepOf(service, login.id)).toMatchObject({
      step: "failed",
      message: "That account was removed while you were signing in, so it wasn't added back.",
    });
    expect((await store.read()).accounts.map((account) => account.id)).toEqual([main.id]);
  });

  it("whose account can't be saved ends as failed, rather than verifying forever", async () => {
    const { service, store, fake, completeLogin } = start();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const login = await service.startLogin("claude", "code");
    const home = join(homes(), `claude-${login.id}`);
    vi.spyOn(store, "update").mockRejectedValueOnce(new Error("disk full"));

    fake.signedIn.add(home);
    await completeLogin();
    expect(await stepOf(service, login.id)).toMatchObject({
      step: "failed",
      message: "Signed in, but Paseo Subscriptions couldn't save the account: disk full",
    });
    // Still listed for cleanup, as any failed sign-in.
    expect(Object.keys((await store.read()).cleanup)).toEqual([home]);
  });
});

it("pairs the CLI slot after a restart exposes the same managed Codex identity", async () => {
  const family = "codex";
  const identity = "chatgpt|workspace|new@example.com";
  const cli = { ...main, id: MAIN_ACCOUNT_ID.codex, family, signedIn: true, identity: "chatgpt|old|old@example.com" };
  const added = {
    ...managed("codex-existing", join(homes(), "codex-existing")),
    family,
    signedIn: true,
    email: "new@example.com",
    identity,
  };
  await seed({ accounts: [cli, added] as never });
  const { service, store } = start({ ...newFake(), mainSignedIn: true, identityKey: identity }, family);
  await service.start();
  expect((await store.read()).accounts.find((a) => a.id === cli.id)).toMatchObject({
    disabled: true,
    pausedFor: added.id,
    signedIn: true,
  });
});
