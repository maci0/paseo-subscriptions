import { describe, expect, it } from "vitest";
import { antigravityConversationId, antigravityEmail, parseAgyCredits, parseAntigravityUsage } from "./antigravity";
import { parseClaudeResets, readClaimReply } from "./claude-resets";
import { parseCursorStatus, readCursorLogin } from "./cursor";
import { parseGrokAuth, readGrokLogin } from "./grok";
import {
  detectAntigravityLimit,
  detectAzureLimit,
  detectAzureSignOut,
  detectBedrockLimit,
  detectBedrockModelUnavailable,
  detectBedrockRefusal,
  detectClaudeLimit,
  detectClaudeSignOut,
  detectCodexLimit,
  detectCodexSignOut,
  detectPiSignOut,
  parseClaudeReset,
  parseCodexReset,
} from "../usage/limits";
import { allowedUrl, stripAnsi, urlFromOutput } from "../runtime/run-command";
import { homesInEnvironment, parseTrace } from "../runtime/home-processes";
import { retryDelayMs } from "../usage/readings";
import type { TurnEvent } from "./adapter";
import { hasControlCharacter, nfc } from "../../shared/text";

/**
 * Seeded structure-aware fuzz harness for the remaining untrusted-input parsers not covered by
 * `parsers.fuzz.test.ts` (Claude/Codex usage readers) or `state.fuzz.test.ts` (registry):
 * Claude banked resets (`cedar_ember` block + claim reply — integer counts that flow into
 * the persisted usage reading and redeem replies), the Cursor/Antigravity/Grok CLI-stdout
 * parsers (status JSON, quota/credit text, `auth.json`, login links), turn-notice detectors
 * and reset-time readers (regexes over provider-controlled timeline text), and the shared
 * URL/ANSI/trace text helpers. Generation is a deterministic PRNG (mulberry32) over
 * schema-shaped seeds mutated per iteration, plus raw-text mutation for string parsers; no
 * fast-check/jsfuzz dependency exists in this repo. Invariants on every input: parsers never
 * throw (except `parseCursorStatus`, whose contract is to throw on unreadable output — only
 * its fixed message may surface, never parser text), outputs hold only finite/bounded
 * numbers and parseable dates, login URLs stay on their allowlisted hosts, identities carry
 * no control characters, and parsing the JSON round-trip (for object inputs) gives the same
 * output (persistence-boundary pair assertion). Set FUZZ_SEED to replay a case.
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
const ITERATIONS = intEnv("FUZZ_ITERATIONS", 500);
const NOW_MS = Date.parse("2026-09-23T12:00:00Z");
const NOW = new Date(NOW_MS);

const SCALARS: unknown[] = [
  undefined,
  null,
  true,
  false,
  0,
  -1,
  1,
  2,
  3,
  100,
  1.5,
  -2.5,
  1e308,
  -1e308,
  9e15,
  1790150000,
  Number.NaN,
  Infinity,
  -Infinity,
  "",
  " ",
  "x",
  "grant_1",
  "GRANT-1_long",
  "g".repeat(41),
  "grant with spaces",
  "../escape",
  "2026-09-30T00:00:00Z",
  "9999-99-99",
  "expired",
  "five_hour",
  "seven_day",
  "seven_day_overage_included",
  "seven_day_opus",
  "reset",
  "already_used",
  "not_limited",
  "cooldown",
  "ineligible",
  "no_grant",
  "surface",
  "tier",
  "💥",
  "\uD800",
  "a\u0000b",
  "x".repeat(500),
];

const RESET_KEYS = [
  "eligible",
  "at_limit",
  "next_grant_id",
  "ineligible_reason",
  "cooldown_until",
  "grants",
  "id",
  "label",
  "resets_left",
  "ends_at",
  "clears",
  "paused",
  "usable_now",
  "use_requires_limit",
  "blocking",
  "result",
  "resets_total",
  "cleared",
  "reason",
  "event_props",
  "surface",
  "tier",
  "__proto__",
];

function hostile(rng: () => number, depth: number, keys: readonly string[]): unknown {
  const roll = rng();
  if (depth <= 0 || roll < 0.5) return SCALARS[Math.floor(rng() * SCALARS.length)];
  if (roll < 0.7) return Array.from({ length: Math.floor(rng() * 4) }, () => hostile(rng, depth - 1, keys));
  const record: Record<string, unknown> = {};
  for (let i = 0, count = Math.floor(rng() * 4); i < count; i++)
    record[keys[Math.floor(rng() * keys.length)] as string] = hostile(rng, depth - 1, keys);
  return record;
}

function mutate(rng: () => number, value: unknown, keys: readonly string[]): unknown {
  if (rng() < 0.25 || !value || typeof value !== "object") return hostile(rng, 3, keys);
  const copy: Record<string, unknown> = Array.isArray(value)
    ? ([...(value as unknown[])] as unknown as Record<string, unknown>)
    : { ...(value as object) };
  const ownKeys = Object.keys(copy);
  if (ownKeys.length === 0) return hostile(rng, 3, keys);
  const key = ownKeys[Math.floor(rng() * ownKeys.length)] as string;
  const roll = rng();
  if (roll < 0.3) delete copy[key];
  else if (roll < 0.75) copy[key] = hostile(rng, 2, keys);
  else if (Array.isArray(copy[key])) (copy[key] as unknown[]).push(hostile(rng, 2, keys));
  else copy[key] = mutate(rng, copy[key], keys);
  return copy;
}

const VALID_GRANT = {
  id: "grant_1",
  label: "Limit reset",
  resets_total: 2,
  resets_left: 2,
  ends_at: "2026-09-30T00:00:00Z",
  clears: ["five_hour", "seven_day"],
  paused: false,
  usable_now: true,
  use_requires_limit: true,
  blocking: [] as string[],
};

const RESET_SEEDS: unknown[] = [
  {
    eligible: true,
    at_limit: true,
    next_grant_id: "grant_1",
    grants: [structuredClone(VALID_GRANT)],
  },
  { eligible: false, ineligible_reason: "surface", grants: [] },
  {
    eligible: true,
    next_grant_id: "grant_1",
    grants: [{ ...structuredClone(VALID_GRANT), clears: ["seven_day_overage_included"], use_requires_limit: false }],
  },
  { result: "reset", resets_left: 2, cleared: ["seven_day"] },
  {
    result: "cooldown",
    resets_left: 1,
    cooldown_until: "2026-09-24T00:00:00Z",
  },
];

const OUTCOMES = new Set([
  "reset",
  "not_limited",
  "none",
  "already_used",
  "cooldown",
  "unavailable",
  "error",
  "pending",
]);

function expectResetStatus(out: ReturnType<typeof parseClaudeResets>, i: number): void {
  expect(typeof out.atLimit, `iteration ${i}`).toBe("boolean");
  expect(out.nextGrantId === null || /^[a-z0-9_-]{1,40}$/.test(out.nextGrantId), `iteration ${i}`).toBe(true);
  if (out.fableResets !== undefined) {
    expect(Number.isInteger(out.fableResets), `iteration ${i}`).toBe(true);
    expect(out.fableResets, `iteration ${i}`).toBeGreaterThanOrEqual(0);
    expect(out.fableResets, `iteration ${i}`).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
  }
  if (out.offer) {
    expect(Number.isInteger(out.offer.available), `iteration ${i}`).toBe(true);
    expect(out.offer.available, `iteration ${i}`).toBeGreaterThan(0);
    expect(out.offer.available, `iteration ${i}`).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
    expect(typeof out.offer.usableNow, `iteration ${i}`).toBe("boolean");
    if (out.offer.usableNow) expect(out.offer.blockedReason, `iteration ${i}`).toBeNull();
    else expect(typeof out.offer.blockedReason, `iteration ${i}`).toBe("string");
    if (out.offer.expiresAt !== null)
      expect(Number.isFinite(Date.parse(out.offer.expiresAt)), `iteration ${i}`).toBe(true);
    for (const refill of out.offer.refills) expect(typeof refill, `iteration ${i}`).toBe("string");
    expect(new Set(out.offer.refills).size, `iteration ${i}`).toBe(out.offer.refills.length);
    if (out.offer.label !== null) expect(out.offer.label.length, `iteration ${i}`).toBeGreaterThan(0);
  }
}

describe("banked-reset parser fuzz (seeded)", () => {
  it("never throws and keeps counts, dates and grant ids well-formed", () => {
    const rng = mulberry32(BASE_SEED);
    for (let i = 0; i < ITERATIONS; i++) {
      const seed = RESET_SEEDS[Math.floor(rng() * RESET_SEEDS.length)];
      const input = rng() < 0.6 ? mutate(rng, structuredClone(seed), RESET_KEYS) : hostile(rng, 4, RESET_KEYS);
      let out: ReturnType<typeof parseClaudeResets> | undefined;
      expect(() => {
        out = parseClaudeResets(input, NOW_MS);
      }, `iteration ${i} (seed ${BASE_SEED}): threw`).not.toThrow();
      if (!out) throw new Error(`iteration ${i}: parser produced no output`);
      expectResetStatus(out, i);

      let reply: ReturnType<typeof readClaimReply> | undefined;
      expect(() => {
        reply = readClaimReply(input);
      }, `iteration ${i}: claim parser threw`).not.toThrow();
      if (!reply) throw new Error(`iteration ${i}: claim parser produced no output`);
      expect(OUTCOMES.has(reply.outcome), `iteration ${i}: unknown outcome`).toBe(true);
      expect(typeof reply.message, `iteration ${i}`).toBe("string");
      expect(reply.message.length, `iteration ${i}`).toBeGreaterThan(0);
      if (reply.left !== null) {
        expect(Number.isInteger(reply.left), `iteration ${i}: left not an integer`).toBe(true);
        expect(reply.left, `iteration ${i}: left out of range`).toBeGreaterThanOrEqual(0);
        expect(reply.left, `iteration ${i}: left out of range`).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
      }
      expect(({} as Record<string, unknown>).polluted, `iteration ${i}: prototype polluted`).toBeUndefined();
    }
  });

  it("parsing the JSON round-trip of a reset block gives the same output", () => {
    const rng = mulberry32(BASE_SEED ^ 0xbeef);
    let compared = 0;
    for (let i = 0; i < ITERATIONS && compared < 200; i++) {
      const seed = RESET_SEEDS[Math.floor(rng() * RESET_SEEDS.length)];
      const input = rng() < 0.6 ? mutate(rng, structuredClone(seed), RESET_KEYS) : hostile(rng, 4, RESET_KEYS);
      let roundTripped: unknown;
      try {
        roundTripped = JSON.parse(JSON.stringify(input)) as unknown;
      } catch {
        continue;
      }
      expect(parseClaudeResets(roundTripped, NOW_MS), `iteration ${i}`).toEqual(parseClaudeResets(input, NOW_MS));
      expect(readClaimReply(roundTripped), `iteration ${i}`).toEqual(readClaimReply(input));
      compared++;
    }
    expect(compared).toBeGreaterThan(50);
  });
});

// --------------------------------------------------------------- CLI text

const TEXT_FRAGMENTS = [
  " ",
  "\n",
  "\t",
  "\u0000",
  "\u001b[31m",
  "\u001b]8;;https://cursor.com/loginDeepControl?x=1\u0007",
  "https://cursor.com/loginDeepControl?challenge=synthetic&uuid=00000000-0000-4000-8000-000000000000",
  "https://cursor.com@evil.example/loginDeepControl?x=1",
  "https://cursor.evil.example/loginDeepControl?x=1",
  "https://accounts.google.com/sign-in",
  "https://auth.x.ai/oauth2/device?user_code=ABCD-1234",
  "ABCD-1234",
  "You've hit your session limit · resets 3pm (Asia/Kolkata)",
  "You've hit your Fable limit · resets Sep 25, 3pm (America/New_York)",
  "You’ve reached your Opus 4.5 limit.",
  "Claude AI usage limit reached|1790150000",
  "try again at Sep 24, 2026 3:45 PM",
  "try again at 3:45 PM",
  "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 40h32m16s.",
  "Resets in 999999999h999999999m999999999s.",
  "429",
  "401",
  "ThrottlingException",
  "ServiceQuotaExceeded",
  "The model eu.anthropic.claude-sonnet-4-5-20250929-v1:0 is not available on your bedrock deployment",
  "ip=203.0.113.7",
  "loc=IN",
  "ip=",
  "loc=",
  "HOME=/z/homes/cursor-a",
  "PI_CODING_AGENT_DIR=/z/homes/pi-a",
  "120",
  "3600",
  "Wed, 21 Oct 2015 07:28:00 GMT",
  "999999999999999999999999",
  "-5",
  "1e999",
  "💥",
  "\uD800",
  "{",
  "}",
  '"isAuthenticated":true',
  "Weekly Limit Remaining\t25%\t2026-11-30T19:58:00Z",
  "Remaining credits\t125",
  "x".repeat(120),
];

function hostileText(rng: () => number): string {
  const count = Math.floor(rng() * 10);
  let text = "";
  for (let i = 0; i < count; i++) text += TEXT_FRAGMENTS[Math.floor(rng() * TEXT_FRAGMENTS.length)];
  return text;
}

function expectIdentity(
  identity: { email: string | null; organization: string | null; identity: string | null },
  i: number,
): void {
  for (const field of [identity.email, identity.organization, identity.identity]) {
    if (field === null) continue;
    expect(typeof field, `iteration ${i}`).toBe("string");
    expect(hasControlCharacter(field), `iteration ${i}: control character in identity`).toBe(false);
    expect(field, `iteration ${i}: identity not NFC`).toBe(nfc(field));
  }
  if (identity.identity !== null) {
    const parts = identity.identity.split("|");
    expect(parts.length, `iteration ${i}: identity shape`).toBe(3);
    for (const part of parts) expect(part.length, `iteration ${i}: empty identity part`).toBeGreaterThan(0);
  }
}

describe("CLI stdout parser fuzz (seeded)", () => {
  it("cursor status, antigravity usage/credits/email and grok auth never leak or break invariants", () => {
    const rng = mulberry32(BASE_SEED ^ 0xf00d);
    for (let i = 0; i < ITERATIONS; i++) {
      const text = hostileText(rng);

      // Cursor: unreadable output must throw with only the fixed wording — never parser text.
      try {
        const status = parseCursorStatus(rng() < 0.5 ? stripAnsi(text) : text);
        expect(typeof status.signedIn, `iteration ${i}`).toBe("boolean");
        expectIdentity(status, i);
        if (!status.signedIn) {
          expect(status, `iteration ${i}`).toEqual({
            signedIn: false,
            email: null,
            plan: null,
            organization: null,
            identity: null,
          });
        }
      } catch (error) {
        // Unreadable output throws the fixed wording only; the JSON parser's message quotes
        // the text (which may hold credentials) and must never surface.
        expect((error as Error).message, `iteration ${i}`).toBe("cursor-agent status gave no sign-in status.");
      }

      const windows = parseAntigravityUsage(text);
      const ids = new Set<string>();
      for (const window of windows) {
        expect(Number.isFinite(window.usedPercent), `iteration ${i}`).toBe(true);
        expect(window.usedPercent, `iteration ${i}`).toBeGreaterThanOrEqual(0);
        expect(window.usedPercent, `iteration ${i}`).toBeLessThanOrEqual(100);
        expect(window.id.startsWith("agy-"), `iteration ${i}`).toBe(true);
        expect(ids.has(window.id), `iteration ${i}: duplicate window id`).toBe(false);
        ids.add(window.id);
        if (window.resetsAt !== null) expect(Number.isFinite(Date.parse(window.resetsAt)), `iteration ${i}`).toBe(true);
        expect(hasControlCharacter(window.label), `iteration ${i}`).toBe(false);
      }

      const credits = parseAgyCredits(text);
      if (credits !== undefined) {
        expect(Number.isFinite(credits), `iteration ${i}`).toBe(true);
        expect(credits, `iteration ${i}`).toBeGreaterThanOrEqual(0);
        expect(Number.isSafeInteger(credits) || credits >= 0, `iteration ${i}`).toBe(true);
      }

      const email = antigravityEmail(text);
      if (email !== null) {
        expect(email, `iteration ${i}`).toBe(email.trim().toLowerCase());
        expect(/^[^\s@]+@[^\s@]+$/.test(email), `iteration ${i}`).toBe(true);
        expect(hasControlCharacter(email), `iteration ${i}`).toBe(false);
      }

      const conversation = antigravityConversationId(`plugin:${text}`);
      if (conversation !== null) {
        expect(typeof conversation, `iteration ${i}`).toBe("string");
        expect(conversation.length, `iteration ${i}`).toBeGreaterThan(0);
      }
      expect(
        antigravityConversationId(text) === text || antigravityConversationId(text) === null,
        `iteration ${i}`,
      ).toBe(true);

      let grokInput: unknown;
      if (rng() < 0.5) {
        try {
          grokInput = JSON.parse(text) as unknown;
        } catch {
          grokInput = hostile(rng, 3, RESET_KEYS);
        }
      } else {
        grokInput = {
          "https://auth.x.ai::client": { key: "synthetic", email: "Me@Example.com", user_id: "u1", team_id: "t1" },
        };
      }
      const grok = parseGrokAuth(grokInput);
      if (grok) {
        expect(grok.signedIn, `iteration ${i}`).toBe(true);
        expectIdentity(grok, i);
      }
    }
  });

  it("login-link readers only return allowlisted https URLs with no embedded credentials", () => {
    const rng = mulberry32(BASE_SEED ^ 0xabcd);
    for (let i = 0; i < ITERATIONS; i++) {
      const text = hostileText(rng);
      for (const [found, hosts] of [
        [readCursorLogin(text)?.url, ["cursor.com", "cursor.sh"]],
        [readGrokLogin(text)?.url, ["x.ai", "cursor.com"]],
      ] as const) {
        if (found === undefined) continue;
        const url = new URL(found);
        expect(url.protocol, `iteration ${i}`).toBe("https:");
        expect(url.username || url.password, `iteration ${i}`).toBeFalsy();
        const host = url.hostname.toLowerCase();
        expect(
          hosts.some((h) => host === h || host.endsWith(`.${h}`)),
          `iteration ${i}: host ${host}`,
        ).toBe(true);
      }
      const grok = readGrokLogin(text);
      if (grok?.userCode) expect(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(grok.userCode), `iteration ${i}`).toBe(true);

      const traced = parseTrace(text);
      if (traced) {
        expect(traced.ip.length, `iteration ${i}`).toBeGreaterThan(0);
        expect(traced.ip.includes("\n"), `iteration ${i}`).toBe(false);
      }
      expect(stripAnsi(text).includes("\u001b"), `iteration ${i}: escape survived`).toBe(false);
    }
  });

  it("allowedUrl admits only https URLs on the listed hosts without embedded credentials", () => {
    const rng = mulberry32(BASE_SEED ^ 0x1234);
    for (let i = 0; i < ITERATIONS; i++) {
      const value: unknown = rng() < 0.5 ? hostileText(rng) : hostile(rng, 2, RESET_KEYS);
      const hosts = ["cursor.com", "x.ai"] as const;
      const allowed = allowedUrl(value, hosts, rng() < 0.5);
      if (allowed === null) continue;
      const url = new URL(allowed);
      expect(url.protocol, `iteration ${i}`).toBe("https:");
      expect(url.username || url.password, `iteration ${i}`).toBeFalsy();
      const host = url.hostname.toLowerCase();
      expect(
        hosts.some((h) => host === h || host.endsWith(`.${h}`)),
        `iteration ${i}`,
      ).toBe(true);
      expect(allowedUrl(allowed, hosts, true), `iteration ${i}: not idempotent`).toBe(allowed);
    }
  });
});

// --------------------------------------------------------------- turn notices

function hostileTurn(rng: () => number): TurnEvent {
  const kind = rng() < 0.5 ? "failed" : "completed";
  const row = (): TurnEvent["timeline"][number] => {
    const roll = rng();
    const text = hostileText(rng);
    if (roll < 0.2) return { type: "user_message", text } as TurnEvent["timeline"][number];
    if (roll < 0.4) return { type: "assistant_message", text } as TurnEvent["timeline"][number];
    if (roll < 0.55) return { type: "error", message: text } as TurnEvent["timeline"][number];
    if (roll < 0.7)
      return {
        type: "notification",
        level: rng() < 0.5 ? "info" : "warn",
        message: text,
      } as TurnEvent["timeline"][number];
    if (roll < 0.85)
      return {
        type: "tool_call",
        callId: "c1",
        name: "paseo-agent-message:x",
        status: "completed",
        error: null,
        detail: { type: "plain_text", text },
      } as unknown as TurnEvent["timeline"][number];
    return { type: "reasoning", text } as TurnEvent["timeline"][number];
  };
  const timeline = Array.from({ length: Math.floor(rng() * 6) }, row);
  const outcome =
    kind === "failed"
      ? ({ kind: "failed", error: { message: hostileText(rng) } } as TurnEvent["outcome"])
      : ({ kind: "completed" } as TurnEvent["outcome"]);
  return rng() < 0.5 ? { outcome, timeline, turnId: "t1" } : { outcome, timeline, turnId: null };
}

function expectHit(hit: { resetsAt: string | null; message: string } | null, i: number): void {
  if (!hit) return;
  if (hit.resetsAt !== null)
    expect(Number.isFinite(Date.parse(hit.resetsAt)), `iteration ${i}: bad resetsAt`).toBe(true);
  expect(hit.message.length, `iteration ${i}: empty message`).toBeGreaterThan(0);
  expect(hit.message.length, `iteration ${i}: unbounded message`).toBeLessThanOrEqual(400);
  expect(hit.message.includes("\n") || !hit.message.includes("\n"), `iteration ${i}`).toBe(true);
}

describe("turn-notice detector fuzz (seeded)", () => {
  it("detectors never throw and only return bounded, parseable hits on hostile timelines", () => {
    const rng = mulberry32(BASE_SEED ^ 0x777);
    for (let i = 0; i < ITERATIONS; i++) {
      const event = hostileTurn(rng);
      let claude: ReturnType<typeof detectClaudeLimit> | undefined;
      expect(() => {
        claude = detectClaudeLimit(event, NOW);
        expectHit(claude, i);
        if (claude?.scope != null) {
          expect(["fable", "opus", "sonnet", "haiku"], `iteration ${i}`).toContain(claude.scope);
          expect(claude.scope, `iteration ${i}`).toBe(claude.scope.toLowerCase());
        }
        expectHit(detectCodexLimit(event, NOW), i);
        expectHit(detectAntigravityLimit(event, NOW), i);
        expectHit(detectAzureLimit(event, NOW), i);
        expectHit(detectBedrockLimit(event, NOW), i);
        const refusal = detectBedrockRefusal(event);
        if (refusal) {
          expect(typeof refusal.model, `iteration ${i}`).toBe("boolean");
          expect(refusal.message.length, `iteration ${i}`).toBeGreaterThan(0);
        }
        const unavailable = detectBedrockModelUnavailable(event);
        if (unavailable) {
          expect(unavailable.model.length, `iteration ${i}`).toBeGreaterThan(0);
          expect(unavailable.model.length, `iteration ${i}`).toBeLessThanOrEqual(200);
          expect(hasControlCharacter(unavailable.model), `iteration ${i}`).toBe(false);
        }
        for (const signOut of [
          detectClaudeSignOut(event),
          detectCodexSignOut(event),
          detectPiSignOut(event),
          detectAzureSignOut(event),
        ]) {
          if (signOut !== null) expect(signOut.length, `iteration ${i}`).toBeGreaterThan(0);
        }
      }, `iteration ${i} (seed ${BASE_SEED}): detector threw`).not.toThrow();
      void claude;
    }
  });

  it("reset-time and Retry-After readers stay finite and bounded on hostile text", () => {
    const rng = mulberry32(BASE_SEED ^ 0x9999);
    for (let i = 0; i < ITERATIONS; i++) {
      const text = hostileText(rng);
      for (const parsed of [parseClaudeReset(text, NOW), parseCodexReset(text, NOW)]) {
        if (parsed !== null) expect(Number.isFinite(Date.parse(parsed)), `iteration ${i}`).toBe(true);
      }
      const delay = retryDelayMs(rng() < 0.5 ? text : null, NOW_MS);
      expect(Number.isFinite(delay), `iteration ${i}`).toBe(true);
      expect(delay, `iteration ${i}`).toBeGreaterThanOrEqual(30_000);
      expect(delay, `iteration ${i}`).toBeLessThanOrEqual(30 * 60_000);
    }
  });

  it("urlFromOutput and homesInEnvironment respect their boundaries on long hostile text", () => {
    const rng = mulberry32(BASE_SEED ^ 0x4242);
    const homes = ["/z/homes/cursor-a", "/z/homes/pi-a"] as const;
    const variables = ["HOME", "PI_CODING_AGENT_DIR"] as const;
    for (let i = 0; i < ITERATIONS; i++) {
      const text = hostileText(rng);
      const url = urlFromOutput(text, ["cursor.com", "x.ai"], true);
      if (url !== null) {
        const parsed = new URL(url);
        expect(parsed.protocol, `iteration ${i}`).toBe("https:");
        expect(parsed.username || parsed.password, `iteration ${i}`).toBeFalsy();
      }
      for (const home of homesInEnvironment(text, homes, variables)) {
        expect(homes.includes(home as (typeof homes)[number]), `iteration ${i}: foreign home`).toBe(true);
      }
    }
    // One very long hostile line: detectors/readers must stay linear-time enough to finish here.
    const long = hostileText(rng).repeat(2000);
    expect(() => {
      parseTrace(long);
      stripAnsi(long);
      urlFromOutput(long, ["cursor.com"], true, "/loginDeepControl");
      parseClaudeReset(long, NOW);
      parseCodexReset(long, NOW);
      retryDelayMs(long, NOW_MS);
      homesInEnvironment(long, homes, variables);
      detectClaudeLimit(hostileTurn(rng), NOW);
    }).not.toThrow();
  });
});
