import { describe, expect, it } from "vitest";
import { HIDDEN } from "../../shared/model";
import { bypassesProxy, maskProxy, normalizeProxy, withoutClaudeDomains } from "../storage/proxy-env";
import { describeError } from "../storage/redact";
import { intEnv, mulberry32 } from "../testing/fuzz.test-support";

/**
 * Seeded fuzz test for the proxy and no-proxy parsers: `normalizeProxy` (the proxy a user types;
 * its canonical form is stored and used to connect), `maskProxy` (the form shown in the UI and
 * logs, where a leak shows the password), `bypassesProxy` and `withoutClaudeDomains` (host patterns
 * in `no_proxy` text from the environment, settings files and other programs), and `describeError`
 * (CLI stderr goes through it into logs and timelines). A seeded PRNG (mulberry32) mutates valid
 * samples and raw text.
 *
 * For every input: masked output never has the password (raw, percent-decoded, or a part of it
 * split at `:` or `/`) or a lone username that is a token. `normalizeProxy` either rejects with a
 * fixed error text or returns an http(s) URL that normalizes to itself, with no path, query,
 * fragment, spaces, control characters or masked password. Once Claude's domains are taken out of a
 * no-proxy list, those hosts no longer bypass the proxy. `describeError` returns one line with no
 * terminal controls and no planted secret. Set FUZZ_SEED to replay a case.
 */

const BASE_SEED = intEnv("FUZZ_SEED", 0x5eed);
const ITERATIONS = intEnv("FUZZ_ITERATIONS", 500);

const PASSWORD = "s3cr3tZZZ9";
const TOKEN = "tokZZZ9plain";

const PROXY_FRAGMENTS = [
  "http://",
  "https://",
  "socks5://",
  "user",
  TOKEN,
  `user:${PASSWORD}@`,
  `${TOKEN}@`,
  `:${PASSWORD}@`,
  "p%40ssZZZ9",
  "sec%3AretZZZ9",
  "%FF%zz",
  "proxy.example",
  "127.0.0.1:7890",
  "proxy.example:8443",
  "[::1]:8080",
  "xn--mnchen-3ya.example",
  "münchen.example",
  "/path",
  "?x=1",
  "#frag",
  " ",
  "\t",
  "\n",
  "\u0000",
  "\u001b[31m",
  "💥",
  "\uD800",
  "../escape",
  "a".repeat(120),
];

const VALID_PROXIES = [
  "http://127.0.0.1:7890",
  `http://user:${PASSWORD}@proxy.example:8443`,
  "https://user:p%40ssZZZ9@proxy.example:8443",
  "http://Proxy.Example",
];

function hostileProxyText(rng: () => number): string {
  let text = Array.from(
    { length: Math.floor(rng() * 8) },
    () => PROXY_FRAGMENTS[Math.floor(rng() * PROXY_FRAGMENTS.length)],
  ).join(rng() < 0.5 ? "" : rng() < 0.5 ? " " : "");
  if (rng() < 0.4) {
    const seed = VALID_PROXIES[Math.floor(rng() * VALID_PROXIES.length)] as string;
    const at = Math.floor(rng() * (seed.length + 1));
    const replacement = PROXY_FRAGMENTS[Math.floor(rng() * PROXY_FRAGMENTS.length)] as string;
    text = rng() < 0.5 ? seed.slice(0, at) + replacement + seed.slice(at) : seed.slice(0, at) + seed.slice(at + 1);
  }
  return text;
}

function fragmentsOf(value: string): string[] {
  const decoded = (() => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  })();
  return [value, decoded, ...decoded.split(/[@:/]/)].filter((part) => part.length >= 4);
}

function expectNoSecret(output: string, secrets: readonly string[], i: number): void {
  for (const secret of secrets)
    for (const fragment of fragmentsOf(secret))
      expect(output.includes(fragment), `iteration ${i}: secret fragment ${JSON.stringify(fragment)} survived`).toBe(
        false,
      );
}

const NO_PROXY_ENTRIES = [
  "*",
  "*:443",
  "*:8443",
  "*.anthropic.com",
  ".anthropic.com",
  "anthropic.com",
  "anthropic.com.",
  "api.anthropic.com:443",
  "api.anthropic.com:8443",
  "api.anthropic.com.",
  "sub.api.anthropic.com",
  "*.claude.ai",
  "claude.com",
  "downloads.claude.ai",
  "*.com",
  ".com",
  "com",
  "corp.example",
  "localhost",
  "::1",
  "[::1]",
  "[::1]:8080",
  "127.0.0.1",
  "10.0.0.0/8",
  "*.*",
  ".*",
  "*.*:443",
  ".*:443",
  "xn--mnchen-3ya.example.com",
  "münchen.example.com",
  "cafe\u0301.example.com",
  "notanthropic.com",
  "ANTHROPIC.COM",
  "",
  " ",
  "💥",
  "x".repeat(80),
];

const CLAUDE_TARGETS = [
  "https://api.anthropic.com/api/oauth/usage",
  "https://anthropic.com/",
  "https://claude.ai/",
  "https://downloads.claude.ai/update",
  "https://sub.api.anthropic.com/",
];

function hostileNoProxy(rng: () => number): string {
  return Array.from(
    { length: Math.floor(rng() * 6) },
    () => NO_PROXY_ENTRIES[Math.floor(rng() * NO_PROXY_ENTRIES.length)],
  )
    .filter((entry) => entry !== "")
    .join(rng() < 0.7 ? "," : rng() < 0.5 ? ", " : " ");
}

describe("proxy text parser fuzz (seeded)", () => {
  it("maskProxy never shows a planted password or lone token", () => {
    const rng = mulberry32(BASE_SEED ^ 0x9901);
    for (let i = 0; i < ITERATIONS; i++) {
      const text = hostileProxyText(rng);
      let masked: string | undefined;
      expect(() => {
        masked = maskProxy(text);
      }, `iteration ${i} (seed ${BASE_SEED}): threw`).not.toThrow();
      if (masked === undefined) throw new Error(`iteration ${i}: no output`);
      // Masking a masked proxy again changes nothing. That holds for valid proxies only: text
      // `URL` can't parse becomes `•••@tail`, which isn't a proxy, and the checks below cover it.
      // A password or lone token where credentials go must never survive, whatever scheme, host
      // or suffix is around it. The same text anywhere else isn't a credential, so it isn't checked.
      const scheme = ["http://", "https://", "socks5://", ""][Math.floor(rng() * 4)] as string;
      const password = [PASSWORD, "p%40ssZZZ9", "sec%3AretZZZ9"][Math.floor(rng() * 3)] as string;
      const host = ["proxy.example", "proxy.example:8443", "127.0.0.1:7890", "[::1]:8080", "xn--mnchen-3ya.example"][
        Math.floor(rng() * 5)
      ] as string;
      const suffix = ["", "/path", "?x=1", "#frag", " garbage"][Math.floor(rng() * 5)] as string;
      expectNoSecret(maskProxy(`${scheme}user:${password}@${host}${suffix}`), [password], i);
      expectNoSecret(maskProxy(`${scheme}${TOKEN}@${host}${suffix}`), [TOKEN], i);
    }
  });

  it("normalizeProxy accepts only idempotent canonical http(s) proxies with no path/query/fragment", () => {
    const rng = mulberry32(BASE_SEED ^ 0x9902);
    let accepted = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      const text = hostileProxyText(rng);
      let normalized: string | undefined;
      try {
        normalized = normalizeProxy(text);
      } catch (error) {
        // Fixed wording only: the thrown message must never echo the typed candidate.
        expect(
          /proxy|proxies|URL|host|full/.test((error as Error).message),
          `iteration ${i}: unexpected error wording`,
        ).toBe(true);
        expectNoSecret((error as Error).message, [PASSWORD, TOKEN], i);
        continue;
      }
      accepted++;
      const url = new URL(normalized);
      expect(["http:", "https:"].includes(url.protocol), `iteration ${i}`).toBe(true);
      expect(url.pathname === "/" || url.pathname === "", `iteration ${i}`).toBe(true);
      expect(url.search || url.hash, `iteration ${i}`).toBeFalsy();
      expect(url.hostname.length, `iteration ${i}`).toBeGreaterThan(0);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting a canonical proxy holds no controls.
      expect(/[\s\u0000-\u001f\u007f]/.test(normalized), `iteration ${i}: space/control in canonical proxy`).toBe(
        false,
      );
      expect(normalized.includes(HIDDEN), `iteration ${i}: masked password accepted`).toBe(false);
      expect(normalizeProxy(normalized), `iteration ${i}: not idempotent`).toBe(normalized);
      expectNoSecret(maskProxy(normalized), [PASSWORD], i);
    }
    expect(accepted, "harness never accepted a proxy").toBeGreaterThan(10);
  });

  it("withoutClaudeDomains really removes the Claude bypass, and bypassesProxy never throws on a valid target", () => {
    const rng = mulberry32(BASE_SEED ^ 0x9903);
    for (let i = 0; i < ITERATIONS; i++) {
      const list = hostileNoProxy(rng);
      let stripped: string | undefined;
      expect(() => {
        stripped = withoutClaudeDomains(list);
      }, `iteration ${i} (seed ${BASE_SEED}): threw`).not.toThrow();
      if (stripped === undefined) throw new Error(`iteration ${i}: no output`);
      for (const target of CLAUDE_TARGETS)
        expect(
          bypassesProxy(stripped || null, target),
          `iteration ${i}: still bypasses ${target} via ${JSON.stringify(list)} -> ${JSON.stringify(stripped)}`,
        ).toBe(false);
      // Non-Claude entries that named a concrete host keep bypassing their target after the strip.
      expect(bypassesProxy("corp.example", "https://corp.example/"), `iteration ${i}`).toBe(true);
      expect(
        bypassesProxy(stripped ? `${stripped},corp.example` : "corp.example", "https://corp.example/"),
        `iteration ${i}: corp entry lost`,
      ).toBe(true);
      // Empty / garbage targets are the caller's contract (URL throws); a valid target never throws.
      expect(() => bypassesProxy(list, "https://api.anthropic.com/")).not.toThrow();
    }
  });

  it("describeError stays one line and control-free on hostile error text", () => {
    const rng = mulberry32(BASE_SEED ^ 0x9904);
    for (let i = 0; i < ITERATIONS; i++) {
      const text = `${hostileProxyText(rng)} ${hostileNoProxy(rng)}`;
      let out: string | undefined;
      expect(() => {
        out = describeError(new Error(text), "/Users/ada");
      }, `iteration ${i} (seed ${BASE_SEED}): threw`).not.toThrow();
      if (out === undefined) throw new Error(`iteration ${i}: no output`);
      expect(out.includes("\n") || out.includes("\r"), `iteration ${i}: not one line`).toBe(false);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting log text carries no terminal controls.
      expect(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(out), `iteration ${i}: terminal control survived`).toBe(
        false,
      );
    }
    // describeError also gets very long lines from CLI stderr.
    const long = hostileProxyText(rng).repeat(20);
    expect(() => describeError(long)).not.toThrow();
  });

  it("describeError masks credential-shaped proxy passwords it is handed", () => {
    const rng = mulberry32(BASE_SEED ^ 0x9905);
    for (let i = 0; i < ITERATIONS; i++) {
      const password = [PASSWORD, "p%40ssZZZ9"][Math.floor(rng() * 2)] as string;
      const scheme = ["http://", "https://", ""][Math.floor(rng() * 3)] as string;
      const out = describeError(`failed ${scheme}user:${password}@proxy.example:8443 refused`);
      // Direct expect too: the helper's assertions live one call deep, which the
      // useExpect lint (correctly) cannot see into; this pins the whole-password case here.
      expect(out.includes(password), `iteration ${i}: password survived describeError`).toBe(false);
      expectNoSecret(out, [password], i);
      expect(out.endsWith("refused")).toBe(true);
    }
  });
});
