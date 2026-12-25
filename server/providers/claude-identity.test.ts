import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { required } from "../../shared/required.test-support";

// `claude auth status` reports "not logged in" when it can't read the Keychain (locked, or `security`
// over Claude's 2 s limit). Both commands are mocked to simulate macOS anywhere, real Keychain untouched.

let status: Record<string, unknown> = { loggedIn: false };
let keychain: { code: number; stdout: string } = { code: 44, stdout: "" };

vi.mock("../runtime/run-command", async (original) => ({
  ...(await original<typeof import("../runtime/run-command")>()),
  run: vi.fn(async (command: string) => {
    if (command === "/usr/bin/security") return { ...keychain, stderr: "", timedOut: false };
    return { code: 0, stdout: JSON.stringify(status), stderr: "", timedOut: false };
  }),
}));

const { ClaudeAdapter } = await import("./claude");
const platform = required(Object.getOwnPropertyDescriptor(process, "platform"));

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "darwin" });
});

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  status = { loggedIn: false };
  keychain = { code: 44, stdout: "" };
});

const HOME = "/Users/ada/.paseo/zerosub/homes/claude-aaaaaaaaaaaa";

describe("Claude identity", () => {
  it.each([
    ["default_claude_max_20x", "ultra"],
    ["default_claude_max_5x", "max"],
    [undefined, "max"],
  ])("distinguishes a legacy Max login with tier %s", async (rateLimitTier, plan) => {
    status = { loggedIn: true, subscriptionType: "max" };
    keychain = { code: 0, stdout: JSON.stringify({ claudeAiOauth: { rateLimitTier } }) };
    expect((await new ClaudeAdapter().identity(HOME)).plan).toBe(plan);
  });

  // What `claude auth status` prints for a Console sign-in with and without its account, and for `apiKeyHelper`.
  it.each([
    { authMethod: "api_key", apiKeySource: "/login managed key", email: "ada@example.com", orgId: "org-2" },
    { authMethod: "api_key", apiKeySource: "ANTHROPIC_API_KEY" },
    { authMethod: "api_key_helper", apiKeySource: "apiKeyHelper" },
  ])("says that a login runs on an API key ($apiKeySource)", async (key) => {
    status = { loggedIn: true, apiProvider: "firstParty", ...key };
    keychain = { code: 0, stdout: '{"claudeAiOauth":{"rateLimitTier":"default_claude_max_20x"}}' };
    const identity = await new ClaudeAdapter().identity(HOME);
    expect(identity).toMatchObject({
      signedIn: true,
      plan: "API key",
      identity: key.email ? "org-2|ada@example.com" : null,
    });
    status = { ...status, authMethod: "claude.ai", subscriptionType: "pro" };
    expect((await new ClaudeAdapter().identity(HOME)).plan).toBe("pro");
  });

  // What it prints for a daemon started with `CLAUDE_CODE_USE_BEDROCK=1`, say.
  it.each(["bedrock", "vertex", "foundry"])("says that a login on %s is billed per use", async (apiProvider) => {
    status = { loggedIn: true, authMethod: "third_party", apiProvider };
    keychain = { code: 0, stdout: '{"claudeAiOauth":{"rateLimitTier":"default_claude_max_20x"}}' };
    expect((await new ClaudeAdapter().identity(HOME)).plan).toBe("API key");
  });

  it("keeps the plan of a sign-in to an organization's own gateway", async () => {
    status = { loggedIn: true, authMethod: "claude.ai", apiProvider: "gateway", subscriptionType: "enterprise" };
    expect((await new ClaudeAdapter().identity(HOME)).plan).toBe("enterprise");
  });

  it("tells a token of the API or a gateway in the environment from a subscription's", async () => {
    status = { loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" };
    const main = await mkdtemp(join(tmpdir(), "zerosub-claude-main-"));
    const added = await mkdtemp(join(tmpdir(), "zerosub-claude-added-"));
    const planOf = async (home: string | null) => (await new ClaudeAdapter().identity(home)).plan;
    vi.stubEnv("CLAUDE_CONFIG_DIR", main);
    try {
      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "made-up");
      expect(await planOf(null)).toBeNull();
      for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID"]) {
        vi.stubEnv(name, "made-up");
        expect(await planOf(null), name).toBe("API key");
        // Blanked for an added account.
        expect(await planOf(added), name).toBeNull();
        vi.stubEnv(name, "");
      }
      // The `env` shared with every account isn't.
      await writeFile(join(added, "settings.json"), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "made-up" } }));
      expect(await planOf(added)).toBe("API key");
    } finally {
      vi.unstubAllEnvs();
      for (const home of [main, added]) await rm(home, { recursive: true, force: true });
    }
  });

  it("reports a changed plan from the matching profile even when sign-in credentials keep the old tier", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-claude-plan-"));
    const file = join(home, ".claude.json");
    status = { loggedIn: true, subscriptionType: "max", email: "ada@example.com", orgId: "org-1" };
    keychain = { code: 0, stdout: '{"claudeAiOauth":{"rateLimitTier":"default_claude_max_20x"}}' };
    const adapter = new ClaudeAdapter();
    const profile = {
      emailAddress: "ada@example.com",
      organizationUuid: "org-1",
      organizationRateLimitTier: "default_claude_max_5x",
    };
    try {
      await writeFile(file, JSON.stringify({ oauthAccount: { ...profile, organizationUuid: "other-org" } }));
      expect((await adapter.identity(home)).plan).toBe("ultra");
      await writeFile(file, JSON.stringify({ oauthAccount: profile }));
      expect((await adapter.identity(home)).plan).toBe("max");
      await writeFile(file, JSON.stringify({ oauthAccount: { ...profile, planDisplayName: "Ultra" } }));
      expect((await adapter.identity(home)).plan).toBe("Ultra");
      status.subscriptionType = "pro";
      expect((await adapter.identity(home)).plan).toBe("pro");
      status.subscriptionType = "free";
      expect((await adapter.identity(home)).plan).toBe("free");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("uses the live plan after an upgrade while Claude's local profile still shows Max", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-live-plan-"));
    status = { loggedIn: true, subscriptionType: "max", email: "ada@example.com", orgId: "org-1" };
    keychain = {
      code: 0,
      stdout: '{"claudeAiOauth":{"accessToken":"test-only-token","rateLimitTier":"default_claude_max_5x"}}',
    };
    const fetchProfile = vi.fn(async () =>
      Response.json({
        account: { email: "ada@example.com" },
        organization: {
          uuid: "org-1",
          plan_display_name: "Ultra",
          subscription_status: "active",
          subscription_created_at: "2020-01-31T00:00:00Z",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchProfile);
    vi.stubEnv("NO_PROXY", "api.anthropic.com");
    vi.stubEnv("no_proxy", "api.anthropic.com");
    try {
      await writeFile(
        join(home, ".claude.json"),
        JSON.stringify({
          oauthAccount: {
            emailAddress: "ada@example.com",
            organizationUuid: "org-1",
            organizationRateLimitTier: "default_claude_max_5x",
          },
        }),
      );
      const adapter = new ClaudeAdapter();
      expect((await adapter.identity(home)).plan).toBe("max");
      expect((await adapter.identity(home)).billing).toBeUndefined();
      const live = await adapter.identity(home, { livePlan: true });
      expect(live.plan).toBe("Ultra");
      expect(live.billing).toMatchObject({ estimated: true, date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
      expect(fetchProfile).toHaveBeenCalledExactlyOnceWith(
        "https://api.anthropic.com/api/oauth/profile",
        expect.any(Object),
      );
      fetchProfile.mockResolvedValueOnce(
        Response.json({
          account: { email: "ada@example.com" },
          organization: { uuid: "other-org", plan_display_name: "Ultra" },
        }),
      );
      // Another organization's profile gives neither its plan nor its renewal.
      const other = await adapter.identity(home, { livePlan: true });
      expect(other.plan).toBe("max");
      expect(other.billing).toBeNull();
      // A Pro downgrade can omit the display name and use the generic rate tier.
      fetchProfile.mockResolvedValueOnce(
        Response.json({
          account: { email: status.email, has_claude_pro: true, has_claude_max: false },
          organization: {
            uuid: status.orgId,
            subscription_status: "active",
            subscription_created_at: "2020-01-31T00:00:00Z",
            rate_limit_tier: "default_claude_ai",
          },
        }),
      );
      expect(await adapter.identity(home, { livePlan: true })).toMatchObject({
        plan: "pro",
        planSource: "live",
        billing: { estimated: true },
      });
      for (const [fields, plan] of [
        [{ subscription_status: "active", rate_limit_tier: "default_claude_pro" }, "pro"],
        [{ subscription_status: "expired", plan_display_name: "Ultra" }, null],
        [{ subscription_status: "inactive", rate_limit_tier: "default_claude_free" }, "free"],
        [{ subscription_status: "canceled", plan_display_name: null }, null],
        [{ plan_display_name: null, rate_limit_tier: null }, null],
      ] as const) {
        fetchProfile.mockResolvedValueOnce(
          Response.json({
            account: { email: status.email },
            organization: { uuid: status.orgId, ...fields },
          }),
        );
        expect(await adapter.identity(home, { livePlan: true })).toMatchObject({
          plan,
          planSource: "live",
          billing: null,
        });
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("takes Claude Code's answer off macOS, where the sign-in is a file in the home", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    keychain = { code: 36, stdout: "" };
    expect((await new ClaudeAdapter().identity(HOME)).signedIn).toBe(false);
  });

  it("refuses to infer sign-out from an incomplete status reply", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    status = {};
    await expect(new ClaudeAdapter().identity(HOME)).rejects.toThrow("Could not read Claude sign-in status");
  });
});
