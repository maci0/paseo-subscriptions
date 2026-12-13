import { describe, expect, it } from "vitest";
import { azureConfigToml } from "./account-files";
import { familiesFromConfig } from "../providers/families";
import { FAMILIES, type Family } from "../../shared/model";

/**
 * Seeded structure-aware fuzz harnesses for the two config-file parsers not covered by
 * `parsers.fuzz.test.ts` / `cli-parsers.fuzz.test.ts` / `state.fuzz.test.ts`: the shared
 * Codex `config.toml` rewritten per Azure account (`azureConfigToml` — a line scanner whose
 * scrub must leave exactly one `zerosub_azure` provider definition) and Paseo's
 * `config.json` providers map (`familiesFromConfig` — decides which provider entries route
 * to an account home). Both read files another program owns and may hand-edit. Generation
 * is a deterministic PRNG (mulberry32) over schema-shaped seeds mutated per iteration; no
 * fast-check/jsfuzz dependency exists in this repo. Invariants on every input: never throws,
 * the generated TOML carries one top-level `model_provider` and one provider table on the
 * configured endpoint with no duplicate definition of it, non-Azure content survives, and
 * re-running on generated output is a fixed point; routing maps only ever name known
 * families, never route a sandbox-wrapped custom entry or one carrying its family's own
 * credentials, and never throw. Set FUZZ_SEED to replay a case.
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
const ITERATIONS = intEnv("FUZZ_ITERATIONS", 500);
const ENDPOINT = "https://res.openai.azure.com/openai/v1";

// ---------------------------------------------------------------- azureConfigToml

// Fragments are whole values/tables, so generated shared configs stay shape-valid TOML even
// when shuffled: what the scrub may drop is its own provider's definition, nothing else.
const TOML_FRAGMENTS: string[][] = [
  ['model = "gpt-5"'],
  ['model_provider = "openai"'],
  ['model_provider="zerosub_azure"'],
  ["# comment"],
  [""],
  ["[profiles.fast]", 'model_provider = "profile-own"'],
  ["[model_providers]", 'zerosub_azure = { name = "stale", base_url = "https://stale.invalid" }'],
  ["[model_providers]", 'zerosub_azure.name = "stale"', 'zerosub_azure.base_url = "https://stale.invalid"'],
  ["[model_providers]", '"zerosub_azure" = { name = "stale" }', 'other = { name = "keep" }'],
  ["[model_providers.zerosub_azure]", 'base_url = "https://stale.invalid"'],
  ["[model_providers.zerosub_azure.http_headers]", 'x = "y"'],
  ["[model_providers.other]", 'base_url = "https://other.invalid"'],
  ["arr = [", '  "an-entry",', "]"],
  ['instructions = """', "[not.a.table]", 'model_provider = "in-string"', '"""'],
  ['weird = "a ] # [ b"'],
  ["[tools]", "web_search = true"],
  ['model_providers.zerosub_azure.base_url = "https://stale.invalid"'],
  ["💥 \uD800 trailing"],
  ["x".repeat(300)],
];

function hostileToml(rng: () => number, mangle: boolean): string {
  let text = Array.from({ length: 3 + Math.floor(rng() * 12) }, () => [
    ...(TOML_FRAGMENTS[Math.floor(rng() * TOML_FRAGMENTS.length)] as string[]),
  ])
    .flat()
    .join("\n");
  // Mangled inputs (one character replaced or deleted) may no longer be valid TOML at all, which
  // already makes Codex reject the shared file; the scrub only guarantees no-throw there.
  if (mangle && text.length > 0) {
    const at = Math.floor(rng() * text.length);
    text = rng() < 0.5 ? `${text.slice(0, at)}x${text.slice(at + 1)}` : text.slice(0, at) + text.slice(at + 1);
  }
  return text;
}

const AZURE_SEGMENT = String.raw`(?:"zerosub_azure"|'zerosub_azure'|zerosub_azure)`;
const AZURE_HEADER_RE = new RegExp(String.raw`^\s*\[\[?\s*model_providers\s*\.\s*${AZURE_SEGMENT}(?:\s*\.\s*|\s*)`);

/**
 * What the scrub contract promises, read back from generated TOML: definitions of the
 * `zerosub_azure` provider and top-level `model_provider` lines, ignoring lines inside
 * multi-line strings and arrays (which the scrub preserves verbatim).
 */
function scanGenerated(toml: string): { definitions: string[]; topProviders: number; staleBaseUrls: number } {
  const definitions: string[] = [];
  let topProviders = 0;
  let staleBaseUrls = 0;
  let inString = false;
  let depth = 0;
  let table = "";
  let sawTable = false;
  for (const line of toml.split("\n")) {
    if (inString) {
      if (line.includes('"""')) inString = false;
      continue;
    }
    if (depth > 0) {
      depth = Math.max(0, depth + (line.match(/\[/g)?.length ?? 0) - (line.match(/\]/g)?.length ?? 0));
      continue;
    }
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line);
    if (header?.[1]) {
      sawTable = true;
      table = header[1].trim();
      if (AZURE_HEADER_RE.test(line)) definitions.push(line);
      continue;
    }
    // A line opening a multi-line string or array is a value: still count it, then step over
    // the lines it spans (the scrub preserves them verbatim).
    if (line.includes('"""')) {
      inString = true;
      if (!sawTable && /^model_provider\s*=/.test(line)) topProviders++;
      if (/^\s*base_url\s*=\s*"https:\/\/stale\.invalid"/.test(line)) staleBaseUrls++;
      continue;
    }
    depth = Math.max(0, (line.match(/\[/g)?.length ?? 0) - (line.match(/\]/g)?.length ?? 0));
    if (!sawTable && /^model_provider\s*=/.test(line)) topProviders++;
    if (/^\s*base_url\s*=\s*"https:\/\/stale\.invalid"/.test(line)) staleBaseUrls++;
    const azureKey = new RegExp(String.raw`^\s*${AZURE_SEGMENT}\s*(?:[.=]|$)`).test(line);
    if (/^model_providers$/.test(table) && azureKey) definitions.push(line);
    else if (!sawTable && new RegExp(String.raw`^\s*model_providers\s*\.\s*${AZURE_SEGMENT}\s*[.=]`).test(line))
      definitions.push(line);
  }
  return { definitions, topProviders, staleBaseUrls };
}

describe("azure config.toml rewrite fuzz (seeded)", () => {
  it("never throws and leaves exactly one zerosub_azure definition on the configured endpoint", () => {
    const rng = mulberry32(BASE_SEED);
    for (let i = 0; i < ITERATIONS; i++) {
      const shared = hostileToml(rng, false);
      let out: string | undefined;
      expect(() => {
        out = azureConfigToml(shared, ENDPOINT);
      }, `iteration ${i} (seed ${BASE_SEED}): threw`).not.toThrow();
      if (out === undefined) throw new Error(`iteration ${i}: no output`);
      const scanned = scanGenerated(out);
      expect(scanned.definitions, `iteration ${i}: definitions ${JSON.stringify(scanned.definitions)}`).toEqual([
        "[model_providers.zerosub_azure]",
      ]);
      expect(scanned.topProviders, `iteration ${i}: top-level model_provider count`).toBe(1);
      expect(scanned.staleBaseUrls, `iteration ${i}: stale base_url survived`).toBe(0);
      expect(out, `iteration ${i}: endpoint`).toContain(`base_url = ${JSON.stringify(ENDPOINT)}`);
      // Rewriting generated output is a fixed point (syncAzureConfig writes only on change).
      expect(azureConfigToml(out, ENDPOINT), `iteration ${i}: not idempotent`).toBe(out);
      expect(({} as Record<string, unknown>).polluted, `iteration ${i}: prototype polluted`).toBeUndefined();
    }
  });

  it("never throws on mangled (no longer valid TOML) shared configs", () => {
    const rng = mulberry32(BASE_SEED ^ 0xc0ffee);
    for (let i = 0; i < ITERATIONS; i++) {
      const shared = hostileToml(rng, true);
      let out: string | undefined;
      expect(() => {
        out = azureConfigToml(shared, ENDPOINT);
      }, `iteration ${i} (seed ${BASE_SEED}): threw`).not.toThrow();
      if (out === undefined) throw new Error(`iteration ${i}: no output`);
      expect(out, `iteration ${i}: endpoint`).toContain(`base_url = ${JSON.stringify(ENDPOINT)}`);
      // No idempotence here: a mangled multi-line string may leave the scanner inside it on a
      // re-run, and the shared file is invalid TOML either way. The scrub's contract (above)
      // covers configs that are still parseable.
    }
  });

  it("keeps non-Azure blocks placed after a stale Azure table", () => {
    const rng = mulberry32(BASE_SEED ^ 0xbeef);
    // Each block opens with its own header (or finishes its value on one line), so whatever the
    // shuffle, every non-Azure block must survive the stale table that precedes them all, and
    // nothing of the stale table may remain.
    const blocks = [
      ["[model_providers.other]", 'base_url = "https://other.invalid"'],
      ["[profiles.fast]", 'model_provider = "profile-own"'],
      ["[tools]", 'x = "keep-me"', "web_search = true"],
      ["[notes]", 'instructions = """', "[not.a.table]", '"""', 'after = "keep-after"'],
      ["[lists]", "arr = [", '"a",', "]", 'after = "keep-list"'],
    ];
    for (let i = 0; i < ITERATIONS; i++) {
      const shuffled = [...blocks].sort(() => rng() - 0.5);
      const azure = ["[model_providers.zerosub_azure]", 'base_url = "https://stale.invalid"'];
      const shared = [...azure, ...shuffled.flat()].join("\n");
      const out = azureConfigToml(shared, ENDPOINT);
      expect(out, `iteration ${i}`).toContain("https://other.invalid");
      expect(out, `iteration ${i}`).toContain('"profile-own"');
      expect(out, `iteration ${i}`).toContain('"keep-me"');
      expect(out, `iteration ${i}`).toContain("[not.a.table]");
      expect(out, `iteration ${i}`).toContain('"keep-after"');
      expect(out, `iteration ${i}`).toContain('"keep-list"');
      expect(out, `iteration ${i}: stale`).not.toContain("https://stale.invalid");
    }
  });
});

// --------------------------------------------------------------- familiesFromConfig

const FAMILY_SET = new Set<string>(FAMILIES);
const HOSTS = ["claude", "codex", "pi", "grok", "cursor", "antigravity", "nope", ""] as const;
const OWN_AUTH: Partial<Record<Family, string>> = {
  claude: "ANTHROPIC_API_KEY",
  codex: "OPENAI_API_KEY",
  pi: "PI_CODING_AGENT_DIR",
  grok: "XAI_API_KEY",
  cursor: "CURSOR_API_KEY",
  antigravity: "GEMINI_API_KEY",
};
const BINARIES: Record<string, string[][]> = {
  grok: [
    ["grok", "agent", "stdio"],
    ["/usr/bin/grok-1.2", "x", "agent", "stdio"],
    ["grok", "agent"],
  ],
  cursor: [
    ["cursor-agent", "acp"],
    ["cursor-agent", "--api-key=k", "acp"],
    ["agent", "acp"],
  ],
  antigravity: [["agy", "acp"], ["agy", "--gemini-dir=/x", "acp"], ["agy"]],
};
const SCALARS: unknown[] = [
  undefined,
  null,
  true,
  false,
  0,
  1,
  "",
  "x",
  [],
  ["sandbox-run"],
  ["/bin/sandbox-run", "agent"],
];

function hostileProviders(rng: () => number): Record<string, unknown> | undefined {
  if (rng() < 0.08) return undefined;
  const providers: Record<string, unknown> = {};
  const ids = ["claude", "codex", "pi", "grok", "cursor", "antigravity", "work", "sandboxed", "odd", "__proto__"];
  for (let i = 0, count = Math.floor(rng() * 5); i < count; i++) {
    const id = ids[Math.floor(rng() * ids.length)] as string;
    const family = HOSTS[Math.floor(rng() * HOSTS.length)] as string;
    const entry: Record<string, unknown> = {};
    if (rng() < 0.7) entry.extends = rng() < 0.15 ? "acp" : family;
    if (rng() < 0.2) entry.enabled = rng() < 0.5;
    if (rng() < 0.5) {
      const bin = BINARIES[family];
      entry.command =
        bin && rng() < 0.7
          ? [...(bin[Math.floor(rng() * bin.length)] as string[])]
          : SCALARS[Math.floor(rng() * SCALARS.length)];
    }
    if (rng() < 0.5) {
      const env: Record<string, unknown> = {};
      const key = OWN_AUTH[family as Family];
      if (key && rng() < 0.7) env[key] = rng() < 0.5 ? "" : "synthetic";
      env.HOME = rng() < 0.5 ? "" : "/home/me";
      entry.env = env;
    }
    providers[id] = rng() < 0.1 ? SCALARS[Math.floor(rng() * SCALARS.length)] : entry;
  }
  return providers;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

describe("provider families routing fuzz (seeded)", () => {
  it("never throws and only routes known families, sandbox-free customs and own-auth-free entries", () => {
    const rng = mulberry32(BASE_SEED ^ 0xf00d);
    for (let i = 0; i < ITERATIONS; i++) {
      const providers = hostileProviders(rng);
      let out: Record<string, Family> | undefined;
      expect(() => {
        out = familiesFromConfig(providers);
      }, `iteration ${i} (seed ${BASE_SEED}): threw`).not.toThrow();
      if (!out) throw new Error(`iteration ${i}: no routing map`);
      for (const [id, family] of Object.entries(out)) {
        expect(FAMILY_SET.has(family), `iteration ${i}: unknown family for ${id}`).toBe(true);
        const record = asRecord(providers?.[id]);
        const env = asRecord(record?.env);
        const ownKey = OWN_AUTH[family];
        if (ownKey && env)
          expect(
            typeof env[ownKey] === "string" && env[ownKey] !== "",
            `iteration ${i}: own-auth routed for ${id}`,
          ).toBe(false);
        // The sandbox exclusion guards custom profiles; a built-in provider id names the
        // provider Paseo itself runs, so its own command is not the plugin's to judge.
        if (!FAMILY_SET.has(id) && Array.isArray(record?.command) && typeof record.command[0] === "string")
          expect((record.command[0] as string).split("/").pop(), `iteration ${i}: sandbox routed for ${id}`).not.toBe(
            "sandbox-run",
          );
      }
      expect(familiesFromConfig(providers), `iteration ${i}`).toEqual(out);
      expect(({} as Record<string, unknown>).polluted, `iteration ${i}: prototype polluted`).toBeUndefined();
    }
  });

  it("does not route a sandbox-wrapped or own-auth custom entry however it is spelled", () => {
    const rng = mulberry32(BASE_SEED ^ 0xabcd);
    for (let i = 0; i < ITERATIONS; i++) {
      const family = FAMILIES[Math.floor(rng() * FAMILIES.length)] as Family;
      const providers: Record<string, unknown> = {
        probe: { extends: family, command: ["/x/bin/sandbox-run", "agent", family] },
      };
      expect(familiesFromConfig(providers).probe, `iteration ${i}`).toBeUndefined();
      const key = OWN_AUTH[family];
      if (key) {
        providers.probe = { extends: family, env: { [key]: "synthetic" } };
        expect(familiesFromConfig(providers).probe, `iteration ${i}`).toBeUndefined();
        providers.probe = { extends: family, env: { [key]: "" } };
        expect(familiesFromConfig(providers).probe, `iteration ${i}`).toBe(family);
      }
    }
  });
});
