import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { required } from "../../shared/required.test-support";

// `claude auth status` reports "not logged in" when it can't read the Keychain (locked, or `security`
// over Claude's 2 s limit). Both commands are mocked to simulate macOS anywhere, real Keychain untouched.

let status: { loggedIn?: boolean; subscriptionType?: string; email?: string; orgId?: string } = { loggedIn: false };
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
