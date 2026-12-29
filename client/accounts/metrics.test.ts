import { describe, expect, it } from "vitest";
import type { AccountView, UsageWindow } from "../../shared/model";
import { required } from "../../shared/required.test-support";
import { metrics, poolHealth, sortedAccounts, windowElapsed } from "./metrics";

const now = Date.parse("2026-12-12T12:00:00Z");
const iso = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
const short: UsageWindow = { id: "five_hour", label: "5-hour", usedPercent: 60, resetsAt: iso(3) };
const week: UsageWindow = { id: "seven_day", label: "Weekly", usedPercent: 20, resetsAt: iso(12) };
const account = (windows: UsageWindow[], fields: Partial<AccountView> = {}) =>
  ({
    id: "work",
    family: "claude",
    auth: "subscription",
    status: "ready",
    usage: { fetchedAt: iso(0), cached: false, error: null, windows },
    ...fields,
  }) as AccountView;

describe("account metrics", () => {
  it("says how much of a window has passed, only when its reset and length are known", () => {
    expect(windowElapsed(short, now)).toBe(40);
    expect(windowElapsed(week, now)).toBe(93);
    expect(windowElapsed({ ...short, minutes: 240 }, now)).toBe(25);
    expect(windowElapsed({ ...short, resetsAt: null }, now)).toBeNull();
    expect(windowElapsed({ ...short, resetsAt: iso(-1) }, now)).toBeNull();
    // A reset further away than the window is long isn't this window's.
    expect(windowElapsed({ ...short, resetsAt: iso(6) }, now)).toBeNull();
    expect(windowElapsed({ ...short, id: "daily", label: "Daily" }, now)).toBeNull();
  });

  it("projects a configured ceiling and unused weekly quota independently", () => {
    expect(metrics(account([short, week], { quotaCeilings: { five_hour: 90 } }), now)).toEqual({
      room: 30,
      reset: Date.parse(iso(3)),
      cost: null,
      stale: false,
      forecast: "5-hour: limit\u00a0in\u00a0~1h",
      waste: "Weekly: ~78%\u00a0unused at\u00a0reset",
      weekly: 80,
    });
  });

  it("ignores old, cached and expired readings", () => {
    const current = account([week]);
    const reading = required(current.usage);
    for (const usage of [
      { ...reading, fetchedAt: iso(-1) },
      { ...reading, cached: true },
      { ...reading, error: "offline" },
      { ...reading, windows: [short, { ...week, resetsAt: iso(-1) }] },
    ]) {
      expect(metrics({ ...current, usage }, now)).toMatchObject({
        stale: true,
        room: null,
        reset: null,
        forecast: null,
        waste: null,
        weekly: null,
      });
    }
  });

  it("doesn't call Pi, which reports no usage, stale", () => {
    const pi = account([], { family: "pi" });
    const usage = { ...required(pi.usage), error: "Pi doesn't report usage." };
    expect(metrics({ ...pi, usage }, now)).toMatchObject({ stale: false, room: null, weekly: null });
  });

  it("only totals general weekly capacity on ready accounts", () => {
    const modelOnly = { ...week, id: "seven_day_sonnet", label: "Weekly · Sonnet" };
    expect(metrics(account([modelOnly]), now).weekly).toBeNull();
    expect(metrics(account([week], { status: "limited" }), now).weekly).toBeNull();
    expect(metrics(account([{ ...week, id: "secondary", minutes: 10_080 }], { family: "codex" }), now).weekly).toBe(80);
  });

  it("reads usage dated just ahead of this device's clock as fresh", () => {
    expect(metrics(account([week]), now - 5_000)).toMatchObject({ stale: false, room: 80 });
  });

  it("reads a non-finite spend as unknown cost and rounds extra-usage cents like the label does", () => {
    expect(metrics(account([week], { spent: Number.POSITIVE_INFINITY }), now).cost).toBeNull();
    expect(metrics(account([week], { spent: Number.NaN }), now).cost).toBeNull();
    const extra = {
      ...required(account([week]).usage),
      extraUsage: { enabled: true, spend: 100.5, limit: null, currency: "USD" },
    };
    expect(metrics({ ...account([week]), usage: extra }, now).cost).toBe(1.01);
  });

  it("uses priority as a tie breaker and puts unknown metrics last", () => {
    const accounts = [
      account([short], { id: "later", priority: 2, spent: 3 }),
      account([week], { id: "weekly", spent: 15 }),
      account([], { id: "unknown" }),
      account([short], { id: "first", priority: 1, spent: 3 }),
    ];
    const ids = (sort: Parameters<typeof sortedAccounts>[1]) =>
      sortedAccounts(accounts, sort, (a) => metrics(a, now)).map(({ id }) => id);
    expect(ids("priority")).toEqual(["first", "later", "weekly", "unknown"]);
    expect(ids("reset")).toEqual(["first", "later", "weekly", "unknown"]);
    expect(ids("room")).toEqual(["weekly", "first", "later", "unknown"]);
    expect(ids("cost")).toEqual(["weekly", "first", "later", "unknown"]);
  });

  it("summarizes aggregate pool health and earliest future reset", () => {
    const accounts = [
      account([week], { id: "ready-1", status: "ready" }),
      account([week], { id: "limited-late", status: "limited", limitedUntil: iso(5) }),
      account([week], { id: "limited-soon", status: "limited", limitedUntil: iso(2) }),
      account([week], { id: "limited-past", status: "limited", limitedUntil: iso(-1) }),
      account([week], { id: "capped", status: "ready", ceilingHit: true }),
      account([], { id: "out", status: "signed_out" }),
      account([], { id: "off", status: "ready", disabled: true }),
    ];
    expect(poolHealth(accounts, now)).toEqual({
      total: 7,
      ready: 1,
      limited: 4,
      signedOut: 1,
      disabled: 1,
      earliestResetAt: iso(2),
    });
  });
});
