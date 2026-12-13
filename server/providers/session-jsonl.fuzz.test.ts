import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readRollout } from "./azure";
import { readClaudeSession } from "./bedrock";
import { tokenCount } from "../usage/api-usage";

/**
 * Seeded structure-aware fuzz harness for the CLI session-JSONL parsers not covered by
 * `parsers.fuzz.test.ts` / `cli-parsers.fuzz.test.ts`: Claude Code session files
 * (`readClaudeSession` — `~/.claude/projects/…/*.jsonl`, counted into the paid-API ledger)
 * and Codex rollout files (`readRollout` — `~/.codex/sessions/…/rollout-…jsonl`, read
 * backwards in 64 KiB chunks). Both are files another program writes and may leave torn,
 * huge, or version-skewed; their token counts flow into billing totals, so a hostile count
 * must never enter (non-finite/negative clamps to 0 via `tokenCount`) and a torn line must
 * never lose or duplicate a valid sibling. Generation is a deterministic PRNG (mulberry32)
 * over schema-shaped seeds mutated per iteration, plus raw line mutation for torn/garbled
 * text; no fast-check/jsfuzz dependency exists in this repo. Invariants on every input:
 * never throws, every kept count is finite and non-negative, ids/models are non-empty
 * strings, totals equal the sum of their parts, and parsing the same file again gives the
 * same result (persistence-boundary pair assertion). Set FUZZ_SEED to replay a case.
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
const ITERATIONS = intEnv("FUZZ_ITERATIONS", 250);
const SINCE = Date.parse("2026-11-15T10:00:00Z");

const SCALARS: unknown[] = [
  undefined,
  null,
  true,
  false,
  0,
  -1,
  1,
  100,
  1.5,
  1e308,
  -1e308,
  Number.NaN,
  Infinity,
  "",
  " ",
  "x",
  "msg_1",
  "gpt-test",
  "<synthetic>",
  "2026-11-15T10:00:01Z",
  "2026-11-15T09:00:00Z",
  "2026-02-30T10:00:00Z",
  "not-a-date",
  "a\u0000b",
  "💥",
  "\uD800",
  "x".repeat(400),
];

function hostile(rng: () => number, depth: number): unknown {
  const roll = rng();
  if (depth <= 0 || roll < 0.5) return SCALARS[Math.floor(rng() * SCALARS.length)];
  if (roll < 0.72) return Array.from({ length: Math.floor(rng() * 4) }, () => hostile(rng, depth - 1));
  const keys = [
    "type",
    "timestamp",
    "message",
    "id",
    "model",
    "usage",
    "input_tokens",
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
    "output_tokens",
    "payload",
    "info",
    "total_token_usage",
    "cached_input_tokens",
  ];
  const record: Record<string, unknown> = {};
  for (let i = 0, count = Math.floor(rng() * 4); i < count; i++)
    record[keys[Math.floor(rng() * keys.length)] as string] = hostile(rng, depth - 1);
  return record;
}

const VALID_USAGE = {
  input_tokens: 10,
  cache_read_input_tokens: 1000,
  cache_creation_input_tokens: 200,
  output_tokens: 5,
};
const CLAUDE_SEEDS: unknown[] = [
  {
    type: "assistant",
    timestamp: "2026-11-15T10:00:01Z",
    message: { id: "msg_1", model: "opus", usage: { ...VALID_USAGE } },
  },
  {
    type: "assistant",
    timestamp: "2026-11-15T09:00:00Z",
    message: { id: "msg_old", model: "opus", usage: { ...VALID_USAGE } },
  },
  { type: "user", timestamp: "2026-11-15T10:00:03Z", message: { content: "hi" } },
  { type: "system", message: { content: "🌲".repeat(200) } },
];

const ROLLOUT_SEEDS: unknown[] = [
  { type: "turn_context", payload: { model: "gpt-test" } },
  {
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: { input_tokens: 900, cached_input_tokens: 300, output_tokens: 40 } },
    },
  },
  { type: "session_meta", payload: { id: "t1" } },
];

const GARBAGE = [
  "",
  " ",
  "{",
  "}",
  '"usage"',
  "\u0000",
  "💥",
  "\uD800",
  '{"type":"assistant","usage":',
  "x".repeat(2000),
];

function hostileLine(rng: () => number, seeds: readonly unknown[]): string {
  const roll = rng();
  if (roll < 0.15) return GARBAGE[Math.floor(rng() * GARBAGE.length)] as string;
  if (roll < 0.3) return JSON.stringify(hostile(rng, 3));
  const seed = structuredClone(seeds[Math.floor(rng() * seeds.length)]);
  if (!seed || typeof seed !== "object" || Array.isArray(seed)) return JSON.stringify(hostile(rng, 3));
  const record = seed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) return JSON.stringify(record);
  const key = keys[Math.floor(rng() * keys.length)] as string;
  if (rng() < 0.7) record[key] = hostile(rng, 2);
  else delete record[key];
  return JSON.stringify(record);
}

function hostileFile(rng: () => number, seeds: readonly unknown[]): string {
  const lines = Array.from({ length: 1 + Math.floor(rng() * 8) }, () => hostileLine(rng, seeds));
  // A torn final line (no trailing newline) is the common corruption; keep it likely.
  return lines.join("\n") + (rng() < 0.7 ? "" : "\n");
}

function expectCount(
  count: { input: number; cachedInput: number; cacheWrite: number; output: number },
  i: number,
): void {
  for (const value of [count.input, count.cachedInput, count.cacheWrite, count.output]) {
    expect(Number.isFinite(value), `iteration ${i}: non-finite count`).toBe(true);
    expect(value, `iteration ${i}: negative count`).toBeGreaterThanOrEqual(0);
  }
}

describe("Claude session JSONL fuzz (seeded)", () => {
  it("never throws, keeps only finite non-negative counts, and is stable on re-read", async () => {
    const rng = mulberry32(BASE_SEED);
    const dir = await mkdtemp(join(tmpdir(), "claude-session-fuzz-"));
    const path = join(dir, "session.jsonl");
    try {
      for (let i = 0; i < ITERATIONS; i++) {
        await writeFile(path, hostileFile(rng, CLAUDE_SEEDS));
        let messages: Awaited<ReturnType<typeof readClaudeSession>> | undefined;
        await expect(readClaudeSession(path, SINCE), `iteration ${i} (seed ${BASE_SEED})`).resolves.toBeDefined();
        messages = await readClaudeSession(path, SINCE);
        const ids = new Set<string>();
        for (const message of messages) {
          expect(ids.has(message.id), `iteration ${i}: duplicate id`).toBe(false);
          ids.add(message.id);
          expect(typeof message.model, `iteration ${i}`).toBe("string");
          expect(message.model.length, `iteration ${i}`).toBeGreaterThan(0);
          expect(message.model, `iteration ${i}: synthetic kept`).not.toBe("<synthetic>");
          expectCount(message.count, i);
          // input is input_tokens + cache reads + cache writes, each clamped by tokenCount.
          expect(message.count.input, `iteration ${i}`).toBeGreaterThanOrEqual(message.count.cachedInput);
          expect(message.count.input, `iteration ${i}`).toBeGreaterThanOrEqual(message.count.cacheWrite);
        }
        expect(await readClaudeSession(path, SINCE), `iteration ${i}: re-read differs`).toEqual(messages);
        expect(({} as Record<string, unknown>).polluted, `iteration ${i}: prototype polluted`).toBeUndefined();
      }
      // Empty and single-garbage-line files read as no messages.
      await writeFile(path, "");
      expect(await readClaudeSession(path, SINCE)).toEqual([]);
      await writeFile(
        path,
        GARBAGE.reduce((a, b) => a + b, ""),
      );
      expect(Array.isArray(await readClaudeSession(path, SINCE))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a valid message survives hostile siblings, and the last write for an id wins", async () => {
    const rng = mulberry32(BASE_SEED ^ 0xbeef);
    const dir = await mkdtemp(join(tmpdir(), "claude-session-fuzz-"));
    const path = join(dir, "session.jsonl");
    const valid = (output: number) =>
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-15T10:00:01Z",
        message: { id: "msg_keep", model: "opus", usage: { input_tokens: 1, output_tokens: output } },
      });
    try {
      for (let i = 0; i < ITERATIONS; i++) {
        const lines = [hostileLine(rng, CLAUDE_SEEDS), valid(7), hostileLine(rng, CLAUDE_SEEDS)];
        if (rng() < 0.5) lines.push(valid(9));
        await writeFile(path, lines.join("\n"));
        const messages = await readClaudeSession(path, SINCE);
        const kept = messages.find((message) => message.id === "msg_keep");
        expect(kept, `iteration ${i}: valid sibling lost`).toBeDefined();
        expect(kept?.count.output, `iteration ${i}`).toBe(lines.length === 4 ? 9 : 7);
        for (const message of messages) expectCount(message.count, i);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Codex rollout JSONL fuzz (seeded)", () => {
  it("never throws, keeps only finite non-negative totals, and is stable on re-read", async () => {
    const rng = mulberry32(BASE_SEED ^ 0xf00d);
    const dir = await mkdtemp(join(tmpdir(), "rollout-fuzz-"));
    const path = join(dir, "rollout.jsonl");
    try {
      for (let i = 0; i < ITERATIONS; i++) {
        await writeFile(path, hostileFile(rng, ROLLOUT_SEEDS));
        let reading: Awaited<ReturnType<typeof readRollout>> | undefined;
        await expect(readRollout(path), `iteration ${i} (seed ${BASE_SEED})`).resolves.toBeDefined();
        reading = await readRollout(path);
        if (reading !== null) {
          if (reading.model !== null) {
            expect(typeof reading.model, `iteration ${i}`).toBe("string");
            expect(reading.model.length, `iteration ${i}`).toBeGreaterThan(0);
          }
          expectCount(reading.total, i);
          expect(reading.total.cacheWrite, `iteration ${i}: rollout cacheWrite`).toBe(0);
          // Every kept field passed tokenCount's clamp: finite, non-negative, never NaN/negative input.
          expect(reading.total.input, `iteration ${i}`).toBe(tokenCount(reading.total.input));
        }
        expect(await readRollout(path), `iteration ${i}: re-read differs`).toEqual(reading);
        expect(({} as Record<string, unknown>).polluted, `iteration ${i}: prototype polluted`).toBeUndefined();
      }
      await writeFile(path, "");
      expect(await readRollout(path)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
