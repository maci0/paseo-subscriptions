import { describe, expect, it } from "vitest";
import {
  accountSubtitle,
  accountTitle,
  apiUsageLines,
  canStandIn,
  capsAccount,
  creditsLeft,
  describeReopen,
  egressText,
  formatAge,
  formatCountdown,
  formatCredits,
  formatExtraUsage,
  formatPercent,
  formatPlan,
  formatDay,
  formatResetAt,
  formatResetIn,
  formatTokens,
  formatUsd,
  isDisabled,
  limitedModelPick,
  limitedPick,
  limitSummary,
  moveProblem,
  paceVerdict,
  paidStandIn,
  pillText,
  reportsUsage,
  modelsError,
  selectionNote,
  shortLabel,
  shortWindowLabel,
  staleNotice,
  windowScope,
} from "./format";
import { type AccountView, estimateApiCost, FAMILIES, onAnthropicApi, totalTokens } from "./model";

const NOW = Date.parse("2026-09-23T12:00:00Z");

describe("formatResetIn", () => {
  it("renders compact relative times", () => {
    expect(formatResetIn("2026-09-23T12:45:00Z", NOW)).toBe("in\u00a045m");
    expect(formatResetIn("2026-09-23T14:00:00Z", NOW)).toBe("in\u00a02h");
    expect(formatResetIn("2026-09-23T14:10:00Z", NOW)).toBe("in\u00a02h\u00a010m");
    expect(formatResetIn("2026-09-26T15:00:00Z", NOW)).toBe("in\u00a03d\u00a03h");
    expect(formatResetIn("2026-09-23T11:00:00Z", NOW)).toBe("now");
    expect(formatResetIn(null, NOW)).toBeNull();
    expect(formatResetIn("not a date", NOW)).toBeNull();
  });
});

describe("formatResetAt", () => {
  // Use local times for consistent results across zones. 28 October 2026 is Wednesday.
  const now = new Date(2026, 9, 28, 15, 20).getTime();
  const at = (...parts: [number, number, number, number, number, number?, number?]) => new Date(...parts).toISOString();

  it("gives the time today, the weekday within the week, and the date a week on", () => {
    expect(formatResetAt(at(2026, 9, 28, 18, 0), now)).toBe("18:00");
    expect(formatResetAt(at(2026, 9, 29, 2, 5), now)).toBe("Thu 02:05");
    expect(formatResetAt(at(2026, 10, 3, 9, 0), now)).toBe("Tue 09:00");
    // Today's weekday again: the date says it isn't today.
    expect(formatResetAt(at(2026, 10, 4, 9, 0), now)).toBe("Nov 4 09:00");
  });

  it("rounds to the minute, so readings a moment apart read the same", () => {
    expect(formatResetAt(at(2026, 9, 28, 17, 59, 59, 600), now)).toBe("18:00");
  });

  it("has nothing to say once the time has passed, or when there's none", () => {
    expect(formatResetAt(at(2026, 9, 28, 15, 0), now)).toBeNull();
    expect(formatResetAt(null, now)).toBeNull();
    expect(formatResetAt("not a date", now)).toBeNull();
  });
});

describe("formatDay", () => {
  const now = new Date(2026, 11, 28, 12).getTime();

  it("names a date-only value by its own day and an instant by the local one", () => {
    expect(formatDay("2027-01-02", now)).toBe("Jan 2");
    expect(formatDay(new Date(2027, 0, 2, 23, 30).toISOString(), now)).toBe("Jan 2");
  });

  it("adds the year once the month alone could be read as another year's", () => {
    expect(formatDay("2027-10-28", now)).toBe("Oct 28");
    expect(formatDay("2027-12-31", now)).toBe("Dec 31, 2027");
    expect(formatDay("2025-12-31", now)).toBe("Dec 31, 2025");
  });

  it("is null without a date", () => {
    expect(formatDay(null, now)).toBeNull();
    expect(formatDay("not a date", now)).toBeNull();
  });
});

describe("formatCountdown", () => {
  const now = Date.parse("2026-10-28T12:00:00Z");
  it("counts hours and minutes, days and hours from a day on, as the status line does", () => {
    expect(formatCountdown("2026-10-28T15:26:40Z", now)).toBe("3h26m");
    expect(formatCountdown("2026-10-29T05:26:00Z", now)).toBe("17h26m");
    expect(formatCountdown("2026-10-30T05:40:00Z", now)).toBe("1d17h");
    expect(formatCountdown("2026-10-28T12:26:00Z", now)).toBe("26m");
    // Show every unit, including zero, for consistent entries.
    expect(formatCountdown("2026-10-28T15:00:00Z", now)).toBe("3h0m");
    expect(formatCountdown("2026-10-30T12:20:00Z", now)).toBe("2d0h");
    expect(formatCountdown("2026-10-28T12:00:30Z", now)).toBe("0m");
  });

  it("has nothing to say once the time has passed, or when there's none", () => {
    expect(formatCountdown("2026-10-28T11:59:00Z", now)).toBeNull();
    expect(formatCountdown(null, now)).toBeNull();
    expect(formatCountdown("not a date", now)).toBeNull();
  });
});

describe("egressText", () => {
  const now = Date.parse("2026-10-28T12:00:00Z");
  const egress = (checkedAt: string | null, ip: string | null = "203.0.113.7", error: string | null = null) => ({
    ip,
    country: "US",
    checkedAt,
    error,
  });

  it("gives the address Anthropic sees and its country", () => {
    expect(egressText(egress("2026-10-28T11:55:00Z"), now)).toBe("IP: 203.0.113.7 (US)");
    expect(egressText({ ...egress("2026-10-28T11:55:00Z"), country: null }, now)).toBe("IP: 203.0.113.7");
  });

  it("says how old the address is once it's been an hour, as when checks fail since", () => {
    expect(egressText(egress("2026-10-28T11:20:00Z", "203.0.113.7", "timed out"), now)).toBe("IP: 203.0.113.7 (US)");
    expect(egressText(egress("2026-10-28T10:50:00Z", "203.0.113.7", "timed out"), now)).toBe(
      "IP: 203.0.113.7 (US, 1h\u00a0ago)",
    );
  });

  it("says it couldn't check when it never could, and nothing before the first check", () => {
    expect(egressText(egress(null, null, "Client network socket disconnected"), now)).toBe("IP: couldn't check");
    expect(egressText(null, now)).toBeNull();
  });
});

describe("formatUsd", () => {
  it("keeps two decimals at any magnitude and never prints exponential or Infinity", () => {
    expect(formatUsd(12.345)).toBe("$12.35");
    expect(formatUsd(1.005)).toBe("$1.01");
    expect(formatUsd(1e21)).toBe("$1,000,000,000,000,000,000,000.00");
    expect(formatUsd(Number.POSITIVE_INFINITY)).toBe("$0.00");
    expect(formatUsd(Number.NaN)).toBe("$0.00");
    expect(formatUsd(-1.5)).toBe("-$1.50");
  });

  it("saturates token sums at the largest finite double instead of overflowing to a displayed 0", () => {
    const huge = { input: 1e308, cachedInput: 0, cacheWrite: 0, output: 0 };
    const month = { month: "2026-12", models: { a: huge, b: huge }, uncounted: 0, updatedAt: null };
    expect(totalTokens(month).input).toBe(Number.MAX_VALUE);
    expect(formatTokens(Number.MAX_VALUE)).not.toBe("0");
  });
});

describe("shortWindowLabel", () => {
  it("shortens the window names Claude and Codex readings use", () => {
    expect(shortWindowLabel("5-hour")).toBe("5h");
    expect(shortWindowLabel("Weekly")).toBe("7d");
    expect(shortWindowLabel("3-day")).toBe("3d");
    expect(shortWindowLabel("90-minute")).toBe("90m");
    expect(shortWindowLabel("Usage")).toBe("Usage");
  });
});

describe("accountSubtitle", () => {
  it("drops an organization that only repeats the owner", () => {
    const email = "ada@example.com";
    expect(accountSubtitle({ email, organization: "ada@example.com's Organization" })).toBe(email);
    expect(accountSubtitle({ email, organization: "Ada's Organization" })).toBe(email);
    expect(accountSubtitle({ email, organization: "Ada’s Organisation" })).toBe(email);
    expect(accountSubtitle({ email, organization: email })).toBe(email);
    expect(accountSubtitle({ email, organization: null })).toBe(email);
  });

  it("keeps a real organization", () => {
    expect(accountSubtitle({ email: "a@acme.dev", organization: "Acme Engineering" })).toBe(
      "a@acme.dev · Acme Engineering",
    );
    expect(accountSubtitle({ email: null, organization: null })).toBeNull();
  });

  it("drops an organization repeating the email in another NFC spelling", () => {
    expect(accountSubtitle({ email: "zo\u00eb@example.com", organization: "zoe\u0308@example.com" })).toBe(
      "zo\u00eb@example.com",
    );
  });
});

describe("formatAge", () => {
  it("reads naturally", () => {
    expect(formatAge("2026-09-23T11:59:30Z", NOW)).toBe("just now");
    expect(formatAge("2026-09-23T11:54:00Z", NOW)).toBe("6m\u00a0ago");
    expect(formatAge("2026-09-23T09:00:00Z", NOW)).toBe("3h\u00a0ago");
    expect(formatAge("2026-09-21T12:00:00Z", NOW)).toBe("2d\u00a0ago");
    expect(formatAge("garbage", NOW)).toBe("just now");
  });
});

describe("account presentation", () => {
  const account: AccountView = {
    id: "claude-a",
    family: "claude",
    label: "work",
    kind: "managed",
    email: "work@example.com",
    plan: "max",
    organization: null,
    status: "ready",
    disabled: false,
    isDefault: false,
    limitedUntil: null,
    usage: {
      fetchedAt: "2026-09-23T11:59:00Z",
      windows: [
        { id: "five_hour", label: "5-hour", usedPercent: 30, resetsAt: "2026-09-23T14:00:00Z" },
        { id: "seven_day", label: "Weekly", usedPercent: 71.6, resetsAt: "2026-09-25T12:00:00Z" },
      ],
      error: null,
      cached: false,
      resets: null,
      credits: null,
    },
    agentCount: 2,
    home: "/homes/claude-a",
    auth: "subscription",
    api: null,
    apiEditable: false,
    proxy: null,
    proxyEditable: false,
    proxyBlocked: null,
    inheritedProxy: null,
    proxyFile: null,
    proxyFollowers: [],
    launcher: null,
    egress: null,
    externalHome: false,
    sessionsShared: null,
    moving: null,
    pace: null,
    azure: null,
    bedrock: null,
    apiError: null,
  };

  it("says a limit was reached and when it ends, and nothing for an account with room", () => {
    expect(limitSummary(account, NOW)).toBeNull();
    const limited = { ...account, status: "limited" as const, limitedUntil: "2026-09-23T13:30:00Z" };
    expect(limitSummary(limited, NOW)).toBe("Limit reached · resets in\u00a01h\u00a030m");
    expect(limitSummary({ ...limited, ceilingHit: true }, NOW)).toBe(
      "Quota maximum reached · resets in\u00a01h\u00a030m",
    );
  });

  it("names the credits a full window falls back on", () => {
    expect(formatCredits({ balance: 57714.93, unlimited: false })).toBe("57,714 ChatGPT credits left");
    expect(formatCredits({ balance: 1, unlimited: false })).toBe("1 ChatGPT credit left");
    expect(formatCredits({ balance: 0.4, unlimited: false })).toBe("Less than 1 ChatGPT credit left");
    expect(formatCredits({ balance: null, unlimited: false })).toBe("ChatGPT credits available");
    expect(formatCredits({ balance: null, unlimited: true })).toBe("Unlimited ChatGPT credits");
    expect(creditsLeft(12_345.6, "AI")).toBe("12,345 AI credits left");
    expect(creditsLeft(1, "AI")).toBe("1 AI credit left");
    expect(creditsLeft(0, "AI")).toBe("0 AI credits left");
  });

  it("names plans and trims long labels", () => {
    expect(formatPlan("prolite")).toBe("Pro Lite");
    expect(formatPlan("max")).toBe("Max");
    expect(formatPlan("something_new")).toBe("Something_new");
    expect(formatPlan("constructor")).toBe("Constructor");
    expect(formatPlan("e\u0301lite")).toBe("\u00c9lite");
    expect(shortLabel({ label: "lovelace@analytical.example" })).toBe("lovelace@analytic…");
    expect(shortLabel({ label: "abcdefghijklmnop😀 repeated" })).toBe("abcdefghijklmnop…");
  });
});

describe("staleNotice", () => {
  it("says how old the data shown is and why it isn't newer", () => {
    expect(staleNotice(NOW - 3 * 60_000, "Plugin is not available", NOW)).toBe(
      "Showing data from 3m\u00a0ago. Couldn't refresh: Plugin is not available",
    );
    expect(staleNotice(NOW - 5_000, "Plugin RPC timed out", NOW)).toBe(
      "Showing data from a moment ago. Couldn't refresh: Plugin RPC timed out",
    );
    expect(staleNotice(null, "Plugin is not available", NOW)).toBe("Couldn't refresh: Plugin is not available");
  });
});

describe("pillText", () => {
  const work = { label: "work", email: "ada@example.com", family: "claude" as const };

  it("names the provider and the account an agent runs on", () => {
    expect(pillText(work, null, null)).toEqual({ label: "work", title: "Claude account: work (ada@example.com)" });
    // Distinguish ChatGPT and Claude accounts with identical names and emails.
    expect(pillText({ ...work, family: "codex" }, null, null).title).toBe("ChatGPT account: work (ada@example.com)");
  });

  it("names both accounts while the session hasn't moved yet, and says when it will", () => {
    expect(pillText(work, { label: "lovelace@analytical.example" }, "idle")).toEqual({
      label: "lovelace@an… → work",
      title: "Claude account: lovelace@analytical.example, moving to work (ada@example.com) once it's idle",
    });
    expect(pillText(work, { label: "personal" }, "turn").title).toBe(
      "Claude account: personal, moving to work (ada@example.com) when its current turn ends",
    );
    expect(pillText(work, { label: "personal" }, "background").title).toBe(
      "Claude account: personal, moving to work (ada@example.com) once the background work it left running stops",
    );
    // Not moved unattended, a reload that didn't work, or no CLI to reload with: not "once it's idle", which won't happen.
    expect(pillText(work, { label: "personal" }, "restart").title).toBe(
      "Claude account: personal, moving to work (ada@example.com) when its session next starts",
    );
  });
});

describe("accountTitle", () => {
  it("names every provider's accounts as the Accounts screen does", () => {
    expect(Object.fromEntries(FAMILIES.map((family) => [family, accountTitle(family)]))).toEqual({
      claude: "Claude account",
      codex: "ChatGPT account",
      pi: "Pi account",
      grok: "Grok account",
      antigravity: "Antigravity account",
      muse: "Muse account",
    });
  });
});

describe("move outcomes", () => {
  const nothing = { reopened: [], deferred: [], failed: [], pending: [], continuedIn: null };

  it("sums up what moving agents came to, including moves still going on", () => {
    expect(describeReopen("work is now the default", nothing)).toBe("work is now the default");
    expect(
      describeReopen("work is disabled", {
        ...nothing,
        reopened: ["a"],
        pending: ["b", "c"],
        deferred: ["d"],
        failed: [{ agentId: "e", error: "x" }],
      }),
    ).toBe(
      "work is disabled · 1 agent switched · 2 still switching (their timelines will say when) · 1 will switch after their current turn · 1 couldn't be reloaded and will switch when their session next starts",
    );
  });

  it("says why one agent didn't move now, and only then", () => {
    expect(moveProblem(nothing, "work")).toBeNull();
    expect(moveProblem({ ...nothing, deferred: ["a"] }, "work")).toBeNull();
    expect(moveProblem({ ...nothing, pending: ["a"] }, "work")).toBeNull();
    expect(
      moveProblem(
        { ...nothing, failed: [{ agentId: "a", error: "Timed out closing previous session during refresh" }] },
        "work",
      ),
    ).toBe(
      "Couldn't reload this agent onto work (Timed out closing previous session during refresh), so it moves when its session next starts.",
    );
  });
});

describe("account state for the app", () => {
  const base = { status: "ready" as const, disabled: false, auth: "subscription" as const };

  it("knows an account is disabled even when it's signed out too", () => {
    expect(isDisabled(base)).toBe(false);
    expect(isDisabled({ ...base, status: "signed_out", disabled: true })).toBe(true);
    // Older servers only said so through the status.
    expect(isDisabled({ ...base, status: "disabled", disabled: false })).toBe(true);
  });

  it("only lets ready subscription accounts take work over, as the server does", () => {
    const ready = { ...base, family: "claude" as const, azure: null, bedrock: null, api: null };
    expect(canStandIn(ready)).toBe(true);
    expect(canStandIn({ ...ready, auth: "api" })).toBe(false);
    // A login on an API key is billed per use too.
    for (const family of ["claude", "codex"] as const) {
      expect(canStandIn({ ...ready, family, plan: "API key" })).toBe(false);
      expect(canStandIn({ ...ready, family, plan: "API key" }, true)).toBe(true);
    }
    // With paid API fallback, paid stand-ins (Azure, Bedrock) and Claude keys on Anthropic's API stand
    // in, as server isPaidStandIn; other API keys only when picked.
    const bedrock = { ...ready, auth: "api" as const, bedrock: {} as NonNullable<AccountView["bedrock"]> };
    const azure = {
      ...ready,
      family: "codex" as const,
      auth: "api" as const,
      azure: {} as NonNullable<AccountView["azure"]>,
    };
    expect(canStandIn(bedrock)).toBe(false);
    expect(canStandIn(bedrock, true)).toBe(true);
    expect(canStandIn(azure, true)).toBe(true);
    expect(canStandIn({ ...ready, auth: "api" }, true)).toBe(false);
    const key = (baseUrl: string | null) => ({
      ...ready,
      auth: "api" as const,
      api: {
        keyKind: "api_key" as const,
        keyHint: "abcd",
        baseUrl,
        disableTelemetry: false,
        disableErrorReporting: false,
        disableNonessentialTraffic: false,
      },
    });
    expect(canStandIn(key(null))).toBe(false);
    expect(canStandIn(key(null), true)).toBe(true);
    expect(canStandIn(key("https://api.anthropic.com"), true)).toBe(true);
    expect(canStandIn(key("https://gw.example.com"), true)).toBe(false);
    // A ChatGPT account on an OpenAI API key stands in too; one whose key couldn't be read doesn't.
    expect(paidStandIn({ ...key(null), family: "codex" })).toBe(true);
    expect(canStandIn({ ...key(null), fallbackEligible: false }, true)).toBe(false);
    expect(canStandIn({ ...key(null), family: "codex" })).toBe(false);
    expect(canStandIn({ ...key(null), family: "codex" }, true)).toBe(true);
    expect(paidStandIn({ ...ready, family: "codex", auth: "api" })).toBe(false);
    expect(paidStandIn({ family: "claude", auth: "subscription", azure: null, bedrock: null, api: null })).toBe(false);
    // Wire-compat `checking` (never sent by this server) reads like `ready` per docs/contracts.md.
    expect(canStandIn({ ...ready, status: "checking" })).toBe(true);
    expect(canStandIn({ ...ready, status: "limited" })).toBe(false);
    expect(canStandIn({ ...ready, status: "disabled" })).toBe(false);
    expect(canStandIn({ ...ready, status: "signed_out" })).toBe(false);
    // Pi's own login may be an API key too.
    expect(canStandIn({ ...ready, family: "pi" })).toBe(false);
  });
});

describe("formatExtraUsage", () => {
  it("prints currencies without a minor unit as they are", () => {
    expect(formatExtraUsage({ enabled: true, spend: 3000, limit: 5000, currency: "jpy" })).toBe(
      "Extra usage on · 2,000 JPY left of 5,000 JPY this month",
    );
  });

  it("shows spend and the monthly cap in the account's currency", () => {
    expect(formatExtraUsage({ enabled: true, spend: 1234, limit: 5000, currency: "USD" })).toBe(
      "Extra usage on · $37.66 left of $50.00 this month",
    );
    expect(formatExtraUsage({ enabled: true, spend: 123456, limit: null, currency: "EUR" })).toBe(
      "Extra usage on · €1,234.56 spent this month",
    );
    expect(formatExtraUsage({ enabled: true, spend: 50, limit: 1000, currency: "cad" })).toBe(
      "Extra usage on · 9.50 CAD left of 10.00 CAD this month",
    );
    // 1e24 cents is 1e22 dollars: `toFixed` would print exponential notation there.
    expect(formatExtraUsage({ enabled: true, spend: 1e24, limit: null, currency: "usd" })).toBe(
      "Extra usage on · $10,000,000,000,000,000,000,000.00 spent this month",
    );
  });

  it("says only that it's on when the spend isn't known, and nothing when it's off", () => {
    expect(formatExtraUsage({ enabled: true, spend: null, limit: 5000, currency: "USD" })).toBe("Extra usage on");
    expect(formatExtraUsage({ enabled: false, spend: 0, limit: 5000, currency: "USD" })).toBeNull();
  });
});

describe("Azure usage on the card", () => {
  const NOW = Date.parse("2026-11-15T12:00:00Z");
  const azure = {
    prices: {},
    usage: {
      month: "2026-11",
      models: { "gpt-5": { input: 2_500_000, cachedInput: 1_000_000, cacheWrite: 0, output: 42_000 } },
      uncounted: 0,
      updatedAt: null,
    },
  };

  it("shows this month's tokens, and a cost only once there are prices", () => {
    expect(formatTokens(1234)).toBe("1,234");
    expect(formatTokens(56_700)).toBe("56.7K");
    expect(formatTokens(8_900_000)).toBe("8.90M");
    expect(formatTokens(999_999)).toBe("1.00M");
    expect(formatTokens(999_999_999)).toBe("1.00B");
    const unpriced = apiUsageLines(azure, NOW);
    expect(unpriced.tokens).toBe("November tokens: 2.50M in (1.00M cached) · 42.0K out");
    expect(unpriced.cost).toMatch(/^Cost unknown/);
    const priced = apiUsageLines(
      { ...azure, prices: { "gpt-5": { input: 1, cachedInput: 0.1, cacheWrite: null, output: 10 } } },
      NOW,
    );
    expect(priced.cost).toBe("≈ $2.02 this month");
    const inherited = Object.create({ "gpt-5": { input: 1, cachedInput: 0.1, cacheWrite: null, output: 10 } });
    expect(apiUsageLines({ ...azure, prices: inherited }, NOW).cost).toMatch(/^Cost unknown/);
    expect(apiUsageLines({ ...azure, usage: null }, NOW)).toEqual({
      tokens: null,
      cost: "No tokens counted yet this month",
      note: null,
    });
  });

  it("says when some turns couldn't be counted", () => {
    expect(apiUsageLines({ ...azure, usage: { ...azure.usage, uncounted: 2 } }, NOW).note).toMatch(
      /^2 turns couldn't be counted/,
    );
  });

  it("shows no cost rather than Infinity when priced tokens overflow", () => {
    const huge = {
      prices: { "gpt-5": { input: 1e9, cachedInput: null, cacheWrite: null, output: 1e9 } },
      usage: {
        month: "2026-11",
        models: { "gpt-5": { input: 1e308, cachedInput: 0, cacheWrite: 0, output: 1e308 } },
        uncounted: 0,
        updatedAt: null,
      },
    };
    expect(estimateApiCost(huge.usage, huge.prices).complete).toBe(false);
    expect(apiUsageLines(huge, NOW).cost).not.toContain("Infinity");
    expect(formatTokens(Number.NaN)).toBe("0");
    expect(formatTokens(Infinity)).toBe("0");
    expect(formatCredits({ balance: Number.NaN, unlimited: false })).toBe("ChatGPT credits available");
  });

  it("prints plain digits, never exponential, at magnitudes toFixed gives up on", () => {
    expect(formatTokens(1e308)).not.toContain("e");
    expect(formatCredits({ balance: 1e21, unlimited: false })).toBe(
      "1,000,000,000,000,000,000,000 ChatGPT credits left",
    );
    // Half a cent rounds up: dividing to dollars first lost it (100.5c -> "$1.00").
    expect(formatExtraUsage({ enabled: true, spend: 100.5, limit: null, currency: "USD" })).toBe(
      "Extra usage on · $1.01 spent this month",
    );
    expect(formatExtraUsage({ enabled: true, spend: 1e23, limit: null, currency: "USD" })).not.toContain("e+");
  });
});

describe("paceVerdict", () => {
  const pace = {
    fiveHourUsed: 41,
    fiveHourProjected: 54,
    pendingFiveHour: 0,
    weeklyUsed: 30,
    pendingWeekly: 0,
    weekElapsed: 50,
    pending: 0,
    gated: false,
  };
  it("gives each verdict", () => {
    expect(paceVerdict(pace, true)).toBe("Picks next");
    expect(paceVerdict({ ...pace, gated: true }, false)).toBe("Held back: busy hour");
    expect(paceVerdict({ ...pace, weeklyUsed: 90, weekElapsed: 95 }, false)).toBe("Week nearly used");
    expect(paceVerdict({ ...pace, weeklyUsed: 77 }, false)).toBe("Using week fast");
    expect(paceVerdict({ ...pace, weeklyUsed: 40, pendingWeekly: 15 }, false)).toBe("Using week fast");
    expect(paceVerdict(pace, false)).toBe("Room to spare");
    expect(paceVerdict({ ...pace, weeklyUsed: null, weekElapsed: null }, false)).toBe("Room to spare");
  });
  it("lets the earlier verdict win", () => {
    const busy = { ...pace, gated: true, weeklyUsed: 95 };
    expect(paceVerdict(busy, true)).toBe("Picks next");
    expect(paceVerdict(busy, false)).toBe("Held back: busy hour");
    expect(paceVerdict({ ...busy, gated: false }, false)).toBe("Week nearly used");
  });
});

describe("reportsUsage", () => {
  it("is a Claude or ChatGPT subscription account's, whose provider sends 5-hour and weekly windows", () => {
    for (const family of ["claude", "codex"] as const) {
      expect(reportsUsage({ family, auth: "subscription" })).toBe(true);
      expect(reportsUsage({ family, auth: "api" })).toBe(false);
      expect(reportsUsage({ family, auth: "subscription", plan: "API key" })).toBe(false);
    }
    // Grok never sends windows, and Pi's CLI reports none.
    for (const family of ["grok", "pi"] as const) expect(reportsUsage({ family, auth: "subscription" })).toBe(false);
  });
});

describe("window scope and limits", () => {
  const window = (id: string, label: string) => ({ id, label, usedPercent: 0, resetsAt: null });

  it("caps only the account-wide windows; a model window leaves the rest usable", () => {
    for (const id of ["five_hour", "seven_day", "primary", "secondary"])
      expect(capsAccount(window(id, "x")), id).toBe(true);
    for (const id of ["seven_day_opus", "agy-gemini-models-weekly", ""])
      expect(capsAccount(window(id, "x")), id).toBe(false);
  });

  it("names a narrow window's model, from its label or its Antigravity id", () => {
    expect(windowScope(window("seven_day_opus", "Weekly \u00b7 Opus"))).toBe("opus");
    expect(windowScope(window("SEVEN_DAY_FABLE", "Weekly \u00b7 Fable"))).toBe("fable");
    expect(windowScope(window("seven_day_opus", "Weekly"))).toBe("seven_day_opus");
    expect(windowScope(window("agy-gemini-models-weekly", "Weekly \u00b7 Gemini Models"))).toBe("gemini");
    expect(windowScope(window("agy-claude-and-gpt-models-5-hour", "5-hour \u00b7 Claude and GPT models"))).toBe(
      "claude/gpt",
    );
    expect(windowScope(window("agy-claude-gpt-weekly", "Weekly"))).toBe("claude/gpt");
  });

  it("clamps percents, and never prints NaN%", () => {
    expect(formatPercent(57.4)).toBe("57%");
    expect(formatPercent(57.6)).toBe("58%");
    expect(formatPercent(Number.NaN)).toBe("0%");
    expect(formatPercent(140)).toBe("100%");
    expect(formatPercent(-5)).toBe("0%");
  });

  it("says 100% only for a full window", () => {
    expect(formatPercent(99.4)).toBe("99%");
    expect(formatPercent(99.6)).toBe("99%");
    expect(formatPercent(99.99)).toBe("99%");
    expect(formatPercent(100)).toBe("100%");
  });

  it("explains a limited pick, a model-limited pick, and a selection note", () => {
    expect(limitedPick("work")).toBe(
      "work is at its limit, and with automatic switching on the agent would move straight off it again. Pick another account, or mark work as available again on its card in Accounts if it has room.",
    );
    expect(limitedPick("work", true)).toBe(
      "work reached its quota maximum. Raise it in Accounts or pick another account.",
    );
    expect(limitedModelPick("work", "fable")).toBe(
      "work has reached its Fable limit, so this agent's model can't run there now. Pick another account or another model.",
    );
    expect(selectionNote("weekly_reset")).toBe("Weekly reset was near");
    expect(selectionNote("weekly_room")).toBe("Week would reset unused");
    expect(selectionNote(undefined)).toBeUndefined();
  });
});

describe("onAnthropicApi", () => {
  it("is a Claude key's base URL left empty or set to Anthropic's own API, and nothing else", () => {
    for (const url of [
      null,
      undefined,
      "",
      "  ",
      "https://api.anthropic.com",
      "https://api.anthropic.com/",
      "HTTPS://API.ANTHROPIC.COM",
    ]) {
      expect(onAnthropicApi(url), String(url)).toBe(true);
    }
    for (const url of [
      "https://gw.example.com",
      "http://api.anthropic.com",
      "https://api.anthropic.com.example.com",
      "https://api.anthropic.com/v2",
    ]) {
      expect(onAnthropicApi(url), url).toBe(false);
    }
  });
});

describe("modelsError", () => {
  it("gives the reason, unless it's a file error naming a path on the host", () => {
    expect(modelsError("Couldn't load models", "offline")).toBe("Couldn't load models: offline");
    expect(modelsError("Couldn't load models", "EACCES: permission denied, open '/srv/x'")).toBe(
      "Couldn't load models. Check the provider in Paseo's settings.",
    );
  });
});
