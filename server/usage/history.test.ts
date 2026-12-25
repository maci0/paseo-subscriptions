import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { Usage, UsageWindow } from "../../shared/model";
import { HISTORY_POINTS, paceOf, recordHistory, usageView } from "./history";
import { loadReadings } from "./readings";

const T0 = Date.parse("2026-09-23T08:00:00.000Z");
const MIN = 60_000;
const RESET = "2026-09-23T12:00:00.000Z";

const read = (minute: number, used: number, patch: Partial<UsageWindow> = {}, error: string | null = null): Usage => ({
  fetchedAt: new Date(T0 + minute * MIN).toISOString(),
  windows: [{ id: "five_hour", label: "5-hour", usedPercent: used, resetsAt: RESET, minutes: 300, ...patch }],
  error,
  cached: false,
  resets: null,
  credits: null,
});

function run(steps: Array<Usage>): Usage {
  let usage: Usage | undefined;
  for (const step of steps) usage = recordHistory(usage, step);
  if (!usage) throw new Error("no steps");
  return usage;
}

const windowOf = (usage: Usage): UsageWindow & { history?: number[][] } => {
  const [window] = usage.windows;
  if (!window) throw new Error("no window");
  return window;
};

describe("recordHistory", () => {
  it("adds one point per live read and skips duplicates and failed reads", () => {
    const usage = run([read(0, 10), read(0, 10), read(10, 12), read(20, 12, {}, "timeout")]);
    expect(windowOf(usage).history).toEqual([
      [T0, 10],
      [T0 + 10 * MIN, 12],
    ]);
  });

  it("keeps only the first and newest point of a flat run", () => {
    const usage = run([read(0, 5), read(10, 5), read(20, 5), read(30, 5)]);
    expect(windowOf(usage).history).toEqual([
      [T0, 5],
      [T0 + 30 * MIN, 5],
    ]);
  });

  it("starts over after a reset", () => {
    expect(windowOf(run([read(0, 80), read(10, 3)])).history).toEqual([[T0 + 10 * MIN, 3]]);
    const moved = run([read(0, 10), read(10, 12, { resetsAt: "2026-09-23T13:00:00.000Z" })]);
    expect(windowOf(moved).history).toEqual([[T0 + 10 * MIN, 12]]);
  });

  it("drops points from before the window began and bounds the count", () => {
    // Window began at 07:00 (reset 12:00 minus 300 minutes).
    const early = run([read(-90, 1), read(-30, 2), read(0, 3)]);
    expect(windowOf(early).history).toEqual([
      [T0 - 30 * MIN, 2],
      [T0, 3],
    ]);
    const many = run(Array.from({ length: 100 }, (_, index) => read(index, index)));
    expect(windowOf(many).history).toHaveLength(HISTORY_POINTS);
    expect(windowOf(many).history?.at(-1)).toEqual([T0 + 99 * MIN, 99]);
  });
});

describe("paceOf", () => {
  it("projects the run-out time from the recent pace", () => {
    const usage = run([read(0, 10), read(30, 30), read(60, 50)]);
    expect(paceOf(windowOf(usage))).toEqual({ burnPerHour: 40, runsOutAt: "2026-09-23T10:15:00.000Z" });
  });

  it("reads only the last three hours", () => {
    const usage = run([
      read(0, 0, { resetsAt: null, minutes: null }),
      read(60, 30, { resetsAt: null, minutes: null }),
      read(240, 32, { resetsAt: null, minutes: null }),
    ]);
    expect(paceOf(windowOf(usage)).burnPerHour).toBe(0.7);
  });

  it("spreads the change over three hours when a flat run reaches back past them", () => {
    const week = { resetsAt: "2026-09-29T12:00:00.000Z", minutes: 7 * 24 * 60 };
    for (const flat of [180, 600]) {
      const idle = Array.from({ length: flat / 20 + 1 }, (_, index) => read(index * 20, 10, week));
      expect(paceOf(windowOf(run(idle))).burnPerHour).toBe(0);
      const busy = [5, 10, 15].map((minute) => read(flat + minute, 10 + (minute * 6) / 15, week));
      expect(paceOf(windowOf(run([...idle, ...busy.slice(0, 2)]))).burnPerHour).toBe(1.3);
      expect(paceOf(windowOf(run([...idle, ...busy]))).burnPerHour).toBe(2);
    }
  });

  it("gives no run-out at zero pace or when the window resets first", () => {
    expect(paceOf(windowOf(run([read(0, 10), read(30, 10)])))).toEqual({ burnPerHour: 0, runsOutAt: null });
    expect(paceOf(windowOf(run([read(0, 10), read(60, 11)])))).toEqual({ burnPerHour: 1, runsOutAt: null });
  });

  it("gives nothing for sparse data", () => {
    expect(paceOf(windowOf(run([read(0, 10)])))).toEqual({});
    expect(paceOf(windowOf(run([read(0, 10), read(5, 30)])))).toEqual({});
    expect(paceOf({ id: "x", label: "x", usedPercent: 0, resetsAt: null })).toEqual({});
  });
});

describe("usageView", () => {
  it("replaces history with pace", () => {
    const view = usageView(run([read(0, 10), read(30, 15)]));
    expect(view?.windows[0]).not.toHaveProperty("history");
    expect(view?.windows[0]?.burnPerHour).toBe(10);
    expect(usageView(undefined)).toBeNull();
  });
});

describe("persisted history", () => {
  it("loads files with and without history", async () => {
    const dir = await mkdtemp(join(tmpdir(), "usage-history-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "usage.json");
    const old = read(0, 10);
    const withHistory = run([read(0, 10), read(30, 15)]);
    await writeFile(path, JSON.stringify({ old, withHistory }));
    const loaded = await loadReadings(path);
    expect(loaded.get("old")).toMatchObject({ windows: [{ usedPercent: 10 }] });
    expect(windowOf(loaded.get("old") as Usage).history).toBeUndefined();
    expect(windowOf(loaded.get("withHistory") as Usage).history).toHaveLength(2);
    expect(JSON.parse(await readFile(path, "utf8")).withHistory.windows[0].history).toHaveLength(2);
  });
});
