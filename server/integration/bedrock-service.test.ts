import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { required } from "../../shared/required.test-support";
import type { FamilyAdapter } from "../providers/adapter";
import { type BedrockCheck, type BedrockHost, readBedrockAccount } from "../providers/bedrock";
import { ClaudeAdapter } from "../providers/claude";
import type { FamilyResolver } from "../providers/families";
import { BEDROCK_THROTTLE_MS } from "../providers/limits";
import { Service } from "../service";
import { findAccount, StateStore } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";
import { ApiUsageStore } from "../usage/api-usage";

// Dummy credentials from AWS documentation.
const KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const OPUS = "global.anthropic.claude-opus-example-v1:0";
const SESSION = "4b7c2a10-1d2e-4f3a-9b8c-7d6e5f4a3b2c";
const ENV_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "PASEO_HOME",
  "CLAUDE_CONFIG_DIR",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "ZEROSUB_LAUNCHER_DIR",
] as const;

let root: string;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-bedrock-service-"));
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.PASEO_HOME = join(root, "paseo");
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  process.env.ZEROSUB_LAUNCHER_DIR = join(root, "scripts");
  await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  await writeFile(
    join(process.env.CLAUDE_CONFIG_DIR, "settings.json"),
    JSON.stringify({ apiKeyHelper: "~/bin/key", env: { ANTHROPIC_API_KEY: "sk-ant-main" } }),
  );
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

/** The host's AWS setup as the tests want it: no metadata service, no aws command, nothing on the network. */
function fakeAws(check: BedrockCheck = { ok: true, detail: null }) {
  const aws = {
    result: check,
    detectRegion: vi.fn(async () => ({ region: "eu-central-1", source: "config" as const })),
    check: vi.fn<BedrockHost["check"]>(async (): Promise<BedrockCheck> => aws.result),
  };
  return aws;
}

function fakePaseo(persistence: { sessionId: string } | null = null) {
  const agent = {
    id: "agent-1",
    provider: "claude",
    status: "idle",
    archivedAt: null,
    lastUserMessageAt: null,
    persistence,
    model: "opus",
  };
  const notes: unknown[] = [];
  /** The timeline's rows, as Paseo pages them. */
  const rows: Array<{ item: unknown; turnId: string }> = [];
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }) },
    providers: { listAvailable: async () => ({ providers: [] }) },
    agents: {
      list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({
        refresh: async () => ({ agent }),
        send: async () => undefined,
        timeline: { append: async (item: unknown) => void notes.push(item), refetch: async () => ({ entries: rows }) },
        setMetadata: async () => undefined,
      }),
    },
  };
  return { paseo, notes, rows };
}

/**
 * The real Claude adapter for added accounts' homes, except it never asks Anthropic's edge where
 * it's seen from, and takes Claude Code for installed with nobody signed in to the CLI login, so
 * nothing runs the host's own `claude`.
 */
function claudeAdapter(): ClaudeAdapter {
  const adapter = new ClaudeAdapter();
  const identity = adapter.identity.bind(adapter);
  adapter.egress = async () => null;
  adapter.available = async () => ({ ok: true, detail: null });
  adapter.identity = async (home) =>
    home ? identity(home) : { signedIn: false, email: null, plan: null, organization: null, identity: null };
  return adapter;
}

function setUp(aws: BedrockHost = fakeAws(), claude: FamilyAdapter = claudeAdapter()) {
  const store = new StateStore(join(root, "paseo", "paseo-subscriptions", "data", "state.json"));
  const families = { resolve: async () => ({ claude: "claude" }) } as unknown as FamilyResolver;
  const reopen = async () => ({ ok: true as const });
  const apiUsage = new ApiUsageStore(join(root, "paseo", "paseo-subscriptions", "data", "api-usage.json"));
  const service = new Service(
    { claude, codex: { ...absentPi(), family: "codex" } as FamilyAdapter, pi: absentPi() },
    store,
    families,
    reopen,
    apiUsage,
    aws,
  );
  service.signOutRecheckMs = 0;
  services.push(service);
  return { service, store, apiUsage };
}

const open = (service: Service, paseo: unknown) =>
  service.onSessionOpen(
    {
      agentId: "agent-1",
      provider: "claude",
      reason: "create",
      purpose: "interactive",
      env: {},
      workspaceId: "w",
      cwd: root,
    } as never,
    { paseo } as never,
  );

type BedrockCounter = {
  countBedrockTurn(
    host: ReturnType<typeof fakePaseo>["paseo"],
    agentId: string,
    accountId: string,
    startedAt: number,
  ): Promise<void>;
};

const endTurn = (service: Service, paseo: unknown, message: string) =>
  service.onTurnEnded(
    {
      agent: { id: "agent-1", provider: "claude" },
      turnId: null,
      outcome: { kind: "failed", error: { message } },
    } as never,
    { paseo } as never,
  );

describe("AWS Bedrock accounts in the service", () => {
  it("keeps an access key's secret out of the registry, the app's view, settings and the log, and hands it to the session", async () => {
    const logged: string[] = [];
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation(
        (...args: unknown[]) => void logged.push(args.map(String).join(" ")),
      );
    }
    const aws = fakeAws();
    const { service, store } = setUp(aws);
    const { accountId, warning } = await service.addBedrockAccount({
      label: "Bedrock",
      region: "eu-central-1",
      source: "keys",
      accessKeyId: KEY_ID,
      secretAccessKey: SECRET,
      models: { opus: OPUS },
    });
    expect(warning).toBeNull();
    expect(aws.check).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ region: "eu-central-1", source: "keys" }),
    );
    const account = required(findAccount(await store.read(), accountId));
    expect(account).toMatchObject({
      family: "claude",
      auth: "api",
      provider: "bedrock",
      plan: "AWS Bedrock",
      kind: "managed",
    });
    const registry = await readFile(join(root, "paseo", "paseo-subscriptions", "data", "state.json"), "utf8");
    expect(registry).not.toContain(SECRET);
    expect(registry).not.toContain(KEY_ID);

    const { paseo } = fakePaseo();
    const view = await service.view(paseo as never);
    const card = required(view.accounts.find((entry) => entry.id === accountId));
    expect(card.bedrock).toMatchObject({
      region: "eu-central-1",
      source: "keys",
      keyHint: KEY_ID.slice(-4),
      models: { opus: OPUS },
    });
    expect(card.api).toBeNull();
    expect(card.apiEditable).toBe(false);
    expect(JSON.stringify(view)).not.toContain(SECRET);
    expect(JSON.stringify(view)).not.toContain(KEY_ID);

    await service.setAgentAccount(paseo as never, "agent-1", accountId).catch(() => undefined);
    const opened = await open(service, paseo);
    expect(opened?.env).toMatchObject({
      CLAUDE_CONFIG_DIR: account.home,
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "eu-central-1",
      AWS_ACCESS_KEY_ID: KEY_ID,
      AWS_SECRET_ACCESS_KEY: SECRET,
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_DEFAULT_OPUS_MODEL: OPUS,
    });
    const settings = await readFile(join(required(account.home), "settings.json"), "utf8");
    expect(JSON.parse(settings).env).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_API_KEY: "" });
    expect(settings).not.toContain(SECRET);
    expect(settings).not.toContain("apiKeyHelper");
    expect(settings).not.toContain("sk-ant-main");

    // An empty secret keeps the stored one for the same key ID; moving to the host's own credentials drops it.
    await service.updateBedrockAccount(accountId, { source: "keys", secretAccessKey: "" });
    expect(await readFile(join(required(account.home), "bedrock.json"), "utf8")).toContain(SECRET);
    await service.updateBedrockAccount(accountId, { source: "host" });
    expect(await readFile(join(required(account.home), "bedrock.json"), "utf8")).not.toContain(SECRET);
    expect(logged.join("\n")).not.toContain(SECRET);
  });

  it("refuses credentials AWS refuses, and saves ones it couldn't check with a warning", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const aws = fakeAws({ ok: false, fatal: true, message: "AWS refused the credentials: InvalidClientTokenId" });
    const { service, store } = setUp(aws);
    await expect(service.addBedrockAccount({ label: "Bad", region: "eu-central-1", source: "host" })).rejects.toThrow(
      /refused/,
    );
    expect((await store.read()).accounts).toHaveLength(0);
    expect(Object.keys((await store.read()).cleanup)).toEqual([]);
    aws.result = {
      ok: false,
      fatal: false,
      message: "The aws command isn't installed here, so the credentials weren't checked.",
    };
    const { warning } = await service.addBedrockAccount({ label: "Host", region: "eu-central-1", source: "host" });
    expect(warning).toMatch(/^Saved, but the aws command/);
    await expect(service.addBedrockAccount({ label: "Twice", region: "eu-central-1", source: "host" })).rejects.toThrow(
      /already added/,
    );
    await expect(
      service.addBedrockAccount({ label: "Nameless", region: "eu-central-1", source: "profile" }),
    ).rejects.toThrow(/profile/);
    await expect(service.addBedrockAccount({ label: "Nowhere", region: "Frankfurt", source: "host" })).rejects.toThrow(
      /region/,
    );
  });

  it("cools down after throttling, and shows AWS's refusal on the card until the settings change", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { service, store } = setUp();
    const { accountId } = await service.addBedrockAccount({ label: "Bedrock", region: "eu-central-1", source: "host" });
    const { paseo } = fakePaseo();
    await service.setAgentAccount(paseo as never, "agent-1", accountId).catch(() => undefined);
    await open(service, paseo);
    const before = Date.now();
    await endTurn(service, paseo, "API Error: 429 Too many tokens, please wait before trying again.");
    let account = required(findAccount(await store.read(), accountId));
    expect(account.signedIn).toBe(true);
    expect(Date.parse(account.limitedUntil ?? "") - before).toBeGreaterThanOrEqual(BEDROCK_THROTTLE_MS - 1_000);
    expect(Date.parse(account.limitedUntil ?? "") - before).toBeLessThanOrEqual(BEDROCK_THROTTLE_MS + 5_000);
    await service.clearLimit(accountId);
    await endTurn(
      service,
      paseo,
      "API Error: 403 AccessDeniedException: You don't have access to the model with the specified model ID.",
    );
    account = required(findAccount(await store.read(), accountId));
    expect(account.signedIn).toBe(false);
    const card = required((await service.view(paseo as never)).accounts.find((entry) => entry.id === accountId));
    expect(card.status).toBe("signed_out");
    expect(card.apiError).toMatch(/AccessDeniedException/);
    await service.updateBedrockAccount(accountId, {
      prices: { example: { input: 5, cachedInput: null, cacheWrite: null, output: 25 } },
    });
    expect(findAccount(await store.read(), accountId)).toMatchObject({ signedIn: false, apiError: card.apiError });
    await service.updateBedrockAccount(accountId, { models: { model: "eu.anthropic.claude-sonnet-example-v1:0" } });
    expect(findAccount(await store.read(), accountId)).toMatchObject({ signedIn: true, apiError: null });
  });

  it("checks the settings again when the registry has older ones on record", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const aws = fakeAws();
    const { service, store } = setUp(aws);
    const { accountId } = await service.addBedrockAccount({ label: "Host", region: "eu-central-1", source: "host" });
    const { identity } = required(findAccount(await store.read(), accountId));
    // The daemon stopped between the two writes of an edit.
    await store.update((draft) => {
      const limitedUntil = new Date(Date.now() + 300_000).toISOString();
      Object.assign(required(findAccount(draft, accountId)), { identity: "bedrock|old", limitedUntil });
    });
    aws.check.mockClear();
    await service.updateBedrockAccount(accountId, { region: "eu-central-1", source: "host" });
    expect(aws.check).toHaveBeenCalledTimes(1);
    expect(findAccount(await store.read(), accountId)).toMatchObject({ identity, limitedUntil: null });
  });

  it("checks a refused account again when its settings are saved unchanged", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const aws = fakeAws();
    const { service, store } = setUp(aws);
    const { accountId } = await service.addBedrockAccount({ label: "Host", region: "eu-central-1", source: "host" });
    const refuse = () =>
      store.update((draft) => {
        Object.assign(required(findAccount(draft, accountId)), { signedIn: false, apiError: "ExpiredToken" });
      });
    await refuse();
    aws.check.mockClear();
    // As after an `aws sso login`: the settings were right all along.
    await service.updateBedrockAccount(accountId, { region: "eu-central-1", source: "host" });
    expect(aws.check).toHaveBeenCalledTimes(1);
    expect(findAccount(await store.read(), accountId)).toMatchObject({ signedIn: true, apiError: null });
    await refuse();
    aws.check.mockResolvedValueOnce({ ok: false, fatal: true, message: "AWS refused those credentials." });
    await expect(service.updateBedrockAccount(accountId, { region: "eu-central-1", source: "host" })).rejects.toThrow(
      "AWS refused those credentials.",
    );
    expect(findAccount(await store.read(), accountId)).toMatchObject({ signedIn: false, apiError: "ExpiredToken" });
  });

  it("doesn't write an old secret over one saved while AWS was asked", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const aws = fakeAws();
    const { service, store } = setUp(aws);
    const secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const { accountId } = await service.addBedrockAccount({
      label: "Keys",
      region: "eu-central-1",
      source: "keys",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: secret,
    });
    await store.update((draft) => {
      required(findAccount(draft, accountId)).signedIn = false;
    });
    let answer!: (check: BedrockCheck) => void;
    aws.check.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const calls = aws.check.mock.calls.length;
    const unchanged = service.updateBedrockAccount(accountId, {}).catch((error: unknown) => error);
    await vi.waitFor(() => expect(aws.check).toHaveBeenCalledTimes(calls + 1));
    const newer = secret.split("").reverse().join("");
    await service.updateBedrockAccount(accountId, { secretAccessKey: newer });
    answer({ ok: true, detail: null });
    expect(await unchanged).toMatchObject({ message: expect.stringContaining("changed while these were being saved") });
    const home = required(findAccount(await store.read(), accountId)?.home);
    expect((await readBedrockAccount(home)).secretAccessKey).toBe(newer);
  });

  it("takes and clears a proxy, and drops the old region's limit with it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const claude = claudeAdapter();
    const { service, store } = setUp(fakeAws(), claude);
    const { accountId } = await service.addBedrockAccount({ label: "Host", region: "eu-central-1", source: "host" });
    expect(await service.setProxy(accountId, "http://user:secret@proxy.example:8443")).toBe(
      "http://user:•••@proxy.example:8443",
    );
    expect(await service.setProxy(accountId, "")).toBeNull();
    await store.update((draft) => {
      Object.assign(required(findAccount(draft, accountId)), {
        limitedUntil: new Date(Date.now() + 3_600_000).toISOString(),
        limitKind: "budget",
      });
    });
    await service.updateBedrockAccount(accountId, { region: "us-east-1" });
    expect(findAccount(await store.read(), accountId)).toMatchObject({ limitedUntil: null, limitKind: null });
  });

  /** A Bedrock account an agent runs on, with the host's AWS setup as `aws` says. */
  async function onBedrock(aws = fakeAws()) {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { service, store } = setUp(aws);
    const { accountId } = await service.addBedrockAccount({ label: "Bedrock", region: "eu-central-1", source: "host" });
    const { paseo, rows } = fakePaseo();
    await service.setAgentAccount(paseo as never, "agent-1", accountId).catch(() => undefined);
    await open(service, paseo);
    aws.check.mockClear();
    const account = async () => required(findAccount(await store.read(), accountId));
    return { service, paseo, rows, aws, account };
  }

  it.each([
    "The bucket listing was refused (AccessDenied), so I used the cached list.",
    // Paseo reports a turn that Claude Code ended on an API error as failed, so a completed turn only quotes one.
    "API Error: 403 The security token included in the request is expired",
  ])("leaves the account usable after a completed turn, whatever refusal its rows carry: %s", async (reply) => {
    const t = await onBedrock();
    const items = [
      { type: "user_message", text: "List the buckets." },
      {
        type: "notification",
        level: "warning",
        message: "MCP client for github failed to start: HTTP 401 Unauthorized",
      },
      {
        type: "error",
        message: "An error occurred (AccessDeniedException) when calling the ListBuckets operation: Access Denied",
      },
      { type: "assistant_message", text: reply },
    ];
    t.rows.push(...items.map((item) => ({ item, turnId: "t1" })));
    await t.service.onTurnEnded(
      { agent: { id: "agent-1", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" } } as never,
      { paseo: t.paseo } as never,
    );
    expect(await t.account()).toMatchObject({ signedIn: true, limitedUntil: null });
    // Nothing looked like Bedrock's own refusal, so the credentials weren't even checked.
    expect(t.aws.check).not.toHaveBeenCalled();
  });

  it("leaves the account as it is for a model the region doesn't offer, and tells the user how to fix it", async () => {
    const aws = fakeAws();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { service, store } = setUp(aws);
    const { accountId } = await service.addBedrockAccount({ label: "Bedrock", region: "eu-central-1", source: "host" });
    const { paseo, notes } = fakePaseo();
    await service.setAgentAccount(paseo as never, "agent-1", accountId).catch(() => undefined);
    await open(service, paseo);
    aws.check.mockClear();
    notes.length = 0;
    const text =
      "The model eu.anthropic.claude-sonnet-4-5-20250929-v1:0 is not available on your bedrock deployment. Try --model to switch to global.anthropic.claude-sonnet-5-5.";
    await endTurn(service, paseo, text);
    expect(findAccount(await store.read(), accountId)).toMatchObject({ signedIn: true, limitedUntil: null });
    expect(findAccount(await store.read(), accountId)?.apiError ?? null).toBeNull();
    expect(aws.check).not.toHaveBeenCalled();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      data: {
        outcome: "stayed",
        to: "Bedrock",
        detail: expect.stringMatching(
          /doesn't offer eu\.anthropic\.claude-sonnet-4-5-20250929-v1:0.*Sonnet.*Bedrock settings/,
        ),
      },
    });
  });

  it("checks the credentials again before taking a failed turn's refusal for signed out", async () => {
    // AWS still takes them: the 403 was another service's, so the account stays usable.
    const t = await onBedrock();
    await endTurn(
      t.service,
      t.paseo,
      "API Error: 403 AccessDeniedException: User is not authorized to perform this operation",
    );
    expect(t.aws.check).toHaveBeenCalledTimes(1);
    expect(await t.account()).toMatchObject({ signedIn: true });

    // The check can't get an answer (no aws command, the network): nothing is decided on the turn's word alone.
    t.aws.result = {
      ok: false,
      fatal: false,
      message: "The aws command isn't installed here, so the credentials weren't checked.",
    };
    await endTurn(t.service, t.paseo, "API Error: 403 The security token included in the request is expired");
    expect(t.aws.check).toHaveBeenCalledTimes(2);
    expect(await t.account()).toMatchObject({ signedIn: true });

    // AWS refuses them too: now it's signed out, with AWS's answer on the card.
    t.aws.result = { ok: false, fatal: true, message: "AWS refused the credentials: ExpiredToken" };
    await endTurn(t.service, t.paseo, "API Error: 403 The security token included in the request is expired");
    expect(t.aws.check).toHaveBeenCalledTimes(3);
    expect(await t.account()).toMatchObject({ signedIn: false, apiError: "AWS refused the credentials: ExpiredToken" });
  });

  it("ignores a late refusal after rotating the secret under the same key ID", async () => {
    const t = await onBedrock();
    const { id } = await t.account();
    await t.service.updateBedrockAccount(id, { source: "keys", accessKeyId: KEY_ID, secretAccessKey: SECRET });
    t.aws.check.mockImplementationOnce(async () => {
      await t.service.updateBedrockAccount(id, { secretAccessKey: SECRET.split("").reverse().join("") });
      return { ok: false, fatal: true, message: "ExpiredToken" };
    });
    await endTurn(t.service, t.paseo, "API Error: 403 The security token included in the request is expired");
    expect(t.aws.check).toHaveBeenCalledTimes(3);
    expect(await t.account()).toMatchObject({ signedIn: true, apiError: null });
  });

  it("signs it out without a check when Bedrock names the model as one it won't run", async () => {
    const t = await onBedrock();
    await endTurn(
      t.service,
      t.paseo,
      "API Error (eu.anthropic.claude-example-v1:0): 400 The provided model identifier is invalid.",
    );
    expect(t.aws.check).not.toHaveBeenCalled();
    expect(await t.account()).toMatchObject({
      signedIn: false,
      apiError: expect.stringMatching(/model identifier is invalid/),
    });
  });

  it("counts a turn's tokens from the Claude Code session file into the month the card shows", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { service } = setUp();
    const { accountId } = await service.addBedrockAccount({ label: "Bedrock", region: "eu-central-1", source: "host" });
    await service.updateBedrockAccount(accountId, {
      prices: { [OPUS]: { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 } },
    });
    const { paseo } = fakePaseo({ sessionId: SESSION });
    await service.setAgentAccount(paseo as never, "agent-1", accountId).catch(() => undefined);
    await open(service, paseo);
    const projects = join(root, "claude", "projects", "-work-app");
    await mkdir(projects, { recursive: true });
    await service.onTurnStarted({ id: "agent-1", provider: "claude" }, { paseo } as never);
    const usage = {
      input_tokens: 1_000,
      cache_read_input_tokens: 10_000,
      cache_creation_input_tokens: 2_000,
      output_tokens: 500,
    };
    await writeFile(
      join(projects, `${SESSION}.jsonl`),
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { id: "msg_1", model: OPUS, usage } })}\n`,
    );
    const count = vi.spyOn(service as unknown as BedrockCounter, "countBedrockTurn");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      await service.onTurnEnded(
        {
          agent: { id: "agent-1", provider: "claude" },
          turnId: null,
          outcome: { kind: "completed" },
        } as never,
        { paseo } as never,
      );
      expect(count).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_500);
      await required(count.mock.results[0]).value;
    } finally {
      vi.useRealTimers();
    }
    const card = required((await service.view(paseo as never)).accounts.find((entry) => entry.id === accountId));
    expect(card.bedrock?.usage?.models[OPUS]).toEqual({
      input: 13_000,
      cachedInput: 10_000,
      cacheWrite: 2_000,
      output: 500,
    });
  });

  it("counts nothing for a message that never started", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { service } = setUp();
    const { accountId } = await service.addBedrockAccount({ label: "Bedrock", region: "eu-central-1", source: "host" });
    const { paseo } = fakePaseo({ sessionId: SESSION });
    const context = { paseo } as never;
    const projects = join(root, "claude", "projects", "-work-app");
    await mkdir(projects, { recursive: true });
    const line = (id: string, minutesAgo: number, output: number) =>
      `${JSON.stringify({
        type: "assistant",
        timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
        message: { id, model: OPUS, usage: { input_tokens: 0, output_tokens: output } },
      })}\n`;
    await service.setAgentAccount(paseo as never, "agent-1", accountId).catch(() => undefined);
    await open(service, paseo);
    const count = vi.spyOn(service as unknown as BedrockCounter, "countBedrockTurn");
    const end = async (turnId: string | null, outcome: object) => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        await service.onTurnEnded({ agent: { id: "agent-1", provider: "claude" }, turnId, outcome } as never, context);
        await vi.advanceTimersByTimeAsync(1_500);
        await Promise.all(count.mock.results.map(({ value }) => value));
      } finally {
        vi.useRealTimers();
      }
    };
    await service.onTurnStarted({ id: "agent-1", provider: "claude", turnId: "t1" } as never, context);
    // The conversation ran on a Claude subscription 40 minutes ago, before it came here.
    await writeFile(
      join(projects, `${SESSION}.jsonl`),
      line("msg_subscription", 40, 1_000_000) + line("msg_bedrock", 0, 500),
    );
    await end("t1", { kind: "completed" });
    await end(null, { kind: "failed", error: { message: "Claude session is closed" } });
    const { accounts } = await service.view(paseo as never);
    const { bedrock } = required(accounts.find((entry) => entry.id === accountId));
    expect(bedrock?.usage?.models[OPUS]?.output).toBe(500);
  });

  it.each([
    ["", true],
    [", also when the plugin restarted during the turn", false],
  ])("leaves out what a subscription used just before the agent came here%s", async (_, started) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { service } = setUp();
    const { accountId } = await service.addBedrockAccount({ label: "Bedrock", region: "eu-central-1", source: "host" });
    const { paseo } = fakePaseo({ sessionId: SESSION });
    const context = { paseo } as never;
    const agent = { id: "agent-1", provider: "claude" };
    const projects = join(root, "claude", "projects", "-work-app");
    await mkdir(projects, { recursive: true });
    const line = (id: string, at: number) => {
      const message = { id, model: OPUS, usage: { input_tokens: 0, output_tokens: 500 } };
      return `${JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), message })}\n`;
    };
    const before = line("msg_subscription", Date.now() - 3_000);
    await service.setAgentAccount(paseo as never, "agent-1", accountId).catch(() => undefined);
    await open(service, paseo);
    if (started) await service.onTurnStarted({ ...agent, turnId: "t1" } as never, context);
    await writeFile(join(projects, `${SESSION}.jsonl`), before + line("msg_bedrock", Date.now()));
    const count = vi.spyOn(service as unknown as BedrockCounter, "countBedrockTurn");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      await service.onTurnEnded({ agent, turnId: "t1", outcome: { kind: "completed" } } as never, context);
      await vi.advanceTimersByTimeAsync(1_500);
      await required(count.mock.results[0]).value;
    } finally {
      vi.useRealTimers();
    }
    const card = required((await service.view(paseo as never)).accounts.find((entry) => entry.id === accountId));
    expect(card.bedrock?.usage?.models[OPUS]?.output).toBe(500);
  });

  it("does not recreate usage for an account removed while locating the completed turn", async () => {
    const { service, store, apiUsage } = setUp();
    const { accountId } = await service.addBedrockAccount({ label: "Bedrock", region: "eu-central-1", source: "host" });
    const { paseo } = fakePaseo({ sessionId: SESSION });
    const ref = paseo.agents.ref();
    paseo.agents.ref = () => ({
      ...ref,
      refresh: async () => {
        await store.update((draft) => {
          draft.accounts = draft.accounts.filter((account) => account.id !== accountId);
        });
        return ref.refresh();
      },
    });
    const counter = service as unknown as BedrockCounter;
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const run = counter.countBedrockTurn(paseo, "agent-1", accountId, Date.now());
      await vi.advanceTimersByTimeAsync(1_500);
      await run;
    } finally {
      vi.useRealTimers();
    }
    expect((await apiUsage.read()).accounts[accountId]).toBeUndefined();
  });
});

// A new Bedrock account runs Claude Code too, so it can start on the default sessions folder.
describe("a new Bedrock account's sessions", () => {
  it("are the CLI's when asked, and its own otherwise", async () => {
    const { service } = setUp();
    const add = (label: string, region: string, shareSessions?: boolean) =>
      service.addBedrockAccount({
        label,
        region,
        source: "keys",
        accessKeyId: KEY_ID,
        secretAccessKey: SECRET,
        shareSessions,
      });
    const shared = await add("Shared", "eu-central-1", true);
    const own = await add("Own", "us-east-1");
    const { paseo } = fakePaseo();
    const view = await service.view(paseo as never);
    expect(view.accounts.find((entry) => entry.id === shared.accountId)?.sessionsShared).toBe(true);
    expect(view.accounts.find((entry) => entry.id === own.accountId)?.sessionsShared).toBe(false);
  });

  it("can be shared and separated later", async () => {
    const { service, store } = setUp();
    const { accountId } = await service.addBedrockAccount({
      label: "Bedrock",
      region: "us-east-1",
      source: "keys",
      accessKeyId: KEY_ID,
      secretAccessKey: SECRET,
    });
    const home = required(findAccount(await store.read(), accountId)?.home);
    await mkdir(join(home, "sessions"), { recursive: true });
    await writeFile(join(home, "sessions", "101.json"), "{}");
    const cliCopy = join(root, "claude", "sessions", "101.json");

    expect(await service.setSessionsShared(accountId, true)).toBe(true);
    expect(await readFile(cliCopy, "utf8")).toBe("{}");
    expect(await service.setSessionsShared(accountId, false)).toBe(false);
    expect(await readFile(cliCopy, "utf8")).toBe("{}");
    expect(await readFile(join(home, "bedrock.json"), "utf8")).toContain(SECRET);
  });
});

describe("a Bedrock account's home (#69)", () => {
  it("stays in homes/ with no terminal script, is never imported as a subscription, and goes with its account", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const claude = claudeAdapter();
    // Nothing runs on any home, so every home that's due to move would.
    claude.homesInUse = async () => new Set<string>();
    const { service, store } = setUp(fakeAws(), claude);
    const { accountId } = await service.addBedrockAccount({
      label: "Bedrock",
      region: "eu-central-1",
      source: "keys",
      accessKeyId: KEY_ID,
      secretAccessKey: SECRET,
    });
    const home = required(findAccount(await store.read(), accountId)?.home);
    expect(dirname(home)).toBe(join(root, "paseo", "paseo-subscriptions", "data", "homes"));
    await service.placeHomes();
    expect(findAccount(await store.read(), accountId)?.home).toBe(home);
    expect((await store.read()).moves).toEqual({});
    expect(await readFile(join(home, "bedrock.json"), "utf8")).toContain(SECRET);
    const scripts = await readdir(join(root, "scripts")).catch(() => [] as string[]);
    expect(scripts.filter((name) => name.startsWith("claude-"))).toEqual([]);

    // Removed, it waits in homes/ to be deleted, bedrock.json and all, and can't come back as a subscription account.
    const { paseo } = fakePaseo();
    const cleanup = vi.spyOn(service, "cleanUpHomes").mockResolvedValue(undefined);
    await service.remove(paseo as never, accountId);
    expect(Object.keys((await store.read()).cleanup)).toEqual([home]);
    await writeFile(join(home, ".claude.json"), "{}");
    await expect(service.importAccount(home)).rejects.toThrow(/AWS Bedrock account's folder/);
    expect((await store.read()).accounts.some((account) => account.home === home)).toBe(false);

    cleanup.mockRestore();
    await service.cleanUpHomes(paseo as never);
    await expect(lstat(home)).rejects.toMatchObject({ code: "ENOENT" });
    expect(Object.keys((await store.read()).cleanup)).toEqual([]);
  });
});

describe("the host's AWS region", () => {
  /** A Claude adapter that touches nothing on the host. */
  function quietClaude(): FamilyAdapter {
    return {
      family: "claude",
      portable: true,
      usageSpacingMs: 0,
      available: async () => ({ ok: true, detail: null }),
      prepareHome: async () => undefined,
      env: async () => ({}),
      identity: async () => ({ signedIn: false, email: null, plan: null, organization: null, identity: null }),
      usage: async () => ({
        fetchedAt: new Date().toISOString(),
        windows: [],
        error: null,
        cached: false,
        resets: null,
      }),
      redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
      login: async () => {
        throw new Error("not in tests");
      },
      logout: async () => undefined,
      detectLimit: () => null,
      detectSignOut: () => null,
    } as unknown as FamilyAdapter;
  }

  it("is never looked up at startup, by upkeep or for the state view, only when the Bedrock form asks", async () => {
    const aws = fakeAws();
    const { service } = setUp(aws, quietClaude());
    const { paseo } = fakePaseo();
    service.attach(paseo as never);
    await service.start();
    const view = await service.view(paseo as never, true);
    expect(view).not.toHaveProperty("awsRegion");
    await service.view(paseo as never);
    expect(aws.detectRegion).not.toHaveBeenCalled();

    expect(await service.detectBedrockRegion()).toEqual({ region: "eu-central-1", source: "config" });
    expect(aws.detectRegion).toHaveBeenCalledTimes(1);
  });

  it("answers no region rather than an error when the lookup fails", async () => {
    const aws = fakeAws();
    aws.detectRegion.mockRejectedValueOnce(new Error("metadata service unreachable"));
    const { service } = setUp(aws, quietClaude());
    expect(await service.detectBedrockRegion()).toEqual({ region: null, source: null });
  });
});

describe("Bedrock and API-key Claude accounts (#65) stay apart", () => {
  it("never takes an API-key account for Bedrock, nor the other way round", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const aws = fakeAws();
    const { service, store } = setUp(aws);
    const keyed = await service.addApiAccount({
      family: "claude",
      label: "Key",
      keyKind: "api_key",
      key: "sk-ant-api03-example-key-0123456789",
    });
    const { accountId: bedrock } = await service.addBedrockAccount({
      label: "Bedrock",
      region: "eu-central-1",
      source: "host",
    });
    const state = await store.read();
    expect(findAccount(state, keyed)).toMatchObject({ family: "claude", auth: "api" });
    expect(findAccount(state, keyed)?.provider).toBeUndefined();
    expect(findAccount(state, bedrock)?.provider).toBe("bedrock");

    const { paseo } = fakePaseo();
    const cards = (await service.view(paseo as never)).accounts;
    const keyCard = required(cards.find((entry) => entry.id === keyed));
    const bedrockCard = required(cards.find((entry) => entry.id === bedrock));
    expect(keyCard).toMatchObject({ bedrock: null, apiEditable: true, api: { keyKind: "api_key" } });
    expect(bedrockCard).toMatchObject({
      apiEditable: false,
      api: null,
      bedrock: { region: "eu-central-1", source: "host" },
    });

    // Each keeps its own form.
    await service.updateApiAccount(keyed, { keyKind: "api_key", baseUrl: "", disableTelemetry: true });
    expect(
      (await service.view(paseo as never)).accounts.find((entry) => entry.id === keyed)?.api?.disableTelemetry,
    ).toBe(true);
    await expect(service.updateBedrockAccount(keyed, { region: "us-east-1" })).rejects.toThrow(
      /isn't an AWS Bedrock account/,
    );
    await expect(
      service.updateApiAccount(bedrock, { keyKind: "api_key", key: "sk-ant-api03-other-key-0123456789" }),
    ).rejects.toThrow(/AWS Bedrock account/);
    await expect(service.startLogin("claude", "browser", bedrock)).rejects.toThrow(/AWS credentials/);

    // An API-key account's session is the #65 one: its key from settings, no Bedrock.
    await service.setAgentAccount(paseo as never, "agent-1", keyed).catch(() => undefined);
    const opened = await open(service, paseo);
    expect(opened?.env.CLAUDE_CODE_USE_BEDROCK).toBe("");
    const settings = JSON.parse(
      await readFile(join(required(findAccount(state, keyed)?.home), "settings.json"), "utf8"),
    );
    expect(settings.env).toMatchObject({
      ANTHROPIC_API_KEY: "sk-ant-api03-example-key-0123456789",
      CLAUDE_CODE_USE_BEDROCK: "",
    });
    expect(aws.check).toHaveBeenCalledOnce();
  });
});
