import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { required } from "../../shared/required.test-support";

// Moving a home moves its Keychain entry: Claude Code names the entry after the folder's path. These
// run against an in-memory Keychain behind a stand-in for `security`; the real one is never touched.

const keychain = new Map<string, string>();
const commands: string[] = [];

vi.mock("../runtime/run-command", async (original) => ({
  ...(await original<typeof import("../runtime/run-command")>()),
  run: vi.fn(async (command: string, args: readonly string[], options: { input?: string } = {}) => {
    if (command !== "/usr/bin/security") throw new Error(`unexpected command ${command}`);
    const done = (code: number, stdout = "") => ({ code, stdout, stderr: "", timedOut: false });
    const service = args[args.indexOf("-s") + 1] ?? "";
    commands.push(args[0] === "-i" ? `-i ${options.input?.split(" -X ")[0]}` : `${args[0]} ${service}`);
    if (args[0] === "find-generic-password")
      return keychain.has(service) ? done(0, `${keychain.get(service)}\n`) : done(44);
    if (args[0] === "delete-generic-password") return done(keychain.delete(service) ? 0 : 44);
    const add = /^add-generic-password -U -a "[^"]+" -s "([^"]+)" -X "([0-9a-f]+)"\n$/.exec(options.input ?? "");
    if (args[0] === "-i" && add) {
      keychain.set(required(add[1]), Buffer.from(required(add[2]), "hex").toString("utf8"));
      return done(0);
    }
    return done(1);
  }),
}));

const { ClaudeAdapter, keychainService } = await import("./claude");
const { homesInEnvironment } = await import("../runtime/home-processes");
const { run } = await import("../runtime/run-command");

afterEach(() => {
  keychain.clear();
  commands.length = 0;
});

const FROM = "/Users/ada/.paseo/zerosub/homes/claude-aaaaaaaaaaaa";
const TO = "/Users/ada/.claude-config/claude-work";
const SIGN_IN = '{"claudeAiOauth":{"accessToken":"sk-ant-oat-…","refreshToken":"…","expiresAt":1}}';

describe("moving a home's Keychain entry", () => {
  const platform = required(Object.getOwnPropertyDescriptor(process, "platform"));
  const user = process.env.USER;
  beforeEach(() => {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    process.env.USER = "ada";
    vi.mocked(run).mockClear();
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    if (user === undefined) delete process.env.USER;
    else process.env.USER = user;
  });

  it("copies it to the entry Claude Code reads for the new folder, through security's standard input", async () => {
    keychain.set(keychainService(FROM), SIGN_IN);
    await new ClaudeAdapter().copyCredentials(FROM, TO);
    expect(keychain.get(keychainService(TO))).toBe(SIGN_IN);
    expect(keychain.get(keychainService(FROM))).toBe(SIGN_IN);
    // The secret only went to security's standard input, never its arguments.
    expect(commands.some((command) => command.includes("sk-ant"))).toBe(false);
    expect(commands).toContain(`-i add-generic-password -U -a "${process.env.USER}" -s "${keychainService(TO)}"`);

    // Done twice, the second time changes nothing.
    commands.length = 0;
    await new ClaudeAdapter().copyCredentials(FROM, TO);
    expect(commands.filter((command) => command.startsWith("-i"))).toEqual([]);
  });

  it("won't write over another sign-in, or copy what Claude Code didn't write", async () => {
    keychain.set(keychainService(FROM), SIGN_IN);
    keychain.set(keychainService(TO), '{"claudeAiOauth":{"accessToken":"someone else"}}');
    await expect(new ClaudeAdapter().copyCredentials(FROM, TO)).rejects.toThrow("already holds another one");
    expect(keychain.get(keychainService(TO))).toBe('{"claudeAiOauth":{"accessToken":"someone else"}}');

    keychain.set(keychainService(FROM), "not json");
    keychain.delete(keychainService(TO));
    await expect(new ClaudeAdapter().copyCredentials(FROM, TO)).rejects.toThrow("isn't what Claude Code writes");
    expect(keychain.has(keychainService(TO))).toBe(false);
  });

  it("has nothing to copy for a home that isn't signed in", async () => {
    await new ClaudeAdapter().copyCredentials(FROM, TO);
    expect(keychain.size).toBe(0);
  });

  it("removes the old entry only once the new folder's holds a sign-in", async () => {
    keychain.set(keychainService(FROM), SIGN_IN);
    expect(await new ClaudeAdapter().dropOldCredentials(FROM, TO)).toBe(false);
    expect(keychain.has(keychainService(FROM))).toBe(true);

    // Claude Code has renewed it there since: the old one goes all the same.
    keychain.set(keychainService(TO), '{"claudeAiOauth":{"accessToken":"renewed"}}');
    expect(await new ClaudeAdapter().dropOldCredentials(FROM, TO)).toBe(true);
    expect([...keychain.keys()]).toEqual([keychainService(TO)]);
  });

  it("undoes a copy only while it's still the same, never an entry that was there before", async () => {
    keychain.set(keychainService(FROM), SIGN_IN);
    keychain.set(keychainService(TO), "was there before");
    await new ClaudeAdapter().dropCopiedCredentials(FROM, TO);
    expect(keychain.get(keychainService(TO))).toBe("was there before");

    keychain.set(keychainService(TO), SIGN_IN);
    await new ClaudeAdapter().dropCopiedCredentials(FROM, TO);
    expect([...keychain.keys()]).toEqual([keychainService(FROM)]);
  });

  /** Exactly `bytes` bytes in Claude Code order, its sign-in then MCP records. */
  const signIn = (bytes: number) => {
    const [head, tail] = [
      '{"claudeAiOauth":{"accessToken":"sk-ant-oat-…"},"mcpOAuth":{"plugin:x":{"discoveryState":"',
      '"}}}',
    ];
    return `${head}${"x".repeat(bytes - Buffer.byteLength(head + tail))}${tail}`;
  };
  // `security -i` takes 4,000 characters a line, and the sign-in goes on it as hex, with the entry's name.
  const longest = Math.floor(
    (4_000 - `add-generic-password -U -a "ada" -s "${keychainService(TO)}" -X ""\n`.length) / 2,
  );

  it("keeps the folder where it is by the rule the copy goes by, and never puts the sign-in in a command's arguments", async () => {
    const adapter = new ClaudeAdapter();
    expect(await adapter.homeStays(FROM)).toBeNull();

    // As long as fits: it can move, and does.
    keychain.set(keychainService(FROM), signIn(longest));
    expect(await adapter.homeStays(FROM)).toBeNull();
    await adapter.copyCredentials(FROM, TO);
    expect(keychain.get(keychainService(TO))).toBe(signIn(longest));

    // A byte longer, or as long as the ~9 KB ones in #111: it stays, and the copy writes nothing.
    for (const bytes of [longest + 1, 9_100]) {
      keychain.delete(keychainService(TO));
      keychain.set(keychainService(FROM), signIn(bytes));
      expect(await adapter.homeStays(FROM)).toBe(
        "its Keychain sign-in is too long to copy without showing it in the process list",
      );
      await expect(adapter.copyCredentials(FROM, TO)).rejects.toThrow("too long to write");
      expect(keychain.has(keychainService(TO))).toBe(false);
    }
    // Neither the sign-in nor its hex was ever in a command's arguments, only in security's standard input.
    const marks = ["mcpOAuth", Buffer.from("mcpOAuth", "utf8").toString("hex")];
    expect(
      vi
        .mocked(run)
        .mock.calls.flatMap(([, args]) => args)
        .filter((arg) => marks.some((mark) => arg.includes(mark))),
    ).toEqual([]);
    expect(vi.mocked(run).mock.calls.filter(([, args]) => args[0] === "-i")).toHaveLength(1);
  });

  it("isn't asked off macOS, where the sign-in is in the folder and moves with it", async () => {
    keychain.set(keychainService(FROM), signIn(9_100));
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    expect(await new ClaudeAdapter().homeStays(FROM)).toBeNull();
    expect(commands).toEqual([]);
  });

  it("stages macOS Keychain re-login: wrong account leaves live Keychain intact and cleans up staged entry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zerosub-claude-kc-login-"));
    const binDir = join(dir, "bin");
    const home = join(dir, "home-a");
    const stagedRecord = join(dir, "staged-dir");
    const previousPath = process.env.PATH;
    try {
      await mkdir(binDir, { recursive: true });
      await mkdir(home, { recursive: true, mode: 0o700 });
      await writeFile(
        join(binDir, "claude"),
        `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(stagedRecord)}, process.env.CLAUDE_CONFIG_DIR);
process.exit(0);
`,
      );
      await chmod(join(binDir, "claude"), 0o755);
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;

      keychain.set(keychainService(home), '{"claudeAiOauth":{"accessToken":"live-A"}}');
      const adapter = new ClaudeAdapter();
      vi.spyOn(adapter, "identity").mockImplementation(async (target) => {
        if (target && target !== home) {
          keychain.set(keychainService(target), '{"claudeAiOauth":{"accessToken":"staged-B"}}');
        }
        return {
          signedIn: true,
          email: "bob@example.com",
          plan: "Pro",
          organization: null,
          identity: "org-b|bob@example.com",
        };
      });

      const handle = await adapter.login(home, "browser", "org-a|alice@example.com");
      expect(await handle.finished).toMatchObject({ ok: false, message: expect.stringContaining("bob@example.com") });
      expect(keychain.get(keychainService(home))).toBe('{"claudeAiOauth":{"accessToken":"live-A"}}');
      // Only the live home's Keychain entry remains; the staged entry was deleted.
      expect([...keychain.keys()]).toEqual([keychainService(home)]);
    } finally {
      vi.restoreAllMocks();
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("which homes Claude Code runs on", () => {
  const homes = ["/Users/ada/.claude-config/claude-work", "/Users/ada/.claude-config/claude-work-2"];

  it("goes by the exact folder a process was started with", () => {
    const vars = ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"];
    const line = (env: string) => `/opt/homebrew/bin/claude --print TERM=xterm ${env} HOME=/Users/ada`;
    expect(homesInEnvironment(line(`CLAUDE_CONFIG_DIR=${homes[0]}`), homes, vars)).toEqual([homes[0]]);
    expect(homesInEnvironment(line(`CLAUDE_SECURESTORAGE_CONFIG_DIR=${homes[1]}`), homes, vars)).toEqual([homes[1]]);
    expect(homesInEnvironment(`node CLAUDE_CONFIG_DIR=${homes[1]}`, homes, vars)).toEqual([homes[1]]);
    expect(homesInEnvironment(line("CLAUDE_CONFIG_DIR=/Users/ada/.claude"), homes, vars)).toEqual([]);
    expect(homesInEnvironment(line(`CLAUDE_CONFIG_DIR=${homes[0]}/sub`), homes, vars)).toEqual([]);
    expect(homesInEnvironment(line(`XCLAUDE_CONFIG_DIR=${homes[0]}`), homes, vars)).toEqual([]);
  });

  it("isn't asked where processes can't be listed, so accounts stay in homes/ there", () => {
    const platform = required(Object.getOwnPropertyDescriptor(process, "platform"));
    try {
      for (const [name, offered] of [
        ["darwin", true],
        ["linux", true],
        ["win32", false],
      ] as const) {
        Object.defineProperty(process, "platform", { ...platform, value: name });
        expect(typeof new ClaudeAdapter().homesInUse === "function").toBe(offered);
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });
});
