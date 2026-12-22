import { describe, expect, it } from "vitest";
import type { Usage, UsageWindow } from "../../shared/model";
import { FIVE_HOUR_MINUTES, WEEK_MINUTES } from "../../shared/model";
import { fiveHourWindow, weeklyWindow } from "./windows";

/**
 * These windows decide which window is 5-hour vs weekly for pacing, limits and reset timing.
 * Picking the wrong one (e.g. by id when minutes says otherwise, or a minutes-less
 * model window) moves agents off the wrong account at the wrong time.
 */
const window = (partial: Partial<UsageWindow>): UsageWindow =>
  ({ id: "x", label: "x", usedPercent: 0, resetsAt: null, ...partial }) as UsageWindow;
const usage = (...windows: UsageWindow[]): Usage => ({ windows, updatedAt: "", fetchedAt: 0 }) as unknown as Usage;

describe("usage windows", () => {
  it("prefers the minutes Codex reports over a legacy id, in either order", () => {
    expect(FIVE_HOUR_MINUTES).toBe(300);
    expect(WEEK_MINUTES).toBe(10_080);
    const byMinutes = window({ id: "whatever", minutes: FIVE_HOUR_MINUTES, usedPercent: 11 });
    const byId = window({ id: "primary", usedPercent: 99 });
    expect(fiveHourWindow(usage(byId, byMinutes))).toBe(byMinutes);
    expect(fiveHourWindow(usage(byMinutes, byId))).toBe(byMinutes);

    const weekByMinutes = window({ id: "whatever", minutes: WEEK_MINUTES, usedPercent: 22 });
    const weekById = window({ id: "seven_day", usedPercent: 88 });
    expect(weeklyWindow(usage(weekById, weekByMinutes))).toBe(weekByMinutes);
  });

  it("falls back to Claude ids only when minutes is missing", () => {
    expect(fiveHourWindow(usage(window({ id: "five_hour", usedPercent: 1 })))).toMatchObject({ usedPercent: 1 });
    expect(fiveHourWindow(usage(window({ id: "primary", usedPercent: 2 })))).toMatchObject({ usedPercent: 2 });
    expect(weeklyWindow(usage(window({ id: "seven_day", usedPercent: 3 })))).toMatchObject({ usedPercent: 3 });
    expect(weeklyWindow(usage(window({ id: "secondary", usedPercent: 4 })))).toMatchObject({ usedPercent: 4 });
    // A window that HAS minutes but is not 300/10080 is not the fallback window, even with a legacy id.
    expect(fiveHourWindow(usage(window({ id: "primary", minutes: 60 })))).toBeUndefined();
    expect(weeklyWindow(usage(window({ id: "seven_day", minutes: 60 })))).toBeUndefined();
  });

  it("never mistakes a model window for the account window, and is undefined when none", () => {
    const opus = window({ id: "seven_day_opus", label: "Weekly · Opus" });
    expect(weeklyWindow(usage(opus))).toBeUndefined();
    expect(fiveHourWindow(usage(opus))).toBeUndefined();
    expect(fiveHourWindow(usage())).toBeUndefined();
    expect(weeklyWindow(usage())).toBeUndefined();
    // The 5-hour window is not the weekly one and vice versa.
    const five = window({ id: "five_hour", minutes: FIVE_HOUR_MINUTES });
    const week = window({ id: "seven_day", minutes: WEEK_MINUTES });
    expect(fiveHourWindow(usage(five, week))).toBe(five);
    expect(weeklyWindow(usage(five, week))).toBe(week);
  });
});
