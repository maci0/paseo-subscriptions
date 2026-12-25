import { mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ApiMonthSchema, TokenCountSchema } from "../../shared/model";
import { ApiUsageStore, addApiTokens, cleanPrices } from "./api-usage";

it("folds NFC and NFD price keys for one model into one entry", () => {
  const prices = cleanPrices({
    "caf\u00e9-1": { input: 1, cachedInput: null, cacheWrite: null, output: null },
    "cafe\u0301-1": { input: 2, cachedInput: null, cacheWrite: null, output: null },
  });
  expect(Object.keys(prices)).toEqual(["caf\u00e9-1"]);
  expect(prices["caf\u00e9-1"]?.input).toBe(2);
});

it("folds NFC and NFD model names into one ledger bucket", () => {
  const now = Date.parse("2026-12-12T00:00:00Z");
  const count = { input: 10, cachedInput: 0, cacheWrite: 0, output: 1 };
  const first = addApiTokens(undefined, "caf\u00e9-1", count, now);
  const month = addApiTokens(first, "cafe\u0301-1", count, now);
  expect(Object.keys(month.models)).toEqual(["caf\u00e9-1"]);
  expect(month.models["caf\u00e9-1"]).toEqual({ input: 20, cachedInput: 0, cacheWrite: 0, output: 2 });
});

it("keeps a valid monthly ledger when repeated counts would overflow", () => {
  const now = Date.parse("2026-12-12T00:00:00Z");
  const count = { input: 1e308, cachedInput: 1e308, cacheWrite: 0, output: 1 };
  const first = addApiTokens(undefined, "m", count, now);
  const month = addApiTokens(first, "m", count, now);
  expect(ApiMonthSchema.parse(JSON.parse(JSON.stringify(month))).models.m).toEqual({
    input: Number.MAX_VALUE,
    cachedInput: Number.MAX_VALUE,
    cacheWrite: 0,
    output: 2,
  });
});

it("counts cache token deltas when the thread's other counters are unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-cache-delta-"));
  try {
    const path = join(root, "usage.json");
    const store = new ApiUsageStore(path);
    const count = { input: 10, cachedInput: 0, cacheWrite: 0, output: 1 };
    await store.countThread("a", "t", { model: "m", total: count }, "m");
    await store.countThread("a", "t", { model: "m", total: { ...count, cachedInput: 5 } }, "m");
    const file = await new ApiUsageStore(path).read();
    expect(file.accounts.a?.models.m).toEqual({ ...count, cachedInput: 5 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("charges a Codex thread resumed after months only for what it used since", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-resumed-"));
  try {
    const store = new ApiUsageStore(join(root, "usage.json"));
    const day = 24 * 60 * 60_000;
    const start = Date.parse("2026-01-10T00:00:00Z");
    const total = (input: number) => ({ model: "m", total: { input, cachedInput: 0, cacheWrite: 0, output: 0 } });
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await store.countThread("a", "old", total(50_000_000), "m");
    now = start + 100 * day;
    await store.countThread("a", "other", total(10), "m");
    expect(await store.countThread("a", "old", total(50_001_000), "m")).toMatchObject({ input: 1_000 });
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});

it("loads each counted message and uncounted turn key once, however often a damaged file repeats it", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-dupes-"));
  try {
    const path = join(root, "usage.json");
    const at = "2026-12-12T00:00:00.000Z";
    await writeFile(
      path,
      JSON.stringify({
        accounts: {},
        threads: {},
        messages: { s: { ids: ["m1", "m2", "m1"], at } },
        uncountedTurns: { a: { keys: ["t1", "t1", "t2"], at } },
      }),
    );
    const loaded = await new ApiUsageStore(path).read();
    expect(loaded.messages?.s?.ids).toEqual(["m1", "m2"]);
    expect(loaded.uncountedTurns?.a?.keys).toEqual(["t1", "t2"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("replays a run byte-for-byte from a pinned clock (marks, month stamp, snapshot name)", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-replay-"));
  try {
    const pinned = Date.parse("2026-12-12T10:00:00.000Z");
    const path = join(root, "api-usage.json");
    const store = new ApiUsageStore(path, () => pinned);
    const count = { input: 10, cachedInput: 0, cacheWrite: 0, output: 5 };
    await store.countThread("acct", "thread-1", { model: "m", total: count }, "m");
    await store.noteUncounted("acct", "agent-1:turn-1");
    const file = await new ApiUsageStore(path).read();
    const at = new Date(pinned).toISOString();
    expect(file.threads["thread-1"]?.at).toBe(at);
    expect(file.accounts.acct?.month).toBe("2026-12");
    expect(file.accounts.acct?.updatedAt).toBe(at);
    expect(file.uncountedTurns?.acct?.at).toBe(at);
    expect(await readdir(join(root, "backups"))).toContain(`api-usage-${at.replace(/[:.]/g, "-")}.json`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("counts on top of an external edit made while its cache was warm, not over it", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-external-"));
  try {
    const path = join(root, "api-usage.json");
    const store = new ApiUsageStore(path);
    const count = { input: 10, cachedInput: 0, cacheWrite: 0, output: 5 };
    await store.countThread("acct", "thread-1", { model: "m", total: count }, "m");
    // Another process (or a repair edit) changes the file under this store's warm cache.
    const live = JSON.parse(await readFile(path, "utf8")) as { accounts: Record<string, unknown> };
    live.accounts.other = {
      month: "2026-12",
      models: { m: { input: 99, cachedInput: 0, cacheWrite: 0, output: 0 } },
      uncounted: 0,
      updatedAt: new Date().toISOString(),
    };
    await writeFile(path, `${JSON.stringify(live, null, 2)}\n`);
    await store.countThread(
      "acct",
      "thread-2",
      { model: "m", total: { input: 7, cachedInput: 0, cacheWrite: 0, output: 3 } },
      "m",
    );
    const final = JSON.parse(await readFile(path, "utf8")) as {
      accounts: Record<string, { models: Record<string, { input: number }> }>;
    };
    expect(Object.keys(final.accounts).sort()).toEqual(["acct", "other"]);
    expect(final.accounts.other?.models.m?.input).toBe(99);
    expect(final.accounts.acct?.models.m?.input).toBe(17);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["missing", "recovered"])("preserves an external repair after loading a %s ledger", async (initial) => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-external-"));
  try {
    const path = join(root, "usage.json");
    const now = Date.parse("2026-12-12T00:00:00Z");
    if (initial === "recovered") {
      await new ApiUsageStore(path, () => now).noteUncounted("before");
      await writeFile(path, "not json");
    }
    const store = new ApiUsageStore(path, () => now);
    await store.read();
    await writeFile(path, JSON.stringify({ accounts: { repaired: { month: "2026-12", uncounted: 10 } } }));
    await store.noteUncounted("repaired");
    expect((await new ApiUsageStore(path).read()).accounts.repaired?.uncounted).toBe(11);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("preserves an external repair made while a snapshot is being written", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-external-"));
  const path = join(root, "usage.json");
  const jsonFile = await import("../storage/json-file");
  const writeBackup = jsonFile.writeJsonAtomic;
  const backup = vi.spyOn(jsonFile, "writeJsonAtomic").mockImplementationOnce(async (...args) => {
    await writeFile(path, JSON.stringify({ accounts: { repaired: { month: "2026-12", uncounted: 10 } } }));
    await writeBackup(...args);
  });
  try {
    const now = Date.parse("2026-12-12T00:00:00Z");
    const store = new ApiUsageStore(path, () => now);
    await store.noteUncounted("before");
    await store.noteUncounted("repaired");
    expect((await new ApiUsageStore(path).read()).accounts.repaired?.uncounted).toBe(11);
  } finally {
    backup.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses to overwrite an external edit that no longer parses, instead of replacing it with its cached copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-corrupt-"));
  try {
    const path = join(root, "api-usage.json");
    const store = new ApiUsageStore(path);
    await store.countThread(
      "acct",
      "thread-1",
      { model: "m", total: { input: 10, cachedInput: 0, cacheWrite: 0, output: 5 } },
      "m",
    );
    await writeFile(path, "not json");
    await expect(
      store.countThread(
        "acct",
        "thread-2",
        { model: "m", total: { input: 7, cachedInput: 0, cacheWrite: 0, output: 3 } },
        "m",
      ),
    ).rejects.toThrow("changed externally");
    expect(await readFile(path, "utf8")).toBe("not json");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("rejects a month key that is not YYYY-MM and non-finite token counts", () => {
  expect(ApiMonthSchema.safeParse({ month: "junk" }).success).toBe(false);
  expect(ApiMonthSchema.safeParse({ month: "2026-13" }).success).toBe(false);
  expect(ApiMonthSchema.safeParse({ month: "2026-01" }).success).toBe(true);
  expect(TokenCountSchema.safeParse({ input: Infinity }).success).toBe(false);
  expect(TokenCountSchema.safeParse({ input: -1 }).success).toBe(false);
});

it("counts tokens for a model named __proto__ without replacing the models prototype", () => {
  const now = Date.parse("2026-12-12T00:00:00Z");
  const count = { input: 10, cachedInput: 1, cacheWrite: 0, output: 2 };
  const first = addApiTokens(undefined, "__proto__", count, now);
  const month = addApiTokens(first, "__proto__", count, now);
  expect(Object.getPrototypeOf(month.models)).toBe(Object.prototype);
  expect(Object.hasOwn(month.models, "__proto__")).toBe(true);
  expect(Object.getOwnPropertyDescriptor(month.models, "__proto__")?.value).toEqual({
    input: 20,
    cachedInput: 2,
    cacheWrite: 0,
    output: 4,
  });
  expect(Object.entries(JSON.parse(JSON.stringify(month)).models)).toEqual([
    ["__proto__", { input: 20, cachedInput: 2, cacheWrite: 0, output: 4 }],
  ]);
});

it("loads a __proto__ account id as data, keeping the ledger records' prototypes intact", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-proto-"));
  try {
    const path = join(root, "api-usage.json");
    await writeFile(
      path,
      '{"plans":{"__proto__":{"plan":{"kind":"renewal","date":"2026-09-01","estimated":false},"spent":0,"uncounted":0}},' +
        '"accounts":{"__proto__":{"month":"2026-09","models":{},"uncounted":0,"updatedAt":null}},' +
        '"threads":{"__proto__":{"input":1,"cachedInput":0,"cacheWrite":0,"output":1,"at":"2026-09-01T00:00:00Z"}},' +
        '"messages":{"__proto__":{"ids":["m1"],"at":"2026-09-01T00:00:00Z"}},' +
        '"uncountedTurns":{"__proto__":{"keys":["t1"],"at":"2026-09-01T00:00:00Z"}}}',
    );
    const file = await new ApiUsageStore(path).read();
    for (const record of [file.plans, file.accounts, file.threads, file.messages, file.uncountedTurns]) {
      expect(record).toBeDefined();
      if (!record) continue;
      expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
      expect(Object.hasOwn(record, "__proto__")).toBe(true);
    }
    expect(Object.getOwnPropertyDescriptor(file.accounts, "__proto__")?.value.month).toBe("2026-09");
    expect(Object.getOwnPropertyDescriptor(file.messages ?? {}, "__proto__")?.value.ids).toEqual(["m1"]);
    expect(({} as Record<string, unknown>).plan).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("charges cache writes as input when the budget has no rate for them", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-"));
  try {
    const store = new ApiUsageStore(join(root, "usage.json"));
    const rates = { input: 2, cachedInput: 1, cacheWrite: 0, output: 4 };
    await store.setPlan("a", { kind: "budget", usd: 10, day: 1, time: "00:00", zone: "UTC", ...rates });
    const count = { input: 1e6, cachedInput: 0, cacheWrite: 9e5, output: 0 };
    await store.countMessages("a", "s", [{ id: "m1", model: "m", count }], Date.now());
    expect((await store.read()).plans?.a?.spent).toBeCloseTo(2, 6);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps the saved accounting snapshot when a message batch cannot be written", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-"));
  try {
    const path = join(root, "usage.json");
    const store = new ApiUsageStore(path);
    const now = Date.now();
    await store.setPlan("a", {
      kind: "budget",
      usd: 10,
      day: 1,
      time: "00:00",
      zone: "UTC",
      input: 2,
      cachedInput: 1,
      cacheWrite: 3,
      output: 4,
    });
    const first = {
      id: "m1",
      model: "constructor",
      count: { input: 1e6, cachedInput: 5e5, cacheWrite: 0, output: 1e6 },
    };
    await store.countMessages("a", "s", [first], now);
    const original = await store.read();
    const saved = structuredClone(original);
    const batch = [first, { ...first, id: "m2" }, { ...first, id: "m3", model: "other" }];
    await rename(path, `${path}.saved`);
    await mkdir(path);
    await expect(store.countMessages("a", "s", batch, now)).rejects.toThrow();
    expect(await store.read()).toBe(original);
    expect(original).toEqual(saved);

    await rmdir(path);
    await rename(`${path}.saved`, path);
    expect(await store.countMessages("a", "s", batch, now)).toBe(2);
    expect(original).toEqual(saved);
    const updated = await new ApiUsageStore(path).read();
    expect(updated.messages?.s?.ids).toEqual(["m1", "m2", "m3"]);
    expect(updated.accounts.a?.models.constructor).toEqual({
      input: 2e6,
      cachedInput: 1e6,
      cacheWrite: 0,
      output: 2e6,
    });
    expect(updated.accounts.a?.models.other).toEqual(first.count);
    expect(updated.plans?.a?.spent).toBe(16.5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("charges a huge turn instead of overflowing on tokens times rate", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-big-"));
  try {
    const path = join(root, "usage.json");
    const store = new ApiUsageStore(path);
    await store.setPlan("a", {
      kind: "budget",
      usd: 10,
      day: 1,
      time: "00:00",
      zone: "UTC",
      input: 1e9,
      cachedInput: 0,
      cacheWrite: 0,
      output: 0,
    });
    // `tokens * rate` is 1e309 (Infinity) before the per-million division; the charge itself fits.
    await store.countMessages(
      "a",
      "s",
      [{ id: "m1", model: "m", count: { input: 1e300, cachedInput: 0, cacheWrite: 0, output: 0 } }],
      Date.now(),
    );
    const file = await new ApiUsageStore(path).read();
    expect(file.plans?.a?.spent).toBe(1e303);
    expect(file.plans?.a?.uncounted).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("forgets accounts after any queued usage write", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-"));
  try {
    const path = join(root, "usage.json");
    const store = new ApiUsageStore(path);
    await store.read();
    await Promise.all([store.noteUncounted("removed"), store.forget("removed")]);
    expect((await new ApiUsageStore(path).read()).accounts).toEqual({});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps a copy holding the removed account before forgetting it", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-"));
  try {
    const path = join(root, "usage.json");
    const store = new ApiUsageStore(path);
    await store.noteUncounted("removed");
    await store.forget("removed");
    expect((await new ApiUsageStore(path).read()).accounts).toEqual({});
    // The post-write snapshots no longer hold the account; the pre-delete copy must.
    const kept = (await readdir(root)).filter((name) => name.startsWith("usage.json.before-"));
    expect(kept).toHaveLength(1);
    const held = kept.map(
      async (name) => JSON.parse(await readFile(join(root, name), "utf8")) as { accounts?: object },
    );
    expect((await Promise.all(held)).some((file) => file.accounts && "removed" in file.accounts)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("restores a corrupt ledger from its newest snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-restore-"));
  try {
    const path = join(root, "api-usage.json");
    const store = new ApiUsageStore(path);
    await store.countThread(
      "a",
      "t1",
      { model: "m", total: { input: 10, cachedInput: 0, cacheWrite: 0, output: 5 } },
      "m",
    );
    await writeFile(path, "{ not json");
    const restored = await new ApiUsageStore(path).read();
    expect(restored.threads.t1).toMatchObject({ input: 10, output: 5 });
    expect(restored.accounts.a?.models.m).toEqual({ input: 10, cachedInput: 0, cacheWrite: 0, output: 5 });
    // The corrupt file is kept aside before the next write replaces it.
    const kept = (await readdir(root)).filter((name) => name.startsWith("api-usage.json.before-"));
    expect(kept).toHaveLength(1);
    expect(await readFile(join(root, kept[0] as string), "utf8")).toBe("{ not json");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps a damaged ledger that no snapshot can replace aside before the next write", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-restore-"));
  try {
    const path = join(root, "api-usage.json");
    const damaged = '{ "accounts": { "a": damaged';
    await writeFile(path, damaged);
    await new ApiUsageStore(path).noteUncounted("b");
    const copies = (await readdir(root)).filter((name) => name.startsWith("api-usage.json.before-"));
    expect(copies).toHaveLength(1);
    expect(await readFile(join(root, copies[0] as string), "utf8")).toBe(damaged);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([{}, { a: { month: "corrupt" } }])("skips unusable newer snapshots (%j)", async (accounts) => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-restore-"));
  try {
    const path = join(root, "api-usage.json");
    const backups = join(root, "backups");
    await mkdir(backups, { recursive: true });
    await writeFile(
      join(backups, "api-usage-2026-01-01T00-00-00-000Z.json"),
      JSON.stringify({
        accounts: { a: { month: "2026-01", models: {} } },
        threads: {},
        messages: {},
        uncountedTurns: {},
      }),
    );
    await writeFile(
      join(backups, "api-usage-2026-01-02T00-00-00-000Z.json"),
      JSON.stringify({ accounts, threads: {}, messages: {}, uncountedTurns: {} }),
    );
    await writeFile(path, "{ not json");
    const restored = await new ApiUsageStore(path).read();
    expect(restored.accounts.a?.month).toBe("2026-01");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("restores a plans-only ledger snapshot when the file is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-restore-"));
  try {
    const path = join(root, "api-usage.json");
    const backups = join(root, "backups");
    await mkdir(backups, { recursive: true });
    const plan = {
      kind: "budget",
      usd: 10,
      day: 1,
      time: "00:00",
      zone: "UTC",
      input: 2,
      cachedInput: 1,
      cacheWrite: 3,
      output: 4,
    };
    await writeFile(
      join(backups, "api-usage-2026-10-01T00-00-00-000Z.json"),
      JSON.stringify({ plans: { a: { plan, spent: 42 } } }),
    );
    const restored = await new ApiUsageStore(path).read();
    expect(restored.plans?.a?.spent).toBe(42);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("does not cache an empty ledger when the first read fails transiently", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-"));
  try {
    const path = join(root, "usage.json");
    await writeFile(path, JSON.stringify({ accounts: { a: {} }, threads: {} }));
    const blocked = join(root, "blocked.json");
    await mkdir(blocked);
    const store = new ApiUsageStore(blocked);
    await expect(store.read()).rejects.toThrow();
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ accounts: { a: {} }, threads: {} });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses to overwrite the ledger from a warm cache when the file changed and can't be read", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-warm-"));
  try {
    const path = join(root, "usage.json");
    const store = new ApiUsageStore(path);
    expect(await store.noteUncounted("a", "agent-1:turn-1", Date.now())).toBe(true);
    // An external change replaces the file with a directory: stat still answers (a new
    // version), but the re-read fails. Writing from the stale cache must be refused.
    await rm(path);
    await mkdir(path);
    await expect(store.noteUncounted("a", "agent-1:turn-2", Date.now())).rejects.toThrow("couldn't be read");
    expect((await stat(path)).isDirectory()).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("recreates the ledger from a warm cache when the file is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-missing-"));
  try {
    const path = join(root, "usage.json");
    const store = new ApiUsageStore(path);
    expect(await store.noteUncounted("a", "agent-1:turn-1", Date.now())).toBe(true);
    await rm(path);
    expect(await store.noteUncounted("a", "agent-1:turn-2", Date.now())).toBe(true);
    expect((await new ApiUsageStore(path).read()).uncountedTurns?.a?.keys).toEqual([
      "agent-1:turn-1",
      "agent-1:turn-2",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("notes an uncounted turn once, however often its hook is redelivered", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-"));
  try {
    const path = join(root, "usage.json");
    const store = new ApiUsageStore(path);
    const now = Date.now();
    expect(await store.noteUncounted("a", "agent-1:turn-1", now)).toBe(true);
    expect(await store.noteUncounted("a", "agent-1:turn-1", now)).toBe(false);
    expect(await store.noteUncounted("a", "agent-1:turn-2", now)).toBe(true);
    // The dedup survives a restart (a fresh store over the same file).
    expect(await new ApiUsageStore(path).noteUncounted("a", "agent-1:turn-2", now)).toBe(false);
    expect((await store.read()).accounts.a?.uncounted).toBe(2);
    expect((await store.read()).uncountedTurns?.a?.keys).toEqual(["agent-1:turn-1", "agent-1:turn-2"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("drops a ledger entry with negative spent or uncounted on load", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-neg-"));
  try {
    const path = join(root, "api-usage.json");
    const plan = {
      kind: "budget",
      usd: 10,
      day: 1,
      time: "00:00",
      zone: "UTC",
      input: 2,
      cachedInput: 1,
      cacheWrite: 3,
      output: 4,
    };
    await writeFile(
      path,
      JSON.stringify({
        accounts: {},
        threads: {},
        plans: { bad: { plan, spent: -99, uncounted: -3 }, ok: { plan, spent: 5, uncounted: 2 } },
      }),
    );
    const restored = await new ApiUsageStore(path).read();
    expect(restored.plans?.bad).toBeUndefined();
    expect(restored.plans?.ok).toMatchObject({ spent: 5, uncounted: 2 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps an update saved while the first load is in flight", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-usage-"));
  try {
    const path = join(root, "usage.json");
    // No ledger file, many snapshots: the first load reads them all before caching, while an
    // update started alongside it must not be overwritten by that stale load.
    const backups = join(root, "backups");
    await mkdir(backups);
    const seeded = {
      accounts: {
        a: {
          month: new Date().toISOString().slice(0, 7),
          models: { m: { input: 5, cachedInput: 0, cacheWrite: 0, output: 0 } },
          updatedAt: new Date().toISOString(),
        },
      },
      threads: {},
      messages: {},
      uncountedTurns: {},
    };
    for (let i = 0; i < 40; i += 1)
      await writeFile(
        join(backups, `api-usage-2026-01-01T00-00-${String(i).padStart(2, "0")}Z.json`),
        JSON.stringify(seeded),
      );
    const store = new ApiUsageStore(path);
    const loading = store.read();
    const saving = store.countThread(
      "a",
      "t1",
      { model: "m", total: { input: 7, cachedInput: 0, cacheWrite: 0, output: 0 } },
      "m",
    );
    const [, counted] = await Promise.all([loading, saving]);
    expect(counted.input).toBe(7);
    const after = await store.read();
    expect(after.threads.t1?.input).toBe(7);
    expect(after.accounts.a?.models.m?.input).toBe(12);
    const saved = JSON.parse(await readFile(path, "utf8")) as {
      threads?: Record<string, { input?: number }>;
      accounts?: Record<string, { models?: Record<string, { input?: number }> }>;
    };
    // On disk, not just in memory: a save that dropped the concurrent count would pass the reads above.
    expect(saved.threads?.t1?.input).toBe(7);
    expect(saved.accounts?.a?.models?.m?.input).toBe(12);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
