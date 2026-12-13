import { describe, expect, it } from "vitest";
import { parseExtraUsage, parseUsage } from "./claude";
import { parseCredits, parseRateLimits, parseResetCredits } from "./codex";

/**
 * Seeded structure-aware fuzz harness for provider API-response parsers. Bodies come from
 * provider endpoints and CLI stdout — untrusted, version-skewed shapes reach these on every
 * usage refresh. Generation is a deterministic PRNG (mulberry32) over schema-shaped seeds
 * (Claude `five_hour`/`limits`, Codex `primary`/`credits`/`rateLimitResetCredits`), mutated
 * per iteration; no fast-check/jsfuzz dependency exists in this repo. Invariants on every
 * input: parsers never throw, outputs hold only finite numbers and parseable dates, labels/ids
 * stay unique, and parsing the JSON-round-tripped input gives the same output (persistence
 * boundary pair assertion). Set FUZZ_SEED to replay a case.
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
  // Decimal digits only: Number("") is 0, Number("0x10") is 16, Number("1e3") is 1000 — a pasted
  // value must not change meaning, and blank must fail fast instead of silently using fallback/0.
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  return Math.floor(Number(raw));
}
const BASE_SEED = intEnv("FUZZ_SEED", 0x5eed);
const ITERATIONS = intEnv("FUZZ_ITERATIONS", 600);

const SCALARS: unknown[] = [
  undefined,
  null,
  true,
  false,
  0,
  -1,
  100,
  101,
  1.5,
  1e308,
  -1e308,
  9e12,
  1790150000,
  Number.NaN,
  Infinity,
  -Infinity,
  "",
  " ",
  "x",
  "2026-09-23T08:00:00.599646+00:00",
  "9999-99-99",
  "57714.9310050000",
  "-12.5",
  "not-a-number",
  "Fable",
  "WEEKLY_SCOPED",
  "weekly_scoped",
  "💥",
  "\uD800",
  "a\u0000b",
  "x".repeat(500),
];

function hostile(rng: () => number, depth: number): unknown {
  const roll = rng();
  if (depth <= 0 || roll < 0.5) return SCALARS[Math.floor(rng() * SCALARS.length)];
  if (roll < 0.72) return Array.from({ length: Math.floor(rng() * 4) }, () => hostile(rng, depth - 1));
  const keys = [
    "utilization",
    "resets_at",
    "percent",
    "kind",
    "scope",
    "model",
    "display_name",
    "usedPercent",
    "windowDurationMins",
    "resetsAt",
    "hasCredits",
    "unlimited",
    "balance",
    "spendControlReached",
    "availableCount",
    "credits",
    "status",
    "expiresAt",
    "title",
    "is_enabled",
    "used_credits",
    "monthly_limit",
    "currency",
    "five_hour",
    "seven_day",
    "primary",
    "secondary",
    "limits",
  ];
  const record: Record<string, unknown> = {};
  for (let i = 0, count = Math.floor(rng() * 4); i < count; i++) {
    record[keys[Math.floor(rng() * keys.length)] as string] = hostile(rng, depth - 1);
  }
  return record;
}

function mutate(rng: () => number, value: unknown): unknown {
  if (rng() < 0.25 || !value || typeof value !== "object") return hostile(rng, 3);
  const copy: Record<string, unknown> = Array.isArray(value)
    ? ([...(value as unknown[])] as unknown as Record<string, unknown>)
    : { ...(value as object) };
  const keys = Object.keys(copy);
  if (keys.length === 0) return hostile(rng, 3);
  const key = keys[Math.floor(rng() * keys.length)] as string;
  const roll = rng();
  if (roll < 0.3) delete copy[key];
  else if (roll < 0.75) copy[key] = hostile(rng, 2);
  else if (Array.isArray(copy[key])) (copy[key] as unknown[]).push(hostile(rng, 2));
  else copy[key] = mutate(rng, copy[key]);
  return copy;
}

const SEEDS = [
  {
    five_hour: { utilization: 49, resets_at: "2026-09-23T08:00:00.599646+00:00" },
    seven_day: { utilization: 74, resets_at: "2026-09-25T10:00:00.599667+00:00" },
    seven_day_opus: null,
    limits: [
      {
        kind: "weekly_scoped",
        percent: 21,
        resets_at: "2026-09-25T10:00:00Z",
        scope: { model: { display_name: "Fable" } },
      },
    ],
  },
  { is_enabled: true, monthly_limit: 5000, used_credits: 1234, utilization: 24.7, currency: "USD" },
  {
    primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1790150000 },
    secondary: { usedPercent: 84, windowDurationMins: 10080, resetsAt: 1790500000 },
    credits: { hasCredits: true, unlimited: false, balance: "57714.9310050000" },
  },
  {
    availableCount: 2,
    credits: [
      { status: "available", expiresAt: 1790150000, title: "Weekly reset" },
      { status: "used", expiresAt: 1790000000, title: "Old" },
    ],
  },
];

function expectWindow(window: { usedPercent: number; resetsAt: string | null; label: string; id: string }): void {
  expect(Number.isFinite(window.usedPercent)).toBe(true);
  expect(typeof window.label).toBe("string");
  expect(window.label.length).toBeGreaterThan(0);
  expect(typeof window.id).toBe("string");
  if (window.resetsAt !== null) expect(Number.isFinite(Date.parse(window.resetsAt))).toBe(true);
}

function runAll(input: unknown) {
  return {
    claude: parseUsage(input),
    extra: parseExtraUsage(input),
    rate: parseRateLimits(input),
    credits: parseCredits(input),
    resets: parseResetCredits(input),
  };
}

describe("provider response parser fuzz (seeded)", () => {
  it("never throws on mutated provider shapes and keeps every output field well-formed", () => {
    const rng = mulberry32(BASE_SEED);
    for (let i = 0; i < ITERATIONS; i++) {
      const seed = SEEDS[Math.floor(rng() * SEEDS.length)];
      const input = rng() < 0.6 ? mutate(rng, structuredClone(seed)) : hostile(rng, 4);
      let out: ReturnType<typeof runAll> | undefined;
      expect(() => {
        out = runAll(input);
      }, `iteration ${i} (seed ${BASE_SEED}): threw`).not.toThrow();
      if (!out) throw new Error(`iteration ${i}: parser produced no output`);

      for (const windows of [out.claude, out.rate]) {
        const labels = new Set<string>();
        const ids = new Set<string>();
        for (const window of windows) {
          expectWindow(window);
          expect(labels.has(window.label), `iteration ${i}: duplicate label`).toBe(false);
          expect(ids.has(window.id), `iteration ${i}: duplicate id`).toBe(false);
          labels.add(window.label);
          ids.add(window.id);
        }
      }
      for (const window of out.rate) {
        expect(window.minutes === null || Number.isFinite(window.minutes)).toBe(true);
      }
      if (out.credits) {
        expect(out.credits.balance === null || Number.isFinite(out.credits.balance)).toBe(true);
        if (!out.credits.unlimited) {
          expect(out.credits.balance).not.toBeNull();
          expect(out.credits.balance as number).toBeGreaterThan(0);
        }
      }
      if (out.extra) {
        expect(out.extra.spend === null || Number.isFinite(out.extra.spend)).toBe(true);
        expect(out.extra.limit === null || Number.isFinite(out.extra.limit)).toBe(true);
        expect(out.extra.currency === null || out.extra.currency.length > 0).toBe(true);
      }
      if (out.resets) {
        expect(Number.isInteger(out.resets.available)).toBe(true);
        expect(out.resets.available).toBeGreaterThan(0);
        expect(out.resets.expiresAt === null || Number.isFinite(Date.parse(out.resets.expiresAt))).toBe(true);
        expect(Array.isArray(out.resets.refills)).toBe(true);
      }
    }
  });

  it("parsing the JSON round-trip of an input gives the same output", () => {
    const rng = mulberry32(BASE_SEED ^ 0xbeef);
    let compared = 0;
    for (let i = 0; i < ITERATIONS && compared < 200; i++) {
      const seed = SEEDS[Math.floor(rng() * SEEDS.length)];
      const input = rng() < 0.6 ? mutate(rng, structuredClone(seed)) : hostile(rng, 4);
      let roundTripped: unknown;
      try {
        roundTripped = JSON.parse(JSON.stringify(input)) as unknown;
      } catch {
        continue; // Cyclic or unserializable hostile shapes stay on the direct path above.
      }
      expect(runAll(roundTripped), `iteration ${i}`).toEqual(runAll(input));
      compared++;
    }
    expect(compared).toBeGreaterThan(50);
  });
});
