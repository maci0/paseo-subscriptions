import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { UsageSchema } from "../../shared/model";
import { loadReadings, parseProviderTime, retryDelayMs } from "./readings";

/**
 * Seeded structure-aware fuzz harness for the usage readings' untrusted-input boundary:
 * `usage.json` (hand-edited, downgraded, or torn) reaches `loadReadings` on every start —
 * each entry is validated against `UsageSchema`, and a reading rejected only for an
 * out-of-range window percent is salvaged window-by-window (the sibling stores
 * `state.json`/`api-usage.json` already fuzz this shape; this one did not). Also fuzzes
 * `parseProviderTime` (provider reset/expiry strings, whose impossible dates must read as
 * unknown, never roll into the next month) and `retryDelayMs` (provider `Retry-After`).
 * Generation is a deterministic PRNG (mulberry32) over readings-shaped seeds mutated per
 * iteration; no fast-check/jsfuzz dependency exists in this repo. Invariants on every input:
 * load never throws on a parsed value, every kept reading re-validates, no prototype
 * pollution, a still-valid sibling survives hostile entries, salvaged readings are a fixed
 * point through a write/read round-trip, and time/delay parsers stay finite-or-NaN and
 * bounded. Set FUZZ_SEED to replay a case.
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

const VALID_WINDOW = { id: "five_hour", label: "5-hour", usedPercent: 42, resetsAt: "2026-09-23T08:10:00.000Z" };
const VALID_READING = {
  fetchedAt: "2026-09-23T08:00:00.000Z",
  windows: [structuredClone(VALID_WINDOW), { ...structuredClone(VALID_WINDOW), id: "seven_day", usedPercent: 9 }],
  error: null,
  cached: false,
  resets: null,
  credits: null,
};

const SCALARS: unknown[] = [
  undefined,
  null,
  true,
  false,
  0,
  -1,
  1,
  100,
  101,
  250,
  -5,
  1.5,
  1e308,
  Number.NaN,
  Infinity,
  -Infinity,
  "",
  "x",
  "2026-09-23T08:00:00.000Z",
  "2026-02-30T00:00:00Z",
  "not-a-date",
  "a\u0000b",
  "💥",
  "\uD800",
  "x".repeat(300),
];

const KEYS = [
  "fetchedAt",
  "windows",
  "error",
  "cached",
  "resets",
  "credits",
  "extraUsage",
  "agyCredits",
  "agyCreditsCached",
  "id",
  "label",
  "usedPercent",
  "resetsAt",
  "minutes",
  "available",
  "usableNow",
  "blockedReason",
  "expiresAt",
  "refills",
  "balance",
  "unlimited",
  "enabled",
  "spend",
  "limit",
  "currency",
  "__proto__",
  "constructor",
];

function hostile(rng: () => number, depth: number): unknown {
  const roll = rng();
  if (depth <= 0 || roll < 0.45) return SCALARS[Math.floor(rng() * SCALARS.length)];
  if (roll < 0.7) return Array.from({ length: Math.floor(rng() * 4) }, () => hostile(rng, depth - 1));
  const record: Record<string, unknown> = {};
  for (let i = 0, count = Math.floor(rng() * 4); i < count; i++)
    record[KEYS[Math.floor(rng() * KEYS.length)] as string] = hostile(rng, depth - 1);
  return record;
}

function mutate(rng: () => number, value: unknown): unknown {
  if (rng() < 0.3 || !value || typeof value !== "object") return hostile(rng, 3);
  const copy: Record<string, unknown> = Array.isArray(value)
    ? ([...(value as unknown[])] as unknown as Record<string, unknown>)
    : { ...(value as object) };
  const ownKeys = Object.keys(copy);
  if (ownKeys.length === 0) return hostile(rng, 3);
  const key = ownKeys[Math.floor(rng() * ownKeys.length)] as string;
  const roll = rng();
  if (roll < 0.3) delete copy[key];
  else if (roll < 0.8) copy[key] = hostile(rng, 2);
  else if (Array.isArray(copy[key])) (copy[key] as unknown[]).push(hostile(rng, 2));
  else copy[key] = mutate(rng, copy[key]);
  return copy;
}

function seedSaved(): Record<string, unknown> {
  return { good: structuredClone(VALID_READING), overflow: structuredClone(VALID_READING) };
}

describe("usage readings load fuzz (seeded)", () => {
  it("never throws on hostile usage.json and keeps only schema-valid readings", async () => {
    const rng = mulberry32(BASE_SEED);
    const dir = await mkdtemp(join(tmpdir(), "readings-fuzz-"));
    const path = join(dir, "usage.json");
    try {
      for (let i = 0; i < ITERATIONS; i++) {
        const saved = seedSaved();
        // Corrupt one sibling thoroughly; the valid sibling must survive whatever it holds.
        saved.overflow = rng() < 0.5 ? mutate(rng, saved.overflow) : hostile(rng, 4);
        if (rng() < 0.3) saved.bad = hostile(rng, 3);
        await writeFile(path, JSON.stringify(saved));
        let loaded: Awaited<ReturnType<typeof loadReadings>> | undefined;
        await expect(loadReadings(path), `iteration ${i} (seed ${BASE_SEED})`).resolves.toBeDefined();
        loaded = await loadReadings(path);
        expect(loaded.get("good")?.windows, `iteration ${i}: valid sibling lost`).toEqual(VALID_READING.windows);
        for (const [accountId, reading] of loaded) {
          expect(UsageSchema.safeParse(reading).success, `iteration ${i}: invalid reading for ${accountId}`).toBe(true);
          for (const window of reading.windows)
            expect(window.usedPercent, `iteration ${i}: percent out of range`).toBeGreaterThanOrEqual(0);
          for (const window of reading.windows)
            expect(window.usedPercent, `iteration ${i}: percent out of range`).toBeLessThanOrEqual(100);
        }
        expect(({} as Record<string, unknown>).polluted, `iteration ${i}: prototype polluted`).toBeUndefined();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("salvaging keeps in-range windows of an out-of-range reading and is a write/read fixed point", async () => {
    const rng = mulberry32(BASE_SEED ^ 0xbeef);
    const dir = await mkdtemp(join(tmpdir(), "readings-fuzz-"));
    const path = join(dir, "usage.json");
    try {
      for (let i = 0; i < ITERATIONS; i++) {
        const badWindow = {
          ...structuredClone(VALID_WINDOW),
          usedPercent: SCALARS[Math.floor(rng() * SCALARS.length)],
        };
        const reading = { ...structuredClone(VALID_READING), windows: [badWindow, structuredClone(VALID_WINDOW)] };
        await writeFile(path, JSON.stringify({ a: reading }));
        const loaded = await loadReadings(path);
        // Persistence-boundary pair: only window validity decides, and a re-write/re-read is stable.
        await writeFile(path, JSON.stringify(Object.fromEntries(loaded)));
        const reloaded = await loadReadings(path);
        expect(reloaded, `iteration ${i}: not a fixed point`).toEqual(loaded);
        const kept = loaded.get("a");
        if (kept) {
          for (const window of kept.windows) expect(window.usedPercent).toBeLessThanOrEqual(100);
          if (typeof badWindow.usedPercent === "number" && badWindow.usedPercent >= 0 && badWindow.usedPercent <= 100)
            expect(kept.windows, `iteration ${i}: in-range window dropped`).toHaveLength(2);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("non-object and torn usage.json shapes load as empty or salvaged, never throw", async () => {
    const rng = mulberry32(BASE_SEED ^ 0xf00d);
    const dir = await mkdtemp(join(tmpdir(), "readings-fuzz-"));
    const path = join(dir, "usage.json");
    const fragments = [
      "{",
      "}",
      "[",
      "]",
      '"',
      "\\",
      ":",
      ",",
      "null",
      "tru",
      "\uFEFF",
      "💥",
      "\u0000",
      '{"a":1}',
      "1e999",
    ];
    try {
      for (let i = 0; i < ITERATIONS; i++) {
        const raw =
          rng() < 0.5
            ? Array.from(
                { length: Math.floor(rng() * 24) },
                () => fragments[Math.floor(rng() * fragments.length)],
              ).join("")
            : (JSON.stringify(hostile(rng, 4)) ?? "undefined");
        await writeFile(path, raw);
        const loaded = await loadReadings(path);
        for (const reading of loaded.values())
          expect(UsageSchema.safeParse(reading).success, `iteration ${i}`).toBe(true);
      }
      // Deeply nested but valid JSON: parsed or recovered cleanly, never a stack blow-up.
      await writeFile(path, `[${"[".repeat(2000)}${"]".repeat(2000)}]`);
      await expect(loadReadings(path)).resolves.toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// --------------------------------------------------------------- provider times

const DATE_FRAGMENTS = [
  "2026",
  "2026-02-30",
  "2026-02-29",
  "2028-02-29",
  "-09-23",
  "-13-01",
  "-00-10",
  "T08:00:00",
  "T24:00:00",
  "T08:60:00",
  "T08:00:60",
  " 08:00:00",
  "T08:00:00.250",
  "Z",
  "+02:00",
  "-05:00",
  "+1400",
  " GMT",
  "T08:00",
  "T08",
  "",
  " ",
  "not-a-date",
  "9999-99-99",
  "💥",
  "\uD800",
  "x".repeat(200),
  "120",
  "86400",
  "1e999",
  "Wed, 23 Sep 2026 08:05:00 GMT",
  "Wed, 23 Sep 2026 08:05:00",
];

function hostileDate(rng: () => number): string {
  return Array.from(
    { length: Math.floor(rng() * 4) },
    () => DATE_FRAGMENTS[Math.floor(rng() * DATE_FRAGMENTS.length)],
  ).join("");
}

describe("provider time fuzz (seeded)", () => {
  it("parseProviderTime never throws and only returns finite instants or NaN", () => {
    const rng = mulberry32(BASE_SEED ^ 0xabcd);
    for (let i = 0; i < ITERATIONS; i++) {
      const text = hostileDate(rng);
      let at = Number.NaN;
      expect(
        () => {
          at = parseProviderTime(text);
        },
        `iteration ${i} (seed ${BASE_SEED}): threw on ${JSON.stringify(text)}`,
      ).not.toThrow();
      expect(Number.isFinite(at) || Number.isNaN(at), `iteration ${i}: ${JSON.stringify(text)}`).toBe(true);
      // An impossible calendar day must never roll into the next month.
      if (/^\d{4}-(02-30|02-29T|04-31|00-10|13-01)/.test(text) && !text.startsWith("2028-02-29"))
        expect(Number.isNaN(at), `iteration ${i}: impossible date accepted: ${JSON.stringify(text)}`).toBe(true);
    }
  });

  it("retryDelayMs stays finite and clamped on hostile Retry-After text", () => {
    const rng = mulberry32(BASE_SEED ^ 0x1234);
    const now = Date.parse("2026-09-23T08:00:00Z");
    for (let i = 0; i < ITERATIONS; i++) {
      const text: string | null = rng() < 0.15 ? null : hostileDate(rng);
      let delay = Number.NaN;
      expect(
        () => {
          delay = retryDelayMs(text, now);
        },
        `iteration ${i}: threw on ${JSON.stringify(text)}`,
      ).not.toThrow();
      expect(Number.isFinite(delay), `iteration ${i}: ${JSON.stringify(text)}`).toBe(true);
      expect(delay, `iteration ${i}: below floor`).toBeGreaterThanOrEqual(30_000);
      expect(delay, `iteration ${i}: above cap`).toBeLessThanOrEqual(30 * 60_000);
    }
    // One very long hostile value: must stay linear-time enough to finish here.
    const long = hostileDate(rng).repeat(2000);
    expect(() => {
      parseProviderTime(long);
      retryDelayMs(long, now);
    }).not.toThrow();
  });
});
