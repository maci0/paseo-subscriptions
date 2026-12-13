import { describe, expect, it } from "vitest";
import { parseJson } from "./json-file";
import { StoredStateSchema, salvageState } from "./state";

/**
 * Seeded structure-aware fuzz harness for the registry's untrusted-input boundary:
 * `state.json` (hand-edited, downgraded, or torn) reaches `parseJson` + `salvageState`
 * on every load. No fast-check/jsfuzz dependency exists in this repo, so generation is
 * a deterministic PRNG (mulberry32) over registry-shaped seeds, mutated per iteration.
 * Invariants asserted on every input: never throws on a parsed value, output re-validates
 * against StoredStateSchema, valid accounts/bindings survive, no prototype pollution,
 * and salvaging an already-valid state is a fixed point. Set FUZZ_SEED to replay a case.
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
const ITERATIONS = intEnv("FUZZ_ITERATIONS", 400);

const VALID_ACCOUNT = {
  id: "claude-main",
  family: "claude",
  label: "me",
  kind: "main",
  home: null,
  createdAt: "2026-09-01T00:00:00Z",
};
const VALID_BINDING = { accountId: "claude-main", source: "thread", at: "2026-09-01T00:00:00Z" };
const VALID_SESSION = { accountId: "claude-main", family: "claude", openedAt: "2026-09-01T00:00:00Z" };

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
  "claude",
  "gemini",
  "2026-09-01T00:00:00Z",
  "a\u0000b",
  "💥",
  "\uD800",
  "x".repeat(300),
];

function hostile(rng: () => number, depth: number): unknown {
  const roll = rng();
  if (depth <= 0 || roll < 0.45) return SCALARS[Math.floor(rng() * SCALARS.length)];
  if (roll < 0.7) {
    const length = Math.floor(rng() * 4);
    return Array.from({ length }, () => hostile(rng, depth - 1));
  }
  const keys = ["id", "family", "accountId", "source", "at", "openedAt", "__proto__", "constructor", "a"];
  const record: Record<string, unknown> = {};
  const count = Math.floor(rng() * 4);
  for (let i = 0; i < count; i++) record[keys[Math.floor(rng() * keys.length)] as string] = hostile(rng, depth - 1);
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

function seedState(): Record<string, unknown> {
  return {
    version: 1,
    accounts: [structuredClone(VALID_ACCOUNT)],
    defaults: { claude: "claude-main", codex: null, pi: null },
    bindings: { agent1: structuredClone(VALID_BINDING) },
    sessions: { agent1: structuredClone(VALID_SESSION) },
    continuations: {},
    opencodeForks: {},
    opencodeHolds: {},
    cleanup: {},
    nextAgent: { claude: null, codex: null, pi: null },
    piHomes: { dir: null, from: [] },
    claudeHomes: { dir: null, from: [] },
    moves: {},
  };
}

describe("registry salvage fuzz (seeded)", () => {
  it("never throws on parsed JSON values and always yields a valid state", () => {
    const rng = mulberry32(BASE_SEED);
    for (let i = 0; i < ITERATIONS; i++) {
      const input = rng() < 0.5 ? mutate(rng, seedState()) : hostile(rng, 4);
      let result: ReturnType<typeof salvageState> | undefined;
      expect(() => {
        result = salvageState(input);
      }, `iteration ${i} (seed ${BASE_SEED}): threw`).not.toThrow();
      if (!result) throw new Error(`iteration ${i}: salvage produced no state`);
      expect(StoredStateSchema.safeParse(result.state).success, `iteration ${i}: invalid state`).toBe(true);
      // Idempotent: a salvaged state salvages to itself without reporting drops.
      const again = salvageState(result.state);
      expect(again.dropped, `iteration ${i}: second salvage dropped`).toBe(false);
      expect(again.state, `iteration ${i}: second salvage changed state`).toEqual(result.state);
      expect(({} as Record<string, unknown>).polluted, `iteration ${i}: prototype polluted`).toBeUndefined();
    }
  });

  it("keeps every still-valid account and binding under mutation of siblings", () => {
    const rng = mulberry32(BASE_SEED ^ 0xbeef);
    for (let i = 0; i < ITERATIONS; i++) {
      const state = seedState();
      state.accounts = [...(state.accounts as unknown[]), hostile(rng, 2)];
      state.bindings = { agent1: structuredClone(VALID_BINDING), bad: hostile(rng, 2) };
      state.sessions = hostile(rng, 2);
      const { state: salvaged } = salvageState(state);
      expect(
        salvaged.accounts.map((a) => a.id),
        `iteration ${i}`,
      ).toContain("claude-main");
      expect(salvaged.bindings.agent1, `iteration ${i}`).toEqual(VALID_BINDING);
    }
  });

  it("parseJson never leaks parser text and survives truncated/deep input", () => {
    const rng = mulberry32(BASE_SEED ^ 0xf00d);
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
    for (let i = 0; i < ITERATIONS; i++) {
      const raw = Array.from(
        { length: Math.floor(rng() * 24) },
        () => fragments[Math.floor(rng() * fragments.length)],
      ).join("");
      try {
        parseJson(raw, "/x/state.json");
      } catch (error) {
        // The error must not quote file contents (they may hold keys) — only the fixed wording.
        expect((error as Error).message, `iteration ${i}`).toBe("/x/state.json isn't valid JSON");
      }
      // Salvage of whatever JSON survives stays valid.
      let parsed: unknown;
      try {
        parsed = parseJson(raw, "/x/state.json");
      } catch {
        continue;
      }
      expect(StoredStateSchema.safeParse(salvageState(parsed).state).success).toBe(true);
    }
    // Deeply nested but valid JSON: parsed or rejected cleanly, never a stack blow-up past the catch.
    expect(() => parseJson("[".repeat(5000) + "]".repeat(5000), "/x/state.json")).not.toThrow(RangeError);
  });
});
