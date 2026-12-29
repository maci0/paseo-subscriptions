import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shownFamilies } from "../../shared/model";
import { Service } from "../service";
import { grokPrivate, prepareGrokHome } from "../storage/homes";
import { isOwnHome } from "../storage/paths";
import { StateStore, type StoredAccount } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";
import type { FamilyAdapter } from "./adapter";
import { acpCommand, type FamilyResolver, familiesFromConfig } from "./families";
import { GrokAdapter, GrokLogin, grokUsageProblem, parseGrokAuth, readGrokLogin } from "./grok";

let root: string;
const KEYS = [
  "GROK_HOME",
  "GROK_AUTH_PATH",
  "GROK_AUTH",
  "XAI_API_KEY",
  "GROK_AUTH_PROVIDER_COMMAND",
  "GROK_AUTH_PROVIDER_ACCESS_TOKEN",
  "GROK_OIDC_ISSUER",
  "GROK_OIDC_CLIENT_ID",
  "GROK_DEPLOYMENT_KEY",
  "GROK_CLI_CHAT_PROXY_BASE_URL",
  "PASEO_HOME",
] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "zerosub-grok-")));
  process.env.PASEO_HOME = join(root, "paseo");
  for (const key of KEYS) if (key !== "PASEO_HOME") delete process.env[key];
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Paseo's catalog entry for Grok, as the app writes it into the daemon's config. */
const CATALOG = { extends: "acp", label: "Grok", command: ["grok", "agent", "stdio"], env: {} };

describe("recognising Grok providers", () => {
  it("maps Paseo's Grok entry, and Grok run by path, version or with options, to the grok family", () => {
    expect(familiesFromConfig({ grok: CATALOG })).toMatchObject({
      grok: "grok",
      claude: "claude",
      codex: "codex",
      pi: "pi",
    });
    expect(
      familiesFromConfig({
        "grok-yolo": { extends: "acp", command: ["/home/me/.local/bin/grok", "agent", "--always-approve", "stdio"] },
        "grok-pinned": { extends: "acp", command: ["/home/me/.grok/bin/grok-1.0.77", "agent", "stdio"] },
      }),
    ).toMatchObject({ "grok-yolo": "grok", "grok-pinned": "grok" });
  });

  it("leaves other ACP agents, a shared leader, disabled entries and entries with their own login alone", () => {
    const families = familiesFromConfig({
      cursor: { extends: "acp", command: ["cursor-agent", "acp"] },
      grok: { extends: "acp", command: ["hermes", "acp"] },
      leader: { extends: "acp", command: ["grok", "agent", "--leader", "stdio"] },
      tui: { extends: "acp", command: ["grok"] },
      off: { ...CATALOG, enabled: false },
      keyed: { ...CATALOG, env: { XAI_API_KEY: "xai-test" } },
      homed: { ...CATALOG, env: { GROK_HOME: "/srv/grok" } },
      authed: { ...CATALOG, env: { GROK_AUTH_PATH: "/srv/grok/auth.json" } },
      oidc: { ...CATALOG, env: { GROK_OIDC_CLIENT_ID: "client" } },
      external: { ...CATALOG, env: { GROK_AUTH_PROVIDER_ACCESS_TOKEN: "token" } },
      blank: { ...CATALOG, env: { XAI_API_KEY: "" } },
    });
    for (const id of ["grok", "leader", "tui", "off", "keyed", "homed", "authed", "oidc", "external"])
      expect(families[id]).toBeUndefined();
    // Not probed as Grok Build's unified binary (see families.test.ts).
    expect(families.cursor).toBeUndefined();
    expect(families.blank).toBe("grok");
    expect(acpCommand("grok", CATALOG)).toBe("grok");
    expect(acpCommand("grok", { ...CATALOG, extends: undefined })).toBeNull();
  });
});

describe("prepareGrokHome", () => {
  it("shares sessions and skills but keeps the login and what Grok fetched for the account", async () => {
    const main = join(root, "grok");
    const home = join(root, "paseo", "paseo-subscriptions", "data", "homes", "grok-a");
    process.env.GROK_HOME = main;
    await mkdir(join(main, "skills"), { recursive: true });
    await mkdir(join(main, "logs"), { recursive: true });
    await mkdir(join(main, "staged"), { recursive: true });
    const own = [
      "auth.json",
      "auth.json.lock",
      "mcp_credentials.json",
      "settings_cache.json",
      "models_cache.json",
      "experiments_remote_opt_out",
      "managed_config.toml",
      "managed_config_cache.json",
      "managed_config.sig.json",
      "managed_identity.sig.json",
      "requirements.toml",
      "leader.sock",
    ];
    for (const name of [...own, "config.toml", "agent_id", "worktrees.db"]) await writeFile(join(main, name), "x");
    await prepareGrokHome(home, true);

    const linked = async (name: string) => {
      const entry = await lstat(join(home, name)).catch(() => null);
      return Boolean(entry?.isSymbolicLink()) && (await readlink(join(home, name))) === join(main, name);
    };
    for (const name of ["sessions", "skills", "agent_id", "worktrees.db"]) expect(await linked(name), name).toBe(true);
    for (const name of [...own, "logs", "staged"])
      expect(await lstat(join(home, name)).catch(() => null), name).toBeNull();
    // `sessions` is made in the CLI login's home, so a session written on any account is there for all.
    expect((await lstat(join(main, "sessions"))).isDirectory()).toBe(true);
  });

  it.skipIf(process.platform !== "linux")(
    "copies policy sources and upgrades old links without replacing account settings",
    async () => {
      const main = join(root, "grok");
      const home = join(root, "paseo", "paseo-subscriptions", "data", "homes", "grok-a");
      process.env.GROK_HOME = main;
      await mkdir(join(main, "hooks"), { recursive: true });
      await mkdir(home, { recursive: true });
      await writeFile(join(main, "hooks", "run"), "fixture", { mode: 0o700 });
      await symlink(join(main, "hooks"), join(home, "hooks"));
      for (const name of ["hooks-paths", "config.toml", "trusted_folders.toml", "sandbox.toml", "bundled", "bundles"]) {
        await writeFile(join(main, name), name);
      }
      await writeFile(join(home, "config.toml"), "account settings");

      await prepareGrokHome(home, true);

      expect((await lstat(join(home, "hooks"))).isDirectory()).toBe(true);
      expect((await lstat(join(home, "hooks", "run"))).mode & 0o100).toBe(0o100);
      for (const name of ["hooks-paths", "trusted_folders.toml", "sandbox.toml", "bundled", "bundles"]) {
        expect((await lstat(join(home, name))).isFile()).toBe(true);
        expect(await readFile(join(home, name), "utf8")).toBe(name);
      }
      expect(await readFile(join(home, "config.toml"), "utf8")).toBe("account settings");
      expect(await readFile(join(main, "config.toml"), "utf8")).toBe("config.toml");
      await writeFile(join(main, "sandbox.toml"), "new native settings");
      await writeFile(join(home, "trusted_folders.toml"), "account-specific trust");
      await writeFile(join(main, "trusted_folders.toml"), "new native trust");
      await writeFile(join(main, "hooks", "run"), "changed hook", { mode: 0o700 });
      await prepareGrokHome(home, true);
      expect(await readFile(join(home, "sandbox.toml"), "utf8")).toBe("new native settings");
      expect(await readFile(join(home, "trusted_folders.toml"), "utf8")).toBe("account-specific trust");
      expect(await readFile(join(home, "hooks", "run"), "utf8")).toBe("changed hook");
      expect((await lstat(join(home, "hooks", "run"))).mode & 0o100).toBe(0o100);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "drops its copies of hooks and trusted folders deleted from the CLI login, but not ones changed in the account",
    async () => {
      const main = join(root, "grok");
      const home = join(root, "paseo", "paseo-subscriptions", "data", "homes", "grok-a");
      process.env.GROK_HOME = main;
      await mkdir(join(main, "hooks"), { recursive: true });
      await writeFile(join(main, "hooks", "run"), "fixture", { mode: 0o700 });
      for (const name of ["trusted_folders.toml", "sandbox.toml"]) await writeFile(join(main, name), name);
      await prepareGrokHome(home, true);
      await writeFile(join(home, "sandbox.toml"), "account settings");
      for (const name of ["hooks", "trusted_folders.toml", "sandbox.toml"])
        await rm(join(main, name), { recursive: true });

      await prepareGrokHome(home, true);

      for (const name of ["hooks", "trusted_folders.toml"])
        expect(await lstat(join(home, name)).catch(() => null), name).toBeNull();
      expect(await readFile(join(home, "sandbox.toml"), "utf8")).toBe("account settings");
    },
  );

  it("leaves a home alone once its account has gone", async () => {
    const home = join(root, "paseo", "paseo-subscriptions", "data", "homes", "grok-gone");
    process.env.GROK_HOME = join(root, "grok");
    await prepareGrokHome(home, true, async () => false);
    expect(await lstat(home).catch(() => null)).toBeNull();
  });

  it("keeps anything that looks like a login private, whatever Grok calls it later", () => {
    for (const name of ["auth-v2.json", "oauth_tokens.json", "client_secret", "leader.log", "x.pid", "a.tmp"])
      expect(grokPrivate(name), name).toBe(true);
    for (const name of ["sessions", "memory-v2", "skills", "plugins", "bin"])
      expect(grokPrivate(name), name).toBe(false);
  });

  it("treats the NFD spelling of a credential name as private too", () => {
    // macOS returns decomposed names: an NFD `café-auth.json` must not slip past the pattern checks.
    expect(grokPrivate("auth-caf\u00e9.json".normalize("NFD"))).toBe(true);
    expect(grokPrivate("auth-caf\u00e9.json")).toBe(true);
  });

  it("never lets the CLI login's own home be deleted as an account's", async () => {
    process.env.GROK_HOME = join(root, "paseo", "paseo-subscriptions", "data", "homes", "grok-main");
    await mkdir(process.env.GROK_HOME, { recursive: true });
    expect(await isOwnHome(process.env.GROK_HOME)).toBe(false);
  });
});

describe("GrokAdapter.env", () => {
  it("gives an added account its home and auth file, and leaves the CLI login's as the daemon has them", async () => {
    const adapter = new GrokAdapter();
    expect(await adapter.env(null)).toEqual({ GROK_HOME: null, GROK_AUTH_PATH: null });
    // Overriding auth is blanked unconditionally, so a value from the provider's `env` in
    // Paseo's config (layered over the daemon's) cannot leak in either.
    expect(await adapter.env("/z/homes/grok-a")).toEqual({
      GROK_HOME: "/z/homes/grok-a",
      GROK_AUTH_PATH: "/z/homes/grok-a/auth.json",
      GROK_AUTH: "",
      XAI_API_KEY: "",
      GROK_CODE_XAI_API_KEY: "",
      GROK_AUTH_PROVIDER_COMMAND: "",
      GROK_AUTH_PROVIDER_ACCESS_TOKEN: "",
      GROK_OIDC_ISSUER: "",
      GROK_OIDC_CLIENT_ID: "",
      GROK_OIDC_AUDIENCE: "",
      GROK_OIDC_SCOPES: "",
      GROK_DEPLOYMENT_KEY: "",
      GROK_CLI_CHAT_PROXY_BASE_URL: "",
      CURSOR_API_KEY: "",
      CURSOR_AUTH_TOKEN: "",
      CURSOR_CONFIG_DIR: "",
    });
  });

  // grok 2.0.15 "[unified]" installs `cursor-agent` as a link to Grok's `agent-host`, which reads its
  // login from `GROK_HOME`/`GROK_AUTH_PATH` (else `~/.grok/auth.json`) and ignores `XDG_CONFIG_HOME`:
  // a session Paseo's `cursor` provider opens on an added account must get both.
  it("keeps an added account's login in its own home under the unified Grok/Cursor binary", async () => {
    const patch = await new GrokAdapter().env("/z/homes/cursor-a");
    expect(patch.GROK_HOME).toBe("/z/homes/cursor-a");
    expect(patch.GROK_AUTH_PATH ?? "").toMatch(/^\/z\/homes\/cursor-a\//);
  });

  it("blanks a login or API key the daemon's environment sets, so an added account never uses it", async () => {
    process.env.XAI_API_KEY = "xai-daemon";
    process.env.GROK_AUTH = "daemon-login";
    process.env.GROK_AUTH_PATH = "/shared/auth.json";
    process.env.GROK_AUTH_PROVIDER_COMMAND = "/usr/local/bin/company-auth";
    process.env.GROK_AUTH_PROVIDER_ACCESS_TOKEN = "provider-token";
    process.env.GROK_OIDC_ISSUER = "https://id.example";
    process.env.GROK_OIDC_CLIENT_ID = "client";
    process.env.GROK_DEPLOYMENT_KEY = "deployment";
    process.env.GROK_CLI_CHAT_PROXY_BASE_URL = "https://proxy.example/v1";
    const patch = await new GrokAdapter().env("/z/homes/grok-a");
    expect(patch).toMatchObject({
      XAI_API_KEY: "",
      GROK_AUTH: "",
      GROK_AUTH_PATH: "/z/homes/grok-a/auth.json",
      GROK_AUTH_PROVIDER_COMMAND: "",
      GROK_AUTH_PROVIDER_ACCESS_TOKEN: "",
      GROK_OIDC_ISSUER: "",
      GROK_OIDC_CLIENT_ID: "",
      GROK_DEPLOYMENT_KEY: "",
      GROK_CLI_CHAT_PROXY_BASE_URL: "",
    });
    expect(patch).toHaveProperty("GROK_CODE_XAI_API_KEY", "");
  });

  it("doesn't send an added account's login to the daemon's Cursor endpoint, or keep it from being saved", async () => {
    vi.stubEnv("CURSOR_API_ENDPOINT", "https://other.example");
    vi.stubEnv("AGENT_CLI_CREDENTIAL_STORE", "memory");
    try {
      expect(await new GrokAdapter().env("/z/homes/grok-a")).toMatchObject({
        CURSOR_API_ENDPOINT: "",
        AGENT_CLI_CREDENTIAL_STORE: "",
      });
      expect(await new GrokAdapter().env(null)).toEqual({ GROK_HOME: null, GROK_AUTH_PATH: null });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/** A synthetic `auth.json` as Grok writes it: one entry per sign-in scope. */
function authFile(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    "https://auth.x.ai::client": {
      key: "synthetic-access",
      refresh_token: "synthetic-refresh",
      email: "Me@Example.com",
      user_id: "user-1",
      team_id: "team-1",
      ...fields,
    },
  };
}

describe("Grok identity", () => {
  it("reads who is signed in from the home's auth.json, never its login", async () => {
    const home = join(root, "grok-a");
    await mkdir(home, { recursive: true });
    const adapter = new GrokAdapter();
    expect(await adapter.identity(home)).toMatchObject({ signedIn: false, identity: null });
    await writeFile(join(home, "auth.json"), JSON.stringify(authFile({})));
    const identity = await adapter.identity(home);
    expect(identity).toEqual({
      signedIn: true,
      email: "Me@Example.com",
      plan: null,
      organization: null,
      identity: "grok|team-1|user-1",
    });
    expect(JSON.stringify(identity)).not.toContain("synthetic");
  });

  it("reads billing from grok.com with the home's own token only on a live read", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2027-01-01") });
    const home = join(root, "grok-bill");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "auth.json"), JSON.stringify(authFile({})));
    const fetch = vi.fn(async () =>
      Response.json({
        subscriptions: [
          {
            status: "SUBSCRIPTION_STATUS_ACTIVE",
            plan: "p",
            billingPeriodEnd: "2027-01-02T00:00:00Z",
            cancelAtPeriodEnd: true,
          },
        ],
        dominantPlan: { plan: "p", surfaceNames: { SURFACE_DISPLAY: "Premium" } },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("https_proxy", "");
    try {
      const adapter = new GrokAdapter();
      expect((await adapter.identity(home)).billing).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
      const live = await adapter.identity(home, { livePlan: true });
      expect(live.plan).toBe("Premium");
      expect(live.billing).toEqual({ date: "2027-01-02", estimated: false, title: "Subscription ends" });
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        "https://grok.com/rest/subscriptions",
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer synthetic-access" }) }),
      );
      expect(JSON.stringify(live)).not.toContain("synthetic");
      fetch.mockRejectedValueOnce(new Error("offline"));
      expect((await adapter.identity(home, { livePlan: true })).billing).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("reads the CLI login from GROK_HOME, or the file GROK_AUTH_PATH names", async () => {
    process.env.GROK_HOME = join(root, "grok");
    await mkdir(process.env.GROK_HOME, { recursive: true });
    await writeFile(join(process.env.GROK_HOME, "auth.json"), JSON.stringify(authFile({ user_id: "main" })));
    expect((await new GrokAdapter().identity(null)).identity).toBe("grok|team-1|main");
    process.env.GROK_AUTH_PATH = join(root, "elsewhere.json");
    await writeFile(process.env.GROK_AUTH_PATH, JSON.stringify(authFile({ user_id: "other" })));
    expect((await new GrokAdapter().identity(null)).identity).toBe("grok|team-1|other");
  });

  it("prefers Grok's own sign-in and needs a login in the entry", () => {
    expect(parseGrokAuth({ ...authFile({}), "cursor::session": { key: "fake", user_id: "current" } })?.identity).toBe(
      "grok|personal|current",
    );
    expect(
      parseGrokAuth({
        ...authFile({}),
        "https://auth.x.ai::other": { key: "new", user_id: "latest", expires_at: "2040-01-01" },
      })?.identity,
    ).toBe("grok|personal|latest");
    expect(
      parseGrokAuth({ "https://idp.example::x": { key: "sso", user_id: "sso" }, ...authFile({ user_id: "grok" }) })
        ?.identity,
    ).toBe("grok|team-1|grok");
    expect(parseGrokAuth(authFile({ team_id: undefined, user_id: undefined }))?.identity).toBe(
      "grok|personal|me@example.com",
    );
    expect(parseGrokAuth({ "https://auth.x.ai::client": { email: "a@b" } })).toBeNull();
    expect(
      parseGrokAuth({
        "https://idp.example::x": { key: "sso", user_id: "sso" },
        "https://auth.x.ai::client": { email: "a@b" },
      }),
    ).toBeNull();
    expect(parseGrokAuth({})).toBeNull();
    // Printed case must not mint a second identity for the same user and team.
    const upper = authFile({ user_id: "User-ABC", team_id: "Team-1" });
    const lower = authFile({ user_id: "user-abc", team_id: "team-1" });
    expect(parseGrokAuth(upper)?.identity).toBe("grok|team-1|user-abc");
    expect(parseGrokAuth(lower)?.identity).toBe(parseGrokAuth(upper)?.identity);
  });

  it("reads an auth.json with a UTF-8 BOM from a Windows editor", async () => {
    const home = join(root, "grok-bom");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "auth.json"), `\uFEFF${JSON.stringify(authFile({}))}`);
    expect(await new GrokAdapter().identity(home)).toMatchObject({ signedIn: true, identity: "grok|team-1|user-1" });
  });

  it("refuses to call an unreadable auth.json signed out", async () => {
    const home = join(root, "grok-a");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "auth.json"), "{ half written");
    await expect(new GrokAdapter().identity(home)).rejects.toThrow();
  });
});

/** A stand-in `grok`, run by a Paseo provider the daemon's config names. */
async function fakeGrok(script: string): Promise<string> {
  const path = join(root, "bin", "grok");
  await mkdir(join(root, "bin"), { recursive: true });
  await writeFile(path, `#!/bin/sh\n${script}\n`);
  await chmod(path, 0o755);
  await mkdir(join(root, "paseo"), { recursive: true });
  await writeFile(
    join(root, "paseo", "config.json"),
    JSON.stringify({ agents: { providers: { grok: { ...CATALOG, command: [path, "agent", "stdio"] } } } }),
  );
  return path;
}

describe("Grok usage", () => {
  it("invokes Grok usage with the account's home and rejects an unknown format", async () => {
    const seen = join(root, "seen");
    await fakeGrok(`echo "$* $GROK_HOME $GROK_AUTH_PATH" > ${seen}\necho '{"unverified":"output"}'`);
    const usage = await new GrokAdapter().usage("/z/homes/grok-a");
    expect((await readFile(seen, "utf8")).trim()).toBe("usage --json /z/homes/grok-a /z/homes/grok-a/auth.json");
    expect(usage).toMatchObject({ windows: [], error: expect.stringMatching(/recognized usage window.*\/usage/i) });
  });

  it("reads the unified CLI's weekly usage and reset", async () => {
    const resetsAt = "2026-12-05T16:47:10Z";
    await fakeGrok(`echo '${JSON.stringify({ status: "ok", period: "weekly", usedPercent: 100, resetsAt })}'`);
    expect(await new GrokAdapter().usage("/z/homes/grok-a")).toMatchObject({
      windows: [{ id: "seven_day", label: "Weekly", usedPercent: 100, resetsAt: "2026-12-05T16:47:10.000Z" }],
      error: null,
    });
  });

  it("counts more than the whole allowance as full, and an unusable percent as unknown", async () => {
    const report = (usedPercent: unknown) =>
      fakeGrok(
        `echo '${JSON.stringify({ status: "ok", period: "weekly", usedPercent, resetsAt: "2026-12-05T16:47:10Z" })}'`,
      );
    await report(104.5);
    expect((await new GrokAdapter().usage("/z/homes/grok-a")).windows).toMatchObject([{ usedPercent: 100 }]);
    await report(-1);
    expect((await new GrokAdapter().usage("/z/homes/grok-a")).windows).toEqual([]);
  });

  it("reads a zone-less reset as UTC and stores it normalized, not as the daemon-local raw string", async () => {
    await fakeGrok(
      `echo '${JSON.stringify({ status: "ok", period: "weekly", usedPercent: 100, resetsAt: "2026-12-05T16:47:10" })}'`,
    );
    expect(await new GrokAdapter().usage("/z/homes/grok-a")).toMatchObject({
      windows: [{ id: "seven_day", label: "Weekly", usedPercent: 100, resetsAt: "2026-12-05T16:47:10.000Z" }],
      error: null,
    });
  });

  it("reports usage as unavailable, with why, where `grok usage` can't read it", async () => {
    await fakeGrok(
      "echo \"Error: \\`grok usage\\` can't show your plan's usage here yet. Run /usage inside grok instead.\" >&2; exit 1",
    );
    expect(await new GrokAdapter().usage("/z/homes/grok-a")).toMatchObject({
      windows: [],
      error: expect.stringMatching(/\/usage/),
    });
    await fakeGrok("echo 'Not signed in.' >&2; exit 1");
    expect((await new GrokAdapter().usage("/z/homes/grok-a")).error).toBe("Not signed in.");
    await fakeGrok("echo 'Usage limits are managed by your team.'");
    expect((await new GrokAdapter().usage("/z/homes/grok-a")).error).toBe("Usage limits are managed by your team.");
  });

  it("keeps personal data the CLI prints on stdout out of the error", async () => {
    // Exit 1: only then does grokUsageProblem show the CLI line (redacted); exit 0
    // would take the generic "recognized window" branch and pass even if redaction broke.
    await fakeGrok("echo 'zoe@example.com was refused at /Users/zoe/.grok'; exit 1\n");
    const { error } = await new GrokAdapter().usage("/z/homes/grok-a");
    expect(error).toBe("••• was refused at ~/.grok");
  });

  it("says when `grok usage` times out or fails without a word", () => {
    expect(grokUsageProblem({ code: null, stdout: "", stderr: "", timedOut: true })).toMatch(/in time/);
    expect(grokUsageProblem({ code: 2, stdout: "", stderr: "", timedOut: false })).toBe(
      "`grok usage` failed (exit 2).",
    );
  });
});

describe("Grok sign-in", () => {
  it("reads the device page and code `grok login --device-auth` prints, from the text or the link", () => {
    const printed =
      "To sign in, open this URL in your browser:\n\n  https://accounts.x.ai/oauth2/device?user_code=WXYZ-2345\n\nConfirm this code in your browser:\n\n  WXYZ-2345\n";
    expect(readGrokLogin(printed)).toEqual({
      url: "https://accounts.x.ai/oauth2/device?user_code=WXYZ-2345",
      userCode: "WXYZ-2345",
    });
    expect(
      readGrokLogin("  https://accounts.x.ai/oauth2/device\nConfirm this code in your browser:  ABCD-9876")?.userCode,
    ).toBe("ABCD-9876");
    expect(readGrokLogin("  https://accounts.x.ai/oauth2/device?user_code=QRST-1111")?.userCode).toBe("QRST-1111");
    expect(readGrokLogin("  https://[invalid]/oauth2/device")).toBeNull();
  });

  it("reads the browser link `grok login --oauth` prints, and nothing before it's there", () => {
    expect(
      readGrokLogin("Open this URL to sign in:\n  https://auth.x.ai/oauth2/authorize?response_type=code&state=s\n"),
    ).toEqual({
      url: "https://auth.x.ai/oauth2/authorize?response_type=code&state=s",
      userCode: null,
    });
    expect(readGrokLogin("Starting…\n")).toBeNull();
  });

  it("reads the device code after the link even when the URL is normalized", () => {
    expect(
      readGrokLogin(
        "Preparing Grok sign-in, previous code: CAFE-BEEF\n" +
          "https://ACCOUNTS.X.AI:443/oauth2/device\n" +
          "Confirm this code in your browser: ABCD-9876",
      ),
    ).toEqual({ url: "https://accounts.x.ai/oauth2/device", userCode: "ABCD-9876" });
  });

  it("reads the unified Grok CLI's Cursor sign-in link without a device code", () => {
    const url = "https://cursor.com/api/auth/login?challenge=example";
    expect(readGrokLogin(`Open this URL in a browser to sign in:\n\n  ${url}\n`)).toEqual({ url, userCode: null });
    expect(readGrokLogin("https://cursor.com.example.org/api/auth/login")).toBeNull();
  });

  it("runs `grok login`, shows what it printed, and finishes when it exits", async () => {
    // The code appears only in bold text.
    const command = await fakeGrok(
      "printf '  https://accounts.x.ai/oauth2/device\\n\\n  \\033[1mWXYZ-2345\\033[0m\\n' >&2",
    );
    const login = new GrokLogin(command, ["login", "--device-auth"], process.env);
    expect(await login.finished).toEqual({ ok: true, message: null });
    expect(login.progress).toMatchObject({ step: "waiting", userCode: "WXYZ-2345" });
    const failed = new GrokLogin(
      await fakeGrok("echo 'Error: access denied' >&2; exit 1"),
      ["login", "--oauth"],
      process.env,
    );
    expect(await failed.finished).toEqual({ ok: false, message: "Error: access denied" });
  });
  it("shows the sandbox failure that caused Grok to refuse sign-in", async () => {
    const cause = "error: sandbox profile resolve failed: hook source path contains a symlink component";
    const command = await fakeGrok(
      `printf '%s\\n' '${cause}' 'error: this sandbox could not enforce its deny list on Linux' >&2; exit 1`,
    );
    const login = new GrokLogin(command, ["login", "--device-auth"], process.env);
    expect(await login.finished).toEqual({ ok: false, message: cause });
  });

  it("redacts personal data and secrets from a failed sign-in line and a start failure", async () => {
    const leaky = new GrokLogin(
      await fakeGrok("echo 'Error: ada@example.com token=sk-abcdefgh12345678 from /Users/ada/bin' >&2; exit 1"),
      ["login", "--oauth"],
      process.env,
    );
    const failed = await leaky.finished;
    expect(failed.ok).toBe(false);
    expect(failed.message).not.toContain("ada@example.com");
    expect(failed.message).not.toContain("sk-abcdefgh12345678");
    expect(failed.message).not.toContain("/Users/ada");
    const missing = new GrokLogin(join(root, "bin", "no-such-grok"), ["login", "--oauth"], process.env);
    const unstartable = await missing.finished;
    expect(unstartable.ok).toBe(false);
    expect(unstartable.message).toMatch(/^Could not start Grok: /);
    expect(unstartable.message).not.toContain("/Users/ada");
  });
});

// --------------------------------------------------------------------------- the service with Grok

function grokAccount(id: string, kind: "main" | "managed"): StoredAccount {
  return {
    id,
    family: "grok",
    label: id,
    autoLabel: false,
    kind,
    auth: "subscription",
    home: kind === "main" ? null : join(root, "paseo", "paseo-subscriptions", "data", "homes", id),
    email: null,
    plan: null,
    organization: null,
    identity: id,
    signedIn: true,
    disabled: false,
    limitedUntil: null,
    limitKind: null,
    limitedAt: null,
    modelLimits: {},
    createdAt: new Date().toISOString(),
  };
}

/** Grok on a host that doesn't run it (no provider runs it, or the CLI isn't there). */
function missingGrok(): FamilyAdapter {
  return { ...absentPi(), family: "grok", portable: false };
}

/** Paseo with one idle Grok agent; `history`: it has a conversation already. */
function paseoWith(history: boolean) {
  const agent = {
    id: "agent-1",
    provider: "grok",
    status: "idle",
    lastUserMessageAt: history ? new Date().toISOString() : null,
    labels: {},
  };
  return {
    agents: {
      ref: () => ({ refresh: async () => ({ agent }) }),
      list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false, nextCursor: null } }),
    },
  };
}

async function grokService(
  accounts: StoredAccount[],
  grok?: FamilyAdapter,
): Promise<{ service: Service; store: StateStore }> {
  const store = new StateStore(join(root, "paseo", "paseo-subscriptions", "data", "state.json"));
  await store.update((draft) => {
    draft.accounts.push(...accounts);
  });
  const service = new Service(
    {
      claude: { ...absentPi(), family: "claude" },
      codex: { ...absentPi(), family: "codex" },
      pi: absentPi(),
      ...(grok ? { grok } : {}),
    },
    store,
    { resolve: async () => ({ grok: "grok" as const }) } as unknown as FamilyResolver,
  );
  return { service, store };
}

describe("Grok is optional", () => {
  it("shows on the Accounts screen only once its CLI login is registered or an account of it was added", () => {
    expect(shownFamilies([])).toEqual(["claude", "codex"]);
    expect(shownFamilies([{ family: "grok" }])).toEqual(["claude", "codex", "grok"]);
    expect(shownFamilies([{ family: "pi" }, { family: "claude" }])).toEqual(["claude", "codex", "pi"]);
  });

  it("isn't missed where it isn't there, until a Grok account was added", async () => {
    const notInstalled = expect.arrayContaining([expect.stringContaining("Grok Build isn't installed")]);
    // Grok missing, and a service given no Grok adapter at all.
    for (const grok of [missingGrok(), undefined]) {
      const { service } = await grokService([], grok);
      await service.start();
      const view = await service.view(paseoWith(false) as never);
      expect(view.warnings).not.toEqual(notInstalled);
      expect(view.accounts.some((account) => account.family === "grok")).toBe(false);
      await service.stop();
      await rm(join(root, "paseo"), { recursive: true, force: true });
    }
    const { service } = await grokService([grokAccount("grok-a", "managed")], missingGrok());
    await service.start();
    expect((await service.view(paseoWith(false) as never)).warnings).toEqual(notInstalled);
    await service.stop();
  });

  it("loads a registry written before Grok as it is", async () => {
    const path = join(root, "state.json");
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        defaults: { claude: null, codex: null, pi: null },
        nextAgent: { claude: null, codex: null, pi: null },
      }),
    );
    const state = await new StateStore(path).read();
    expect(state.defaults).toEqual({ claude: null, codex: null, pi: null });
    expect(state.nextAgent).toEqual({ claude: null, codex: null, pi: null });
  });
});

describe("a Grok conversation stays on its account", () => {
  it("refuses another account for an agent with history, without starting a new agent", async () => {
    const { service, store } = await grokService([grokAccount("grok-main", "main"), grokAccount("grok-a", "managed")], {
      ...missingGrok(),
      available: async () => ({ ok: true, detail: null }),
    });
    await expect(service.setAgentAccount(paseoWith(true) as never, "agent-1", "grok-a")).rejects.toThrow(
      /stay on the account they started on \(grok-main\)/,
    );
    expect((await store.read()).bindings).toEqual({});
    await expect(service.remove(paseoWith(true) as never, "grok-main")).rejects.toThrow(/`grok logout`/);
  });

  it("isn't moved in place, and nothing moves it at a limit or sign-out yet", () => {
    const adapter = new GrokAdapter();
    expect(adapter.portable).toBe(false);
    expect(adapter.detectLimit()).toBeNull();
    expect(adapter.detectSignOut()).toBeNull();
  });
});

describe("a Grok sign-in set in the daemon's environment", () => {
  // `afterEach` puts back every variable in `KEYS`, so each test leaves process.env as it found it.
  const warned = expect.arrayContaining([expect.stringContaining("GROK_AUTH_PROVIDER_COMMAND")]);
  const grokRuns = { ...missingGrok(), available: async () => ({ ok: true, detail: null }) };

  async function warningsWith(env: Record<string, string>, accounts: StoredAccount[]): Promise<string[]> {
    Object.assign(process.env, env);
    const { service } = await grokService(accounts, grokRuns);
    const { warnings } = await service.view(paseoWith(false) as never);
    await service.stop();
    await rm(join(root, "paseo"), { recursive: true, force: true });
    return warnings;
  }

  it("is warned about once Grok is there: an external auth provider", async () => {
    const warnings = await warningsWith({ GROK_AUTH_PROVIDER_COMMAND: "/usr/local/bin/company-auth" }, [
      grokAccount("grok-main", "main"),
    ]);
    expect(warnings).toEqual(warned);
  });

  it("is warned about once Grok is there: customer SSO, issuer and client both set", async () => {
    const env = { GROK_OIDC_ISSUER: "https://id.example", GROK_OIDC_CLIENT_ID: "client" };
    expect(await warningsWith(env, [grokAccount("grok-a", "managed")])).toEqual(warned);
  });

  it("isn't warned about for half an SSO setup, until the other half is set", async () => {
    const account = [grokAccount("grok-main", "main")];
    expect(await warningsWith({ GROK_OIDC_ISSUER: "https://id.example" }, account)).not.toEqual(warned);
    expect(await warningsWith({ GROK_OIDC_CLIENT_ID: "client" }, account)).toEqual(warned);
    delete process.env.GROK_OIDC_ISSUER;
    expect(await warningsWith({}, account)).not.toEqual(warned);
  });

  it("isn't warned about for empty values, until one is filled in", async () => {
    const account = [grokAccount("grok-main", "main")];
    const empty = { GROK_AUTH_PROVIDER_COMMAND: "", GROK_OIDC_ISSUER: "", GROK_OIDC_CLIENT_ID: "" };
    expect(await warningsWith(empty, account)).not.toEqual(warned);
    expect(await warningsWith({ GROK_AUTH_PROVIDER_COMMAND: "/usr/local/bin/company-auth" }, account)).toEqual(warned);
  });

  it("isn't warned about where Grok isn't there, until a Grok account is", async () => {
    const env = {
      GROK_AUTH_PROVIDER_COMMAND: "/usr/local/bin/company-auth",
      GROK_OIDC_ISSUER: "https://id.example",
      GROK_OIDC_CLIENT_ID: "client",
    };
    // Grok not installed, so no CLI login is registered either.
    Object.assign(process.env, env);
    const { service } = await grokService([], missingGrok());
    expect((await service.view(paseoWith(false) as never)).warnings).not.toEqual(warned);
    await service.stop();
    await rm(join(root, "paseo"), { recursive: true, force: true });
    expect(await warningsWith(env, [grokAccount("grok-a", "managed")])).toEqual(warned);
  });
});
