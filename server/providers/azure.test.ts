import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApiMonth, estimateApiCost, totalTokens } from "../../shared/model";
import { required } from "../../shared/required.test-support";
import { azureConfigToml, azureKeyEnv, syncAzureConfig } from "../storage/account-files";
import { ApiUsageStore, addApiTokens, currentMonth, tokenDelta } from "../usage/api-usage";
import type { TurnEvent } from "./adapter";
import {
  azureIdentity,
  checkAzureKey,
  findRollout,
  normalizeAzureEndpoint,
  readRollout,
  writeAzureAccount,
} from "./azure";
import { CodexAdapter } from "./codex";
import { AZURE_QUOTA_MS, AZURE_RATE_LIMIT_MS, detectAzureLimit, detectAzureSignOut } from "./limits";

const ENDPOINT = "https://example-resource.openai.azure.com/openai/v1";
const KEY = "azure-test-key-0123456789abcdef";

function failed(message: string): TurnEvent {
  return { outcome: { kind: "failed", error: { message } }, timeline: [], turnId: "turn-1" };
}

/** The top-level part of a TOML file: everything before its first table header. */
function topLevel(toml: string): string {
  const header = toml.search(/^\s*\[/m);
  return header < 0 ? toml : toml.slice(0, header);
}

describe("azureIdentity", () => {
  it("hashes an NFD endpoint and key as their NFC twins", () => {
    expect(azureIdentity("https://gw.example.com/cafe\u0301/v1", "ke\u0301y")).toBe(
      azureIdentity("https://gw.example.com/caf\u00e9/v1", "k\u00e9y"),
    );
  });
});
describe("azureConfigToml", () => {
  it("sets the provider on an empty shared config", () => {
    const toml = azureConfigToml("", ENDPOINT);
    expect(topLevel(toml)).toMatch(/^model_provider = "zerosub_azure"$/m);
    expect(toml).toContain('[model_providers.zerosub_azure]\nname = "Azure OpenAI"\n');
    expect(toml).toContain(`base_url = "${ENDPOINT}"`);
    expect(toml).toContain(`env_key = "${azureKeyEnv(ENDPOINT)}"`);
    expect(toml).toContain('wire_api = "responses"');
    expect(toml).not.toContain(KEY);
  });

  it("keeps the shared settings and tables, with model_provider before the first table", () => {
    const shared = [
      'model = "gpt-5.1-codex"',
      'approval_policy = "on-request"',
      "",
      "[mcp_servers.docs]",
      'command = "docs-mcp"',
      "",
      '[projects."/home/me/app"]',
      'trust_level = "trusted"',
    ].join("\n");
    const toml = azureConfigToml(shared, ENDPOINT);
    const top = topLevel(toml);
    expect(top).toContain('model_provider = "zerosub_azure"');
    expect(top).toContain('model = "gpt-5.1-codex"');
    expect(toml).toContain('[mcp_servers.docs]\ncommand = "docs-mcp"');
    expect(toml).toContain('[projects."/home/me/app"]\ntrust_level = "trusted"');
    expect(toml.indexOf("[model_providers.zerosub_azure]")).toBeGreaterThan(toml.indexOf("trust_level"));
    expect(toml.trimEnd().endsWith('wire_api = "responses"')).toBe(true);
  });

  it("overrides a top-level model_provider but leaves a profile's", () => {
    const shared = ['model_provider = "openai"', "", "[profiles.fast]", 'model_provider = "ollama"'].join("\n");
    const toml = azureConfigToml(shared, ENDPOINT);
    expect(toml.match(/^model_provider = /gm)).toHaveLength(2);
    expect(topLevel(toml)).not.toContain('"openai"');
    expect(toml).toContain('[profiles.fast]\nmodel_provider = "ollama"');
  });

  it("replaces an earlier zerosub_azure table and dotted keys, not other providers", () => {
    const shared = [
      'model_providers.zerosub_azure.base_url = "https://old.example.com"',
      "",
      "[model_providers.zerosub_azure]",
      'base_url = "https://stale.example.com"',
      "",
      '[model_providers."zerosub_azure".http_headers]',
      'x = "y"',
      "",
      "[model_providers.other]",
      'base_url = "https://other.example.com"',
    ].join("\n");
    const toml = azureConfigToml(shared, ENDPOINT);
    expect(toml).not.toContain("old.example.com");
    expect(toml).not.toContain("stale.example.com");
    expect(toml).not.toContain("http_headers");
    expect(toml).toContain('[model_providers.other]\nbase_url = "https://other.example.com"');
    expect(toml.match(/\[model_providers\.zerosub_azure\]/g)).toHaveLength(1);
  });

  it("matches TOML key boundaries without changing quoted names or table scope", () => {
    const shared = [
      'model_providers . "zerosub_azure" . base_url = "stale"',
      '[model_providers."zero sub_azure"]',
      'base_url = "different provider"',
      '[profiles."with # and ]"]',
      'model_provider = "other"',
    ].join("\n");
    const toml = azureConfigToml(shared, ENDPOINT);
    expect(toml).not.toContain('"stale"');
    expect(toml).toContain('[model_providers."zero sub_azure"]\nbase_url = "different provider"');
    expect(toml).toContain('[profiles."with # and ]"]\nmodel_provider = "other"');
  });

  it("leaves out a byte order mark, which TOML only allows at the start of a file", () => {
    for (const shared of ['\uFEFFmodel = "gpt-5"\n', "\uFEFF[tools]\nweb_search = true\n"])
      expect(azureConfigToml(shared, ENDPOINT)).toBe(azureConfigToml(shared.slice(1), ENDPOINT));
  });

  it("isn't fooled by multi-line strings and arrays that look like headers or keys", () => {
    const shared = [
      'instructions = """',
      "[not.a.table]",
      String.raw`escaped triple quote \"""`,
      'model_provider = "inside a string"',
      '"""',
      "notify = [",
      '  "a",',
      '  ["b"]',
      "]",
      'model_provider = "openai" # trailing comment',
      "[tools]",
      "web_search = true",
    ].join("\n");
    const toml = azureConfigToml(shared, ENDPOINT);
    expect(toml).toContain(
      `[not.a.table]\n${String.raw`escaped triple quote \"""`}\nmodel_provider = "inside a string"\n"""`,
    );
    expect(toml).toContain('notify = [\n  "a",\n  ["b"]\n]');
    expect(toml).not.toContain('"openai"');
    expect(toml).toContain("[tools]\nweb_search = true");
  });
});

describe("syncAzureConfig", () => {
  let root: string;
  const saved = process.env.CODEX_HOME;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "zerosub-azure-"));
    process.env.CODEX_HOME = join(root, "codex");
    await mkdir(process.env.CODEX_HOME, { recursive: true });
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
    await rm(root, { recursive: true, force: true });
  });

  it("replaces a link to the shared config with a file of its own, and follows the shared one", async () => {
    const shared = join(root, "codex", "config.toml");
    await writeFile(shared, 'model = "gpt-5"\n');
    const home = join(root, "home");
    await writeAzureAccount(home, { endpoint: ENDPOINT, key: KEY, prices: {} });
    await symlink(shared, join(home, "config.toml"));
    await syncAzureConfig(home);
    expect(await readFile(shared, "utf8")).toBe('model = "gpt-5"\n');
    const own = await readFile(join(home, "config.toml"), "utf8");
    expect(own).toContain('model = "gpt-5"');
    expect(own).toContain('model_provider = "zerosub_azure"');
    await writeFile(shared, 'model = "gpt-5.1"\n');
    await syncAzureConfig(home);
    expect(await readFile(join(home, "config.toml"), "utf8")).toContain('model = "gpt-5.1"');
  });

  it("a changed endpoint cannot consume the previous session's key", async () => {
    const home = join(root, "home");
    await writeAzureAccount(home, { endpoint: ENDPOINT, key: KEY, prices: {} });
    const adapter = new CodexAdapter();
    const previous = await adapter.env(home);
    const endpoint = "https://another.example/api/v1";
    await writeAzureAccount(home, { endpoint, key: "new-key-for-endpoint", prices: {} });
    const next = await adapter.env(home);
    expect(previous[azureKeyEnv(ENDPOINT)]).toBe(KEY);
    expect(previous).not.toHaveProperty(azureKeyEnv(endpoint));
    expect(next[azureKeyEnv(endpoint)]).toBe("new-key-for-endpoint");
    const config = await readFile(join(home, "config.toml"), "utf8");
    expect(config).toContain(`env_key = "${azureKeyEnv(endpoint)}"`);
    expect(config).not.toContain(azureKeyEnv(ENDPOINT));
  });

  it("keeps the previous azure.json beside it before replacing it", async () => {
    const home = join(root, "home");
    await writeAzureAccount(home, { endpoint: ENDPOINT, key: "old-key-0123456789", prices: {} });
    await writeAzureAccount(home, { endpoint: ENDPOINT, key: "new-key-0123456789", prices: {} });
    const names = (await readdir(home)).filter((name) => name.startsWith("azure.json.before-"));
    expect(names).toHaveLength(1);
    const kept = names[0] as string;
    expect(JSON.parse(await readFile(join(home, kept), "utf8"))).toMatchObject({ key: "old-key-0123456789" });
    expect((await stat(join(home, kept))).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(join(home, "azure.json"), "utf8"))).toMatchObject({ key: "new-key-0123456789" });
  });

  it("serializes concurrent writes to the same home, so each keep-copy holds the previous key", async () => {
    const home = join(root, "home");
    await writeAzureAccount(home, { endpoint: ENDPOINT, key: KEY, prices: {} });
    await Promise.all([
      writeAzureAccount(home, { endpoint: ENDPOINT, key: "other-key-0123456789", prices: {} }),
      writeAzureAccount(home, { endpoint: ENDPOINT, key: "third-key-0123456789", prices: {} }),
    ]);
    const kept = (await readdir(home)).filter((name) => name.startsWith("azure.json.before-"));
    expect(kept).toHaveLength(2);
    const keys = await Promise.all(kept.map(async (name) => JSON.parse(await readFile(join(home, name), "utf8")).key));
    expect(new Set(keys)).toEqual(new Set([KEY, "other-key-0123456789"]));
  });
});

describe("normalizeAzureEndpoint", () => {
  it("accepts the v1 URL and fills in the path for a bare resource", () => {
    expect(normalizeAzureEndpoint(`${ENDPOINT}/`)).toBe(ENDPOINT);
    expect(normalizeAzureEndpoint("https://example-resource.openai.azure.com")).toBe(ENDPOINT);
    expect(normalizeAzureEndpoint("https://example-resource.openai.azure.com/openai")).toBe(ENDPOINT);
    expect(normalizeAzureEndpoint("https://gateway.example.com/azure/v1")).toBe("https://gateway.example.com/azure/v1");
  });
  it("stores an NFD path as the NFC spelling", () => {
    expect(normalizeAzureEndpoint("https://gateway.example.com/cafe\u0301/v1")).toBe(
      "https://gateway.example.com/caf%C3%A9/v1",
    );
  });
  it("refuses http, credentials and queries", () => {
    expect(() => normalizeAzureEndpoint("http://example-resource.openai.azure.com/openai/v1")).toThrow(/https/);
    expect(() => normalizeAzureEndpoint("https://user:pw@example.com/openai/v1")).toThrow(/key field/);
    expect(() => normalizeAzureEndpoint(`${ENDPOINT}?api-version=1`)).toThrow(/query/);
    expect(() => normalizeAzureEndpoint("not a url")).toThrow(/URL/);
  });
});

describe("checkAzureKey", () => {
  it("refuses an invalid API key header before trying the endpoint", async () => {
    await expect(checkAzureKey(ENDPOINT, "fake\nkey", async () => ({ status: 200 }))).resolves.toEqual({
      ok: false,
      fatal: true,
      message: "The API key contains invalid characters.",
    });
  });

  it("lists the models with the key in the api-key header", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const result = await checkAzureKey(ENDPOINT, KEY, async (url, init) => {
      seen.push({ url, headers: init.headers });
      return { status: 200 };
    });
    expect(result).toEqual({ ok: true });
    expect(seen).toEqual([{ url: `${ENDPOINT}/models`, headers: expect.objectContaining({ "api-key": KEY }) }]);
  });
  it("fails on a refused key and only warns when the endpoint can't be reached", async () => {
    for (const status of [401, 403]) {
      expect(await checkAzureKey(ENDPOINT, KEY, async () => ({ status }))).toMatchObject({ ok: false, fatal: true });
    }
    const unreachable = await checkAzureKey(ENDPOINT, KEY, async () => {
      throw new Error(`getaddrinfo ENOTFOUND (sent ${KEY})`);
    });
    expect(unreachable).toMatchObject({ ok: false, fatal: false });
    expect(JSON.stringify(unreachable)).not.toContain(KEY);
    expect(await checkAzureKey(ENDPOINT, KEY, async () => ({ status: 503 }))).toMatchObject({
      ok: false,
      fatal: false,
    });
  });
});

describe("Azure errors", () => {
  const now = new Date("2026-11-15T12:00:00Z");
  it("reads a rate limit as a short cooldown", () => {
    const hit = detectAzureLimit(
      failed("exceeded retry limit, last status: 429 Too Many Requests, request id: abc"),
      now,
    );
    expect(hit).toMatchObject({
      kind: "window",
      resetsAt: new Date(now.getTime() + AZURE_RATE_LIMIT_MS).toISOString(),
    });
  });
  it("uses Azure's own retry-after when it gives one", () => {
    const hit = detectAzureLimit(
      failed("Requests have exceeded token rate limit of your current pricing tier. Please retry after 20 seconds."),
      now,
    );
    expect(hit?.resetsAt).toBe(new Date(now.getTime() + 20_000).toISOString());
  });
  it("reads an exhausted quota as a longer one", () => {
    for (const message of [
      "Quota exceeded. Check your plan and billing details.",
      '{"error":{"code":"insufficient_quota"}}',
    ]) {
      expect(detectAzureLimit(failed(message), now)).toMatchObject({
        kind: "budget",
        resetsAt: new Date(now.getTime() + AZURE_QUOTA_MS).toISOString(),
      });
    }
  });
  it("tells a refused key from a limit, and ignores ordinary failures", () => {
    const refused = failed(
      "unexpected status 401 Unauthorized: Access denied due to invalid subscription key or wrong API endpoint.",
    );
    expect(detectAzureLimit(refused, now)).toBeNull();
    expect(detectAzureSignOut(refused)).toMatch(/401/);
    expect(detectAzureSignOut(failed("429 Too Many Requests"))).toBeNull();
    expect(detectAzureLimit(failed("stream disconnected before completion"), now)).toBeNull();
  });
  it("reads only failed turns: a completed one's warnings can be another service's", () => {
    const completed: TurnEvent = {
      outcome: { kind: "completed" },
      turnId: "turn-1",
      timeline: [
        { type: "user_message", text: "Fix the build." },
        {
          type: "notification",
          level: "warning",
          message: "MCP client for github failed to start: HTTP 401 Unauthorized",
        },
        { type: "error", message: "MCP client for search failed to start: HTTP 429 Too Many Requests" },
        { type: "assistant_message", text: "Done." },
      ],
    } as TurnEvent;
    expect(detectAzureSignOut(completed)).toBeNull();
    expect(detectAzureLimit(completed, now)).toBeNull();
  });
});

describe("Azure token counts", () => {
  const month = (models: ApiMonth["models"]): ApiMonth => ({ month: "2026-11", models, uncounted: 0, updatedAt: null });

  it("adds a thread's growth, and starts over when the month turns (UTC)", () => {
    const november = Date.parse("2026-11-30T23:59:00Z");
    const december = Date.parse("2026-12-01T00:00:30Z");
    let totals = addApiTokens(undefined, "gpt-5", { input: 100, cachedInput: 40, cacheWrite: 0, output: 10 }, november);
    totals = addApiTokens(totals, "gpt-5", { input: 50, cachedInput: 0, cacheWrite: 0, output: 5 }, november);
    expect(totals).toMatchObject({
      month: "2026-11",
      models: { "gpt-5": { input: 150, cachedInput: 40, cacheWrite: 0, output: 15 } },
    });
    expect(currentMonth(totals, december)).toBeNull();
    const next = addApiTokens(totals, "gpt-5", { input: 7, cachedInput: 0, cacheWrite: 0, output: 1 }, december);
    expect(next).toMatchObject({
      month: "2026-12",
      models: { "gpt-5": { input: 7, cachedInput: 0, cacheWrite: 0, output: 1 } },
    });
  });

  it("counts only what a thread used since it was last counted", () => {
    expect(tokenDelta(undefined, { input: 10, cachedInput: 2, cacheWrite: 0, output: 3 })).toEqual({
      input: 10,
      cachedInput: 2,
      cacheWrite: 0,
      output: 3,
    });
    expect(
      tokenDelta(
        { input: 10, cachedInput: 2, cacheWrite: 0, output: 3 },
        { input: 25, cachedInput: 6, cacheWrite: 0, output: 4 },
      ),
    ).toEqual({ input: 15, cachedInput: 4, cacheWrite: 0, output: 1 });
    // A count that went back (a new thread under the same id, say) counts whole.
    expect(
      tokenDelta(
        { input: 100, cachedInput: 0, cacheWrite: 0, output: 9 },
        { input: 5, cachedInput: 0, cacheWrite: 0, output: 1 },
      ),
    ).toEqual({ input: 5, cachedInput: 0, cacheWrite: 0, output: 1 });
  });

  it("keeps per-thread marks and monthly totals in its own file", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-azure-usage-"));
    try {
      const store = new ApiUsageStore(join(root, "api-usage.json"));
      const now = Date.parse("2026-11-15T12:00:00Z");
      await store.countThread(
        "codex-a",
        "thread-1",
        { model: "gpt-5", total: { input: 1000, cachedInput: 200, cacheWrite: 0, output: 50 } },
        "x",
        now,
      );
      await store.countThread(
        "codex-a",
        "thread-1",
        { model: "gpt-5", total: { input: 1500, cachedInput: 300, cacheWrite: 0, output: 80 } },
        "x",
        now,
      );
      await store.noteUncounted("codex-a", undefined, now);
      const reread = await new ApiUsageStore(join(root, "api-usage.json")).read();
      expect(reread.accounts["codex-a"]).toMatchObject({
        month: "2026-11",
        uncounted: 1,
        models: { "gpt-5": { input: 1500, cachedInput: 300, cacheWrite: 0, output: 80 } },
      });
      expect(totalTokens(reread.accounts["codex-a"] ?? null)).toEqual({
        input: 1500,
        cachedInput: 300,
        cacheWrite: 0,
        output: 80,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("estimates the cost from the price table, and says when a price is missing", () => {
    const used = month({
      "gpt-5": { input: 2_000_000, cachedInput: 1_000_000, cacheWrite: 0, output: 100_000 },
      "o4-mini": { input: 10, cachedInput: 0, cacheWrite: 0, output: 0 },
    });
    const prices = { "gpt-5": { input: 1.25, cachedInput: 0.125, cacheWrite: 0, output: 10 } };
    const cost = estimateApiCost(used, prices);
    expect(cost.complete).toBe(false);
    expect(cost.usd).toBeCloseTo(1.25 + 0.125 + 1, 6);
    expect(
      estimateApiCost(month({ "gpt-5": { input: 1_000_000, cachedInput: 0, cacheWrite: 0, output: 0 } }), prices),
    ).toEqual({ usd: 1.25, complete: true });
    expect(estimateApiCost(used, {})).toEqual({ usd: null, complete: false });
  });

  it("reads a thread's running total and model from its Codex rollout", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-rollout-"));
    try {
      const thread = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
      const day = join(root, "2026", "11", "15");
      await mkdir(day, { recursive: true });
      const lines = [
        { type: "session_meta", payload: { id: thread } },
        { type: "turn_context", payload: { model: "old" } },
        { type: "turn_context", payload: { model: "gpt-français-🌲", text: "🌲".repeat(40_000) } },
        { type: "event_msg", payload: { type: "token_count", info: null } },
        {
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 900, cached_input_tokens: 300, output_tokens: 40 } },
          },
        },
        {
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 1200, cached_input_tokens: 500, output_tokens: 70 } },
          },
        },
      ];
      const original = join(day, `rollout-2026-11-15T10-00-00-${thread}.jsonl`);
      const suffix =
        '\n{"type":"turn_context","payload":{}}\n{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":"invalid"}}}\n{"type":"token_count"';
      await writeFile(original, lines.map((line) => JSON.stringify(line)).join("\n") + suffix);
      const path = await findRollout(thread, root);
      expect(path).toBe(original);
      expect(await readRollout(required(path))).toEqual({
        model: "gpt-français-🌲",
        total: { input: 1200, cachedInput: 500, cacheWrite: 0, output: 70 },
        inherited: null,
      });
      const elsewhere = join(root, "other", "2026", "11", "15");
      await mkdir(elsewhere, { recursive: true });
      await writeFile(join(elsewhere, `rollout-2026-11-15T10-00-00-extra${thread}.jsonl`), "");
      expect(await findRollout(thread, join(root, "other"))).toBeNull();
      const alternate = join(elsewhere, `rollout-2026-11-15T10-00-00-${thread}.jsonl`);
      await writeFile(alternate, JSON.stringify(lines.at(-1)));
      expect(await findRollout(thread, join(root, "other"))).toBe(alternate);
      expect(await readRollout(alternate)).toEqual({
        model: null,
        total: { input: 1200, cachedInput: 500, cacheWrite: 0, output: 70 },
        inherited: null,
      });
      expect(await findRollout(thread, root)).toBe(original);
      expect(await findRollout("0199ffff-0000-0000-0000-000000000000", root)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  /** A thread's session file: its counts, one turn per list, each `[input, cached, cache writes, output]`. */
  const rollout = (meta: Record<string, unknown>, turns: number[][][]) => {
    const total = [0, 0, 0, 0];
    const usage = ([input, cached, writes, output]: number[]) => ({
      input_tokens: input,
      cached_input_tokens: cached,
      cache_write_input_tokens: writes,
      output_tokens: output,
    });
    const rows: unknown[] = [{ type: "session_meta", payload: meta }];
    for (const requests of turns) {
      rows.push({ type: "turn_context", payload: { model: "gpt-5" } });
      for (const request of requests) {
        for (const [at, tokens] of request.entries()) total[at] = (total[at] ?? 0) + tokens;
        rows.push({
          type: "event_msg",
          payload: { type: "token_count", info: { total_token_usage: usage(total), last_token_usage: usage(request) } },
        });
      }
    }
    return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  };

  it("counts only a rewound or forked thread's own tokens, and Codex's cache writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "azure-fork-"));
    try {
      const store = new ApiUsageStore(join(root, "api-usage.json"));
      const count = async (thread: string, meta: Record<string, unknown>, turns: number[][][]) => {
        const path = join(root, `${thread}.jsonl`);
        await writeFile(path, rollout({ id: thread, ...meta }, turns));
        return store.countThread("codex-a", thread, required(await readRollout(path)), "unknown");
      };
      const parent = [[[1_000_000, 0, 400, 10_000]], [[50_000, 40_000, 0, 500]]];
      expect(await count("parent", {}, parent)).toEqual({
        input: 1_050_000,
        cachedInput: 40_000,
        cacheWrite: 400,
        output: 10_500,
      });
      // Rewound to the first turn. Codex goes on from the parent's total, so its first count holds that too.
      const fork = [
        ...parent.slice(0, 1),
        [
          [2_000, 1_000, 100, 30],
          [3_000, 2_000, 0, 70],
        ],
      ];
      const forked = { forked_from_id: "parent" };
      expect(await count("fork", forked, fork)).toEqual({
        input: 5_000,
        cachedInput: 3_000,
        cacheWrite: 100,
        output: 100,
      });
      expect(await count("fork", forked, [...fork, [[700, 600, 0, 7]]])).toEqual({
        input: 700,
        cachedInput: 600,
        cacheWrite: 0,
        output: 7,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("counts a fork's whole first turn when Codex compacted in the middle of it", async () => {
    const root = await mkdtemp(join(tmpdir(), "azure-fork-"));
    try {
      const context = (turn_id: string) => ({ type: "turn_context", payload: { turn_id, model: "gpt-5" } });
      const usage = (input_tokens: number, output_tokens: number) => ({ input_tokens, output_tokens });
      const count = (total_token_usage: object, last_token_usage: object) => ({
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage, last_token_usage } },
      });
      const rows = [
        { type: "session_meta", payload: { id: "fork", forked_from_id: "parent" } },
        context("parent-turn"),
        count(usage(1_000_000, 10_000), usage(1_000_000, 10_000)),
        context("turn"),
        count(usage(1_200_000, 12_000), usage(200_000, 2_000)),
        { type: "compacted", payload: { message: "" } },
        context("turn"),
        count(usage(1_220_000, 12_500), usage(20_000, 500)),
      ];
      const path = join(root, "fork.jsonl");
      await writeFile(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
      const store = new ApiUsageStore(join(root, "api-usage.json"));
      const counted = await store.countThread("codex-a", "fork", required(await readRollout(path)), "unknown");
      expect(counted).toMatchObject({ input: 220_000, output: 2_500 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  describe("a rewound thread's first turn", () => {
    const row = (payload: object) => ({ type: "event_msg", payload });
    const usage = (input_tokens: number) => ({ input_tokens, output_tokens: 0 });
    const count = (total: number, last: number) =>
      row({ type: "token_count", info: { total_token_usage: usage(total), last_token_usage: usage(last) } });
    const started = (turn_id: string, started_at: number) => row({ type: "task_started", turn_id, started_at });
    const context = (turn_id: string) => ({ type: "turn_context", payload: { turn_id, model: "gpt-5" } });
    const timestamp = "1970-01-01T00:33:19.000Z";
    const meta = { type: "session_meta", payload: { id: "fork", forked_from_id: "parent", timestamp } };
    const parent = [meta, started("p", 1_000), context("p"), count(1_000_000, 1_000_000)];
    const turn = [started("t1", 2_000), context("t1"), count(1_200_000, 200_000)];
    const next = [started("t2", 2_100), context("t2")];

    it.each([
      ["when the next one began right after it", [...parent, ...turn, ...next], 200_000],
      ["with the parent's turns left out of the file", [meta, ...turn, ...next], 200_000],
      ["when Codex compacted before it", [...parent, started("t1", 2_000), count(1_100_000, 100_000)], 100_000],
      ["when it repeats the parent's count", [...parent, started("t1", 2_000), count(1_000_000, 1_000_000)], 0],
      ["when it ended before using any", [...parent, started("t1", 2_000)], 0],
      [
        "with the next one when it wasn't read by itself",
        [...parent, ...turn, ...next, count(1_250_000, 50_000)],
        250_000,
      ],
    ])("is counted %s", async (_when, rows, used) => {
      const root = await mkdtemp(join(tmpdir(), "azure-fork-"));
      try {
        const path = join(root, "fork.jsonl");
        await writeFile(path, `${rows.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
        const store = new ApiUsageStore(join(root, "api-usage.json"));
        const reading = required(await readRollout(path));
        expect(await store.countThread("codex-a", "fork", reading, "unknown")).toMatchObject({ input: used });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  it("takes no cache writes from before they were read for this turn's", () => {
    const before = { input: 1_000_000, cachedInput: 0, cacheWrite: 0, output: 1_000 };
    expect(tokenDelta(before, { input: 1_000_500, cachedInput: 400, cacheWrite: 90_000, output: 1_010 })).toEqual({
      input: 500,
      cachedInput: 400,
      cacheWrite: 100,
      output: 10,
    });
  });
});
