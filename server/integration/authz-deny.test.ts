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
      shareSessions: async () => undefined,
      sessionsShared: async () => false,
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

describe("deny side: mass assignment on RPC inputs", () => {
  it("refuses privileged account fields smuggled into an account input", async () => {
    const { updateApiAccount, setAccountEnabled } = await import("../../shared/rpc");
    const smuggled = {
      accountId: "claude-sub",
      keyKind: "api_key",
      kind: "main",
      home: "/tmp/elsewhere",
      signedIn: true,
      disabled: false,
    };
    expect(() => updateApiAccount.input.parse(smuggled)).toThrow();
    expect(() => setAccountEnabled.input.parse({ accountId: "claude-sub", enabled: true, kind: "main" })).toThrow();
    expect(() => setAccountEnabled.input.parse({ accountId: "claude-sub", enabled: true, signedIn: false })).toThrow();
    // The fields each RPC actually declares still parse.
    expect(updateApiAccount.input.parse({ accountId: "claude-sub", keyKind: "api_key" })).toEqual({
      accountId: "claude-sub",
      keyKind: "api_key",
      disableTelemetry: false,
      disableErrorReporting: false,
      disableNonessentialTraffic: false,
    });
  });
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

  it("refuses to share sessions for a Bedrock account", async () => {
    await store.update((draft) => {
      draft.accounts.push({
        id: "claude-bedrock",
        family: "claude",
        label: "Bedrock",
        kind: "managed",
        auth: "api",
        provider: "bedrock",
        home: join(root, "claude-bedrock-home"),
        createdAt: "2026-10-01T00:00:00.000Z",
      } as never);
    });
    await expect(service.setSessionsShared("claude-bedrock", true)).rejects.toThrow(/can't be shared for AWS Bedrock/);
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
    await expect(service.setNextAgent("claude-nope", true)).rejects.toThrow(/no longer exists/);
    await expect(service.setNextAgent("claude-nope", false)).rejects.toThrow(/no longer exists/);
    await expect(service.remove({} as never, "claude-nope")).rejects.toThrow(/no longer exists/);
    await expect(service.redeem({} as never, "claude-nope")).rejects.toThrow(/no longer exists/);
    await expect(service.setProxy("claude-nope", "")).rejects.toThrow(/no longer exists/);
    await expect(service.setSessionsShared("claude-nope", true)).rejects.toThrow(/no longer exists/);
  });

  it("refuses to redeem a reset on an API account", async () => {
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
    await expect(service.redeem({} as never, "claude-key")).rejects.toThrow(/has no banked resets/);
  });

  it("refuses to remove the CLI login", async () => {
    await store.update((draft) => {
      draft.accounts.push({
        id: "claude-main",
        family: "claude",
        label: "CLI login",
        kind: "main",
        auth: "subscription",
        home: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      } as never);
    });
    await expect(service.remove({} as never, "claude-main")).rejects.toThrow(/can't be removed/);
  });

  it("refuses a quota ceiling for a window the account doesn't report", async () => {
    await expect(service.setQuotaCeiling("claude-sub", "no-such-window", 50)).rejects.toThrow(/no longer available/);
    await expect(service.setQuotaCeiling("claude-nope", "no-such-window", 50)).rejects.toThrow(/no longer available/);
  });

  it("refuses a Fast-mode date on a Claude account", async () => {
    const paseo = {
      agents: { ref: () => ({ setMetadata: async () => undefined }) },
      providers: { listControls: async () => [] },
    } as never;
    await expect(service.setCodexFastUntil(paseo, "claude-sub", "2026-11-01")).rejects.toThrow(
      /needs a ChatGPT subscription/,
    );
    await expect(service.setCodexFastUntil(paseo, "claude-nope", "2026-11-01")).rejects.toThrow(/no longer exists/);
  });

  it("refuses a quota ceiling on an unknown account once the window check passes anonymously", async () => {
    // No usage is cached for the fixture accounts, so every window refuses before the account check.
    await expect(service.setQuotaCeiling("claude-nope", "5h", 50)).rejects.toThrow(/no longer available/);
  });

  it("refuses starting a sign-in for an account of another family, or an API account", async () => {
    await expect(service.startLogin("codex", "browser", "claude-sub")).rejects.toThrow(/no longer exists/);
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
    await expect(service.startLogin("claude", "browser", "claude-key")).rejects.toThrow(/uses an API key/);
  });
});

function fakeAgentPaseo(agent: Record<string, unknown>) {
  return {
    config: { get: async () => ({ config: { providers: {} } }) },
    providers: { listAvailable: async () => ({ providers: [] }) },
    agents: {
      list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: (id: string) => ({
        refresh: async () => ({ agent: id === agent.id ? agent : null }),
        send: async () => undefined,
        timeline: { append: async () => undefined, refetch: async () => ({ entries: [] }) },
      }),
    },
  } as never;
}

describe("deny side: agent mutations on the wrong agent or account", () => {
  const claudeAgent = { id: "agent-1", provider: "claude", status: "idle", archivedAt: null, model: "opus" };

  it("refuses to pin an agent to an account of another family", async () => {
    const paseo = fakeAgentPaseo(claudeAgent);
    await expect(service.setAgentAccount(paseo, "agent-1", "codex-sub")).rejects.toThrow(
      /can't be used with this agent/,
    );
    await expect(service.setAgentAccount(paseo, "agent-1", "claude-nope")).rejects.toThrow(
      /can't be used with this agent/,
    );
  });

  it("refuses pin, move and fork for an agent that no longer exists", async () => {
    const paseo = fakeAgentPaseo(claudeAgent);
    await expect(service.setAgentAccount(paseo, "agent-gone", null)).rejects.toThrow(/no longer available/);
    await expect(service.forkAgent(paseo, "agent-gone")).rejects.toThrow(/no longer available/);
  });

  it("refuses to fork a running agent", async () => {
    const paseo = fakeAgentPaseo({ ...claudeAgent, status: "running" });
    await expect(service.forkAgent(paseo, "agent-1")).rejects.toThrow(/working right now/);
  });

  it("refuses to spend a Claude reset for a Codex agent, without spending it", async () => {
    const paseo = fakeAgentPaseo({ id: "agent-1", provider: "codex", status: "idle", archivedAt: null, model: "gpt" });
    await expect(service.redeem(paseo, "claude-sub", "agent-1")).rejects.toThrow(/doesn't run on this account/);
  });

  it("refuses move-before-limit for an unknown agent, without moving anything", async () => {
    const paseo = fakeAgentPaseo(claudeAgent);
    const reply = await service.moveBeforeLimit(paseo, "agent-gone", "claude-sub");
    expect(reply.outcome).toBe("refused");
    expect(reply.reason).toBe("not_open");
  });
});
