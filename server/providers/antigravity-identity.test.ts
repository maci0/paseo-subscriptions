import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { run } from "../runtime/run-command";
import { AntigravityAdapter } from "./antigravity";
import { antigravityBinary } from "./binaries";

vi.mock("./binaries", () => ({ antigravityBinary: vi.fn() }));
vi.mock("../runtime/run-command", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime/run-command")>()),
  run: vi.fn(),
}));

describe.skipIf(process.platform !== "linux")("Antigravity identity checks", () => {
  const prompt = "Error: Please sign in to view available models. Launch the CLI without arguments to sign in.";
  const failure = { code: 1, stdout: "", stderr: prompt, timedOut: false };

  it("reads the tier without a prompt or persistent session and tolerates older CLIs", async () => {
    const home = await mkdtemp(join(tmpdir(), "agy-plan-"));
    const cli = join(home, "fake-agy");
    const token = ".gemini/antigravity-cli/antigravity-oauth-token";
    const adapter = new AntigravityAdapter();
    const actual = await vi.importActual<typeof import("../runtime/run-command")>("../runtime/run-command");
    vi.mocked(antigravityBinary).mockResolvedValue(cli);
    vi.mocked(run).mockImplementation(actual.run);
    try {
      await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      await writeFile(join(home, token), JSON.stringify({ auth_method: "consumer", id_token_email: "a@example.com" }));
      const script = `#!/bin/sh
set -eu
[ "$1" = models ] && exit 0
[ "$1" = acp ] && [ "$HOME" = "$PWD" ] && [ -L "$HOME/${token}" ] || exit 1
echo "$HOME" > "$0.home"
read -r line
case "$line" in *initialize*) ;; *) exit 1 ;; esac
echo '{"id":1,"result":{"agentCapabilities":{"_meta":{"antigravity":{"tier":true}}}}}'
read -r line
case "$line" in *session/new*) ;; *) exit 1 ;; esac
echo '{"method":"session/update"}'
echo '{"id":2,"result":{"sessionId":"test","_meta":{"antigravity":{"tier":{"name":"Google AI Pro"}}}}}'
read -r line
case "$line" in *session/close*) ;; *) exit 1 ;; esac
echo '{"id":3,"result":{}}'
`;
      await writeFile(cli, script, { mode: 0o700 });
      expect((await adapter.identity(home)).plan).toBeNull();
      await expect(access(`${cli}.home`)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await adapter.identity(home, { livePlan: true })).toMatchObject({ signedIn: true, plan: "Google AI Pro" });
      for (const fixture of [
        script.replace('"tier":true', '"tier":false'),
        script.replace("Google AI Pro", "bad@example.com"),
      ]) {
        const dir = (await readFile(`${cli}.home`, "utf8")).trim();
        expect(dir).not.toBe(home);
        await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
        await writeFile(cli, fixture);
        expect(await adapter.identity(home, { livePlan: true })).toMatchObject({ signedIn: true, plan: null });
      }
      await access(join(home, token));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("distinguishes an unreadable consumer login from a switch to enterprise", async () => {
    const home = await mkdtemp(join(tmpdir(), "agy-identity-"));
    const adapter = new AntigravityAdapter();
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockResolvedValue({ ...failure, code: 0, stderr: "" });
    try {
      const directory = join(home, ".gemini", "antigravity-cli");
      await mkdir(directory, { recursive: true });
      const file = join(directory, "antigravity-oauth-token");
      await writeFile(file, "{");
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: true, identityUnavailable: true });
      await writeFile(file, JSON.stringify({ auth_method: "enterprise" }));
      const enterprise = await adapter.identity(home);
      expect(enterprise?.identity).toBeNull();
      expect(enterprise?.identityUnavailable).toBeUndefined();
    } finally {
      await rm(home, { recursive: true });
    }
  });

  describe("a CLI login with a Google sign-in", () => {
    const identity = async (env: object, settings?: object) => {
      const home = await mkdtemp(join(tmpdir(), "zerosub-agy-key-"));
      const adapter = new AntigravityAdapter();
      vi.spyOn(adapter, "env").mockResolvedValue({ HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", ...env });
      vi.mocked(antigravityBinary).mockResolvedValue("agy");
      vi.mocked(run).mockResolvedValue({ ...failure, code: 0, stderr: "" });
      try {
        const directory = join(home, ".gemini", "antigravity-cli");
        await mkdir(directory, { recursive: true });
        const token = { auth_method: "consumer", id_token_email: "ada@example.com" };
        await writeFile(join(directory, "antigravity-oauth-token"), JSON.stringify(token));
        if (settings) await writeFile(join(directory, "settings.json"), JSON.stringify(settings));
        return await adapter.identity(null);
      } finally {
        await rm(home, { recursive: true });
      }
    };

    it.each([
      [{ GEMINI_API_KEY: "made-up" }],
      [{ GOOGLE_APPLICATION_CREDENTIALS: "/made/up.json", GOOGLE_CLOUD_PROJECT: "made-up" }],
      [{}, { auth: { type: "gemini-api-key" } }],
    ])("runs on it with %j and settings %j", async (env, settings?: object) => {
      expect(await identity(env, settings)).toMatchObject({
        email: "ada@example.com",
        identity: "antigravity|ada@example.com",
        plan: null,
      });
    });

    it.each([
      [{ GEMINI_API_KEY: "made-up" }, { modelProvider: "gemini" }],
      [{ GEMINI_API_KEY: "made-up" }, { auth: { type: "gemini-api-key" } }],
      [{ AGY_ADC_AUTH: "true" }],
      [{ AGY_LLM_GATEWAY_URL: "https://gateway.invalid" }],
    ])("is billed per use with %j and settings %j", async (env, settings?: object) => {
      expect(await identity(env, settings)).toEqual({
        signedIn: true,
        email: null,
        plan: "API key",
        organization: null,
        identity: null,
      });
    });
  });

  it("only takes the sign-in prompt as signed out when the SSH token file is absent", async () => {
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockResolvedValue(failure);
    const adapter = new AntigravityAdapter();
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-identity-"));
    try {
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: false });
      const directory = join(home, ".gemini", "antigravity-cli");
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "antigravity-oauth-token"),
        JSON.stringify({
          auth_method: "consumer",
          token: { refresh_token: "fixture", expiry: "2000-01-01T00:00:00Z" },
        }),
      );
      await expect(adapter.identity(home)).rejects.toThrow("could not check the sign-in");
      // agy 1.6.3 writes why it couldn't use the token to its log alone.
      const logged = (line: string) =>
        vi.mocked(run).mockImplementation(async (_command, args) => {
          if (args[0] === "--log-file") await writeFile(args[1] ?? "", `W1225 13:18:15 browser.go:404] ${line}\n`);
          return failure;
        });
      logged("token refresh failed due to network error: dial tcp: lookup oauth2.googleapis.com");
      await expect(adapter.identity(home)).rejects.toThrow("could not check the sign-in");
      logged('token refresh failed: oauth2: "invalid_grant" "Bad Request"');
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: false });
      vi.mocked(run).mockResolvedValue({ ...failure, stderr: 'oauth2: "invalid_grant" "Bad Request"' });
      await expect(adapter.identity(home)).resolves.toMatchObject({ signedIn: false });
      vi.mocked(run).mockResolvedValue({ ...failure, timedOut: true });
      await expect(adapter.identity(home)).rejects.toThrow("could not check the sign-in");
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it.each([
    ["empty", { code: 0, stdout: "(@ao [], @ao [])\n", stderr: "", timedOut: false }, false],
    ["unlocked entry", { code: 0, stdout: "([objectpath '/item'], @ao [])", stderr: "", timedOut: false }, true],
    ["locked entry", { code: 0, stdout: "(@ao [], [objectpath '/item'])", stderr: "", timedOut: false }, true],
    ["unavailable", { code: 1, stdout: "", stderr: "Service unavailable", timedOut: false }, true],
  ] as const)("checks the desktop keyring when it is %s", async (_label, keyring, indeterminate) => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-desktop-"));
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({
      HOME: home,
      SSH_CONNECTION: "",
      SSH_CLIENT: "",
      SSH_TTY: "",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "",
    });
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run).mockImplementation(async (command) => (command === "agy" ? failure : keyring));
    try {
      if (indeterminate) await expect(adapter.identity(null)).rejects.toThrow("could not check the sign-in");
      else {
        await expect(adapter.identity(null)).resolves.toMatchObject({ signedIn: false });
        const directory = join(home, ".gemini", "antigravity-cli");
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, "antigravity-oauth-token"), "fixture");
        await expect(adapter.identity(null)).rejects.toThrow("could not check the sign-in");
      }
    } finally {
      await rm(home, { recursive: true });
    }
  });

  it("uses only the token file when the CLI login explicitly selects file storage", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-file-only-"));
    const adapter = new AntigravityAdapter();
    vi.spyOn(adapter, "env").mockResolvedValue({ HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" });
    vi.mocked(antigravityBinary).mockResolvedValue("agy");
    vi.mocked(run)
      .mockClear()
      .mockImplementation(async (command) =>
        command === "agy"
          ? failure
          : {
              code: 0,
              stdout: "(@ao [], [objectpath '/item'])",
              stderr: "",
              timedOut: false,
            },
      );
    try {
      await expect(adapter.identity(null)).resolves.toMatchObject({ signedIn: false });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await rm(home, { recursive: true });
    }
  });
});
