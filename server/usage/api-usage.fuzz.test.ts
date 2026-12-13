import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiMonthSchema, ApiPriceSchema, PlanSchema } from "../../shared/model";
import { ApiUsageStore, cleanPrices } from "./api-usage";
import { z } from "zod";

// The ledger's per-plan row as `ApiUsageStore.load` validates it (plan + spent/uncounted counters).
const LedgerSchema = z.object({
  plan: PlanSchema,
  cycle: z.string().optional(),
  spent: z.number().finite().nonnegative().default(0),
  uncounted: z.number().int().nonnegative().default(0),
});

/**
 * Seeded structure-aware fuzz harness for the paid-API ledger's untrusted-input boundary:
 * `api-usage.json` (hand-edited, downgraded, or torn) reaches `ApiUsageStore.read()` on every
 * load — `plans`/`accounts`/`threads`/`messages`/`uncountedTurns` are sanitized per section,
 * and a hostile key (`__proto__`, `constructor`) must never replace a record's prototype or
 * swallow a valid sibling. Generation is a deterministic PRNG (mulberry32) over ledger-shaped
 * seeds mutated per iteration; no fast-check/jsfuzz dependency exists in this repo. Invariants
 * on every input: load never throws, every kept entry re-validates against its schema, every
 * record keeps `Object.prototype` as its prototype, no entry is lost to a hostile sibling key,
 * reloading a salvaged file is a fixed point, and `cleanPrices` never throws or pollutes.
 * Set FUZZ_SEED to replay a case.
 */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  return Math.floor(Number(raw));
}
const BASE_SEED = intEnv("FUZZ_SEED", 0x5eed);
const ITERATIONS = intEnv("FUZZ_ITERATIONS", 300);

const AT = "2026-09-01T00:00:00.000Z";
const VALID_PLAN = { kind: "renewal", date: "2026-09-01", estimated: false };
const VALID_MONTH = {
  month: "2026-09",
  models: { "gpt-5": { input: 10, cachedInput: 1, cacheWrite: 0, output: 2 } },
  uncounted: 0,
  updatedAt: AT,
};
const VALID_MARK = { ids: ["m1"], at: AT };
const VALID_KEYS = { keys: ["t1"], at: AT };
const VALID_THREAD = { input: 5, cachedInput: 0, cacheWrite: 0, output: 1, at: AT };

const SCALARS: unknown[] = [
  undefined,
  null,
  true,
  false,
  0,
  -1,
  1.5,
  1e308,
  Number.NaN,
  Infinity,
  "",
  "x",
  "UTC",
  "2026-09",
  "2026-13",
  "junk",
  AT,
  "a\u0000b",
  "💥",
  "\uD800",
  "x".repeat(300),
];

function hostile(rng: () => number, depth: number): unknown {
  const roll = rng();
  if (depth <= 0 || roll < 0.45) return SCALARS[Math.floor(rng() * SCALARS.length)];
  if (roll < 0.7) return Array.from({ length: Math.floor(rng() * 4) }, () => hostile(rng, depth - 1));
  const keys = [
    "plan",
    "spent",
    "uncounted",
    "cycle",
    "month",
    "models",
    "ids",
    "keys",
    "at",
    "input",
    "output",
    "kind",
    "date",
    "estimated",
    "usd",
    "day",
    "time",
    "zone",
    "cachedInput",
    "cacheWrite",
    "__proto__",
    "constructor",
    "a",
  ];
  const record: Record<string, unknown> = {};
  for (let i = 0, count = Math.floor(rng() * 4); i < count; i++)
    record[keys[Math.floor(rng() * keys.length)] as string] = hostile(rng, depth - 1);
  return record;
}

function mutate(rng: () => number, value: unknown): unknown {
  if (rng() < 0.3 || !value || typeof value !== "object") return hostile(rng, 3);
  const copy: Record<string, unknown> = Array.isArray(value)
    ? ([...(value as unknown[])] as unknown as Record<string, unknown>)
    : { ...(value as object) };
  const keys = Object.keys(copy);
  if (keys.length === 0) return hostile(rng, 3);
  const key = keys[Math.floor(rng() * keys.length)] as string;
  const roll = rng();
  if (roll < 0.3) delete copy[key];
  else if (roll < 0.8) copy[key] = hostile(rng, 2);
  else if (Array.isArray(copy[key])) (copy[key] as unknown[]).push(hostile(rng, 2));
  else copy[key] = mutate(rng, copy[key]);
  return copy;
}

function seedLedger(): Record<string, unknown> {
  return {
    plans: { "acct-1": { plan: structuredClone(VALID_PLAN), cycle: "2026-09", spent: 0, uncounted: 0 } },
    accounts: { "acct-1": structuredClone(VALID_MONTH) },
    threads: { "thread-1": structuredClone(VALID_THREAD) },
    messages: { sess1: structuredClone(VALID_MARK) },
    uncountedTurns: { "acct-1": structuredClone(VALID_KEYS) },
  };
}

function assertRecordClean(record: Record<string, unknown>, label: string, iteration: number): void {
  expect(Object.getPrototypeOf(record), `iteration ${iteration}: ${label} prototype replaced`).toBe(Object.prototype);
  expect(({} as Record<string, unknown>).polluted, `iteration ${iteration}: prototype polluted`).toBeUndefined();
  expect(({} as Record<string, unknown>).plan, `iteration ${iteration}: prototype polluted`).toBeUndefined();
}

describe("api-usage ledger load fuzz (seeded)", () => {
  it("never throws on mutated ledger shapes and keeps every kept entry valid with its prototype intact", async () => {
    const rng = mulberry32(BASE_SEED);
    const root = await mkdtemp(join(tmpdir(), "paseo-ledger-fuzz-"));
    try {
      const path = join(root, "api-usage.json");
      for (let i = 0; i < ITERATIONS; i++) {
        const input = rng() < 0.5 ? mutate(rng, seedLedger()) : hostile(rng, 4);
        // Persist through JSON, like the real file: hostile in-memory shapes (NaN, Infinity,
        // cyclic) become the on-disk shapes the loader actually faces.
        let text: string;
        try {
          text = JSON.stringify(input) ?? "null";
        } catch {
          continue;
        }
        await writeFile(path, text);
        // Fresh store per iteration, and equivalently fresh backup snapshots: a file with no
        // ledger section restores from the newest snapshot beside it, so a shared backups dir
        // would resurrect the previous iteration's ledger into this one.
        await rm(join(root, "backups"), { recursive: true, force: true });
        const file = await new ApiUsageStore(path).read();
        const parsed: unknown = JSON.parse(text) as unknown;
        const raw: Record<string, unknown> =
          parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
        for (const section of ["plans", "accounts", "threads", "messages", "uncountedTurns"] as const) {
          const kept = file[section] as Record<string, unknown> | undefined;
          if (!kept) continue;
          assertRecordClean(kept, section, i);
          // Every kept entry was a valid entry on disk, never a prototype substitute.
          const onDiskRaw: unknown = raw[section];
          const onDisk: Record<string, unknown> =
            onDiskRaw && typeof onDiskRaw === "object" ? (onDiskRaw as Record<string, unknown>) : {};
          for (const [id, entry] of Object.entries(kept)) {
            expect(Object.hasOwn(onDisk, id), `iteration ${i}: ${section}.${id} materialized from prototype`).toBe(
              true,
            );
            if (section === "accounts")
              expect(ApiMonthSchema.safeParse(entry).success, `iteration ${i}: accounts.${id}`).toBe(true);
            if (section === "plans")
              expect(LedgerSchema.safeParse(entry).success, `iteration ${i}: plans.${id}`).toBe(true);
          }
        }
        // The salvaged ledger persists and reloads unchanged (persistence-boundary pair assertion):
        // noteUncounted forces a write of the loaded draft, then a fresh store reads it back. One
        // probe account is added by the write itself; the store also prunes marks older than its
        // keep window against the real clock, so compare every section modulo that prune. The
        // probe goes through the same writer instance that loaded the file: a fresh store would
        // re-read the hostile file instead of writing the salvaged draft back.
        const writer = new ApiUsageStore(path);
        const loaded = await writer.read();
        await writer.noteUncounted("__write_probe__", undefined, Date.now());
        const again = await new ApiUsageStore(path).read();
        const { __write_probe__: _probe, ...expectedAccounts } = again.accounts;
        expect(expectedAccounts, `iteration ${i}: persisted reload changed accounts`).toEqual(loaded.accounts);
        for (const [label, reloaded] of [
          ["threads", again.threads],
          ["messages", again.messages],
          ["plans", again.plans],
          ["uncountedTurns", again.uncountedTurns],
        ] as const) {
          const kept = loaded[label] as Record<string, unknown> | undefined;
          for (const [id, entry] of Object.entries(reloaded ?? {}))
            expect(entry, `iteration ${i}: ${label}.${id} changed across persist`).toEqual(kept?.[id]);
        }
        assertRecordClean(again.accounts, "accounts (persisted)", i);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps every still-valid entry under mutation of siblings, including under a __proto__ key", async () => {
    const rng = mulberry32(BASE_SEED ^ 0xbeef);
    const root = await mkdtemp(join(tmpdir(), "paseo-ledger-fuzz-"));
    try {
      const path = join(root, "api-usage.json");
      for (let i = 0; i < ITERATIONS; i++) {
        const ledger = seedLedger();
        // Splice hostile siblings beside each valid entry, plus a __proto__ sibling in every
        // section: the valid entry must survive and the record's prototype must stay put. Built
        // as JSON text so the spliced __proto__ keys are data keys on disk, not assignments.
        const bad = () => {
          const rendered = JSON.stringify(hostile(rng, 2));
          return rendered === undefined ? "null" : rendered;
        };
        const entry = (section: string, id: string) =>
          `${JSON.stringify(id)}:${JSON.stringify((ledger[section] as Record<string, unknown>)[id])}`;
        const text = [
          "{",
          `"plans":{${entry("plans", "acct-1")},`,
          `"bad":${bad()},"__proto__":${bad()}},`,
          `"accounts":{${entry("accounts", "acct-1")},`,
          `"bad":${bad()},"__proto__":${bad()}},`,
          `"threads":{${entry("threads", "thread-1")},`,
          `"bad":${bad()},"__proto__":${bad()}},`,
          `"messages":{${entry("messages", "sess1")},`,
          `"bad":${bad()},"__proto__":${bad()}},`,
          `"uncountedTurns":{${entry("uncountedTurns", "acct-1")},`,
          `"bad":${bad()},"__proto__":${bad()}}`,
          "}",
        ].join("");
        await writeFile(path, text);
        const file = await new ApiUsageStore(path).read();
        expect(Object.keys(file.accounts), `iteration ${i}: accounts`).toContain("acct-1");
        expect(file.accounts["acct-1"], `iteration ${i}: account`).toEqual(VALID_MONTH);
        expect(file.threads["thread-1"], `iteration ${i}: thread`).toEqual(VALID_THREAD);
        expect(file.messages?.sess1, `iteration ${i}: message mark`).toEqual(VALID_MARK);
        expect(file.uncountedTurns?.["acct-1"], `iteration ${i}: uncounted keys`).toEqual(VALID_KEYS);
        expect(file.plans?.["acct-1"]?.plan, `iteration ${i}: plan`).toEqual(VALID_PLAN);
        for (const [label, record] of [
          ["accounts", file.accounts],
          ["threads", file.threads],
          ["messages", file.messages ?? {}],
          ["uncountedTurns", file.uncountedTurns ?? {}],
          ["plans", file.plans ?? {}],
        ] as const)
          assertRecordClean(record, label, i);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleanPrices never throws, drops invalid entries, and never pollutes on hostile shapes", () => {
    const rng = mulberry32(BASE_SEED ^ 0xf00d);
    for (let i = 0; i < ITERATIONS; i++) {
      const input =
        rng() < 0.5
          ? mutate(rng, { "gpt-5": { input: 1, cachedInput: null, cacheWrite: null, output: 2 } })
          : hostile(rng, 3);
      let prices: ReturnType<typeof cleanPrices> | undefined;
      expect(() => {
        prices = cleanPrices(input);
      }, `iteration ${i} (seed ${BASE_SEED}): threw`).not.toThrow();
      if (!prices) throw new Error(`iteration ${i}: no prices`);
      expect(Object.getPrototypeOf(prices), `iteration ${i}: prices prototype`).toBe(Object.prototype);
      expect(({} as Record<string, unknown>).polluted, `iteration ${i}: prototype polluted`).toBeUndefined();
      for (const [model, entry] of Object.entries(prices)) {
        expect(model, `iteration ${i}: model key`).not.toBe("__proto__");
        expect(ApiPriceSchema.safeParse(entry).success, `iteration ${i}: price ${model}`).toBe(true);
      }
    }
    // One valid entry survives hostile siblings, whatever they are. The hostile input arrives as
    // parsed JSON text, like the real file, so its __proto__ key is a data key, not an assignment.
    const badJson = (value: unknown): string => {
      const rendered = JSON.stringify(value);
      return rendered === undefined ? "null" : rendered;
    };
    for (let i = 0; i < ITERATIONS; i++) {
      const text = `{"gpt-5":{"input":1,"cachedInput":null,"cacheWrite":null,"output":2},"bad":${badJson(
        hostile(rng, 2),
      )},"__proto__":${badJson(hostile(rng, 2))}}`;
      const prices = cleanPrices(JSON.parse(text) as unknown);
      expect(prices["gpt-5"], `iteration ${i}`).toEqual({ input: 1, cachedInput: null, cacheWrite: null, output: 2 });
      expect(Object.getPrototypeOf(prices), `iteration ${i}`).toBe(Object.prototype);
    }
  });
});
