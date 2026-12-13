import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AntigravityAdapter } from "./antigravity";
import { antigravityBinary } from "./binaries";
import { run } from "../runtime/run-command";

vi.mock("./binaries", () => ({ antigravityBinary: vi.fn() }));
vi.mock("../runtime/run-command", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime/run-command")>()),
  run: vi.fn(),
}));

describe.skipIf(process.platform !== "linux")("Antigravity identity checks", () => {
  const prompt = "Error: Please sign in to view available models. Launch the CLI without arguments to sign in.";
  const failure = { code: 1, stdout: "", stderr: prompt, timedOut: false };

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
