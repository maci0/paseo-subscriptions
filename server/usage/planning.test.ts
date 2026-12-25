import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { type AccountView, type Budget, PlanSchema } from "../../shared/model";
import { nextActions } from "../../shared/planning";
import { vertexModels } from "../providers/vertex";
import { run } from "../runtime/run-command";
import { ApiUsageStore, planView } from "./api-usage";
import { cycleKey } from "./planning";

vi.mock("../runtime/run-command", () => ({ run: vi.fn() }));

const budget: Budget = {
  kind: "budget",
  usd: 10,
  day: 31,
  time: "08:15",
  zone: "Asia/Singapore",
  input: 2,
  cachedInput: 1,
  cacheWrite: 3,
  output: 4,
};

it("clamps a custom billing day in February and uses the configured local minute", () => {
  expect(cycleKey(budget, Date.parse("2027-02-28T00:14Z"))).toBe("2027-01");
  expect(cycleKey(budget, Date.parse("2027-02-28T00:15Z"))).toBe("2027-02");
  expect(cycleKey(budget, Date.parse("2027-01-01T00:00Z"))).toBe("2026-12");
});

it("starts a billing cycle at the first occurrence of a repeated local minute", () => {
  const repeated = { ...budget, zone: "America/New_York", day: 1, time: "01:30" };
  expect(cycleKey(repeated, Date.parse("2026-11-01T05:29Z"))).toBe("2026-10");
  expect(cycleKey(repeated, Date.parse("2026-11-01T05:30Z"))).toBe("2026-11");
  expect(cycleKey(repeated, Date.parse("2026-11-01T06:00Z"))).toBe("2026-11");
  expect(cycleKey(repeated, Date.parse("2026-11-01T06:30Z"))).toBe("2026-11");
  expect(cycleKey({ ...repeated, time: "02:15" }, Date.parse("2026-11-01T06:50Z"))).toBe("2026-10");
});

it("starts a billing cycle when the clocks skip past the configured minute", () => {
  const skipped = { ...budget, zone: "America/New_York", day: 8, time: "02:30" };
  expect(cycleKey(skipped, Date.parse("2026-03-08T06:59Z"))).toBe("2026-02");
  expect(cycleKey(skipped, Date.parse("2026-03-08T07:00Z"))).toBe("2026-03");
});

it("keeps the new billing cycle when clocks roll back to the previous month", () => {
  const repeated = { ...budget, zone: "America/Goose_Bay", day: 1, time: "00:00" };
  expect(cycleKey(repeated, Date.parse("2009-11-01T02:59Z"))).toBe("2009-10");
  expect(cycleKey(repeated, Date.parse("2009-11-01T03:00Z"))).toBe("2009-11");
  expect(cycleKey(repeated, Date.parse("2009-11-01T03:01Z"))).toBe("2009-11");
  expect(cycleKey(repeated, Date.parse("2009-11-01T04:00Z"))).toBe("2009-11");
});

it("persists per-key estimates once per message and resets at rollover", async () => {
  const root = await mkdtemp(join(tmpdir(), "subscription-budget-"));
  const path = join(root, "usage.json");
  try {
    const store = new ApiUsageStore(path);
    await store.setPlan("a", budget);
    const message = { id: "m", model: "test", count: { input: 1e6, cachedInput: 5e5, cacheWrite: 0, output: 1e6 } };
    await store.countMessages("a", "session", [message, message]);
    const file = await new ApiUsageStore(path).read();
    expect(planView(file, "a", Date.now()).spent).toBe(5.5);
    expect(planView(file, "b", Date.now())).toEqual({});
    expect(planView(file, "a", Date.now() + 33 * 86400000).spent).toBe(0);
    await store.forget("a");
    expect(planView(await store.read(), "a", Date.now())).toEqual({});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps the current cycle's spend, and only that, when the rollover changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "subscription-budget-"));
  try {
    let now = Date.parse("2026-11-20T00:00Z");
    const store = new ApiUsageStore(join(root, "usage.json"), () => now);
    const spent = async () => planView(await store.read(), "a", now).spent;
    const first = { ...budget, day: 1, time: "00:00", zone: "UTC" };
    const message = { id: "m", model: "test", count: { input: 1e6, cachedInput: 0, cacheWrite: 0, output: 0 } };
    await store.setPlan("a", first);
    await store.countMessages("a", "session", [message]);
    await store.noteUncounted("a");
    await store.setPlan("a", { ...first, day: 25 });
    expect(planView(await store.read(), "a", now)).toMatchObject({ spent: 2, uncounted: 1 });
    now = Date.parse("2026-11-25T00:00Z");
    expect(await spent()).toBe(0);
    // November 25 to December 25 has ended, so its spend stays gone under any rollover.
    now = Date.parse("2026-11-26T00:00Z");
    await store.countMessages("a", "session", [{ ...message, id: "m2" }]);
    expect(await spent()).toBe(2);
    now = Date.parse("2026-12-26T00:00Z");
    expect(await spent()).toBe(0);
    await store.setPlan("a", { ...first, day: 28 });
    expect(await spent()).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("rejects a fixed-offset or unknown billing zone", () => {
  const base = { kind: "budget", usd: 10, day: 1, time: "00:00", input: 1, cachedInput: 1, cacheWrite: 1, output: 1 };
  expect(PlanSchema.safeParse({ ...base, zone: "Asia/Singapore" }).success).toBe(true);
  expect(PlanSchema.safeParse({ ...base, zone: "UTC" }).success).toBe(true);
  expect(PlanSchema.safeParse({ ...base, zone: "+02:00" }).success).toBe(false);
  expect(PlanSchema.safeParse({ ...base, zone: "Mars/Olympus" }).success).toBe(false);
});

it("names a banked reset's expiry by its local day, not its UTC date", () => {
  // 02:00Z is still the previous evening west of UTC; the day named must be the one on the
  // viewer's calendar, as `formatDay` in client/reset-confirm.tsx names it.
  const a = {
    label: "Work",
    usage: { resets: { available: 1, expiresAt: "2027-02-28T02:00:00.000Z" } },
  } as AccountView;
  const when = new Date("2027-02-28T02:00:00.000Z");
  const day = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, "0")}-${String(when.getDate()).padStart(2, "0")}`;
  expect(nextActions([a], Date.parse("2027-02-26T12:00:00Z"))).toEqual([`Work · Banked reset expires ${day}`]);
});

it("warns before a reset expires and labels a manually estimated renewal", () => {
  const a = {
    label: "Work",
    planSettings: { kind: "renewal", date: "2027-03-01", estimated: true },
    usage: { resets: { available: 1, expiresAt: "2027-02-28" } },
  } as AccountView;
  expect(nextActions([a], Date.parse("2027-02-26"))).toEqual([
    "Work · Banked reset expires 2027-02-28",
    "Work · Review estimated renewal on 2027-03-01",
  ]);
  expect(nextActions([a], Date.parse("2027-02-26"), true)).toBe(2);
});

it("lists a read renewal, but a user-entered renewal takes precedence", () => {
  const read = { label: "Work", billing: { date: "2027-04-01", estimated: true } } as AccountView;
  expect(nextActions([read], Date.parse("2027-02-26"))).toEqual(["Work · Review estimated renewal on 2027-04-01"]);
  const both = { ...read, planSettings: { kind: "renewal", date: "2027-03-01", estimated: false } } as AccountView;
  expect(nextActions([both], Date.parse("2027-02-26"))).toEqual(["Work · Review renewal on 2027-03-01"]);
  const end = { date: "2027-04-01", estimated: false, title: "Subscription ends" as const };
  expect(nextActions([{ ...read, billing: end }], Date.parse("2027-02-26"))).toEqual([
    "Work · Subscription ends on 2027-04-01",
  ]);
  expect(nextActions([{ ...both, billing: end }], Date.parse("2027-02-26"))).toEqual([
    "Work · Review renewal on 2027-03-01",
  ]);
});

it("only reminds about ready accounts with room in windows resetting within a day", () => {
  const at = Date.parse("2027-02-26T12:00:00Z");
  const resetsAt = "2027-02-26T15:00:00Z";
  const ready = {
    label: "Work",
    status: "ready",
    usage: {
      windows: [
        { label: "5-hour", usedPercent: 30, resetsAt },
        { label: "Weekly", usedPercent: 80, resetsAt },
        { label: "Opus", usedPercent: 50, resetsAt: null },
        { label: "Sonnet", usedPercent: 30, resetsAt: "2027-02-28T15:00:00Z" },
      ],
    },
  } as AccountView;
  const accounts: AccountView[] = [
    ready,
    { ...ready, status: "disabled" },
    { label: "API", planSettings: budget, spent: budget.usd } as AccountView,
  ];
  const formatDate = vi.spyOn(Date.prototype, "toLocaleString");
  try {
    expect(nextActions(accounts, at, true)).toBe(2);
    expect(formatDate).not.toHaveBeenCalled();
    expect(nextActions(accounts, at)).toEqual([
      `API · Review API spend ($${budget.usd.toFixed(2)} of $${budget.usd.toFixed(2)})`,
      `Work · 5-hour has 70% left until ${new Date(resetsAt).toLocaleString()}`,
    ]);
  } finally {
    formatDate.mockRestore();
  }
});

it("warns at exactly 80% of a budget whose 0.8 multiple rounds up", () => {
  // 3 * 0.8 is 2.4000000000000004, so a naive `spent >= usd * 0.8` misses $2.40 of $3.
  const at80 = {
    label: "API",
    planSettings: { ...budget, usd: 3 },
    spent: 2.4,
  } as AccountView;
  expect(nextActions([at80], Date.now())).toEqual(["API · Review API spend ($2.40 of $3.00)"]);
  expect(nextActions([{ ...at80, spent: 2.39 }], Date.now())).toEqual([]);
  expect(nextActions([{ ...at80, spent: Number.NaN }], Date.now())).toEqual([]);
  // `toFixed` prints "$1e+21" at this magnitude; the spend must stay a decimal amount.
  expect(nextActions([{ ...at80, spent: 1e21 }], Date.now())).toEqual([
    "API · Review API spend ($1,000,000,000,000,000,000,000.00 of $3.00)",
  ]);
});

it("discovers deployed Vertex models and traffic shares without inference", async () => {
  vi.mocked(run).mockResolvedValue({
    code: 0,
    timedOut: false,
    stderr: "",
    stdout: JSON.stringify([
      { name: "endpoint", deployedModels: [{ id: "1", model: "test" }], trafficSplit: { "1": 100 } },
    ]),
  });
  expect(await vertexModels({ project: "demo-project", region: "us-central1" })).toEqual([
    { name: "test", endpoint: "endpoint", traffic: 100 },
  ]);
  expect(vi.mocked(run).mock.calls[0]?.[1]).toContain("--project=demo-project");
});
