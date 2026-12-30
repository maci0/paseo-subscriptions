import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preferences } from "../../shared/preferences";
import { required } from "../../shared/required.test-support";
import type { FamilyAdapter, UsageRead } from "../providers/adapter";
import { ClaudeAdapter } from "../providers/claude";
import { CodexAdapter } from "../providers/codex";
import type { FamilyResolver } from "../providers/families";
import { GrokAdapter } from "../providers/grok";
import { MuseAdapter } from "../providers/muse";
import { Service } from "../service";
import { claudeClearTextProxy, writeAccountApi, writeAccountProxy } from "../storage/homes";
import { homesDir } from "../storage/paths";
import { MAIN_ACCOUNT_ID, StateStore, type StoredAccount } from "../storage/state";

let root: string;
let previousHome: string | undefined;
let previousUserHome: string | undefined;
let previousClaudeConfigDir: string | undefined;
let previousPath: string | undefined;
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-atomicity-"));
  previousHome = process.env.PASEO_HOME;
  previousUserHome = process.env.HOME;
  previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  previousPath = process.env.PATH;
  process.env.PASEO_HOME = join(root, "paseo");
  process.env.HOME = join(root, "user");
  process.env.CLAUDE_CONFIG_DIR = join(root, "user", ".claude");
  await mkdir(join(root, "user", ".claude"), { recursive: true });
  await mkdir(join(root, "paseo"), { recursive: true });
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  if (previousUserHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousUserHome;
  if (previousClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
  if (previousPath === undefined) delete process.env.PATH;
  else process.env.PATH = previousPath;
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function stored(
  id: string,
  label: string,
  family: "claude" | "codex" = "claude",
  kind: "main" | "managed" = "managed",
  fields: Partial<StoredAccount> = {},
): StoredAccount {
  return {
    id,
    family,
    label,
    autoLabel: false,
    kind,
    home: kind === "main" ? null : join(homesDir(), id),
    email: "alice@example.com",
    plan: "Pro",
    organization: null,
    identity: `${family}|alice`,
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

function fakeAdapter(family: "claude" | "codex", overrides: Partial<FamilyAdapter> = {}): FamilyAdapter {
  return {
    family,
    portable: family === "claude",
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    env: async () => ({}),
    prepareHome: async () => undefined,
    identity: async () => ({
      signedIn: true,
      email: "alice@example.com",
      plan: "Pro",
      organization: null,
      identity: `${family}|alice`,
    }),
    usage: async () => okUsage(),
    login: async () => {
      throw new Error("not used");
    },
    logout: async () => undefined,
    redeemReset: async () => ({ outcome: "none", message: "", left: null }),
    detectLimit: () => null,
    detectSignOut: () => null,
    ...overrides,
  };
}

function makePaseo(
  agents: Array<{
    id: string;
    provider: string;
    status?: string;
    archivedAt?: string | null;
    metadata?: Record<string, unknown>;
  }> = [],
) {
  const reloads: string[] = [];
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }) },
    providers: {
      listModels: async () => ({ models: [{ id: "opus", isSelectable: true }] }),
    },
    agents: {
      list: async () => ({
        entries: agents.map((agent) => ({
          agent: {
            id: agent.id,
            provider: agent.provider,
            status: agent.status ?? "idle",
            archivedAt: agent.archivedAt ?? null,
            metadata: agent.metadata ?? {},
          },
          project: null,
        })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (agentId: string) => ({
        refresh: async () => {
          const found = agents.find((a) => a.id === agentId);
          return {
            agent: found
              ? {
                  id: found.id,
                  provider: found.provider,
                  status: found.status ?? "idle",
                  archivedAt: found.archivedAt ?? null,
                  metadata: found.metadata ?? {},
                }
              : null,
          };
        },
        reload: async () => {
          reloads.push(agentId);
          return null;
        },
        timeline: { append: async () => undefined, refetch: async () => ({ entries: [] }) },
        setMetadata: async () => undefined,
      }),
    },
  };
  return { paseo: paseo as never, reloads };
}

function makeService(
  store: StateStore,
  options: {
    claude?: Partial<FamilyAdapter>;
    codex?: Partial<FamilyAdapter>;
    prefs?: Record<string, unknown>;
  } = {},
) {
  const claude = fakeAdapter("claude", options.claude);
  const codex = fakeAdapter("codex", options.codex);
  const families: FamilyResolver = {
    resolve: async () => ({ claude: "claude", codex: "codex" }),
    invalidate: () => undefined,
  } as unknown as FamilyResolver;
  const service = new Service(
    { claude, codex, pi: claude, grok: claude, antigravity: claude, muse: claude },
    store,
    families,
  );
  service.setPreferences(preferences.schema.parse(options.prefs ?? {}));
  services.push(service);
  return { service, claude, codex };
}

async function writeExecutable(dir: string, name: string, script: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, name);
  await writeFile(file, script, "utf8");
  await chmod(file, 0o755);
  return file;
}

describe("C1: restoring a registry backup preserves runtime journals, claims, homes, and never imports cleanup", () => {
  it("keeps a live Azure account home and API key intact when restoring a snapshot taken between its two add writes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T00:00:00.000Z"));
    const store = new StateStore();
    const main = stored(MAIN_ACCOUNT_ID.codex, "Main", "codex", "main");
    await store.update((draft) => {
      draft.accounts = [main];
      draft.defaults.codex = main.id;
    });

    const azureId = "codex-azure-live";
    const azureHome = join(homesDir(), azureId);
    await mkdir(azureHome, { recursive: true, mode: 0o700 });
    await writeFile(
      join(azureHome, "azure.json"),
      JSON.stringify({
        endpoint: "https://example.openai.azure.com",
        apiKey: "azure-secret-key-1234",
        deployment: "gpt-5",
      }),
      { mode: 0o600 },
    );

    // Write 1 of adding an Azure account: records cleanup[home] as unfinished.
    vi.setSystemTime(new Date("2026-10-01T00:01:00.000Z"));
    await store.update((draft) => {
      draft.cleanup[azureHome] = {
        family: "codex",
        accountId: azureId,
        why: "unfinished",
        at: new Date().toISOString(),
      };
    });

    // Write 2 of adding an Azure account: saves the account and removes cleanup[home].
    // StateStore takes a snapshot of Write 1's state (which had cleanup[azureHome]) right before Write 2.
    vi.setSystemTime(new Date("2026-10-01T00:02:00.000Z"));
    const azureAccount = stored(azureId, "Azure Prod", "codex", "managed", {
      auth: "api",
      provider: "azure",
      home: azureHome,
      email: null,
      identity: "azure|example.openai.azure.com",
    });
    await store.update((draft) => {
      draft.accounts.push(azureAccount);
      delete draft.cleanup[azureHome];
    });

    const { service } = makeService(store);
    const { paseo } = makePaseo();

    // Find the snapshot taken between Write 1 and Write 2 (has 1 account, and on disk contained cleanup[azureHome]).
    const backups = await service.listBackups();
    const betweenWrites = required(backups.find((entry) => entry.accountCount === 1));

    vi.setSystemTime(new Date("2026-10-01T00:03:00.000Z"));
    await service.restoreBackup(paseo, betweenWrites.name);

    const afterRestore = await store.read();
    expect(afterRestore.cleanup[azureHome]).toBeUndefined();

    // Running cleanup must NOT trash the live Azure home or its key.
    await service.cleanUpHomes(paseo);
    const azureJson = JSON.parse(await readFile(join(azureHome, "azure.json"), "utf8")) as { apiKey: string };
    expect(azureJson.apiKey).toBe("azure-secret-key-1234");
  });

  it("preserves current sessions, journals, reset claims, and home paths across backup restore", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T00:00:00.000Z"));
    const store = new StateStore();
    const oldHome = join(homesDir(), "claude-work");
    const movedHome = join(root, "moved-homes", "claude-work");
    const work = stored("claude-work", "Work Old", "claude", "managed", {
      home: oldHome,
      lastResetAt: "2026-09-30T10:00:00.000Z",
      pendingReset: { key: "stale-key", claimId: "stale-claim", at: "2026-09-30T10:00:00.000Z" },
    });
    await store.update((draft) => {
      draft.accounts = [work];
      draft.defaults.claude = work.id;
      draft.cleanup[join(homesDir(), "should-never-import")] = {
        family: "claude",
        accountId: "ghost",
        why: "unfinished",
        at: "2026-09-30T10:00:00.000Z",
      };
      draft.sessions["old-agent"] = { accountId: work.id, family: "claude", openedAt: "2026-09-30T10:00:00.000Z" };
      draft.claudeHomes = { dir: null, from: [] };
    });

    vi.setSystemTime(new Date("2026-10-01T00:05:00.000Z"));
    await store.update((draft) => {
      const current = required(draft.accounts[0]);
      current.label = "Work Renamed";
      current.home = movedHome;
      current.lastResetAt = "2026-10-01T00:04:00.000Z";
      current.pendingReset = { key: "live-key", claimId: "live-claim", at: "2026-10-01T00:04:30.000Z" };
      draft.cleanup = {};
      draft.sessions = {
        "live-agent": { accountId: work.id, family: "claude", openedAt: "2026-10-01T00:03:00.000Z" },
      };
      draft.continuations = {
        "chain-1": {
          activeAgentId: "live-agent",
          members: { "live-agent": { accountId: work.id, identity: work.identity, email: work.email, seen: {} } },
        },
      };
      draft.opencodeForks = { "src-1": { forkAgentId: "fork-1" } };
      draft.opencodeHolds = { "src-2": { at: "2026-10-01T00:03:00.000Z" } };
      draft.claudeHomes = { dir: join(root, "moved-homes"), from: [] };
      draft.piHomes = { dir: join(root, "pi-homes"), from: [] };
    });

    const backups = await store.listBackups();
    const older = required(backups.find((entry) => entry.labels.includes("Work Old")));

    vi.setSystemTime(new Date("2026-10-01T00:06:00.000Z"));
    const restored = await store.restoreBackup(older.name);
    const restoredWork = required(restored.accounts[0]);

    // User-level field restored:
    expect(restoredWork.label).toBe("Work Old");
    // Runtime fields preserved from current state:
    expect(restoredWork.home).toBe(movedHome);
    expect(restoredWork.lastResetAt).toBe("2026-10-01T00:04:00.000Z");
    expect(restoredWork.pendingReset).toEqual({
      key: "live-key",
      claimId: "live-claim",
      at: "2026-10-01T00:04:30.000Z",
    });
    expect(restored.cleanup).toEqual({});
    expect(restored.sessions).toEqual({
      "live-agent": { accountId: work.id, family: "claude", openedAt: "2026-10-01T00:03:00.000Z" },
    });
    expect(Object.keys(restored.continuations)).toEqual(["chain-1"]);
    expect(Object.keys(restored.opencodeForks)).toEqual(["src-1"]);
    expect(Object.keys(restored.opencodeHolds)).toEqual(["src-2"]);
    expect(restored.claudeHomes.dir).toBe(join(root, "moved-homes"));
    expect(restored.piHomes.dir).toBe(join(root, "pi-homes"));
  });

  it("refuses backup restore during an active login, home creation, reset, switch, or pending move", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T00:00:00.000Z"));
    const store = new StateStore();
    const a = stored("claude-a", "A");
    await store.update((draft) => {
      draft.accounts = [a];
      draft.defaults.claude = a.id;
    });
    vi.setSystemTime(new Date("2026-10-01T00:01:00.000Z"));
    await store.update((draft) => {
      required(draft.accounts[0]).label = "A2";
    });
    const backup = required((await store.listBackups())[0]).name;
    const { service } = makeService(store);
    const { paseo } = makePaseo();
    const internal = service as unknown as {
      logins: Map<string, { finishedAt: number | null; saving: boolean }>;
      creatingHomes: Set<string>;
      redeeming: Map<string, unknown>;
      switching: Map<string, Promise<void>>;
    };

    internal.logins.set("l1", { finishedAt: null, saving: false });
    await expect(service.restoreBackup(paseo, backup)).rejects.toThrow(/active sign-in/);
    internal.logins.clear();

    internal.creatingHomes.add("/tmp/new-home");
    await expect(service.restoreBackup(paseo, backup)).rejects.toThrow(/account setup/);
    internal.creatingHomes.clear();

    internal.redeeming.set(a.id, {});
    await expect(service.restoreBackup(paseo, backup)).rejects.toThrow(/limit reset/);
    internal.redeeming.clear();

    internal.switching.set("agent-1", Promise.resolve());
    await expect(service.restoreBackup(paseo, backup)).rejects.toThrow(/account switches/);
    internal.switching.clear();

    await store.update((draft) => {
      draft.moves[a.id] = { from: required(a.home), to: "/tmp/to", at: "2026-10-01T00:02:00.000Z", family: "claude" };
    });
    await expect(service.restoreBackup(paseo, backup)).rejects.toThrow(/home moves/);
  });
});

describe("H20: setDefault with moveAgentsOnDefaultChange off writes default and pins in one update", () => {
  it("persists default and open-agent pins atomically so a crash after the first write triggers zero reloads on rebuild", async () => {
    const store = new StateStore();
    const acctA = stored("claude-a", "A", "claude", "managed", { identity: "claude|a" });
    const acctB = stored("claude-b", "B", "claude", "managed", { identity: "claude|b" });
    await store.update((draft) => {
      draft.accounts = [acctA, acctB];
      draft.defaults.claude = acctA.id;
      draft.sessions["agent-1"] = {
        accountId: acctA.id,
        family: "claude",
        openedAt: "2026-10-01T00:00:00.000Z",
      };
    });

    const { service } = makeService(store, { prefs: { moveAgentsOnDefaultChange: false } });
    const { paseo, reloads } = makePaseo([{ id: "agent-1", provider: "claude", status: "idle" }]);

    // Intercept store.update to simulate a crash immediately after the first write completes.
    const originalUpdate = store.update.bind(store);
    let writes = 0;
    const crashError = new Error("simulated crash after first write");
    vi.spyOn(store, "update").mockImplementation(async (mutate) => {
      writes += 1;
      const result = await originalUpdate(mutate);
      if (writes === 1) throw crashError;
      return result;
    });

    await expect(service.setDefault(paseo, acctB.id)).rejects.toThrow("simulated crash after first write");
    expect(writes).toBe(1);
    vi.restoreAllMocks();

    // Verify disk already has BOTH the new default and the pin for agent-1 from that single write.
    const rebuiltStore = new StateStore();
    const persisted = await rebuiltStore.read();
    expect(persisted.defaults.claude).toBe(acctB.id);
    expect(persisted.bindings["agent-1"]?.accountId).toBe(acctA.id);

    // Rebuilding the service and aligning sessions must NOT reload agent-1 onto acctB.
    const { service: rebuilt } = makeService(rebuiltStore, { prefs: { moveAgentsOnDefaultChange: false } });
    await rebuilt.alignSessions(paseo);
    expect(reloads).toEqual([]);
  });
});

describe("H21: clearing a proxy checks resulting settings before writing", () => {
  it("refuses clearing an API account proxy without touching disk when the inherited proxy would read its plain http:// key", async () => {
    const mainClaude = join(root, "user", ".claude");
    await writeFile(
      join(mainClaude, "settings.json"),
      JSON.stringify({ env: { HTTP_PROXY: "http://10.0.0.1:3128", HTTPS_PROXY: "http://10.0.0.1:3128" } }),
      "utf8",
    );
    const home = join(homesDir(), "claude-api-http");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeAccountApi(home, {
      keyKind: "api_key",
      key: "sk-ant-api-plain-http-test",
      baseUrl: "http://gw.example.com",
      disableTelemetry: false,
      disableErrorReporting: false,
      disableNonessentialTraffic: false,
    });
    await writeAccountProxy(home, "http://127.0.0.1:8888");

    const beforeAccountSettings = await readFile(join(home, "settings.account.json"), "utf8");
    const beforeGeneratedSettings = await readFile(join(home, "settings.json"), "utf8");

    // Sanity check: simulated clear detects the inherited proxy without mutating disk.
    expect(await claudeClearTextProxy(home, "http://gw.example.com", null)).toBe("http://10.0.0.1:3128");

    const store = new StateStore();
    const apiAccount = stored("claude-api-http", "Local Gateway", "claude", "managed", {
      auth: "api",
      home,
      email: null,
      identity: "api|gw",
    });
    await store.update((draft) => {
      draft.accounts = [apiAccount];
      draft.defaults.claude = apiAccount.id;
    });

    const realClaude = new ClaudeAdapter();
    let setProxyCalls = 0;
    const crashingSetProxy = vi.fn(async () => {
      setProxyCalls += 1;
      throw new Error("simulated crash on first proxy write");
    });
    const { service } = makeService(store, {
      claude: {
        api: (h) => realClaude.api(h),
        proxyState: (h) => realClaude.proxyState(h),
        clearTextProxy: (h, baseUrl, through, entryEnv) => realClaude.clearTextProxy(h, baseUrl, through, entryEnv),
        setProxy: crashingSetProxy,
      },
    });

    await expect(service.setProxy(apiAccount.id, "")).rejects.toThrow(
      /plain http:\/\/.*without its own proxy it would go through/,
    );
    // Zero writes occurred; the old proxy remains intact on disk.
    expect(setProxyCalls).toBe(0);
    expect(await readFile(join(home, "settings.account.json"), "utf8")).toBe(beforeAccountSettings);
    expect(await readFile(join(home, "settings.json"), "utf8")).toBe(beforeGeneratedSettings);
  });
});

describe("H19: re-login stages in a temporary home and preserves live credentials when signing into the wrong account", () => {
  it("Claude: keeps account A credentials unchanged when fake CLI logs in as B, and swaps atomically for A", async () => {
    const binDir = join(root, "bin-claude");
    const modeFile = join(root, "claude-mode");
    await writeFile(modeFile, "wrong", "utf8");
    await writeExecutable(
      binDir,
      "claude",
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.CLAUDE_CONFIG_DIR;
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "login") {
  fs.mkdirSync(dir, { recursive: true });
  const who = mode === "wrong"
    ? { email: "bob@example.com", orgId: "org-b", token: "tok-b" }
    : { email: "alice@example.com", orgId: "org-a", token: "tok-a-fresh" };
  fs.writeFileSync(path.join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: who.token } }));
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: who.email, organizationUuid: who.orgId } }));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, ".claude.json"), "utf8"));
  process.stdout.write(JSON.stringify({
    loggedIn: true,
    email: cfg.oauthAccount.emailAddress,
    orgId: cfg.oauthAccount.organizationUuid,
    subscriptionType: "pro",
  }));
  process.exit(0);
}
process.exit(1);
`,
    );
    process.env.PATH = `${binDir}:${previousPath ?? ""}`;

    const home = join(homesDir(), "claude-a");
    await mkdir(home, { recursive: true, mode: 0o700 });
    const originalCreds = JSON.stringify({
      claudeAiOauth: { accessToken: "tok-a-original" },
      mcpOAuth: { linear: { token: "keep-mcp" } },
    });
    const originalConfig = JSON.stringify({
      customKey: "preserve-me",
      oauthAccount: { emailAddress: "alice@example.com", organizationUuid: "org-a" },
    });
    await writeFile(join(home, ".credentials.json"), originalCreds, { mode: 0o600 });
    await writeFile(join(home, ".claude.json"), originalConfig, { mode: 0o600 });

    const adapter = new ClaudeAdapter();
    const expectedIdentity = "org-a|alice@example.com";

    // Wrong account B: rejected, live home A untouched, staged dir cleaned up.
    const wrong = await adapter.login(home, "browser", expectedIdentity);
    expect(await wrong.finished).toMatchObject({ ok: false, message: expect.stringContaining("bob@example.com") });
    expect(await readFile(join(home, ".credentials.json"), "utf8")).toBe(originalCreds);
    expect(await readFile(join(home, ".claude.json"), "utf8")).toBe(originalConfig);
    expect((await readdir(home)).filter((entry) => entry.startsWith(".renew-"))).toEqual([]);

    // Right account A: atomically swaps token while preserving mcpOAuth and extra config keys.
    await writeFile(modeFile, "right", "utf8");
    const right = await adapter.login(home, "browser", expectedIdentity);
    expect(await right.finished).toEqual({ ok: true, message: null });
    const updatedCreds = JSON.parse(await readFile(join(home, ".credentials.json"), "utf8")) as {
      claudeAiOauth: { accessToken: string };
      mcpOAuth: { linear: { token: string } };
    };
    expect(updatedCreds.claudeAiOauth.accessToken).toBe("tok-a-fresh");
    expect(updatedCreds.mcpOAuth.linear.token).toBe("keep-mcp");
    const updatedConfig = JSON.parse(await readFile(join(home, ".claude.json"), "utf8")) as {
      customKey: string;
      oauthAccount: { emailAddress: string; organizationUuid: string };
    };
    expect(updatedConfig.customKey).toBe("preserve-me");
    expect(updatedConfig.oauthAccount.emailAddress).toBe("alice@example.com");
  });

  it("Grok: keeps account A auth.json unchanged when fake CLI logs in as B, and swaps atomically for A", async () => {
    const binDir = join(root, "bin-grok");
    const modeFile = join(root, "grok-mode");
    await writeFile(modeFile, "wrong", "utf8");
    await writeExecutable(
      binDir,
      "grok",
      `#!/usr/bin/env node
const fs = require("node:fs");
const authPath = process.env.GROK_AUTH_PATH;
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const who = mode === "wrong"
  ? { key: "grok-b", email: "bob@example.com", user_id: "u-bob", team_id: "personal" }
  : { key: "grok-a-fresh", email: "alice@example.com", user_id: "u-alice", team_id: "personal" };
fs.writeFileSync(authPath, JSON.stringify({ "https://auth.x.ai::client": who }));
process.exit(0);
`,
    );
    process.env.PATH = `${binDir}:${previousPath ?? ""}`;

    const home = join(homesDir(), "grok-a");
    await mkdir(home, { recursive: true, mode: 0o700 });
    const originalAuth = JSON.stringify({
      "https://auth.x.ai::client": {
        key: "grok-a-old",
        email: "alice@example.com",
        user_id: "u-alice",
        team_id: "personal",
      },
    });
    await writeFile(join(home, "auth.json"), originalAuth, { mode: 0o600 });

    const adapter = new GrokAdapter();
    const expectedIdentity = "grok|personal|u-alice";

    const wrong = await adapter.login(home, "browser", expectedIdentity);
    expect(await wrong.finished).toMatchObject({ ok: false, message: expect.stringContaining("bob@example.com") });
    expect(await readFile(join(home, "auth.json"), "utf8")).toBe(originalAuth);
    expect((await readdir(home)).filter((entry) => entry.startsWith(".renew-"))).toEqual([]);

    await writeFile(modeFile, "right", "utf8");
    const right = await adapter.login(home, "browser", expectedIdentity);
    expect(await right.finished).toEqual({ ok: true, message: null });
    expect(await readFile(join(home, "auth.json"), "utf8")).toContain("grok-a-fresh");
  });

  it("Muse: keeps account A auth.json unchanged when fake CLI logs in as B, and swaps atomically for A", async () => {
    const binDir = join(root, "bin-muse");
    const modeFile = join(root, "muse-mode");
    await writeFile(modeFile, "wrong", "utf8");
    await writeExecutable(
      binDir,
      "muse",
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const xdg = process.env.XDG_CONFIG_HOME;
const args = process.argv.slice(2);
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
if (args[0] === "login") {
  fs.mkdirSync(path.join(xdg, "muse"), { recursive: true });
  const who = mode === "wrong"
    ? { user_email: "bob@example.com", access_token: "muse-b" }
    : { user_email: "alice@example.com", access_token: "muse-a-fresh" };
  fs.writeFileSync(path.join(xdg, "muse", "auth.json"), JSON.stringify({ providers: { meta: who } }));
  process.exit(0);
}
if (args[0] === "usage") {
  process.stdout.write(JSON.stringify({ allowance: { tier: "Muse Max" } }));
  process.exit(0);
}
process.exit(1);
`,
    );
    process.env.PATH = `${binDir}:${previousPath ?? ""}`;

    const home = join(homesDir(), "muse-a");
    await mkdir(join(home, "muse"), { recursive: true, mode: 0o700 });
    const originalAuth = JSON.stringify({
      providers: { meta: { user_email: "alice@example.com", access_token: "muse-a-old" } },
    });
    await writeFile(join(home, "muse", "auth.json"), originalAuth, { mode: 0o600 });

    const adapter = new MuseAdapter("linux");
    const expectedIdentity = "muse|alice@example.com";

    const wrong = await adapter.login(home, "browser", expectedIdentity);
    expect(await wrong.finished).toMatchObject({ ok: false, message: expect.stringContaining("bob@example.com") });
    expect(await readFile(join(home, "muse", "auth.json"), "utf8")).toBe(originalAuth);
    expect((await readdir(home)).filter((entry) => entry.startsWith(".renew-"))).toEqual([]);

    await writeFile(modeFile, "right", "utf8");
    const right = await adapter.login(home, "browser", expectedIdentity);
    expect(await right.finished).toEqual({ ok: true, message: null });
    expect(await readFile(join(home, "muse", "auth.json"), "utf8")).toContain("muse-a-fresh");
  });

  it("Codex: keeps account A auth.json unchanged when fake app-server logs in as B, and swaps atomically for A", async () => {
    const binDir = join(root, "bin-codex");
    const modeFile = join(root, "codex-mode");
    await writeFile(modeFile, "wrong", "utf8");
    await writeExecutable(
      binDir,
      "codex",
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const codexHome = process.env.CODEX_HOME;
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const rl = readline.createInterface({ input: process.stdin });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    return send({ id: req.id, result: {} });
  }
  if (req.method === "account/login/start") {
    const who = mode === "wrong"
      ? { email: "bob@example.com", accountId: "ws-b", token: "codex-b" }
      : { email: "alice@example.com", accountId: "ws-a", token: "codex-a-fresh" };
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: who.token }, who }));
    send({ id: req.id, result: { loginId: "login-1", authUrl: "https://auth.openai.com/login" } });
    send({ method: "account/login/completed", params: { loginId: "login-1", success: true } });
    return;
  }
  if (req.method === "account/read") {
    const auth = JSON.parse(fs.readFileSync(path.join(codexHome, "auth.json"), "utf8"));
    return send({ id: req.id, result: { account: { type: "chatgpt", email: auth.who.email, planType: "plus" } } });
  }
  if (req.method === "account/rateLimits/read") {
    const auth = JSON.parse(fs.readFileSync(path.join(codexHome, "auth.json"), "utf8"));
    return send({
      id: req.id,
      result: { accountId: auth.who.accountId, rateLimits: { planType: "plus" } },
    });
  }
  if (req.id !== undefined) send({ id: req.id, result: {} });
});
`,
    );
    process.env.PATH = `${binDir}:${previousPath ?? ""}`;

    const home = join(homesDir(), "codex-a");
    await mkdir(home, { recursive: true, mode: 0o700 });
    const originalAuth = JSON.stringify({
      tokens: { access_token: "codex-a-old" },
      who: { email: "alice@example.com", accountId: "ws-a" },
    });
    await writeFile(join(home, "auth.json"), originalAuth, { mode: 0o600 });

    const adapter = new CodexAdapter();
    const expectedIdentity = "chatgpt|ws-a|alice@example.com";

    const wrong = await adapter.login(home, "browser", expectedIdentity);
    expect(await wrong.finished).toMatchObject({ ok: false, message: expect.stringContaining("bob@example.com") });
    expect(await readFile(join(home, "auth.json"), "utf8")).toBe(originalAuth);
    expect((await readdir(home)).filter((entry) => entry.startsWith(".renew-"))).toEqual([]);

    await writeFile(modeFile, "right", "utf8");
    const right = await adapter.login(home, "browser", expectedIdentity);
    expect(await right.finished).toEqual({ ok: true, message: null });
    expect(await readFile(join(home, "auth.json"), "utf8")).toContain("codex-a-fresh");
  });
});
