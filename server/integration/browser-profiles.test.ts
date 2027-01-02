import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFERENCES, preferences } from "../../shared/preferences";
import { required } from "../../shared/required.test-support";
import {
  importLocalAuth,
  openAccountBrowser,
  openBrowserProfile,
  resetBrowserProfile,
  startLogin,
} from "../../shared/rpc";
import { type FamilyAdapter, type Identity, ProgressEmitter } from "../providers/adapter";
import { exportBundle, importBundle } from "../rpc-account-bundle";
import { launchBrowser } from "../runtime/browser-profile";
import { Service } from "../service";
import { manifestName } from "../storage/account-bundle";
import { browserProfileExists, browserProfilePath } from "../storage/browser-profiles";
import { browserProfilesDir, homesDir } from "../storage/paths";
import { StateStore, StoredStateSchema } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";

vi.mock("../runtime/browser-profile", { spy: true });

let root: string;
let store: StateStore;
let service: Service;

const mockPaseo = {
  agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
  config: { get: async () => ({ config: {} }) },
  providers: { listAvailable: async () => ({ providers: [] }) },
};

function makeAdapter(
  family: "claude" | "codex",
  options: {
    email?: string;
    identity?: string;
    loginUrl?: string;
    autoFinish?: boolean;
    finishOk?: boolean;
  } = {},
): { adapter: FamilyAdapter; finish?: (ok: boolean, message?: string | null) => void } {
  const email = options.email ?? `${family}-user@example.com`;
  const identityKey = options.identity ?? `${family}|org-1|${email}`;
  const loginUrl = options.loginUrl ?? `https://${family}.example.com/oauth/authorize?client_id=test`;
  let resolveFinish: ((result: { ok: boolean; message: string | null }) => void) | undefined;
  const identity: Identity = {
    signedIn: true,
    email,
    plan: family === "claude" ? "max" : "plus",
    organization: "Example Org",
    identity: identityKey,
  };
  const adapter: FamilyAdapter = {
    family,
    portable: family === "claude",
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async () => undefined,
    env: async () => ({}),
    identity: async () => identity,
    usage: async () => ({ fetchedAt: new Date().toISOString(), windows: [], error: null, cached: false, resets: null }),
    redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
    login: async () => {
      const emitter = new ProgressEmitter();
      emitter.update({ step: "waiting", url: loginUrl, codeUrl: `${loginUrl}&code=true`, userCode: null });
      const finished =
        options.autoFinish === false
          ? new Promise<{ ok: boolean; message: string | null }>((resolve) => {
              resolveFinish = resolve;
            })
          : Promise.resolve({
              ok: options.finishOk ?? true,
              message: options.finishOk === false ? "Login failed" : null,
            });
      return {
        get progress() {
          return emitter.progress;
        },
        onProgress: (listener) => emitter.onProgress(listener),
        submitCode: async () => undefined,
        cancel: () => undefined,
        finished,
      };
    },
    logout: async () => undefined,
    detectLimit: () => null,
    detectSignOut: () => null,
  };
  return {
    adapter,
    finish: (ok: boolean, message: string | null = null) => resolveFinish?.({ ok, message }),
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "subs-browser-int-"));
  vi.stubEnv("PASEO_HOME", root);
  store = new StateStore(join(root, "state.json"));
});

afterEach(async () => {
  await service?.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("experimental isolated browser profiles (default off & backward compatibility)", () => {
  it("defaults experimental.isolatedBrowserProfiles to false and preserves legacy accounts without browserProfile", async () => {
    expect(DEFAULT_PREFERENCES.experimental.isolatedBrowserProfiles).toBe(false);
    expect(preferences.schema.parse({}).experimental.isolatedBrowserProfiles).toBe(false);
    expect(preferences.schema.safeParse({ experimental: { unknownFlag: true } }).success).toBe(false);

    // Legacy account record with no browserProfile field loads cleanly.
    await store.update((draft) => {
      draft.accounts.push({
        id: "claude-legacy111111",
        family: "claude",
        label: "Legacy",
        autoLabel: false,
        kind: "managed",
        auth: "subscription",
        home: join(root, "legacy-home"),
        email: "legacy@example.com",
        plan: "pro",
        organization: null,
        identity: "claude|org|legacy@example.com",
        signedIn: true,
        disabled: false,
        limitedUntil: null,
        limitKind: null,
        limitedAt: null,
        modelLimits: {},
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    });

    const claude = makeAdapter("claude", { autoFinish: false });
    const codex = makeAdapter("codex", { autoFinish: false });
    service = new Service({ claude: claude.adapter, codex: codex.adapter, pi: absentPi() }, store);

    const view = await service.view(mockPaseo as never);
    expect(view.isolatedBrowserProfiles).toBeUndefined();
    expect(view.accounts.find((a) => a.id === "claude-legacy111111")?.browserProfile).toBeUndefined();

    // When disabled, startLogin omits browserProfileDir and useInAppBrowser.
    const started = await service.startLogin("claude", "browser");
    expect(started.browserProfileDir).toBeUndefined();
    expect(started.useInAppBrowser).toBeUndefined();
    expect(started.provider).toBeUndefined();

    // Explicit useInAppBrowser: true is rejected when the experimental setting is off.
    await expect(
      service.startLogin("claude", "browser", undefined, undefined, undefined, undefined, true),
    ).rejects.toThrow(/disabled/i);

    // openBrowserProfile with create: true is also rejected when disabled.
    await expect(service.openBrowserProfile("claude-legacy111111", true)).rejects.toThrow(/disabled/i);
  });
});

describe("experimental isolated browser profiles (enabled login, isolation, RPCs, cleanup)", () => {
  it("prepares 0700 profile dir up front on login, exposes client contract, and persists metadata on completion", async () => {
    const claude = makeAdapter("claude", {
      email: "first@example.com",
      loginUrl: "https://claude.ai/oauth/authorize?state=abc",
      autoFinish: false,
    });
    const codex = makeAdapter("codex", { email: "codex@example.com", autoFinish: false });
    service = new Service({ claude: claude.adapter, codex: codex.adapter, pi: absentPi() }, store);
    service.setPreferences(preferences.schema.parse({ experimental: { isolatedBrowserProfiles: true } }));

    const started = await service.startLogin("claude", "browser");
    expect(started.useInAppBrowser).toBe(true);
    expect(started.provider).toBe("claude");
    const startedAccountId = required(started.accountId);
    const startedProfileDir = required(started.browserProfileDir);
    expect(startedAccountId).toMatch(/^claude-[0-9a-f]{12}$/);
    expect(started.url).toBe("https://claude.ai/oauth/authorize?state=abc");
    expect(startedProfileDir).toBe(browserProfilePath(startedAccountId));
    expect(startedProfileDir.startsWith(`${browserProfilesDir()}/`)).toBe(true);
    expect(await browserProfileExists(startedProfileDir)).toBe(true);
    if (process.platform !== "win32") {
      expect((await stat(startedProfileDir)).mode & 0o777).toBe(0o700);
    }

    // State view exposes the flag and the login payload with browserProfileDir & useInAppBrowser.
    const pendingState = await service.view(mockPaseo as never);
    expect(pendingState.isolatedBrowserProfiles).toBe(true);
    expect(pendingState.logins.find((l) => l.id === started.id)).toMatchObject({
      url: "https://claude.ai/oauth/authorize?state=abc",
      accountId: startedAccountId,
      provider: "claude",
      browserProfileDir: startedProfileDir,
      useInAppBrowser: true,
    });

    // Complete login and confirm persisted account metadata.
    claude.finish?.(true);
    await vi.waitFor(async () => {
      const state = await store.read();
      expect(state.accounts.find((a) => a.id === startedAccountId)?.browserProfile).toBeDefined();
    });

    const saved = required((await store.read()).accounts.find((a) => a.id === startedAccountId));
    expect(saved.browserProfile).toMatchObject({
      enabled: true,
      profileDir: startedProfileDir,
    });
    expect(typeof saved.browserProfile?.createdAt).toBe("string");
    expect(typeof saved.browserProfile?.lastUsedAt).toBe("string");

    // Works generically for other browser-OAuth providers (Codex) with distinct isolated directories.
    const codexLogin = await service.startLogin("codex", "browser");
    expect(codexLogin.useInAppBrowser).toBe(true);
    expect(codexLogin.provider).toBe("codex");
    const codexAccountId = required(codexLogin.accountId);
    const codexProfileDir = required(codexLogin.browserProfileDir);
    expect(codexProfileDir).toBe(browserProfilePath(codexAccountId));
    expect(codexProfileDir).not.toBe(startedProfileDir);
    await service.cancelLogin(codexLogin.id);
    // Canceling a new-account login cleans up its newly created unused browser profile dir.
    await vi.waitFor(async () => {
      expect(await browserProfileExists(codexProfileDir)).toBe(false);
    });
  });

  it("supports opting out per login with useInAppBrowser: false and rejects shared profiles in StoredStateSchema", async () => {
    const claude = makeAdapter("claude", { autoFinish: false });
    const codex = makeAdapter("codex", { autoFinish: false });
    service = new Service({ claude: claude.adapter, codex: codex.adapter, pi: absentPi() }, store);
    service.setPreferences(preferences.schema.parse({ experimental: { isolatedBrowserProfiles: true } }));

    const optedOut = await service.startLogin("claude", "browser", undefined, undefined, undefined, undefined, false);
    expect(optedOut.useInAppBrowser).toBeUndefined();
    expect(optedOut.browserProfileDir).toBeUndefined();
    await service.cancelLogin(optedOut.id);

    // Schema refuses two accounts sharing one browserProfile.profileDir.
    const sharedDir = browserProfilePath("claude-shared");
    const duplicate = StoredStateSchema.safeParse({
      accounts: [
        {
          id: "claude-1",
          family: "claude",
          label: "One",
          kind: "managed",
          home: join(root, "h1"),
          browserProfile: { enabled: true, profileDir: sharedDir, createdAt: "2026-01-01T00:00:00Z", lastUsedAt: null },
          createdAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "claude-2",
          family: "claude",
          label: "Two",
          kind: "managed",
          home: join(root, "h2"),
          browserProfile: { enabled: true, profileDir: sharedDir, createdAt: "2026-01-01T00:00:00Z", lastUsedAt: null },
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
    expect(duplicate.success).toBe(false);
  });

  it("opens, resets, and cleans up isolated browser profiles on account deletion without leaking cookies or secrets", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const claude = makeAdapter("claude", { email: "alpha@example.com", autoFinish: false });
    const codex = makeAdapter("codex", { autoFinish: false });
    service = new Service({ claude: claude.adapter, codex: codex.adapter, pi: absentPi() }, store);
    service.setPreferences(preferences.schema.parse({ experimental: { isolatedBrowserProfiles: true } }));

    const login = await service.startLogin("claude", "browser");
    const accountId = required(login.accountId);
    claude.finish?.(true);
    await vi.waitFor(async () => {
      expect((await store.read()).accounts.some((a) => a.id === accountId)).toBe(true);
    });

    // openBrowserProfile returns metadata and confirms existence.
    const opened = await service.openBrowserProfile(accountId);
    expect(opened).toMatchObject({
      accountId,
      provider: "claude",
      profileDir: login.browserProfileDir,
      exists: true,
      enabled: true,
    });

    // Put a synthetic cookie marker file inside the profile dir.
    await writeFile(join(opened.profileDir, "Cookies"), "Cookie: sessionKey=FAKE_COOKIE_SECRET_123");

    // Re-auth cancel must NOT delete an existing account's browser profile!
    const reauth = await service.startLogin("claude", "browser", accountId);
    await service.cancelLogin(reauth.id);
    expect(await browserProfileExists(opened.profileDir)).toBe(true);

    // Gated lookup hook runs and strips raw cookies/secrets if an error is thrown.
    const failedLookup = await service.withAccountBrowserProfile(accountId, async () => {
      throw new Error("Upstream error Cookie: sessionKey=sk-ant-sid01-LEAKME999; __Secure-token=SECRETTOKEN777");
    });
    expect(failedLookup.ok).toBe(false);
    if (!failedLookup.ok) {
      expect(failedLookup.error).not.toContain("LEAKME999");
      expect(failedLookup.error).not.toContain("SECRETTOKEN777");
    }

    // resetBrowserProfile removes the directory and clears metadata.
    const reset = await service.resetBrowserProfile(accountId);
    expect(reset).toEqual({ ok: true, accountId, removed: true });
    expect(await browserProfileExists(opened.profileDir)).toBe(false);
    expect((await store.read()).accounts.find((a) => a.id === accountId)?.browserProfile).toBeUndefined();

    // Recreate via openBrowserProfile(..., create: true) then delete the account.
    const recreated = await service.openBrowserProfile(accountId, true);
    expect(recreated.exists).toBe(true);
    expect(recreated.enabled).toBe(true);
    expect(await browserProfileExists(recreated.profileDir)).toBe(true);

    // Even when CLI home is external, account removal deletes the plugin-owned browser profile dir.
    const externalHome = join(root, "external-claude-home");
    await mkdir(externalHome, { recursive: true, mode: 0o700 });
    await store.update((draft) => {
      const target = draft.accounts.find((a) => a.id === accountId);
      if (target) target.home = externalHome;
    });
    await service.remove(mockPaseo as never, accountId);
    expect(await browserProfileExists(recreated.profileDir)).toBe(false);

    // Verify strict RPC schemas reject undeclared fields.
    expect(() => startLogin.input.parse({ family: "claude", browserProfileDir: "/tmp/evil" })).toThrow();
    expect(() => openBrowserProfile.input.parse({ accountId, profileDir: "/tmp/evil" })).toThrow();
    expect(() => resetBrowserProfile.input.parse({ accountId, force: true })).toThrow();

    // Verify zero cookie/secret/email leakage in logs.
    const allLogs = [...logSpy.mock.calls.flat(), ...errSpy.mock.calls.flat()].join("\n");
    expect(allLogs).not.toContain("FAKE_COOKIE_SECRET_123");
    expect(allLogs).not.toContain("LEAKME999");
    expect(allLogs).not.toContain("SECRETTOKEN777");
    expect(allLogs).not.toContain("alpha@example.com");
  });
});

describe("v3 accounts", () => {
  it("upgrades a 2.31.1 registry in place and reuses separate profiles after restart", async () => {
    const path = join(root, "state.json");
    const fixture = await readFile(join(import.meta.dirname, "fixtures/subscriptions-2.31.1.json"), "utf8");
    const legacy = JSON.parse(fixture) as { accounts: { id: string; home: string }[] };
    for (const account of legacy.accounts) {
      account.home = join(homesDir(), account.id);
      await mkdir(account.home, { recursive: true });
      await writeFile(join(account.home, "marker"), account.id);
    }
    await writeFile(path, JSON.stringify(legacy));
    const launch = vi.mocked(launchBrowser);
    for (const restart of [false, true]) {
      store = new StateStore(path);
      expect(await store.read()).toMatchObject(legacy);
      service = new Service(
        { claude: makeAdapter("claude").adapter, codex: makeAdapter("codex").adapter, pi: absentPi() },
        store,
      );
      for (const { id, home } of legacy.accounts) {
        launch.mockResolvedValueOnce({ opened: true, url: "https://example.com", diagnostic: "launched" });
        await service.openAccountBrowser(id);
        const profile = join(home, "browser-profile");
        expect(launch).toHaveBeenLastCalledWith(profile, expect.any(String), undefined);
        expect(await readFile(join(home, "marker"), "utf8")).toBe(id);
        const marker = join(profile, "marker");
        if (restart) expect(await readFile(marker, "utf8")).toBe(id);
        else await writeFile(marker, id);
      }
      await service.stop();
      if (!restart) {
        const label = "Updated";
        await store.update((draft) => {
          required(draft.accounts[0]).label = label;
        });
        Object.assign(required(legacy.accounts[0]), { label });
      }
    }
  });

  it("requires daemon management for browser and credential operations", () => {
    for (const contract of [openAccountBrowser, importLocalAuth, exportBundle, importBundle])
      expect(contract.permissions).toBe("daemon.manage");
  });

  it("launches OAuth in the account home before the login is saved", async () => {
    const url = "https://auth.openai.com/authorize?state=synthetic";
    const launch = vi.mocked(launchBrowser).mockResolvedValueOnce({ opened: true, url, diagnostic: "launched" });
    const codex = makeAdapter("codex", { autoFinish: false, loginUrl: url });
    service = new Service({ claude: makeAdapter("claude").adapter, codex: codex.adapter, pi: absentPi() }, store);
    const login = await service.startLogin("codex", "browser");
    const home = join(homesDir(), `codex-${login.id}`);
    await vi.waitFor(() => expect(launch).toHaveBeenCalledWith(join(home, "browser-profile"), url, undefined));
    codex.finish?.(true);
    await vi.waitFor(async () =>
      expect((await store.read()).accounts.some((account) => account.home === home)).toBe(true),
    );
  });

  it("offers an existing Claude login, imports it once and exports an isolated copy", async () => {
    const local = join(root, "local-claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", local);
    vi.stubEnv("CLAUDE_SECURESTORAGE_CONFIG_DIR", local);
    vi.stubEnv("HEXU_SUBSCRIPTIONS_BROWSER", join(root, "missing-browser"));
    await mkdir(local, { mode: 0o700 });
    const credential = JSON.stringify({
      claudeAiOauth: { accessToken: "fake-import-token", refreshToken: "fake-refresh" },
    });
    await writeFile(join(local, ".credentials.json"), credential, { mode: 0o600 });
    await writeFile(
      join(local, ".claude.json"),
      JSON.stringify({
        oauthAccount: { emailAddress: "local@example.com", organizationUuid: "org-test", planDisplayName: "pro" },
      }),
    );
    const claude = makeAdapter("claude", { email: "local@example.com", identity: "org-test|local@example.com" });
    service = new Service({ claude: claude.adapter, codex: makeAdapter("codex").adapter, pi: absentPi() }, store);

    const state = await service.view(mockPaseo as never);
    expect(state.importableAuth).toEqual([{ family: "claude", label: "local@example.com", plan: "pro" }]);
    expect(JSON.stringify(state)).not.toContain("fake-import-token");
    const id = await service.importLocalAuth();
    expect(await service.importLocalAuth()).toBe(id);
    expect((await service.view(mockPaseo as never)).importableAuth).toBeUndefined();
    const home = join(homesDir(), id);
    const profile = join(home, "browser-profile");
    const auth = join(home, ".credentials.json");
    expect(await readFile(auth, "utf8")).toBe(credential);
    if (process.platform !== "win32") {
      expect((await stat(home)).mode & 0o777).toBe(0o700);
      expect((await stat(profile)).mode & 0o777).toBe(0o700);
      expect((await stat(auth)).mode & 0o777).toBe(0o600);
    }

    await expect(service.openAccountBrowser(id, "https://claude.ai.evil.example/")).rejects.toThrow(
      /supported provider/,
    );
    await expect(service.openAccountBrowser(id)).resolves.toEqual({
      url: "https://claude.ai/",
      opened: false,
      diagnostic: "browser_unavailable",
    });
    await writeFile(join(profile, "Cookies"), "fake cookie");
    const bundle = await service.exportBundle(id);
    expect(bundle[manifestName].files.map((file) => file.path)).toContain(".credentials.json");
    expect(bundle[manifestName].files.map((file) => file.path)).toContain("browser-profile/Cookies");
    await expect(service.importBundle(bundle, false)).rejects.toThrow(/already uses this ID/);
    await expect(service.importBundle(bundle, true)).resolves.toBe(id);
    expect(await readFile(join(profile, "Cookies"), "utf8")).toBe("fake cookie");
    // Destination state starts empty; the original account ID remains available for agent bindings.
    const destinationRoot = join(root, "destination");
    vi.stubEnv("PASEO_HOME", destinationRoot);
    const destination = new Service(
      { claude: claude.adapter, codex: makeAdapter("codex").adapter, pi: absentPi() },
      new StateStore(join(destinationRoot, "state.json")),
    );
    try {
      expect(await destination.importBundle(bundle, false)).toBe(id);
      expect(await readFile(join(homesDir(), id, ".credentials.json"), "utf8")).toBe(credential);
      expect(await readFile(join(homesDir(), id, "browser-profile", "Cookies"), "utf8")).toBe("fake cookie");
    } finally {
      await destination.stop();
      vi.stubEnv("PASEO_HOME", root);
    }
    await service.remove(mockPaseo as never, id);
    await expect(stat(profile)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(local, ".credentials.json"), "utf8")).toBe(credential);
  });
});
