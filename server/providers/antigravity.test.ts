import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { rememberProviderEnvs } from "../storage/provider-config";
import {
  AntigravityAdapter,
  AntigravityLogin,
  antigravityConversationId,
  antigravityEmail,
  copyAntigravityConversation,
  normalizeAntigravityGatewayUrl,
  parseAgyCredits,
  parseAntigravityUsage,
} from "./antigravity";
import { acpCommand, familiesFromConfig } from "./families";
import { detectAntigravityLimit, detectAntigravitySignOut } from "./limits";

/** `binaries` caches `config.json` for 60 s (see `readProviders` there), so each shape below reimports it. */
async function freshAntigravityBinary(): Promise<() => Promise<string>> {
  vi.resetModules();
  const { antigravityBinary } = await import("./binaries");
  return antigravityBinary;
}

describe("Antigravity accounts", () => {
  it("reads the native conversation ID from Paseo's versioned persistence token", () => {
    const id = "7747ca9c-b8f8-4d73-8a25-3276c9cc53a3";
    expect(antigravityConversationId(`plugin:${JSON.stringify({ version: 1, data: { conversationId: id } })}`)).toBe(
      id,
    );
    expect(antigravityConversationId(`plugin:${JSON.stringify({ version: 1, data: { sessionId: id } })}`)).toBe(id);
    expect(antigravityConversationId("plugin:invalid")).toBeNull();
    expect(antigravityConversationId('plugin:{"version":2,"data":{"conversationId":"unknown"}}')).toBeNull();
  });
  it.skipIf(process.platform !== "linux" || spawnSync("sqlite3", ["-version"]).status !== 0)(
    "snapshots one conversation and refuses a newer or open destination",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "zerosub-agy-snapshot-"));
      try {
        const id = "7747ca9c-b8f8-4d73-8a25-3276c9cc53a3";
        const from = join(root, "from");
        const to = join(root, "to");
        const alias = join(root, "alias");
        const directory = (home: string) => join(home, ".gemini", "antigravity-cli", "conversations");
        const db = (home: string) => join(directory(home), `${id}.db`);
        await mkdir(directory(from), { recursive: true });
        execFileSync("sqlite3", [db(from), "CREATE TABLE history (message); INSERT INTO history VALUES ('first');"]);
        await symlink(from, alias);
        expect(await copyAntigravityConversation(id, from, alias)).toBe(false);
        expect(await copyAntigravityConversation(id, from, to)).toBe(true);
        expect(execFileSync("sqlite3", [db(to), "SELECT message FROM history;"], { encoding: "utf8" })).toBe("first\n");
        // An untouched installed snapshot must not look newer than its own source.
        expect(await copyAntigravityConversation(id, from, to)).toBe(true);
        execFileSync("sqlite3", [db(from), "PRAGMA journal_mode=WAL;"]);
        const writer = spawn("sqlite3", ["-batch", db(from)]);
        const exited = once(writer, "exit");
        try {
          const written = once(writer.stdout, "data");
          writer.stdin.write("INSERT INTO history VALUES ('from WAL'); SELECT 'written';\n");
          expect(String((await written)[0])).toContain("written");
          const stale = new Date(Date.now() - 10000);
          await utimes(db(from), stale, stale);
          expect(await copyAntigravityConversation(id, from, to)).toBe(true);
          expect(execFileSync("sqlite3", [db(to), "SELECT message FROM history;"], { encoding: "utf8" })).toBe(
            "first\nfrom WAL\n",
          );
        } finally {
          writer.stdin.end();
          await exited;
        }
        // A closed WAL database can switch back immediately, without reopening the old account.
        expect(await copyAntigravityConversation(id, from, to)).toBe(true);
        execFileSync("sqlite3", [db(to), "INSERT INTO history VALUES ('back');"]);
        expect(await copyAntigravityConversation(id, to, from)).toBe(true);
        expect(execFileSync("sqlite3", [db(from), "SELECT message FROM history;"], { encoding: "utf8" })).toBe(
          "first\nfrom WAL\nback\n",
        );
        const newer = new Date(Date.now() + 1000);
        await utimes(db(to), newer, newer);
        expect(await copyAntigravityConversation(id, from, to)).toBe(false);
        const older = new Date(Date.now() - 1000);
        await utimes(db(to), older, older);
        await writeFile(`${db(to)}-wal`, "");
        expect(await copyAntigravityConversation(id, from, to)).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== "linux" || spawnSync("sqlite3", ["-version"]).status !== 0)(
    "keeps an existing conversation when the source is empty and replaces an empty destination",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "zerosub-agy-empty-"));
      try {
        const id = "7747ca9c-b8f8-4d73-8a25-3276c9cc53a3";
        const from = join(root, "from");
        const to = join(root, "to");
        const directory = (home: string) => join(home, ".gemini", "antigravity-cli", "conversations");
        const db = (home: string) => join(directory(home), `${id}.db`);
        await mkdir(directory(from), { recursive: true });
        await mkdir(directory(to), { recursive: true });
        execFileSync("sqlite3", [db(to), "CREATE TABLE history (message); INSERT INTO history VALUES ('keep');"]);
        const earlier = new Date(Date.now() - 1000);
        await utimes(db(to), earlier, earlier);
        await writeFile(db(from), "");
        expect(await copyAntigravityConversation(id, from, to)).toBe(false);
        expect(execFileSync("sqlite3", [db(to), "SELECT message FROM history;"], { encoding: "utf8" })).toBe("keep\n");
        expect(await copyAntigravityConversation(id, to, from)).toBe(true);
        expect(execFileSync("sqlite3", [db(from), "SELECT message FROM history;"], { encoding: "utf8" })).toBe(
          "keep\n",
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("recognizes the CLI's individual quota reply and reads its reset countdown", () => {
    const hit = detectAntigravityLimit(
      {
        outcome: { kind: "completed" },
        timeline: [
          {
            type: "assistant_message",
            text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 40h32m16s.",
          },
        ],
      },
      new Date("2026-12-11T00:00:00Z"),
    );
    expect(hit).toMatchObject({ kind: "window", resetsAt: "2026-12-12T16:32:16.000Z" });
    expect(
      detectAntigravityLimit({
        outcome: { kind: "completed" },
        timeline: [{ type: "assistant_message", text: "The quota has been exceeded." }],
      }),
    ).toBeNull();
  });

  it.each([
    ["You have exhausted your quota on this model.", "window"],
    ["Third-party quota reached.", "window"],
    ["5-hour usage limit reached", "window"],
    ["Your organization's prepaid balance is insufficient. Contact your administrator to add funds.", "budget"],
    ["Your AI credits balance is too low to continue.", "window"],
    ["Your organization is out of prepaid AI credits. Contact your administrator to add more credits.", "budget"],
  ] as const)("recognizes agy's other limit errors: %s", (error, kind) => {
    const turn = (text: string, outcome: object = { kind: "completed" }) =>
      detectAntigravityLimit({ outcome, timeline: [{ type: "assistant_message", text }] } as never);
    expect(turn(`\n⚠ ${error}\n`)).toEqual({ message: `⚠ ${error}`, kind, resetsAt: null });
    expect(turn("", { kind: "failed", error: { message: error } })).toMatchObject({ kind });
    // A reply that quotes it.
    expect(turn(`${error} That's what the log says.`)).toBeNull();
    expect(turn(`The log says: ⚠ ${error}`)).toBeNull();
  });

  it("checks the sign-in when agy ends a turn on an expired one", () => {
    const turn = (text: string) =>
      detectAntigravitySignOut({
        outcome: { kind: "completed" },
        timeline: [{ type: "assistant_message", text }],
      } as never);
    expect(turn("\n⚠ Authentication expired. Please log back in.\n")).toBe(
      "⚠ Authentication expired. Please log back in.",
    );
    expect(turn("Authentication expired. Please log back in. The server returns this when")).toBeNull();
  });

  it("routes the built-in provider and leaves independently configured homes and keys alone", () => {
    expect(familiesFromConfig({}).antigravity).toBe("antigravity");
    const families = familiesFromConfig({
      work: { extends: "antigravity" },
      separate: { extends: "antigravity", command: ["agy", "acp", "--gemini-dir", "/other"] },
      key: { extends: "antigravity", env: { GEMINI_API_KEY: "fixture" } },
    });
    expect(families).toMatchObject({ antigravity: "antigravity", work: "antigravity" });
    expect(families).not.toHaveProperty("separate");
    expect(families).not.toHaveProperty("key");
    expect(familiesFromConfig({ antigravity: { env: { HOME: "/other" } } }).antigravity).toBeUndefined();
    expect(
      familiesFromConfig({ antigravity: { command: ["agy", "acp", "--app-data-dir=/other"] } }).antigravity,
    ).toBeUndefined();
  });

  it("recognises custom ACP Antigravity profiles and leaves independently configured ones alone", () => {
    const base = {
      extends: "acp",
      command: [
        "/home/me/.local/bin/agy",
        "acp",
        "--disable-telemetry",
        "--include-default-customizations=false",
        "--agent",
        "custom-agent",
      ],
      env: { SSH_CONNECTION: "paseo" },
    };
    const families = familiesFromConfig({
      custom: base,
      versioned: { extends: "acp", command: ["/opt/bin/agy-1.6.0", "acp", "--agent", "worker"] },
      blankHome: { ...base, env: { HOME: "", SSH_CONNECTION: "paseo" } },
      disabled: { ...base, enabled: false },
      noExtends: { command: ["agy", "acp"] },
      noAcp: { extends: "acp", command: ["agy", "--agent", "custom-agent"] },
      otherBinary: { extends: "acp", command: ["my-agy", "acp"] },
      geminiDir: { extends: "acp", command: ["agy", "acp", "--gemini-dir", "/other"] },
      geminiDirEq: { extends: "acp", command: ["agy", "acp", "--gemini_dir=/other"] },
      appDataDir: { extends: "acp", command: ["agy", "acp", "--app-data-dir", "/other"] },
      appDataDirEq: { extends: "acp", command: ["agy", "acp", "--app_data_dir=/other"] },
      cliDirName: { extends: "acp", command: ["agy", "acp", "--cli_dir_name", "custom"] },
      endpoint: { extends: "acp", command: ["agy", "acp", "--cloud_code_endpoint=https://example.test"] },
      stubby: { extends: "acp", command: ["agy", "acp", "--use_stubby_auth"] },
      ownHome: { ...base, env: { HOME: "/other", SSH_CONNECTION: "paseo" } },
      ownProfile: { ...base, env: { USERPROFILE: "C:\\Users\\other" } },
      apiKey: { ...base, env: { GEMINI_API_KEY: "fixture" } },
      googleKey: { ...base, env: { GOOGLE_API_KEY: "fixture" } },
      adcCreds: { ...base, env: { GOOGLE_APPLICATION_CREDENTIALS: "/creds.json" } },
      adcAuth: { ...base, env: { AGY_ADC_AUTH: "1" } },
      gcpProject: { ...base, env: { GOOGLE_CLOUD_PROJECT: "proj" } },
      quotaProject: { ...base, env: { GOOGLE_CLOUD_QUOTA_PROJECT: "proj" } },
      gcpLocation: { ...base, env: { GOOGLE_CLOUD_LOCATION: "us-central1" } },
    });
    expect(families).toMatchObject({
      antigravity: "antigravity",
      custom: "antigravity",
      versioned: "antigravity",
      blankHome: "antigravity",
    });
    const ignored = [
      "disabled",
      "noExtends",
      "noAcp",
      "otherBinary",
      "geminiDir",
      "geminiDirEq",
      "appDataDir",
      "appDataDirEq",
      "cliDirName",
      "endpoint",
      "stubby",
      "ownHome",
      "ownProfile",
      "apiKey",
      "googleKey",
      "adcCreds",
      "adcAuth",
      "gcpProject",
      "quotaProject",
      "gcpLocation",
    ];
    for (const id of ignored) expect(families[id], id).toBeUndefined();

    // Custom ACP profiles stay routed even when the built-in antigravity entry is disabled.
    const builtInOff = familiesFromConfig({ antigravity: { enabled: false }, custom: base });
    expect(builtInOff.antigravity).toBeUndefined();
    expect(builtInOff.custom).toBe("antigravity");

    expect(acpCommand("antigravity", base)).toBe("/home/me/.local/bin/agy");
    expect(acpCommand("antigravity", { extends: "acp", command: ["cursor-agent", "acp"] })).toBeNull();
    expect(acpCommand("grok", base)).toBeNull();
  });

  it("resolves the agy binary from the built-in provider, falling back to custom ACP profiles and PATH", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zerosub-agy-bin-"));
    const prev = process.env.PASEO_HOME;
    process.env.PASEO_HOME = dir;
    try {
      expect(await (await freshAntigravityBinary())()).toBe("agy");

      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({
          agents: {
            providers: {
              "antigravity-custom": { extends: "acp", command: ["/opt/local/bin/agy", "acp", "--agent", "custom"] },
            },
          },
        }),
      );
      expect(await (await freshAntigravityBinary())()).toBe("/opt/local/bin/agy");

      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({
          agents: {
            providers: {
              antigravity: { command: ["/usr/local/bin/agy", "acp"] },
              "antigravity-custom": { extends: "acp", command: ["/opt/local/bin/agy", "acp", "--agent", "custom"] },
            },
          },
        }),
      );
      expect(await (await freshAntigravityBinary())()).toBe("/usr/local/bin/agy");

      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({
          agents: {
            providers: {
              antigravity: { enabled: false, command: ["/disabled/agy", "acp"] },
              "antigravity-custom": { extends: "acp", command: ["/opt/local/bin/agy", "acp", "--agent", "custom"] },
            },
          },
        }),
      );
      expect(await (await freshAntigravityBinary())()).toBe("/opt/local/bin/agy");
    } finally {
      if (prev === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prev;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("keeps the CLI environment and isolates the added sign-in", async () => {
    const adapter = new AntigravityAdapter();
    expect(await adapter.env(null)).toEqual({});
    expect(await adapter.env("/isolated")).toMatchObject({
      HOME: "/isolated",
      SSH_CONNECTION: "paseo",
      GEMINI_API_KEY: "",
      GOOGLE_APPLICATION_CREDENTIALS: "",
    });
  });

  it("accepts an https:// gateway, or http:// only on this machine", () => {
    expect(normalizeAntigravityGatewayUrl("https://gateway.example.com/v1beta/")).toBe("https://gateway.example.com");
    expect(normalizeAntigravityGatewayUrl("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(normalizeAntigravityGatewayUrl("http://localhost:8080/api")).toBe("http://localhost:8080/api");
    expect(normalizeAntigravityGatewayUrl("http://[::1]:8080")).toBe("http://[::1]:8080");
    expect(() => normalizeAntigravityGatewayUrl("http://gateway.example.com")).toThrow(/https:\/\//);
    expect(() => normalizeAntigravityGatewayUrl("http://127.example.com")).toThrow(/https:\/\//);
    expect(() => normalizeAntigravityGatewayUrl("https://user:pass@gateway.example.com")).toThrow(/credentials/);
    expect(() => normalizeAntigravityGatewayUrl("")).toThrow(/base URL/);
    expect(() => normalizeAntigravityGatewayUrl(undefined)).toThrow(/base URL/);
  });

  it.skipIf(process.platform !== "linux")(
    "keeps a gateway key in a private file and sends it only to its base URL",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "zerosub-agy-gateway-"));
      const home = join(root, "account");
      const key = "fake-gateway-key-0000wxyz";
      const switches = { disableTelemetry: false, disableErrorReporting: false, disableNonessentialTraffic: false };
      try {
        const adapter = new AntigravityAdapter();
        expect(await adapter.api(home)).toBeNull();
        expect((await adapter.proxyState(home)).blocked).toMatch(/gateway account/);
        await expect(adapter.setProxy(home, "http://127.0.0.1:7890")).rejects.toThrow(/gateway account/);

        await adapter.setApi(home, { ...switches, keyKind: "api_key", key, baseUrl: "https://gateway.example.com" });
        expect((await stat(home)).mode & 0o777).toBe(0o700);
        expect((await stat(join(home, "gateway.json"))).mode & 0o777).toBe(0o600);
        const summary = await adapter.api(home);
        expect(summary).toEqual({ baseUrl: "https://gateway.example.com", keyHint: "wxyz" });
        expect(JSON.stringify(summary)).not.toContain(key);

        // A kept key never moves to another base URL.
        await expect(
          adapter.setApi(home, { ...switches, keyKind: "api_key", key: null, baseUrl: "https://other.example.com" }),
        ).rejects.toThrow(/key again/);
        await expect(
          adapter.setApi(home, { ...switches, keyKind: "auth_token", key, baseUrl: "https://gateway.example.com" }),
        ).rejects.toThrow(/API key/);

        await adapter.setProxy(home, "http://user:secret@127.0.0.1:7890");
        expect((await adapter.proxyState(home)).own).toBe("http://user:secret@127.0.0.1:7890");
        const env = await adapter.env(home);
        expect(env).toMatchObject({
          HOME: home,
          AGY_LLM_GATEWAY_URL: "https://gateway.example.com",
          AGY_LLM_GATEWAY_API_KEY: key,
          AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai",
          AGY_LLM_GATEWAY_MODELS: "",
          AGY_LLM_GATEWAY_HEADERS: "",
          GOOGLE_GEMINI_BASE_URL: "",
          GEMINI_API_KEY: "",
          HTTPS_PROXY: "http://user:secret@127.0.0.1:7890",
        });
        expect(env.NO_PROXY).not.toContain("gateway.example.com");

        // A new key on a loopback http:// gateway keeps the proxy but bypasses it.
        await adapter.setApi(home, {
          ...switches,
          keyKind: "api_key",
          key: "fake-local-key-1234",
          baseUrl: "http://127.0.0.1:8080",
        });
        const local = await adapter.env(home);
        expect(local.AGY_LLM_GATEWAY_URL).toBe("http://127.0.0.1:8080");
        expect(local.NO_PROXY?.split(",")).toContain("127.0.0.1");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== "linux")("passes the pasted code to the official login process", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-login-"));
    const command = join(home, "agy");
    await writeFile(
      command,
      '#!/bin/sh\nprintf "https://accounts.google.com/sign-in\\n"\nread -r code\n[ "$code" = "test-code" ]\n',
      { mode: 0o700 },
    );
    const login = new AntigravityLogin(command, { ...process.env, HOME: home });
    try {
      await vi.waitFor(
        () => expect(login.progress).toMatchObject({ step: "waiting", codeUrl: "https://accounts.google.com/sign-in" }),
        { interval: 5 },
      );
      await expect(login.submitCode("first\nsecond")).rejects.toThrow("single authorization code");
      await login.submitCode("test-code");
      await expect(login.finished).resolves.toMatchObject({ ok: true });
    } finally {
      login.cancel();
      await login.finished;
      await rm(home, { recursive: true });
    }
  });

  it.skipIf(process.platform !== "linux")(
    "only replaces a managed sign-in after verifying the same personal account",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "subscriptions-renew-"));
      const dir = join(home, ".gemini", "antigravity-cli");
      const file = join(dir, "antigravity-oauth-token");
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(file, "original");
        await writeFile(
          join(home, "agy"),
          `#!/bin/sh
if [ "$1" = models ]; then exit 0; fi
echo https://accounts.google.com/sign-in
read -r name
dir="$HOME/.gemini/antigravity-cli"
mkdir -p "$dir"
printf '{"auth_method":"consumer","id_token_email":"%s@example.test"}' "$name" > "$dir/antigravity-oauth-token"
`,
          { mode: 0o700 },
        );
        vi.stubEnv("PATH", `${home}:${process.env.PATH}`);
        vi.stubEnv("PASEO_HOME", home);
        const adapter = new AntigravityAdapter();
        const renew = async (name: string) => {
          const login = await adapter.login(home, "code", "antigravity|original@example.test");
          try {
            await vi.waitFor(() => expect(login.progress.step).toBe("waiting"), { interval: 5 });
            await login.submitCode(name);
            return await login.finished;
          } finally {
            login.cancel();
          }
        };
        expect((await renew("other")).ok).toBe(false);
        expect(await readFile(file, "utf8")).toBe("original");
        expect((await renew("original")).ok).toBe(true);
        expect(antigravityEmail(await readFile(file, "utf8"))).toBe("original@example.test");
        expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect((await readdir(home)).sort()).toEqual([".gemini", "agy"]);
      } finally {
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it("matches personal Google identities without retaining credential fields", () => {
    expect(antigravityEmail('{"auth_method":"consumer","id_token_email":" Example@Google.com ","token":{}}')).toBe(
      "example@google.com",
    );
    expect(antigravityEmail('{"auth_method":"enterprise","id_token_email":"example@google.com"}')).toBeNull();
    expect(antigravityEmail('{"auth_method":"consumer","id_token_email":"invalid"}')).toBeUndefined();
    expect(antigravityEmail("malformed JSON")).toBeUndefined();
    expect(antigravityEmail('\uFEFF{"auth_method":"consumer","id_token_email":"a@b.c"}')).toBe("a@b.c");
  });

  it("distinguishes an empty AI credit balance from an unavailable one", () => {
    const command = { name: "credits", data: { remaining_credits: 0 } };
    expect(parseAgyCredits(JSON.stringify({ status: "SUCCESS", command }))).toBe(0);
    expect(
      parseAgyCredits(
        JSON.stringify({ status: "SUCCESS", command: { name: "credits" }, response: "Remaining credits\t125\n" }),
      ),
    ).toBe(125);
    expect(parseAgyCredits("invalid")).toBeUndefined();
  });

  it.skipIf(process.platform !== "linux")("looks for agy with the provider's own env, like its agents", async () => {
    const root = await mkdtemp(join(tmpdir(), "zerosub-agy-path-"));
    vi.stubEnv("PASEO_HOME", root);
    // The daemon's own PATH has no agy, whatever this machine has installed.
    vi.stubEnv("PATH", join(root, "empty"));
    try {
      await writeFile(join(root, "agy"), "#!/bin/sh\necho 'acp --login'\n", { mode: 0o755 });
      rememberProviderEnvs({ antigravity: "antigravity" }, { antigravity: { env: { PATH: root } } });
      expect(await new AntigravityAdapter().available()).toEqual({ ok: true, detail: null });
    } finally {
      rememberProviderEnvs({}, undefined);
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("shows quota buckets as usage and ignores disabled and malformed windows", () => {
    expect(
      parseAntigravityUsage(
        JSON.stringify({
          response: [
            "Gemini Models\tWeekly Limit Remaining\t25%\t2026-11-30T19:58:00Z",
            "Claude and GPT models\tFive Hour Limit Remaining\t99.5%\t",
            "Gemini Models\tFive Hour Limit Remaining\tdisabled\t",
            "invalid",
            "Other\tWeekly Limit Remaining\t101%",
            "Overdrawn\tWeekly Limit Remaining\t-2%\t",
          ].join("\n"),
        }),
      ),
    ).toEqual([
      {
        id: "agy-gemini-models-weekly",
        label: "Weekly · Gemini Models",
        usedPercent: 75,
        resetsAt: "2026-11-30T19:58:00.000Z",
      },
      {
        id: "agy-claude-and-gpt-models-5-hour",
        label: "5-hour · Claude and GPT models",
        usedPercent: 0.5,
        resetsAt: null,
      },
      { id: "agy-overdrawn-weekly", label: "Weekly · Overdrawn", usedPercent: 100, resetsAt: null },
    ]);
    expect(parseAntigravityUsage("<error>")).toEqual([]);
  });

  it("gives the NFC and NFD spellings of one group the same window id and label", () => {
    const usage = (group: string) =>
      parseAntigravityUsage(JSON.stringify({ response: `${group}\tWeekly Limit Remaining\t50%\t2026-01-01` }))[0];
    const nfcWindow = usage("Caf\u00e9");
    const nfdWindow = usage("Cafe\u0301");
    expect(nfdWindow?.id).toBe(nfcWindow?.id);
    expect(nfdWindow?.label).toBe(nfcWindow?.label);
  });
});
