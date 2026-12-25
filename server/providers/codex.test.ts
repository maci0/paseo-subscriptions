import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { required } from "../../shared/required.test-support";
import { Service } from "../service";
import { MAIN_ACCOUNT_ID, StateStore } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";
import { CodexAdapter } from "./codex";
import type { FamilyResolver } from "./families";

const responses = vi.hoisted(() => ({
  email: "first@example.com",
  workspace: "team-workspace",
  plan: "team",
  ratePlan: "",
  limitsFail: false,
  requests: [] as { method: string; params: unknown }[],
}));

vi.mock("./binaries", () => ({ providerCommand: async () => ({ command: "codex", prefix: [] }) }));
// Replace only the external CLI transport; exercise the adapter's real snapshot/identity code.
vi.mock("node:child_process", () => ({
  spawn: (_command: string, _args: string[], options: { env: Record<string, string | undefined> }) => {
    const child = new EventEmitter();
    const stdout = new PassThrough();
    return Object.assign(child, {
      stdout,
      stderr: new PassThrough(),
      stdin: new Writable({
        write(chunk, _encoding, callback) {
          const request = JSON.parse(chunk.toString());
          responses.requests.push({ method: request.method, params: request.params });
          // What Codex 0.175 writes for an API-key login.
          if (request.method === "account/login/start" && request.params?.type === "apiKey") {
            writeFileSync(
              join(required(options.env.CODEX_HOME), "auth.json"),
              JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: request.params.apiKey }),
            );
          }
          if (request.id !== undefined && request.method === "account/rateLimits/read" && responses.limitsFail) {
            queueMicrotask(() =>
              stdout.write(`${JSON.stringify({ id: request.id, error: { message: "rate limits unavailable" } })}\n`),
            );
          } else if (request.id !== undefined) {
            const result =
              request.method === "account/read"
                ? { account: { type: "chatgpt", email: responses.email, planType: responses.plan } }
                : request.method === "account/rateLimits/read"
                  ? {
                      accountId: responses.workspace,
                      rateLimits: responses.ratePlan ? { planType: responses.ratePlan } : null,
                    }
                  : {};
            queueMicrotask(() => stdout.write(`${JSON.stringify({ id: request.id, result })}\n`));
          }
          callback();
        },
      }),
      kill: () => child.emit("close", 0),
    });
  },
}));

beforeEach(() =>
  Object.assign(responses, {
    email: "first@example.com",
    workspace: "team-workspace",
    plan: "team",
    ratePlan: "",
    limitsFail: false,
    requests: [],
  }),
);

describe("Codex account identity", () => {
  it("prefers the current quota tier and refuses another workspace's billing", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2030-01-01") });
    const home = await mkdtemp(join(tmpdir(), "codex-plan-"));
    const fetch = vi.fn(async () =>
      Response.json({ is_active: true, plan_type: "pro", entitlement: { renews_at: "2030-02-01T00:00:00Z" } }),
    );
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("NO_PROXY", "chatgpt.com");
    vi.stubEnv("no_proxy", "chatgpt.com");
    try {
      const auth = (account_id: string) =>
        writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { account_id, access_token: "fake" } }));
      auth("another-workspace");
      const identity = () => new CodexAdapter().identity(home, { livePlan: true });
      expect((await identity()).billing).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      auth(responses.workspace);
      expect(await identity()).toMatchObject({ plan: "pro", billing: { date: "2030-02-01" } });
      responses.ratePlan = "free";
      expect(await identity()).toMatchObject({ plan: "free", billing: null });
      responses.ratePlan = "";
      fetch.mockResolvedValueOnce(Response.json({ is_active: false, plan_type: "pro" }));
      expect(await identity()).toMatchObject({ plan: null, planSource: "live", billing: null });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true });
    }
  });

  it("reports the package version in the app-server handshake", async () => {
    const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    await new CodexAdapter().identity(null);
    expect(responses.requests[0]).toMatchObject({ method: "initialize", params: { clientInfo: { version } } });
  });

  it("distinguishes different members of the same workspace", async () => {
    const first = await new CodexAdapter().identity(null);
    responses.email = "second@example.com";
    const second = await new CodexAdapter().identity(null);
    expect(first.identity).not.toBe(second.identity);
  });

  it("recognizes the same member despite email casing or a plan change", async () => {
    const first = await new CodexAdapter().identity(null);
    responses.email = "FIRST@EXAMPLE.COM";
    responses.plan = "business";
    expect((await new CodexAdapter().identity(null)).identity).toBe(first.identity);
  });

  it("keeps one member's personal and team workspaces distinct", async () => {
    const team = await new CodexAdapter().identity(null);
    responses.workspace = "personal-workspace";
    expect((await new CodexAdapter().identity(null)).identity).not.toBe(team.identity);
  });

  it("hands the service's single id generator to its adapters, so one seed governs a run", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-codex-seeded-"));
    const seen: string[] = [];
    const adapter = new CodexAdapter();
    const claude = new Proxy(adapter, {
      get: (target, prop) =>
        prop === "withIds" ? (nextId: () => string) => seen.push(nextId()) : Reflect.get(target, prop),
    });
    let n = 0;
    const service = new Service(
      { claude: claude as never, codex: adapter },
      new StateStore(join(root, "state.json")),
      { resolve: async () => ({ codex: "codex" as const }) } as unknown as FamilyResolver,
      undefined,
      undefined,
      undefined,
      () => `seeded-${n++}`,
    );
    try {
      expect(seen).toEqual(["seeded-0"]);
    } finally {
      await service.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe("an OpenAI API-key account", () => {
  const KEY = "sk-proj-cccccccccccccccccccc-3333";
  const config = {
    keyKind: "api_key" as const,
    key: KEY,
    baseUrl: null,
    disableTelemetry: false,
    disableErrorReporting: false,
    disableNonessentialTraffic: false,
  };

  it("signs its home in through Codex's own API-key login, and shows only the key's hint", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-codex-key-"));
    try {
      const adapter = new CodexAdapter();
      expect(await adapter.api(home)).toBeNull();
      await adapter.setApi(home, config);
      expect(responses.requests).toContainEqual({
        method: "account/login/start",
        params: { type: "apiKey", apiKey: KEY },
      });
      expect(await adapter.api(home)).toEqual({ keyHint: "3333", baseUrl: null });
      // Keep the old key if no replacement is entered.
      responses.requests = [];
      await adapter.setApi(home, { ...config, key: null });
      expect(responses.requests).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("isn't a ChatGPT sign-in that keeps an exchanged API key beside its tokens", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-codex-chatgpt-"));
    try {
      const signIn = { OPENAI_API_KEY: KEY, tokens: { access_token: "fake", refresh_token: "fake" } };
      for (const auth of [{ auth_mode: "chatgpt", ...signIn }, signIn]) {
        writeFileSync(join(home, "auth.json"), JSON.stringify(auth));
        expect(await new CodexAdapter().api(home)).toBeNull();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("refuses a base URL, an auth token, the CLI login, or an account removed meanwhile, without asking Codex", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-codex-key-"));
    try {
      const adapter = new CodexAdapter();
      await expect(adapter.setApi(home, { ...config, baseUrl: "https://gw.example.com" })).rejects.toThrow(
        /OpenAI's API/,
      );
      await expect(adapter.setApi(home, { ...config, keyKind: "auth_token" })).rejects.toThrow(/not an auth token/);
      await expect(adapter.setApi(null, config)).rejects.toThrow(/CLI login/);
      await expect(adapter.setApi(home, config, async () => false)).rejects.toThrow(/no longer exists/);
      expect(responses.requests).toEqual([]);
      expect(await adapter.api(null)).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("an identity check while Codex can't read the rate limits", () => {
  it("still knows the CLI login's member by email, so its limit and workspace stay", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-codex-"));
    const store = new StateStore(join(root, "state.json"));
    const identity = "chatgpt|team-workspace|first@example.com";
    const limitedUntil = new Date(Date.now() + 60 * 60_000).toISOString();
    await store.update((draft) => {
      draft.accounts.push({
        id: MAIN_ACCOUNT_ID.codex,
        family: "codex",
        label: "first",
        autoLabel: false,
        kind: "main",
        auth: "subscription",
        home: null,
        email: "first@example.com",
        plan: "team",
        organization: null,
        identity,
        signedIn: true,
        disabled: false,
        limitedUntil,
        limitKind: "window",
        limitedAt: new Date().toISOString(),
        limitSource: "turn",
        modelLimits: {},
        createdAt: new Date().toISOString(),
      });
    });
    responses.limitsFail = true;
    const adapter = new CodexAdapter();
    const service = new Service({ claude: adapter as never, codex: adapter, pi: absentPi() }, store, {
      resolve: async () => ({ codex: "codex" as const }),
    } as unknown as FamilyResolver);
    try {
      await (service as unknown as { refreshIdentity(id: string): Promise<void> }).refreshIdentity(
        MAIN_ACCOUNT_ID.codex,
      );
      // The key Codex gave then names no workspace.
      expect((await adapter.identity(null)).identity).toBe("chatgpt-email|first@example.com|team");
      expect((await store.read()).accounts[0]).toMatchObject({ identity, limitedUntil, limitKind: "window" });
    } finally {
      await service.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
