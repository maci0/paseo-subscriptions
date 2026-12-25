import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetSyncs, lastSync, markSynced, recentlySynced, SYNC_STATE_MAX } from "./sync-state";

describe("home sync records", () => {
  afterEach(() => {
    forgetSyncs();
    vi.useRealTimers();
  });

  it("skips a sync within the TTL unless forced, and re-syncs once it lapses", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    expect(recentlySynced("/home/a", false)).toBe(false);
    markSynced("/home/a");
    vi.setSystemTime(1_000_000 + 24_999);
    expect(recentlySynced("/home/a", false)).toBe(true);
    expect(recentlySynced("/home/a", true)).toBe(false);
    vi.setSystemTime(1_000_000 + 25_000);
    expect(recentlySynced("/home/a", false)).toBe(false);
    expect(recentlySynced("/home/other", false)).toBe(false);
  });

  it("doesn't make upkeep's next tick, 30 seconds after the last one, skip a home whose sync took a while", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000 + 2_000);
    markSynced("/home/a");
    vi.setSystemTime(1_000_000 + 30_000);
    expect(recentlySynced("/home/a", false)).toBe(false);
  });

  it("forgetting forces every home to re-sync in full", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(2_000_000);
    markSynced("/home/a");
    markSynced("/home/b");
    forgetSyncs();
    expect(lastSync.size).toBe(0);
    expect(recentlySynced("/home/a", false)).toBe(false);
    expect(recentlySynced("/home/b", false)).toBe(false);
  });

  it("bounds the records, evicting the oldest, and a refresh makes a home newest again", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(3_000_000);
    for (let i = 0; i < SYNC_STATE_MAX; i++) markSynced(`/home/${i}`);
    expect(lastSync.size).toBe(SYNC_STATE_MAX);
    markSynced("/home/new");
    expect(lastSync.size).toBe(SYNC_STATE_MAX);
    expect(lastSync.has("/home/0")).toBe(false);
    expect(lastSync.has("/home/new")).toBe(true);
    // Re-marking the oldest survivor moves it to the newest end, so the next eviction drops the following one.
    markSynced("/home/1");
    markSynced("/home/next");
    expect(lastSync.has("/home/2")).toBe(false);
    expect(lastSync.has("/home/1")).toBe(true);
  });
});
