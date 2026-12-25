import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ACCOUNT_METADATA_KEY } from "../../shared/model";
import { required } from "../../shared/required.test-support";
import { saveVertex } from "../../shared/rpc";
import { run } from "../runtime/run-command";
import { Service } from "../service";
import { rememberProviderEnvs } from "../storage/provider-config";
import { StateStore } from "../storage/state";
import { absentPi } from "../testing/fakes.test-support";

vi.mock("../runtime/run-command", { spy: true });

let root: string;
let service: Service;
let store: StateStore;
const input = { label: "Work", region: "global", openCode: false, family: "claude" as const };
const paseo = {
  config: { get: async () => ({ config: { providers: {} } }) },
  providers: { listAvailable: async () => ({ providers: [] }) },
  agents: {
    list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
    ref: () => ({ refresh: async () => ({ agent: null }), setMetadata: async () => {} }),
  },
};
function open(provider: string, metadata: unknown) {
  return service.onSessionOpen(
    {
      agentId: provider,
      provider,
      cwd: root,
      env: { ANTHROPIC_API_KEY: "ambient" },
      metadata,
      reason: "create",
      purpose: "interactive",
    } as never,
    { paseo } as never,
  );
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "vertex-test-")));
  vi.stubEnv("PASEO_HOME", root);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "claude"));
  vi.stubEnv("CLAUDE_SECURESTORAGE_CONFIG_DIR", join(root, "claude"));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "pi"));
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", undefined);
  vi.stubEnv("PASEO_OPENCODE_SERVER_URL", undefined);
  const file = join(root, "account.json");
  vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", file);
  await writeFile(
    file,
    JSON.stringify({
      type: "service_account",
      project_id: "work-project",
      client_email: "test@work-project.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----fake-fixture",
      token_uri: "https://oauth2.googleapis.com/token",
    }),
  );
  vi.mocked(run).mockClear().mockResolvedValue({ code: 0, stdout: "fake-result", stderr: "", timedOut: false });
  store = new StateStore(join(root, "state.json"));
  service = new Service(
    {
      claude: {
        ...absentPi(),
        family: "claude",
        detectLimit: () => ({ kind: "budget", resetsAt: null, message: "fixture" }),
      },
      codex: { ...absentPi(), family: "codex" },
      pi: absentPi(),
      antigravity: { ...absentPi(), family: "antigravity", portable: false },
    },
    store,
    { resolve: async () => ({ claude: "claude", pi: "pi", customPi: "pi", antigravity: "antigravity" }) } as never,
  );
});
afterEach(async () => {
  await service.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});
it("opens Claude in the account's region whatever Paseo's provider settings name for one model", async () => {
  rememberProviderEnvs({ claude: "claude" }, { claude: { env: { VERTEX_REGION_CLAUDE_HAIKU_4_5: "us-east5" } } });
  try {
    const { accountId } = await service.saveVertex({ ...input, family: "claude" });
    const session = await open("claude", { [ACCOUNT_METADATA_KEY]: accountId });
    expect(session?.env.VERTEX_REGION_CLAUDE_HAIKU_4_5).toBe("");
  } finally {
    rememberProviderEnvs({}, {});
  }
});
it.each(["claude", "antigravity", "pi"] as const)(
  "opens %s with the selected service account in a private home",
  async (family) => {
    vi.stubEnv("VERTEX_REGION_CLAUDE_HAIKU_4_5", "us-east5");
    const { accountId } = await service.saveVertex({ ...input, family });
    const session = await open(family, { [ACCOUNT_METADATA_KEY]: accountId });
    expect(session?.env.GOOGLE_APPLICATION_CREDENTIALS).toBe(join(root, "account.json"));
    // The daemon's region for one model would come before the account's.
    if (family === "claude") expect(session?.env.VERTEX_REGION_CLAUDE_HAIKU_4_5).toBe("");
    const settings = (await store.read()).accounts.find((a) => a.id === accountId);
    expect(settings?.auth).toBe("api");
    expect(settings?.vertex?.project).toBe("work-project");
    if (family === "claude")
      expect(session?.env).toMatchObject({
        ANTHROPIC_API_KEY: "",
        CLAUDE_CODE_USE_VERTEX: "1",
        CLAUDE_CONFIG_DIR: settings?.home,
        ANTHROPIC_VERTEX_PROJECT_ID: "work-project",
      });
    if (family === "antigravity") expect(session?.env).toMatchObject({ AGY_ADC_AUTH: "true", HOME: settings?.home });
    if (family === "pi")
      expect(session?.env).toMatchObject({
        PI_CODING_AGENT_DIR: settings?.home,
        GOOGLE_CLOUD_LOCATION: "global",
        ANTHROPIC_API_KEY: "",
        PI_CODING_AGENT_SESSION_DIR: expect.stringContaining("sessions"),
      });
    const view = await service.view(paseo as never);
    const card = view.accounts.find((a) => a.id === accountId);
    expect(card).toMatchObject({
      vertex: { region: "global", project: "work-project" },
      fallbackEligible: false,
      launcher: null,
      proxyEditable: false,
      sessionsShared: null,
    });
    expect(JSON.stringify(card)).not.toContain("account.json");
    expect(await readFile(join(root, "state.json"), "utf8")).not.toMatch(/fake-fixture|fake-result|gserviceaccount/);
    await expect(service.saveVertex({ ...input, family })).rejects.toThrow("already connected");
    await service.saveVertex({ ...input, family, accountId, label: "Updated" });
    expect((await store.read()).accounts.find((a) => a.id === accountId)?.label).toBe("Updated");
  },
);
it("fills an empty Pi catalog from an explicit default without replacing a chosen model", async () => {
  const profile = { ...input, family: "pi" as const, model: "gemini-test" };
  await expect(service.saveVertex({ ...profile, model: "claude-test" })).rejects.toThrow("Gemini");
  const { accountId } = await service.saveVertex(profile);
  const create = (model?: string, provider = "pi") =>
    service.onAgentCreate({ metadata: {}, config: { provider, cwd: root, model } } as never, { paseo } as never);
  expect(await create()).toBeUndefined();
  await store.update((draft) => {
    draft.defaults.pi = accountId;
  });
  expect((await create())?.config.model).toBe("google-vertex/gemini-test");
  expect((await create(undefined, "customPi"))?.config.model).toBe("google-vertex/gemini-test");
  expect(await create(undefined, "privatePi")).toBeUndefined();
  expect(await create("google-vertex/other")).toBeUndefined();
  const card = (await service.view(paseo as never)).accounts.find((a) => a.id === accountId);
  expect(card?.vertex?.model).toBe("gemini-test");
  await store.update((draft) => {
    const account = draft.accounts.find((a) => a.id === accountId);
    if (account) account.disabled = true;
  });
  expect(await create()).toBeUndefined();
});
it("only applies the opted-in profile to Vertex models on OpenCode", async () => {
  const { accountId } = await service.saveVertex({ ...input, openCode: true });
  const created = await service.onAgentCreate(
    { config: { provider: "opencode", model: "google-vertex/gemini-test", cwd: root } } as never,
    { paseo } as never,
  );
  expect(await open("opencode", {})).toBeUndefined();
  expect(await open("opencode", created?.metadata)).toMatchObject({
    wrap: ["/usr/bin/env"],
    env: { GOOGLE_VERTEX_PROJECT: "work-project" },
  });
  vi.spyOn(paseo.config, "get").mockResolvedValueOnce({
    config: { providers: { opencode: { env: { PASEO_OPENCODE_SERVER_URL: "https://example.test" } } } },
  });
  expect(await open("opencode", created?.metadata)).toBeUndefined();
  await store.update((draft) => {
    const a = draft.accounts.find((a) => a.id === accountId);
    if (a) a.limitedUntil = new Date(Date.now() + 60000).toISOString();
  });
  expect(await open("opencode", created?.metadata)).toBeUndefined();
  await store.update((draft) => {
    const a = draft.accounts.find((a) => a.id === accountId);
    if (a) {
      a.limitedUntil = null;
      a.disabled = true;
    }
  });
  expect(await open("opencode", created?.metadata)).toBeUndefined();
});
it.each(["claude", "pi"] as const)("keeps %s CLI proxy changes out of isolated Vertex homes", async (family) => {
  const adapter = {
    ...absentPi(),
    family,
    prepareHome: vi.fn(async () => {}),
    setProxy: vi.fn(async () => {}),
    api: async () => null,
    proxyState: async () => ({ own: null, inherited: null, file: "settings.json", blocked: null }),
    ...(family === "claude" && { clearTextProxy: async () => null }),
  };
  await service.stop();
  service = new Service(
    {
      claude: { ...absentPi(), family: "claude" },
      codex: { ...absentPi(), family: "codex" },
      pi: absentPi(),
      [family]: adapter,
    },
    store,
  );
  const { accountId } = await service.saveVertex({ ...input, family });
  await store.update((draft) => {
    const profile = required(draft.accounts.find((a) => a.id === accountId));
    const main = {
      ...profile,
      id: "main",
      kind: "main" as const,
      home: null,
      auth: "subscription" as const,
      identity: null,
    };
    delete main.vertex;
    draft.accounts.push(main);
  });
  await service.setProxy("main", "https://proxy.example.test");
  await store.drain();
  expect(adapter.setProxy).toHaveBeenCalledOnce();
  expect(adapter.prepareHome).not.toHaveBeenCalled();
});
it("ignores a limit if the project changed while fetching the failed turn", async () => {
  const { accountId } = await service.saveVertex(input);
  await open("claude", { [ACCOUNT_METADATA_KEY]: accountId });
  const refetch = vi.fn(async () => {
    await service.saveVertex({ ...input, accountId, project: "other-project" });
    return { entries: [] };
  });
  const agents = { ...paseo.agents, ref: () => ({ ...paseo.agents.ref(), timeline: { refetch } }) };
  await service.onTurnEnded(
    { agent: { id: "claude", provider: "claude" }, outcome: { kind: "failed" }, turnId: "old-project" } as never,
    { paseo: { ...paseo, agents } } as never,
  );
  expect(refetch).toHaveBeenCalledOnce();
  expect((await store.read()).accounts[0]?.limitedUntil).toBeNull();
});
it("logs an added and a changed account by project, without the service account", async () => {
  const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const { accountId } = await service.saveVertex(input);
  await service.saveVertex({ ...input, accountId, project: "other-project" });
  const lines = logged.mock.calls.flat().join("\n");
  expect(lines).toMatch(/added Vertex AI account .*\n.*updated Vertex AI account .*other-project/);
  expect(lines).not.toContain("gserviceaccount.com");
});
it("keeps limits on rename but isolates a new project from the old session", async () => {
  const { accountId } = await service.saveVertex(input);
  await open("claude", { [ACCOUNT_METADATA_KEY]: accountId });
  const until = new Date(Date.now() + 60000).toISOString();
  await store.update((draft) => {
    const a = required(draft.accounts.find((a) => a.id === accountId));
    a.limitedUntil = until;
    a.limitKind = "window";
    a.modelLimits = { opus: { until, at: new Date().toISOString(), source: "turn" } };
  });
  await service.saveVertex({ ...input, accountId, label: "Renamed" });
  expect((await store.read()).accounts[0]?.limitedUntil).toBe(until);
  await service.saveVertex({ ...input, accountId, project: "other-project" });
  const state = await store.read();
  expect(state.accounts[0]).toMatchObject({ limitedUntil: null, limitKind: null, modelLimits: {} });
  expect(state.sessions.claude?.vertexIdentity).toBeTruthy();
  expect(state.sessions.claude?.vertexIdentity).not.toBe(state.accounts[0]?.identity);
  expect((await open("claude", { [ACCOUNT_METADATA_KEY]: accountId }))?.env.ANTHROPIC_VERTEX_PROJECT_ID).toBe(
    "other-project",
  );
});
it("rejects pasted secrets and non-service credentials before invoking gcloud", async () => {
  expect(saveVertex.input.safeParse({ ...input, credentialsPath: '{"private_key":"fake"}' }).success).toBe(false);
  await writeFile(join(root, "account.json"), '{"type":"external_account"}');
  await expect(service.saveVertex(input)).rejects.toThrow("Google service account");
  expect(run).not.toHaveBeenCalled();
});
it("uses an isolated profile for discovery and refuses a replaced account file", async () => {
  const { accountId } = await service.saveVertex(input);
  const request = { accountId, project: "work-project", region: "us-central1" };
  vi.mocked(run).mockResolvedValueOnce({ code: 0, stdout: "[]", stderr: "", timedOut: false });
  await expect(service.discoverVertex(request)).resolves.toEqual([]);
  const env = vi.mocked(run).mock.lastCall?.[2]?.env;
  const file = join(root, "account.json");
  expect(env?.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE).toBe(file);
  const profile = env?.CLOUDSDK_CONFIG;
  if (!profile) throw new Error("Missing gcloud profile");
  await expect(readFile(profile)).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(file, (await readFile(file, "utf8")).replace("test@", "other@"));
  vi.mocked(run).mockClear();
  await expect(service.discoverVertex(request)).rejects.toThrow("file changed");
  expect(run).not.toHaveBeenCalled();
});
it("keeps a rejected sign-in out of the registry and hides command output", async () => {
  vi.mocked(run).mockResolvedValueOnce({ code: 1, stdout: "", stderr: "private diagnostic", timedOut: false });
  await expect(service.saveVertex(input)).rejects.toThrow(
    /^Google sign-in failed\. Check the service account key and the host's connection\.$/,
  );
  expect((await store.read()).accounts.some((a) => a.vertex)).toBe(false);
});
