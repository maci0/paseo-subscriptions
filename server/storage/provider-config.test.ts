import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { required } from "../../shared/required.test-support";
import { spawnEnv } from "../providers/adapter";
import { accountProxy, ClaudeAdapter, claudeEgress } from "../providers/claude";
import { CodexAdapter } from "../providers/codex";
import { FamilyResolver } from "../providers/families";
import { writeAccountProxy } from "./homes";
import { providerEnv, rememberProviderEnvs } from "./provider-config";
import { bypassesProxy, proxyFor } from "./proxy-env";

const USAGE = "https://api.anthropic.com/api/oauth/usage";
const VARIABLES = [
  "CLAUDE_CONFIG_DIR",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "ANTHROPIC_BASE_URL",
];
let root: string;
let saved: Record<string, string | undefined>;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "zerosub-provider-env-")));
  saved = Object.fromEntries(VARIABLES.map((key) => [key, process.env[key]]));
  for (const key of VARIABLES) delete process.env[key];
  process.env.CLAUDE_CONFIG_DIR = join(root, "main");
  await mkdir(join(root, "main"), { recursive: true });
});

afterEach(async () => {
  rememberProviderEnvs({}, undefined);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // Retry because a background test write may still be pending.
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

/** The daemon config's `providers`, as a plugin reads it. */
function paseoWith(providers: Record<string, unknown> | Error) {
  return {
    config: {
      get: async () => {
        if (providers instanceof Error) throw providers;
        return { config: { providers } };
      },
    },
  } as unknown as Parameters<FamilyResolver["resolve"]>[0];
}

describe("a provider's env from Paseo's config", () => {
  it("is read with the providers, except for one that brings its own credentials, and kept when the config can't be read", async () => {
    await new FamilyResolver().resolve(
      paseoWith({
        claude: { env: { HTTPS_PROXY: "http://provider:1", NODE_EXTRA_CA_CERTS: "/ca.pem" } },
        codex: { env: { OPENAI_API_KEY: "sk-own" } },
      }),
    );
    expect(providerEnv("claude")).toEqual({ HTTPS_PROXY: "http://provider:1", NODE_EXTRA_CA_CERTS: "/ca.pem" });
    expect(providerEnv("codex")).toEqual({});

    await new FamilyResolver().resolve(paseoWith(new Error("not now")));
    expect(providerEnv("claude")).toEqual({ HTTPS_PROXY: "http://provider:1", NODE_EXTRA_CA_CERTS: "/ca.pem" });
  });

  it("drops provider env entries whose name is not a plain shell identifier", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      rememberProviderEnvs(
        { claude: "claude" },
        { claude: { env: { GOOD: "1", "X=1;evil": "2", "9BAD": "3", "A B": "4" } } },
      );
      expect(providerEnv("claude")).toEqual({ GOOD: "1" });
      const text = warn.mock.calls.map((c) => String(c[0] ?? "")).join("\n");
      expect(text).toContain("invalid name");
      expect(text).not.toContain("evil");
    } finally {
      warn.mockRestore();
    }
  });

  it("warns by key name only when a provider env value is not a string", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      rememberProviderEnvs(
        { claude: "claude" },
        { claude: { env: { GOOD: "1", BAD: 42, SECRETISH: { nested: "x" } } } },
      );
      expect(providerEnv("claude")).toEqual({ GOOD: "1" });
      const text = warn.mock.calls.map((c) => String(c[0] ?? "")).join("\n");
      expect(text).toContain("agents.providers.claude.env.BAD");
      expect(text).toContain("agents.providers.claude.env.SECRETISH");
      expect(text).not.toContain("nested");
      // Read again every 30 seconds, reported once.
      rememberProviderEnvs({ claude: "claude" }, { claude: { env: { GOOD: "1", BAD: 42 } } });
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("goes under what Paseo Subscriptions sets for the CLI processes it starts, as Paseo layers it for a session", () => {
    process.env.HTTPS_PROXY = "http://daemon:1";
    process.env.CLAUDE_CONFIG_DIR = "/daemon";
    rememberProviderEnvs({ claude: "claude" }, { claude: { env: { HTTPS_PROXY: "http://provider:2", EXTRA: "1" } } });
    const managed = spawnEnv({ CLAUDE_CONFIG_DIR: "/home", ANTHROPIC_API_KEY: "" }, "claude");
    expect(managed).toMatchObject({
      HTTPS_PROXY: "http://provider:2",
      EXTRA: "1",
      CLAUDE_CONFIG_DIR: "/home",
      ANTHROPIC_API_KEY: "",
    });
    expect(spawnEnv({ CLAUDE_CONFIG_DIR: null }, "claude").CLAUDE_CONFIG_DIR).toBe("/daemon");
    expect(spawnEnv({}, "codex").HTTPS_PROXY).toBe("http://daemon:1");
  });

  it("is blanked for an added account when only the provider's env sets an overriding credential", async () => {
    rememberProviderEnvs(
      { claude: "claude", codex: "codex" },
      {
        claude: { env: { ANTHROPIC_API_KEY: "sk-provider" } },
        codex: { env: { CODEX_ACCESS_TOKEN: "tok-provider" } },
      },
    );
    expect(spawnEnv(await new ClaudeAdapter().env(join(root, "claude-a")), "claude").ANTHROPIC_API_KEY).toBe("");
    expect(spawnEnv(await new CodexAdapter().env(join(root, "codex-a")), "codex").CODEX_ACCESS_TOKEN).toBe("");
  });

  it("keeps an added Claude account on its sign-in where the daemon runs Claude Code on a cloud provider", async () => {
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    vi.stubEnv("CLAUDE_CODE_USE_VERTEX", "1");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example");
    try {
      const env = spawnEnv(await new ClaudeAdapter().env(join(root, "claude-a")), "claude");
      expect(env).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "", CLAUDE_CODE_USE_VERTEX: "" });
      // An endpoint isn't a login: the account's own token goes through it, like the CLI login's.
      expect(env.ANTHROPIC_BASE_URL).toBe("https://gateway.example");
      const main = spawnEnv(await new ClaudeAdapter().env(null), "claude");
      expect(main.CLAUDE_CODE_USE_BEDROCK).toBe("1");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("goes direct for a host on either no-proxy variable, also when the other is blank", () => {
    const env = { HTTPS_PROXY: "http://127.0.0.1:3128", no_proxy: "", NO_PROXY: "team.openai.azure.com" };
    expect(proxyFor(env, "https://team.openai.azure.com/openai/v1/models")).toBeNull();
    expect(proxyFor(env, "https://other.example/")).toBe("http://127.0.0.1:3128");
  });

  it("counts an unparsable base URL as not on the no-proxy list", () => {
    expect(bypassesProxy("localhost", "http://gateway:PORT/v1")).toBe(false);
  });

  it("decides the proxy for Paseo Subscriptions's own calls under the account's settings, and its no-proxy list too", async () => {
    const home = join(root, "homes", "claude-a");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "settings.json"), "{}");
    rememberProviderEnvs({ claude: "claude" }, { claude: { env: { HTTPS_PROXY: "http://provider:2" } } });
    expect(await accountProxy(home, USAGE)).toBe("http://provider:2");

    await writeFile(join(home, "settings.json"), JSON.stringify({ env: { https_proxy: "http://account:3" } }));
    expect(await accountProxy(home, USAGE)).toBe("http://account:3");

    // Claude Code goes direct here, so the usage read does too.
    rememberProviderEnvs(
      { claude: "claude" },
      { claude: { env: { HTTPS_PROXY: "http://provider:2", NO_PROXY: "localhost,.anthropic.com" } } },
    );
    expect(await accountProxy(home, USAGE)).toBeNull();
  });

  it("has its no-proxy list pinned without Claude's domains for an account with a proxy of its own", async () => {
    const home = join(root, "homes", "claude-b");
    rememberProviderEnvs(
      { claude: "claude" },
      { claude: { env: { HTTPS_PROXY: "http://provider:2", NO_PROXY: "corp.example,.anthropic.com" } } },
    );
    await writeAccountProxy(home, "http://127.0.0.1:7890");
    const env = JSON.parse(await readFile(join(home, "settings.json"), "utf8")).env;
    expect(env).toMatchObject({
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "localhost,127.0.0.1,::1,downloads.claude.ai,corp.example",
      no_proxy: "localhost,127.0.0.1,::1,downloads.claude.ai,corp.example",
    });
    expect(await accountProxy(home, USAGE)).toBe("http://127.0.0.1:7890");
  });
});

describe("the address Anthropic sees an account's requests come from", () => {
  let proxy: Server | null = null;
  afterEach(async () => {
    await new Promise((resolve) => (proxy ? proxy.close(resolve) : resolve(undefined)));
    proxy = null;
  });

  it("is asked of Anthropic's own host through the account's proxy, the way its Claude Code goes", async () => {
    const seen: string[] = [];
    proxy = createServer();
    // Refuse the tunnel to test requests offline.
    proxy.on("connect", (req, socket) => {
      seen.push(req.url ?? "");
      socket.end("HTTP/1.1 407 Nope\r\n\r\n");
    });
    const port = await new Promise<number>((resolve) =>
      required(proxy).listen(0, "127.0.0.1", () => resolve((required(proxy).address() as AddressInfo).port)),
    );
    const home = join(root, "homes", "claude-c");
    await writeAccountProxy(home, `http://127.0.0.1:${port}`);
    await expect(claudeEgress(home)).rejects.toThrow("HTTP 407");
    expect(seen).toEqual(["api.anthropic.com:443"]);
  });

  it("isn't asked for an account whose requests go to another base URL: that reaches Anthropic from its own address", async () => {
    const home = join(root, "homes", "claude-d");
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://relay.example/v1", HTTPS_PROXY: "http://127.0.0.1:1" } }),
    );
    expect(await claudeEgress(home)).toBeNull();
  });
});
