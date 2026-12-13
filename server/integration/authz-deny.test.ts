// Deny-side authorization checks: wrong-object, wrong-kind and finished-session
// mutations must refuse without touching the target. The plugin has a single
// operator principal (see docs/contracts.md); these pin the handler-level
// object checks that stand in for per-caller authorization.
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FamilyAdapter } from "../providers/adapter";
import { Service } from "../service";
import { StateStore } from "../storage/state";
import { ApiUsageStore } from "../usage/api-usage";
import { absentPi } from "../testing/fakes.test-support";

let root: string;
let store: StateStore;
let usage: ApiUsageStore;
let service: Service;
const services: Service[] = [];

const claudeHome = () => join(root, "claude-sub");
const readLedger = async () =>
  JSON.parse(await readFile(join(root, "api-usage.json"), "utf8").catch(() => "{}")) as {
    plans?: Record<string, unknown>;
  };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "subs-authz-"));
  vi.stubEnv("PASEO_HOME", root);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  store = new StateStore(join(root, "state.json"));
  usage = new ApiUsageStore(join(root, "api-usage.json"));
  const adapter = (family: FamilyAdapter["family"]): FamilyAdapter =>
    ({
      family,
      portable: true,
      usageSpacingMs: 0,
      available: async () => ({ ok: true, detail: null }),
      prepareHome: async () => undefined,
      env: async () => ({}),
      identity: async () => ({
        signedIn: true,
        email: "a@example.com",
        plan: "team",
        organization: null,
        identity: "chatgpt|team-workspace|a@example.com",
      }),
      usage: async () => ({
        fetchedAt: new Date().toISOString(),
        windows: [],
        error: null,
        cached: false,
        resets: null,
      }),
      redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
      login: async () => ({
        progress: { step: "starting", url: null, codeUrl: null, userCode: null, message: null },
        onProgress: () => undefined,
        submitCode: async () => undefined,
        cancel: () => undefined,
        finished: new Promise<never>(() => {}),
      }),
      logout: async () => undefined,
      detectLimit: () => null,
      detectSignOut: () => null,
    }) as FamilyAdapter;
  service = new Service(
    { claude: adapter("claude"), codex: adapter("codex"), pi: absentPi() },
    store,
    undefined,
    undefined,
    usage,
    {
      check: async () => ({ ok: true, detail: null }),
      detectRegion: async () => ({ region: null, source: null }),
    },
  );
  services.push(service);
  await store.update((draft) => {
    draft.accounts.push(
      {
        id: "claude-sub",
        family: "claude",
        label: "Sub",
        kind: "managed",
        auth: "subscription",
        home: claudeHome(),
        createdAt: "2026-10-01T00:00:00.000Z",
      } as never,
      {
        id: "codex-sub",
        family: "codex",
        label: "Codex sub",
        kind: "managed",
        auth: "subscription",
        home: join(root, "codex-sub"),
        createdAt: "2026-10-01T00:00:00.000Z",
      } as never,
    );
  });
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.stop().catch(() => undefined)));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("deny side: login sessions", () => {
  it("refuses a code or cancel for a login that never existed", async () => {
    await expect(service.submitCode("claude-000000000000", "")).rejects.toThrow(/no longer available/);
    await expect(service.cancelLogin("claude-000000000000")).rejects.toThrow(/no longer available/);
  });

  it("refuses to cancel or re-submit once the sign-in has finished", async () => {
    const started = await service.startLogin("claude", "browser");
    await service.cancelLogin(started.id);
    // A finished sign-in is read-only history for the TTL window, like a removed account.
    await expect(service.cancelLogin(started.id)).rejects.toThrow(/no longer available/);
    await expect(service.submitCode(started.id, "")).rejects.toThrow(/no longer available/);
  });
});

describe("deny side: plans on the wrong kind of account", () => {
  it("refuses a budget on a subscription account and writes no ledger entry", async () => {
    await expect(
      service.setPlan("claude-sub", {
        kind: "budget",
        usd: 10,
        day: 1,
        time: "00:00",
        zone: "UTC",
        input: 0,
        output: 0,
        cachedInput: 0,
        cacheWrite: 0,
      }),
    ).rejects.toThrow(/Budgets require a Claude or Codex API account/);
    expect((await readLedger()).plans?.["claude-sub"]).toBeUndefined();
  });

  it("refuses a renewal on an API account and writes no ledger entry", async () => {
    await store.update((draft) => {
      draft.accounts.push({
        id: "claude-key",
        family: "claude",
        label: "Key",
        kind: "managed",
        auth: "api",
        home: join(root, "claude-key"),
        createdAt: "2026-10-01T00:00:00.000Z",
      } as never);
    });
    await expect(
      service.setPlan("claude-key", { kind: "renewal", date: "2026-11-01", estimated: false }),
    ).rejects.toThrow(/Choose a subscription/);
    expect((await readLedger()).plans?.["claude-key"]).toBeUndefined();
  });
});

describe("deny side: key and credential handlers on the wrong kind of account", () => {
  it("refuses an Azure update on a Claude subscription account", async () => {
    await expect(service.updateAzureAccount("claude-sub", { prices: {} })).rejects.toThrow(
      /isn't an Azure OpenAI account/,
    );
  });

  it("refuses a Bedrock update on a Codex subscription account", async () => {
    await expect(service.updateBedrockAccount("codex-sub", { region: "us-east-1" })).rejects.toThrow(
      /isn't an AWS Bedrock account/,
    );
  });

  it("refuses an API-key update on a subscription account, leaving its home untouched", async () => {
    const before = await stat(claudeHome())
      .then((s) => s.mtimeMs)
      .catch(() => null);
    await expect(
      service.updateApiAccount("claude-sub", { keyKind: "api_key", key: "sk-ant-api03-other-key-0123456789" }),
    ).rejects.toThrow(/signs in with a subscription/);
    const after = await stat(claudeHome())
      .then((s) => s.mtimeMs)
      .catch(() => null);
    expect(after).toBe(before);
  });
});

describe("deny side: unknown objects", () => {
  it("refuses every account mutation for an unknown id", async () => {
    await expect(service.rename("claude-nope", "X")).rejects.toThrow(/no longer exists/);
    await expect(service.clearLimit("claude-nope")).rejects.toThrow(/no longer exists/);
    await expect(service.setPlan("claude-nope", null)).rejects.toThrow(/no longer exists/);
    await expect(service.setPriority("claude-nope", 1)).rejects.toThrow(/no longer exists/);
  });
});
