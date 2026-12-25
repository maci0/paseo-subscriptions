import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { type Usage, UsageSchema } from "../../shared/model";
import { required } from "../../shared/required.test-support";
import { SwitchGuard } from "../routing/switch-guard";
import {
  elapsedMs,
  loadReadings,
  mergeUsage,
  parseProviderTime,
  retryDelayMs,
  saveReadings,
  showLimit,
  withinTtl,
} from "./readings";

const reading = (patch: Partial<Usage> = {}): Usage => ({
  fetchedAt: "2026-09-23T08:00:00.000Z",
  windows: [
    { id: "five_hour", label: "5-hour", usedPercent: 92, resetsAt: "2026-09-23T08:10:00.000Z" },
    { id: "seven_day", label: "Weekly", usedPercent: 9, resetsAt: "2026-09-29T20:00:00.000Z" },
    { id: "weekly_fable", label: "Weekly · Fable", usedPercent: 0, resetsAt: "2026-09-29T20:00:00.000Z" },
  ],
  error: null,
  cached: false,
  resets: null,
  credits: null,
  ...patch,
});

describe("showLimit", () => {
  it("fills the window that resets when the limit notice says", () => {
    const shown = showLimit(reading(), "2026-09-23T08:10:00.000Z");
    expect(shown.windows.map((window) => window.usedPercent)).toEqual([100, 9, 0]);
  });

  it("picks the fullest of windows resetting together", () => {
    const shown = showLimit(reading(), "2026-09-29T20:00:00.000Z");
    expect(shown.windows.map((window) => window.usedPercent)).toEqual([92, 100, 0]);
  });

  it("fills the account's own window before a fuller one of a model", () => {
    const resetsAt = "2026-09-29T20:00:00.000Z";
    const weekly = { id: "seven_day", label: "Weekly", usedPercent: 97, resetsAt };
    const opus = { id: "seven_day_opus", label: "Weekly · Opus", usedPercent: 98, resetsAt };
    for (const windows of [
      [weekly, opus],
      [opus, weekly],
    ]) {
      const full = showLimit(reading({ windows }), resetsAt).windows.filter((window) => window.usedPercent === 100);
      expect(full.map((window) => window.id)).toEqual(["seven_day"]);
    }
  });

  it("leaves the reading alone when no window matches or the time is unknown", () => {
    expect(showLimit(reading(), "2026-09-25T00:00:00.000Z")).toEqual(reading());
    expect(showLimit(reading(), null)).toEqual(reading());
  });

  it("ignores a malformed window reset time", () => {
    const original = reading();
    required(original.windows[0]).resetsAt = "unknown";
    expect(showLimit(original, "2026-09-29T20:00:00.000Z").windows.map((window) => window.usedPercent)).toEqual([
      92, 100, 0,
    ]);
    expect(showLimit(original, "2026-09-25T00:00:00.000Z")).toBe(original);
  });
});

describe("extra usage in usage.json", () => {
  const extra = { enabled: true, spend: 12, limit: null, currency: "USD" };

  it("is kept from a live read when Claude Code's cached copy comes in after it", () => {
    const live = reading({ extraUsage: extra });
    const cachedNewer = reading({ fetchedAt: "2026-09-23T08:05:00.000Z", cached: true });
    expect(mergeUsage(live, cachedNewer).extraUsage).toEqual(extra);
    const off = { ...extra, enabled: false };
    expect(mergeUsage(live, reading({ fetchedAt: "2026-09-23T08:05:00.000Z", extraUsage: off })).extraUsage).toEqual(
      off,
    );
  });

  it("applies fresh spend even when the quota windows are missing", () => {
    const live = reading({ extraUsage: extra });
    const withoutWindows = reading({ windows: [], extraUsage: null });
    const merged = mergeUsage(live, withoutWindows);
    expect(merged.extraUsage).toBeNull();
    expect(merged.windows).toEqual(live.windows);
    expect(mergeUsage(live, reading({ windows: [], error: "offline" })).extraUsage).toEqual(extra);
  });

  it("round-trips through the saved shape, and readings saved before it still load", () => {
    expect(UsageSchema.parse(JSON.parse(JSON.stringify(reading({ extraUsage: extra })))).extraUsage).toEqual(extra);
    expect(UsageSchema.parse(JSON.parse(JSON.stringify(reading()))).extraUsage).toBeUndefined();
    expect(UsageSchema.parse({ ...reading(), extraUsage: { enabled: false } }).extraUsage).toEqual({
      enabled: false,
      spend: null,
      limit: null,
      currency: null,
    });
  });

  it("rejects a window used outside 0 to 100 percent", () => {
    const bad = reading();
    bad.windows[0] = { ...required(bad.windows[0]), usedPercent: 250 };
    expect(UsageSchema.safeParse(bad).success).toBe(false);
    const neg = reading();
    neg.windows[0] = { ...required(neg.windows[0]), usedPercent: -5 };
    expect(UsageSchema.safeParse(neg).success).toBe(false);
  });

  it("rejects readings carrying negative or non-finite amounts no producer emits", () => {
    const base = reading();
    const window = { ...required(base.windows[0]), minutes: -5 };
    expect(UsageSchema.safeParse({ ...base, windows: [window] }).success).toBe(false);
    expect(
      UsageSchema.safeParse({
        ...base,
        resets: { available: -1, usableNow: true, blockedReason: null, expiresAt: null, refills: [], label: null },
      }).success,
    ).toBe(false);
    expect(
      UsageSchema.safeParse({
        ...base,
        resets: { available: 1.5, usableNow: true, blockedReason: null, expiresAt: null, refills: [], label: null },
      }).success,
    ).toBe(false);
    expect(UsageSchema.safeParse({ ...base, credits: { balance: -1, unlimited: true } }).success).toBe(false);
    expect(
      UsageSchema.safeParse({ ...base, extraUsage: { enabled: true, spend: -1, limit: null, currency: null } }).success,
    ).toBe(false);
    expect(
      UsageSchema.safeParse({ ...base, extraUsage: { enabled: true, spend: Infinity, limit: null, currency: null } })
        .success,
    ).toBe(false);
  });

  it("keeps in-range windows from a saved reading carrying an out-of-range percent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "readings-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "usage.json");
    const base = reading();
    const saved = {
      good: base,
      overflow: {
        ...base,
        windows: [{ ...base.windows[0], usedPercent: 250 }, base.windows[1]],
      },
      broken: { fetchedAt: "2026-09-23T08:00:00.000Z", windows: "nope", error: null },
    };
    await writeFile(path, JSON.stringify(saved));
    const loaded = await loadReadings(path);
    expect(loaded.get("good")?.windows).toHaveLength(3);
    expect(loaded.get("overflow")?.windows).toEqual([base.windows[1]]);
    expect(loaded.has("broken")).toBe(false);
    // And a percent the provider sent after salvage can never re-enter via the schema.
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(saved);
  });
});

describe("mergeUsage", () => {
  const resets = {
    available: 1,
    usableNow: true,
    blockedReason: null,
    expiresAt: null,
    refills: [],
    label: null,
  };
  const credits = { balance: 20, unlimited: false };

  it("refreshes credit and reset metadata when a live reply has no quota windows", () => {
    const previous = reading({ resets, credits, checkResetsInClaude: true, fableResets: 1 });
    const merged = mergeUsage(previous, reading({ windows: [], fableResets: 0 }));
    expect(merged.windows).toEqual(previous.windows);
    expect(merged.fetchedAt).toBe(previous.fetchedAt);
    expect(merged.resets).toBeNull();
    expect(merged.credits).toBeNull();
    expect(merged.checkResetsInClaude).toBeUndefined();
    expect(merged.fableResets).toBe(0);
  });

  it("keeps the last credits and resets through errors, rate limits, and empty cache reads", () => {
    const previous = reading({ windows: [], resets, credits });
    for (const merged of [
      mergeUsage(previous, reading({ windows: [], error: "offline" })),
      mergeUsage(previous, reading({ windows: [] }), true),
      mergeUsage(previous, reading({ windows: [], cached: true })),
    ]) {
      expect(merged.resets).toEqual(resets);
      expect(merged.credits).toEqual(credits);
    }
  });

  it("keeps credits and resets when a newer cached copy replaces the windows", () => {
    const previous = reading({ resets, credits, checkResetsInClaude: true, fableResets: 1 });
    const next = reading({ fetchedAt: "2026-09-23T08:05:00.000Z", cached: true });
    required(next.windows[0]).usedPercent = 95;
    expect(mergeUsage(previous, next)).toEqual({ ...next, resets, credits, checkResetsInClaude: true, fableResets: 1 });
    const live = { ...next, cached: false };
    expect(mergeUsage(previous, live)).toBe(live);
  });

  it("keeps the last windows through a failed or rate-limited refresh", () => {
    const merged = mergeUsage(
      reading({ agyCredits: 20, agyCreditsCached: true }),
      reading({ fetchedAt: "2026-09-23T08:05:00.000Z", windows: [], error: "offline", agyCredits: 0 }),
    );
    expect(merged.agyCredits).toBe(0);
    expect(merged.agyCreditsCached).toBeUndefined();
    expect(merged.windows).toHaveLength(3);
    expect(merged.error).toBe("offline");
    expect(merged.fetchedAt).toBe("2026-09-23T08:00:00.000Z");
  });

  it("only lets the CLI's cached copy replace an older reading", () => {
    const older = reading({ fetchedAt: "2026-09-23T07:00:00.000Z", cached: true });
    expect(mergeUsage(reading(), older)).toEqual(reading());
    const newer = reading({ fetchedAt: "2026-09-23T08:30:00.000Z", cached: true });
    expect(mergeUsage(reading(), newer)).toBe(newer);
    expect(mergeUsage(undefined, older)).toBe(older);
  });

  it("keeps the last Antigravity balance when the quota refresh succeeds without it", () => {
    const previous = reading({ windows: [], agyCredits: 20 });
    const next = reading({ fetchedAt: "2026-09-23T08:05:00.000Z" });
    const merged = mergeUsage(previous, next);
    expect(merged).toEqual({ ...next, agyCredits: 20, agyCreditsCached: true });
    expect(UsageSchema.parse(merged).agyCreditsCached).toBe(true);
    expect(mergeUsage(merged, { ...next, agyCredits: 0 })).toEqual({ ...next, agyCredits: 0 });
  });
});

describe("retryDelayMs", () => {
  it("reads seconds and dates, within sane bounds", () => {
    const now = Date.parse("2026-09-23T08:00:00Z");
    expect(retryDelayMs("120", now)).toBe(120_000);
    expect(retryDelayMs("1", now)).toBe(30_000);
    expect(retryDelayMs("86400", now)).toBe(30 * 60_000);
    expect(retryDelayMs("Wed, 23 Sep 2026 08:05:00 GMT", now)).toBe(5 * 60_000);
    expect(retryDelayMs(null, now)).toBe(2 * 60_000);
    expect(retryDelayMs("soon", now)).toBe(2 * 60_000);
  });

  it("reads a zone-less Retry-After date as GMT, not the daemon's local zone", () => {
    const now = Date.parse("2026-09-23T08:00:00Z");
    expect(retryDelayMs("Wed, 23 Sep 2026 08:05:00", now)).toBe(5 * 60_000);
    expect(retryDelayMs("2026-09-23T08:05:00", now)).toBe(5 * 60_000);
    expect(retryDelayMs("2026-09-23T08:05:00Z", now)).toBe(5 * 60_000);
    expect(retryDelayMs("2026-09-23T10:05:00+02:00", now)).toBe(5 * 60_000);
    // An hour-only offset is valid ISO 8601; V8 rejects it, so it must not fall back to 2 minutes.
    expect(retryDelayMs("2026-09-23T10:05:00+02", now)).toBe(5 * 60_000);
  });

  it("treats an impossible Retry-After date as unknown, not rolled into next month", () => {
    const now = Date.parse("2026-02-27T08:00:00Z");
    // Feb 30 rolls to Mar 2 in Date.parse; the wait would clamp to the 30-minute ceiling.
    expect(retryDelayMs("2026-02-30T08:05:00Z", now)).toBe(2 * 60_000);
    expect(retryDelayMs("Mon, 30 Feb 2026 08:05:00 GMT", now)).toBe(2 * 60_000);
    expect(retryDelayMs("2026-04-31T08:05:00Z", Date.parse("2026-04-29T08:00:00Z"))).toBe(2 * 60_000);
  });
});

describe("provider time parsing and TTLs", () => {
  it("reads a zone-less provider date-time as UTC in every local zone", () => {
    // Date.parse reads zone-less date-times in the local zone; the instant must not move with the host.
    expect(parseProviderTime("2026-11-30T19:58:00")).toBe(Date.parse("2026-11-30T19:58:00Z"));
    expect(parseProviderTime("2026-11-30 19:58:00")).toBe(Date.parse("2026-11-30T19:58:00Z"));
    expect(parseProviderTime("2026-11-30T19:58:00.250")).toBe(Date.parse("2026-11-30T19:58:00.250Z"));
    expect(parseProviderTime("2026-11-30T19:58:00Z")).toBe(Date.parse("2026-11-30T19:58:00Z"));
    expect(parseProviderTime("2026-11-30T21:58:00+02:00")).toBe(Date.parse("2026-11-30T19:58:00Z"));
    // Hour-only offsets are valid ISO 8601; V8 rejects them, so expand before parsing.
    expect(parseProviderTime("2026-11-30T21:58:00+02")).toBe(Date.parse("2026-11-30T19:58:00Z"));
    expect(parseProviderTime("2026-11-30T14:58:00-05")).toBe(Date.parse("2026-11-30T19:58:00Z"));
    expect(parseProviderTime("2026-11-30")).toBe(Date.parse("2026-11-30T00:00:00Z"));
    expect(Number.isNaN(parseProviderTime("not-a-date"))).toBe(true);
  });

  it("reads a provider date-time padded with whitespace", () => {
    expect(parseProviderTime(" 2026-11-30T19:58:00Z ")).toBe(Date.parse("2026-11-30T19:58:00Z"));
    expect(parseProviderTime("\t2026-11-30T19:58:00\n")).toBe(Date.parse("2026-11-30T19:58:00Z"));
    expect(parseProviderTime(" 2026-11-30T19:58:00 ")).toBe(Date.parse("2026-11-30T19:58:00Z"));
  });

  it("reads the ISO end-of-day hour 24 as the next midnight", () => {
    expect(parseProviderTime("2026-09-23T24:00:00Z")).toBe(Date.parse("2026-09-24T00:00:00Z"));
    expect(parseProviderTime("2026-09-23T24:00:00")).toBe(Date.parse("2026-09-24T00:00:00Z"));
    expect(parseProviderTime("2026-09-23T24:00:00+02:00")).toBe(Date.parse("2026-09-23T22:00:00Z"));
    expect(Number.isNaN(parseProviderTime("2026-09-23T24:01:00Z"))).toBe(true);
  });

  it("rejects impossible calendar dates instead of rolling into the next month", () => {
    // `Date.parse` accepts 2026-02-30 as Mar 2 and 2026-04-31 as May 1; a reset/expiry an
    // impossible day late would silently pin the window past its real reset.
    expect(Number.isNaN(parseProviderTime("2026-02-30T00:00:00Z"))).toBe(true);
    expect(Number.isNaN(parseProviderTime("2026-02-29T19:58:00"))).toBe(true);
    expect(Number.isNaN(parseProviderTime("2026-04-31T00:00:00Z"))).toBe(true);
    // A real leap day still parses.
    expect(parseProviderTime("2028-02-29T00:00:00Z")).toBe(Date.parse("2028-02-29T00:00:00Z"));
  });

  it("treats a backward clock step as expired, never fresh forever", () => {
    expect(withinTtl(10_000, 10_001, 5_000)).toBe(true);
    expect(withinTtl(10_000, 16_000, 5_000)).toBe(false);
    // Clock stepped back an hour after the entry was stamped: elapsed is negative.
    expect(withinTtl(10_000, 10_000 - 3_600_000, 5_000)).toBe(false);
  });

  it("counts a time noted before the clock was set back as long ago", () => {
    const stamp = 1_800_000_000_000;
    const steppedBack = stamp - 3_600_000;
    expect(elapsedMs(stamp, stamp + 5_000)).toBe(5_000);
    expect(elapsedMs(0, stamp)).toBe(stamp);
    // Zero, like the negative value, would hold a `>= spacing` check back and keep a `< window` one
    // true until the clock has caught up.
    expect(elapsedMs(stamp, steppedBack)).toBe(Number.POSITIVE_INFINITY);
    expect(elapsedMs(stamp, stamp - 5)).toBe(0);
    expect(elapsedMs(Number.NaN, stamp)).toBe(0);
  });
});

describe("SwitchGuard", () => {
  it("counts only moves that happened, within the window", () => {
    const guard = new SwitchGuard(2, 10_000);
    expect(guard.allows("a", 0)).toBe(true);
    guard.note("a", 0);
    guard.note("a", 1_000);
    expect(guard.allows("a", 2_000)).toBe(false);
    expect(guard.allows("b", 2_000)).toBe(true);
    expect(guard.allows("a", 10_500)).toBe(true);
    guard.forget("a");
    expect(guard.allows("a", 2_000)).toBe(true);
  });

  it("does not count a move stamped after a backward clock step as recent", () => {
    const guard = new SwitchGuard(1, 10_000);
    guard.note("a", 60_000);
    // Clock stepped back to 0: the move at 60_000 is in this reading's future, not its window.
    expect(guard.allows("a", 0)).toBe(true);
    expect(guard.allows("a", 61_000)).toBe(false);
  });

  it("retains a future-stamped move when recording one after a backward clock step", () => {
    const guard = new SwitchGuard(2, 10_000);
    guard.note("a", 60_000);
    guard.note("a", 55_000);
    expect(guard.allows("a", 59_000)).toBe(true);
    expect(guard.allows("a", 61_000)).toBe(false);
  });
});
describe("saved readings backup", () => {
  it("restores a corrupt usage.json from its newest snapshot", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-readings-"));
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const value = reading();
      await saveReadings(new Map([["a", value]]));
      const data = join(home, "paseo-subscriptions", "data");
      await writeFile(join(data, "usage.json"), "{ not json");
      const loaded = await loadReadings();
      expect(loaded.get("a")?.windows).toEqual(value.windows);
      // A valid empty file is a deliberate clear (a handover), not corruption: no snapshot brings it back.
      await saveReadings(new Map());
      expect((await loadReadings()).has("a")).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("loadReadings", () => {
  it("keeps a corrupt readings file aside before restoring from a snapshot", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-readings-"));
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      await saveReadings(new Map([["a", reading()]]));
      const data = join(home, "paseo-subscriptions", "data");
      await writeFile(join(data, "usage.json"), "{ not json");
      expect((await loadReadings()).has("a")).toBe(true);
      const kept = (await readdir(data)).filter((name) => name.startsWith("usage.json.before-"));
      expect(kept).toHaveLength(1);
      expect(await readFile(join(data, kept[0] as string), "utf8")).toBe("{ not json");
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });

  it("keeps a corrupt readings file aside also when no snapshot can replace it", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-readings-"));
    try {
      const path = join(root, "usage.json");
      expect((await loadReadings(path)).size).toBe(0);
      expect(await readdir(root)).toEqual([]);
      await writeFile(path, "{ not json");
      expect((await loadReadings(path)).size).toBe(0);
      const kept = (await readdir(root)).filter((name) => name.startsWith("usage.json.before-"));
      expect(kept).toHaveLength(1);
      expect(await readFile(join(root, kept[0] as string), "utf8")).toBe("{ not json");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("treats a valid empty file as cleared readings, not as a missing file to restore", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-readings-"));
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      await saveReadings(new Map([["a", reading()]]));
      const data = join(home, "paseo-subscriptions", "data");
      await writeFile(join(data, "usage.json"), "{}\n");
      expect((await loadReadings()).size).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });

  it("throws instead of restoring nothing when the backups folder can't be listed", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-readings-"));
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    try {
      const data = join(root, "paseo-subscriptions", "data");
      await mkdir(data, { recursive: true });
      await writeFile(join(data, "usage.json"), "{ not json");
      await writeFile(join(data, "backups"), "occupied");
      await expect(loadReadings()).rejects.toThrow();
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("throws on a broken readings file instead of returning empty", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-readings-"));
    try {
      const blocked = join(root, "usage.json");
      await mkdir(blocked);
      await expect(loadReadings(blocked)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
