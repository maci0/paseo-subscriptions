import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatExtraUsage } from "../../shared/format";
import { UsageSchema } from "../../shared/model";
import { required } from "../../shared/required.test-support";
import { proxiedFetch } from "../runtime/proxy";
import { mergeUsage } from "../usage/readings";
import { ClaudeAdapter, parseUsage } from "./claude";

// The real one, watched; a test can answer in its place, which then sends nothing anywhere.
vi.mock("../runtime/proxy", async (original) => {
  const actual = await original<typeof import("../runtime/proxy")>();
  return { ...actual, proxiedFetch: vi.fn(actual.proxiedFetch) };
});

// Never the real `security`: on macOS the token is looked for in the Keychain first, and a test's home
// has no entry there (44, errSecItemNotFound), so it's read from the home's own file.
vi.mock("../runtime/run-command", async (original) => {
  const actual = await original<typeof import("../runtime/run-command")>();
  return {
    ...actual,
    run: (...args: Parameters<typeof actual.run>) =>
      args[0].endsWith("security")
        ? Promise.resolve({ code: 44, stdout: "", stderr: "", timedOut: false })
        : actual.run(...args),
  };
});

// A synthetic home with a made-up token; `fetch` is stubbed, so nothing real is read or called.
let home: string;
const calls: string[] = [];
/** Proxy settings the daemon may have: cleared, so the reads go straight to the stubbed `fetch`. */
const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"];
let savedProxy: Record<string, string | undefined>;

const body = {
  five_hour: { utilization: 12, resets_at: "2026-11-11T14:00:00Z" },
  seven_day: { utilization: 40, resets_at: "2026-11-14T10:00:00Z" },
  extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1234, currency: "USD" },
};

function answer(responses: Array<() => Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(url);
      const next = responses.shift();
      if (!next) throw new Error(`unexpected request ${url}`);
      return next();
    }),
  );
}

beforeEach(async () => {
  calls.length = 0;
  savedProxy = Object.fromEntries(PROXY_VARIABLES.map((key) => [key, process.env[key]]));
  for (const key of PROXY_VARIABLES) delete process.env[key];
  home = await mkdtemp(join(tmpdir(), "zerosub-usage-read-"));
  await writeFile(
    join(home, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: { accessToken: "synthetic", expiresAt: Date.now() + 3_600_000, scopes: ["user:profile"] },
    }),
  );
});

afterEach(async () => {
  vi.unstubAllGlobals();
  // Back to the real one, its calls forgotten.
  vi.mocked(proxiedFetch).mockReset();
  for (const [key, value] of Object.entries(savedProxy)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true });
});

describe("Claude usage read", () => {
  it("treats a seconds-scale credential expiry as seconds, not eternal expiry", async () => {
    // A seconds value (~1.79e9) compared against Date.now() in ms would never look fresh,
    // so the read would renew the login on every upkeep instead of using the token.
    await writeFile(
      join(home, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "synthetic",
          expiresAt: Math.floor((Date.now() + 3_600_000) / 1000),
          scopes: ["user:profile"],
        },
      }),
    );
    answer([() => Response.json(body)]);
    const usage = await new ClaudeAdapter().usage(home, { renewLogin: false });
    expect(usage.windows[0]?.usedPercent).toBe(12);
    expect(calls).toHaveLength(1);
  });

  it("ignores a cached reading with an invalid timestamp", async () => {
    await writeFile(join(home, ".credentials.json"), "{}");
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({
        cachedUsageUtilization: { fetchedAtMs: 1e25, utilization: body },
      }),
    );
    expect(await new ClaudeAdapter().usage(home)).toMatchObject({ cached: false, windows: [] });
    expect(calls).toEqual([]);
  });

  it("ignores nonfinite window values while keeping valid windows", () => {
    expect(
      parseUsage({
        five_hour: { utilization: 12 },
        seven_day: { utilization: Infinity },
        limits: [{ kind: "weekly_scoped", percent: Infinity, scope: { model: { display_name: "Opus" } } }],
      }),
    ).toEqual([{ id: "five_hour", label: "5-hour", usedPercent: 12, resetsAt: null }]);
  });

  it("asks for spend, so extra usage is recorded", async () => {
    answer([() => Response.json(body)]);
    const usage = await new ClaudeAdapter().usage(home);
    expect(calls).toHaveLength(1);
    expect(new URL(required(calls[0])).searchParams.has("skip_spend")).toBe(false);
    expect(new URL(required(calls[0])).searchParams.get("cedar_ember")).toBe("1");
    expect(usage.extraUsage).toEqual({ enabled: true, spend: 1234, limit: 5000, currency: "USD" });
  });

  it("shows live Fable-only counts from the normal usage response", async () => {
    answer([
      () =>
        Response.json({
          ...body,
          cedar_ember: {
            eligible: true,
            grants: [
              { id: "weekly", resets_left: 3, clears: ["seven_day", "seven_day_overage_included"] },
              { id: "fable", resets_left: 2, clears: ["seven_day_overage_included"] },
              {
                id: "expired",
                resets_left: 1,
                clears: ["seven_day_overage_included"],
                ends_at: "2000-01-01T00:00:00Z",
              },
            ],
          },
        }),
    ]);
    expect(await new ClaudeAdapter().usage(home)).toMatchObject({ fableResets: 2, resets: { available: 5 } });
    expect(calls).toHaveLength(1);
  });

  it("keeps usage and the check-in-Claude hint when the response hides the count", async () => {
    answer([
      () => Response.json({ ...body, cedar_ember: { eligible: false, ineligible_reason: "surface", grants: [] } }),
    ]);
    const usage = await new ClaudeAdapter().usage(home);
    expect(usage.windows[0]?.usedPercent).toBe(12);
    expect(usage.checkResetsInClaude).toBe(true);
    expect(usage.fableResets).toBeUndefined();
    expect(usage.retryAt).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("logs a hostile reset reason as one redacted line, never a forged second one", async () => {
    answer([
      () =>
        Response.json({
          ...body,
          cedar_ember: {
            eligible: false,
            ineligible_reason: "x\n[Paseo Subscriptions] FAKE token=sk-ant-api03-secretsecret",
            grants: [],
            event_props: { surface: "cli\ninjected", tier: "max" },
          },
        }),
    ]);
    const lines: string[] = [];
    const restore = console.log;
    console.log = (text: unknown) => void lines.push(String(text));
    try {
      await new ClaudeAdapter().usage(home);
    } finally {
      console.log = restore;
    }
    const resetLines = lines.filter((line) => line.includes("Claude limit resets"));
    expect(resetLines).toHaveLength(1);
    expect(resetLines[0]).not.toContain("\n");
    expect(resetLines[0]).not.toContain("secretsecret");
    expect(resetLines[0]).not.toContain("[Paseo Subscriptions] FAKE token=sk-");
  });

  it("shows zero when the normal usage response confirms there are no grants", async () => {
    answer([
      () => Response.json({ ...body, cedar_ember: { eligible: false, ineligible_reason: "no_grant", grants: [] } }),
    ]);
    expect((await new ClaudeAdapter().usage(home)).fableResets).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("never loses the windows for spend: a server error falls back to the read without it", async () => {
    const { extra_usage: _spend, ...withoutSpend } = body;
    answer([() => new Response("spend limit unavailable", { status: 503 }), () => Response.json(withoutSpend)]);
    const usage = await new ClaudeAdapter().usage(home);
    expect(calls).toHaveLength(2);
    expect(new URL(required(calls[1])).searchParams.get("skip_spend")).toBe("1");
    expect(usage.error).toBeNull();
    expect(usage.windows.map((window) => window.id)).toEqual(["five_hour", "seven_day"]);
    expect(usage.extraUsage).toBeUndefined();
  });

  it("falls back after a 400 on the spend read and keeps the windows", async () => {
    const { extra_usage: _spend, ...withoutSpend } = body;
    answer([() => new Response("unsupported spend read", { status: 400 }), () => Response.json(withoutSpend)]);
    const usage = await new ClaudeAdapter().usage(home);
    expect(calls).toHaveLength(2);
    expect(new URL(required(calls[1])).searchParams.get("skip_spend")).toBe("1");
    expect(usage.error).toBeNull();
    expect(usage.windows.map((window) => window.id)).toEqual(["five_hour", "seven_day"]);
    expect(usage.extraUsage).toBeUndefined();
  });

  it("clears the extra usage line when a live read reports extra_usage: null after on", async () => {
    answer([() => Response.json(body), () => Response.json({ ...body, extra_usage: null })]);
    const adapter = new ClaudeAdapter();
    const previous = await adapter.usage(home);
    expect(formatExtraUsage(required(previous.extraUsage))).toContain("Extra usage on");
    const next = await adapter.usage(home);
    const merged = mergeUsage(UsageSchema.parse(previous), UsageSchema.parse(next));
    expect(merged.extraUsage).toBeNull();
    expect(merged.extraUsage ? formatExtraUsage(merged.extraUsage) : null).toBeNull();
  });

  it("doesn't retry a rate limit or a rejected sign-in", async () => {
    const adapter = new ClaudeAdapter();
    for (const [index, status] of [429, 401, 403].entries()) {
      answer([() => new Response("", { status, headers: { "retry-after": "60" } })]);
      await adapter.usage(home);
      expect(calls).toHaveLength(index + 1);
    }
  });
});

describe("Claude's calls with an account's token", () => {
  let proxy: Server | null = null;

  afterEach(async () => {
    await new Promise((resolve) => (proxy ? proxy.close(resolve) : resolve(undefined)));
    proxy = null;
  });

  it("keeps a banked Fable reset when an automatic check finds the account has room", async () => {
    answer([
      () =>
        Response.json({
          cedar_ember: {
            eligible: true,
            at_limit: false,
            next_grant_id: "grant_1",
            grants: [{ id: "grant_1", resets_left: 1, clears: ["seven_day_overage_included"], usable_now: true }],
          },
        }),
    ]);
    expect(await new ClaudeAdapter().redeemReset(home, { onlyAtLimit: true })).toMatchObject({
      outcome: "not_limited",
      left: 1,
    });
    expect(calls).toEqual(["https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1"]);
  });

  it("go through the account's own proxy: the usage read, and the read before redeeming a reset", async () => {
    // A proxy that records where each tunnel was asked to go, then refuses it: nothing leaves the machine.
    const seen: string[] = [];
    proxy = createServer();
    proxy.on("connect", (request, socket) => {
      seen.push(request.url ?? "");
      socket.end("HTTP/1.1 403 Nope\r\n\r\n");
    });
    const port = await new Promise<number>((resolve) =>
      required(proxy).listen(0, "127.0.0.1", () => resolve((required(proxy).address() as AddressInfo).port)),
    );
    await writeFile(join(home, "settings.json"), JSON.stringify({ env: { HTTPS_PROXY: `http://127.0.0.1:${port}` } }));
    answer([]);

    const adapter = new ClaudeAdapter();
    expect((await adapter.usage(home)).error).not.toBeNull();
    expect(seen).toEqual(["api.anthropic.com:443"]);
    expect((await adapter.redeemReset(home)).outcome).toBe("error");
    expect(seen).toEqual(["api.anthropic.com:443", "api.anthropic.com:443"]);
    // Never straight to Anthropic past the proxy.
    expect(calls).toEqual([]);
  });

  it("go through the account's own proxy for the reset itself too", async () => {
    const through = "http://127.0.0.1:7890";
    const organization = "00000000-0000-4000-8000-000000000000";
    await writeFile(join(home, "settings.json"), JSON.stringify({ env: { HTTPS_PROXY: through } }));
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: organization } }));
    const resets = {
      eligible: true,
      at_limit: true,
      next_grant_id: "grant_1",
      grants: [{ id: "grant_1", resets_left: 1, usable_now: true }],
    };
    // Answered in the proxy's place: the reads find a reset to use, and using it works.
    vi.mocked(proxiedFetch).mockImplementation(async (_proxy, target) =>
      target.endsWith("/reset_rate_limits")
        ? Response.json({ result: "reset", resets_left: 0 })
        : Response.json({ ...body, cedar_ember: resets }),
    );
    answer([]);

    const adapter = new ClaudeAdapter();
    expect((await adapter.usage(home)).error).toBeNull();
    expect((await adapter.redeemReset(home)).outcome).toBe("reset");
    expect(
      vi.mocked(proxiedFetch).mock.calls.map(([proxy, target, init]) => [proxy, target, init?.method ?? "GET"]),
    ).toEqual([
      [through, "https://api.anthropic.com/api/oauth/usage?cedar_ember=1", "GET"],
      [through, "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1", "GET"],
      [through, `https://api.anthropic.com/api/organizations/${organization}/reset_rate_limits`, "POST"],
    ]);
    expect(calls).toEqual([]);
  });
});

describe("Claude reset claim retries", () => {
  it("reuses the request_id until Anthropic answers, then starts a fresh claim", async () => {
    const organization = "00000000-0000-4000-8000-000000000000";
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: organization } }));
    const resets = {
      eligible: true,
      at_limit: true,
      next_grant_id: "grant_1",
      grants: [{ id: "grant_1", resets_left: 1, usable_now: true }],
    };
    const claimBodies: Array<Record<string, unknown>> = [];
    let attempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith("/reset_rate_limits")) {
          attempts += 1;
          claimBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          // The first claim's response is lost: it may have spent the credit server-side.
          if (attempts === 1) throw new Error("socket hang up");
          return Response.json({ result: "already_used", resets_left: 0 });
        }
        return Response.json({ ...body, cedar_ember: resets });
      }),
    );

    let seeded = 0;
    const adapter = new ClaudeAdapter();
    adapter.withIds(() => `seeded-${seeded++}`);
    expect((await adapter.redeemReset(home)).outcome).toBe("error");
    // The retry is the same logical claim: same request_id, so Anthropic dedups it.
    expect((await adapter.redeemReset(home)).outcome).toBe("already_used");
    expect(claimBodies).toHaveLength(2);
    expect(claimBodies[0]?.request_id).toBe("seeded-0");
    expect(claimBodies[1]?.request_id).toBe(claimBodies[0]?.request_id);
    expect(claimBodies[0]?.grant_id).toBe("grant_1");

    // Anthropic answered definitively, so the next claim is a new logical claim with a fresh id.
    expect((await adapter.redeemReset(home)).outcome).toBe("already_used");
    expect(claimBodies[2]?.request_id).toBe("seeded-1");
  });

  it("uses the claim ID the service kept across a restart", async () => {
    // The adapter must use that ID, or a retry after a restart makes a new request_id and spends again.
    const organization = "00000000-0000-4000-8000-000000000000";
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: organization } }));
    const resets = {
      eligible: true,
      at_limit: true,
      next_grant_id: "grant_1",
      grants: [{ id: "grant_1", resets_left: 1, usable_now: true }],
    };
    const claimBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith("/reset_rate_limits")) {
          claimBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return Response.json({ result: "already_used", resets_left: 0 });
        }
        return Response.json({ ...body, cedar_ember: resets });
      }),
    );

    const adapter = new ClaudeAdapter();
    adapter.withIds(() => "fresh-id");
    // A fresh adapter (a restart) given only the persisted claim the service stored.
    expect((await adapter.redeemReset(home, { claimId: "persisted-claim-42" })).outcome).toBe("already_used");
    expect(claimBodies).toHaveLength(1);
    expect(claimBodies[0]?.request_id).toBe("persisted-claim-42");
  });

  it("forgets an unanswered claim past its keep window, so expired ids are not reused or kept", async () => {
    const organization = "00000000-0000-4000-8000-000000000000";
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: organization } }));
    const resets = {
      eligible: true,
      at_limit: true,
      next_grant_id: "grant_1",
      grants: [{ id: "grant_1", resets_left: 1, usable_now: true }],
    };
    const claimBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith("/reset_rate_limits")) {
          claimBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          throw new Error("socket hang up");
        }
        return Response.json({ ...body, cedar_ember: resets });
      }),
    );
    let seeded = 0;
    const adapter = new ClaudeAdapter();
    adapter.withIds(() => `seeded-${seeded++}`);
    vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    expect((await adapter.redeemReset(home)).outcome).toBe("error");
    // Within the keep window the retry reuses the id (the dedup the map exists for).
    vi.spyOn(Date, "now").mockReturnValue(1_000_000 + 9 * 60_000);
    expect((await adapter.redeemReset(home)).outcome).toBe("error");
    expect(claimBodies[1]?.request_id).toBe(claimBodies[0]?.request_id);
    // Past it, the claim is forgotten: a fresh id is minted, and the stale entry is gone.
    // (`at` was refreshed by the retry above, so the window runs from that stamp.)
    vi.spyOn(Date, "now").mockReturnValue(1_000_000 + 9 * 60_000 + 11 * 60_000);
    expect((await adapter.redeemReset(home)).outcome).toBe("error");
    expect(claimBodies[2]?.request_id).toBe("seeded-1");
    expect((adapter as unknown as { resetClaims: Map<string, unknown> }).resetClaims.size).toBe(1);
  });

  it("says nothing was spent when the read before a reset, or the reset itself, is refused", async () => {
    const organization = "00000000-0000-4000-8000-000000000000";
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: organization } }));
    const resets = {
      eligible: true,
      at_limit: true,
      next_grant_id: "grant_1",
      grants: [{ id: "grant_1", resets_left: 1, usable_now: true }],
    };
    let asked = 0;
    const answers = (check: number, claim: number) =>
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const status = String(url).endsWith("/reset_rate_limits") ? claim : check;
          if (status === claim) asked += 1;
          return status === 200 ? Response.json({ ...body, cedar_ember: resets }) : new Response("", { status });
        }),
      );
    answers(429, 200);
    expect(await new ClaudeAdapter().redeemReset(home)).toMatchObject({ outcome: "error", unspent: true });
    expect(asked).toBe(0);
    answers(200, 403);
    expect(await new ClaudeAdapter().redeemReset(home)).toMatchObject({ outcome: "error", unspent: true });
    // The provider may have spent it before these answers.
    for (const status of [429, 503]) {
      answers(200, status);
      const reply = await new ClaudeAdapter().redeemReset(home);
      expect(reply.outcome).toBe("error");
      expect(reply.unspent).toBeUndefined();
    }
  });

  it.each([
    ["the next grant is up", [{ id: "grant_2", resets_left: 1, usable_now: true }]],
    ["that one needs no limit", [{ id: "grant_2", resets_left: 1, usable_now: true, use_requires_limit: false }]],
    ["none is left", []],
  ])("spends nothing more on the retry of a request that went through when %s", async (_name, after) => {
    const organization = "00000000-0000-4000-8000-000000000000";
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: organization } }));
    let claims = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).endsWith("/reset_rate_limits")) {
          claims += 1;
          throw new Error("socket hang up");
        }
        const grants = claims ? after : [{ id: "grant_1", resets_left: 1, usable_now: true }];
        const resets = { eligible: true, at_limit: claims === 0, next_grant_id: grants[0]?.id, grants };
        return Response.json({ ...body, cedar_ember: resets });
      }),
    );
    const adapter = new ClaudeAdapter();
    expect((await adapter.redeemReset(home, { claimId: "claim-1" })).outcome).toBe("error");
    expect((await adapter.redeemReset(home, { claimId: "claim-1" })).outcome).toBe("already_used");
    expect(claims).toBe(1);
  });
});

describe("a Claude reset whose answer never came", () => {
  const organization = "00000000-0000-4000-8000-000000000000";
  type Grant = { id: string; resets_left: number; usable_now: boolean; use_requires_limit?: boolean };
  /** Claude is at its limit until the first request, which `answer` answers. `after`: the resets it has then. */
  const lostReply = async (answer: () => Response, after: Grant[], before = 1) => {
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: organization } }));
    const claimed: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith("/reset_rate_limits")) {
          claimed.push((JSON.parse(String(init?.body)) as { grant_id: string }).grant_id);
          return claimed.length === 1 ? answer() : Response.json({ result: "reset", resets_left: 0 });
        }
        const grants = claimed.length ? after : [{ id: "grant_1", resets_left: before, usable_now: true }];
        const resets = { eligible: true, at_limit: !claimed.length, next_grant_id: grants[0]?.id ?? null, grants };
        return Response.json({ ...body, cedar_ember: resets });
      }),
    );
    return claimed;
  };
  const dropped = () => {
    throw new Error("socket hang up");
  };
  const cut = () =>
    new Response(new ReadableStream({ start: (stream) => stream.error(new Error("terminated")) }), { status: 200 });
  const next = [{ id: "grant_2", resets_left: 1, usable_now: true, use_requires_limit: false }];

  it("isn't called spent when the limit ended by itself", async () => {
    // The same reset is up, and none is missing.
    await lostReply(dropped, [{ id: "grant_1", resets_left: 2, usable_now: false }], 2);
    const adapter = new ClaudeAdapter();
    expect((await adapter.redeemReset(home, { claimId: "claim" })).outcome).toBe("error");
    expect(await adapter.redeemReset(home, { claimId: "claim", retry: true })).toMatchObject({
      outcome: "unavailable",
      left: 2,
    });
  });

  it.each([
    ["another reset is next", next],
    ["it was the last one", []],
  ])("isn't sent again when its answer was cut off and %s", async (_name, after) => {
    const claimed = await lostReply(cut, after);
    const adapter = new ClaudeAdapter();
    expect((await adapter.redeemReset(home, { claimId: "claim" })).outcome).toBe("error");
    expect((await adapter.redeemReset(home, { claimId: "claim", retry: true })).outcome).toBe("already_used");
    expect(claimed).toEqual(["grant_1"]);
  });

  it.each([
    ["another reset is next", next],
    ["it was the last one", []],
  ])("isn't sent again after a restart when %s", async (_name, after) => {
    const claimed = await lostReply(dropped, after);
    expect((await new ClaudeAdapter().redeemReset(home, { claimId: "claim" })).outcome).toBe("error");
    expect(await new ClaudeAdapter().redeemReset(home, { claimId: "claim", retry: true })).toMatchObject({
      outcome: "not_limited",
    });
    expect(claimed).toEqual(["grant_1"]);
  });
});
