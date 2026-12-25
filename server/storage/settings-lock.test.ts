import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Block the next read of `path` until `release` to inspect mid-sync state. */
const gate = vi.hoisted((): { path: string | null; reached: () => void; release: () => void } => ({
  path: null,
  reached: () => {},
  release: () => {},
}));
const moveTarget = vi.hoisted(() => ({ path: "" }));
/** `home` is on another disk than the trash; `failing` says what goes wrong with it there. */
const otherDisk = vi.hoisted((): { home: string; failing: "flush" | "delete" | null } => ({ home: "", failing: null }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    if (gate.path !== null && String(args[0]) === gate.path) {
      gate.path = null;
      gate.reached();
      await new Promise<void>((resolve) => (gate.release = resolve));
    }
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  const open: typeof actual.open = async (path, ...rest) => {
    if (otherDisk.failing === "flush" && String(path).includes("/trash/claude-")) throw new Error("flush failed");
    return actual.open(path, ...rest);
  };
  const rm: typeof actual.rm = async (path, options) => {
    if (otherDisk.failing === "delete" && path === otherDisk.home) throw new Error("not deletable");
    return actual.rm(path, options);
  };
  const rename: typeof actual.rename = async (from, to) => {
    if (from === otherDisk.home) throw Object.assign(new Error("Cross-device move"), { code: "EXDEV" });
    if (to !== moveTarget.path) return actual.rename(from, to);
    await actual.mkdir(moveTarget.path);
    await actual.writeFile(join(moveTarget.path, "existing"), "destination user's file");
    throw Object.assign(new Error("Cross-device move"), { code: "EXDEV" });
  };
  const mocked = { ...actual, open, readFile, rename, rm };
  return { ...mocked, default: mocked };
});

const { moveHome, prepareClaudeHome, removeHome, writeAccountProxy } = await import("./homes");
const { PiAdapter } = await import("../providers/pi");
const { writeMainProxy } = await import("../runtime/main-proxy");

let root: string;
const previous = process.env.CLAUDE_CONFIG_DIR;
const previousPi = process.env.PI_CODING_AGENT_DIR;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "zerosub-lock-")));
});

afterEach(async () => {
  moveTarget.path = "";
  otherDisk.home = "";
  otherDisk.failing = null;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previous;
  if (previousPi === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousPi;
  // Retry because a background test write may still be pending.
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

it("preserves a destination that appeared during a move between disks", async () => {
  const from = join(root, "from");
  const to = join(root, "to");
  await mkdir(from);
  await writeFile(join(from, "existing"), "source account file");
  moveTarget.path = to;
  const commit = vi.fn(async () => undefined);

  await expect(moveHome(from, to, commit)).rejects.toThrow();
  expect(await readFile(join(to, "existing"), "utf8")).toBe("destination user's file");
  expect(await readFile(join(from, "existing"), "utf8")).toBe("source account file");
  expect(commit).not.toHaveBeenCalled();
});

describe("trashing a home from another disk", () => {
  const homeWithFile = async () => {
    vi.stubEnv("PASEO_HOME", root);
    const data = join(root, "paseo-subscriptions", "data");
    const home = join(data, "homes", "claude-x");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "settings.account.json"), "{}");
    otherDisk.home = home;
    return { home, trashed: () => readdir(join(data, "trash")) };
  };

  it("keeps the home, and no copy, when the copy can't be flushed", async () => {
    const { home, trashed } = await homeWithFile();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    otherDisk.failing = "flush";
    expect(await removeHome(home)).toBe(false);
    expect(await trashed()).toEqual([]);
    expect(await readdir(home)).toEqual(["settings.account.json"]);
  });

  it.each(["trash", "move"] as const)("leaves a socket out when it can only copy the home (%s)", async (how) => {
    const { home, trashed } = await homeWithFile();
    const server = createServer();
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(join(home, "leader.sock"), resolve),
    );
    try {
      if (how === "trash") {
        expect(await removeHome(home)).toBe(true);
        expect(await trashed()).toHaveLength(1);
      } else {
        const to = join(root, "elsewhere");
        await moveHome(home, to, async () => undefined);
        expect(await readdir(to)).toEqual(["settings.account.json"]);
      }
    } finally {
      server.close();
    }
  });

  it("is done after one copy when the home can't be deleted, and says so", async () => {
    const { home, trashed } = await homeWithFile();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    otherDisk.failing = "delete";
    expect(await removeHome(home)).toBe(true);
    expect(await trashed()).toHaveLength(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("Delete what is left by hand"), "not deletable");
  });
});

describe("an edit Claude Code saves to settings.json while Paseo Subscriptions writes it", () => {
  /** Runs `write`, and saves `text` to `path` once `write` gets to reading `at`, which is after `path`. */
  async function during(write: () => Promise<unknown>, at: string, path: string, text: string) {
    const reached = new Promise<void>((resolve) => (gate.reached = resolve));
    gate.path = at;
    const writing = write();
    await reached;
    await writeFile(path, text);
    gate.release();
    await writing;
  }

  it("stays in main's settings when the CLI login's proxy changes", async () => {
    vi.stubEnv("PASEO_HOME", root);
    process.env.CLAUDE_CONFIG_DIR = join(root, "main");
    await mkdir(join(root, "main"));
    const path = join(root, "main", "settings.json");
    const env = { HTTPS_PROXY: "http://127.0.0.1:1" };
    await writeFile(path, JSON.stringify({ model: "opus", env }));
    const record = join(root, "paseo-subscriptions", "data", "cli-login-no-proxy.json");
    await during(() => writeMainProxy("http://127.0.0.1:2"), record, path, JSON.stringify({ model: "haiku", env }));
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      model: "haiku",
      env: { HTTPS_PROXY: "http://127.0.0.1:2" },
    });
  });

  it("stays in an account's settings during a sync", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-edit");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main);
    await writeFile(join(main, "settings.json"), JSON.stringify({ model: "opus" }));
    await prepareClaudeHome(home, true);
    await writeFile(join(main, "settings.json"), JSON.stringify({ model: "opus", theme: "dark" }));
    const path = join(home, "settings.json");
    const edited = JSON.stringify({ model: "haiku" });
    await during(() => prepareClaudeHome(home, true), join(home, ".settings.generated.json"), path, edited);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ model: "haiku", theme: "dark" });
  });

  it.each([
    ["choice", { model: "haiku" }],
    ["permission", { model: "opus", permissions: { allow: ["Bash(rm:*)"] } }],
  ])("stays as it is when it takes back an earlier %s", async (name, earlier) => {
    const main = join(root, "main");
    const home = join(root, "homes", `claude-${name}`);
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main);
    const own = JSON.stringify({ model: "opus" });
    await writeFile(join(main, "settings.json"), own);
    await prepareClaudeHome(home, true);
    const path = join(home, "settings.json");
    await writeFile(path, JSON.stringify(earlier));

    // Saved once the sync has taken the earlier edit over and before it writes the file.
    const folding = new Promise<void>((resolve) => (gate.reached = resolve));
    gate.path = join(home, ".settings.generated.json");
    const syncing = prepareClaudeHome(home, true);
    await folding;
    const checking = new Promise<void>((resolve) => (gate.reached = resolve));
    gate.path = path;
    gate.release();
    await checking;
    await writeFile(path, own);
    gate.release();
    await syncing;
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ model: "opus" });
  });

  it("leaves no list of the plugin's own behind once the CLI login's proxy is cleared", async () => {
    vi.stubEnv("PASEO_HOME", root);
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", "");
    process.env.CLAUDE_CONFIG_DIR = join(root, "main");
    await mkdir(join(root, "main"));
    const path = join(root, "main", "settings.json");
    await writeFile(path, JSON.stringify({ model: "opus", env: { HTTPS_PROXY: "http://127.0.0.1:1" } }));
    await writeMainProxy("http://127.0.0.1:2");
    // The user adds a host to one of the two lists by hand.
    const written = JSON.parse(await readFile(path, "utf8"));
    written.env.NO_PROXY += ",corp.example";
    await writeFile(path, JSON.stringify(written));
    const record = join(root, "paseo-subscriptions", "data", "cli-login-no-proxy.json");
    const edited = JSON.stringify({ ...written, model: "haiku" });
    await during(() => writeMainProxy("http://127.0.0.1:3"), record, path, edited);
    await writeMainProxy(null);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      model: "haiku",
      env: { NO_PROXY: "localhost,127.0.0.1,::1,downloads.claude.ai,corp.example" },
    });
  });
});

describe("a proxy set while the home is being synced", () => {
  it("isn't undone by the sync writing back what it read before", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-race");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await writeFile(join(main, "settings.json"), "{}");
    await prepareClaudeHome(home, true);

    // The upkeep's sync has read the account's overrides and is reading main's settings.
    const reached = new Promise<void>((resolve) => (gate.reached = resolve));
    gate.path = join(main, "settings.json");
    const sync = prepareClaudeHome(home, true);
    await reached;
    const entered = vi.fn(async () => true);
    const edit = writeAccountProxy(home, "http://127.0.0.1:7890", entered);
    await Promise.resolve();
    const startedWhileSyncWasPaused = entered.mock.calls.length;
    gate.release();
    await Promise.all([sync, edit]);

    expect(startedWhileSyncWasPaused).toBe(0);
    expect(entered).toHaveBeenCalledOnce();
    const settings = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    expect(settings.env?.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
  });
});

describe("a Pi proxy set while the home is being synced", () => {
  it("isn't undone in the launcher env by the sync deriving it afterwards", async () => {
    const main = join(root, "pi-main");
    const home = join(root, "homes", "pi-race");
    process.env.PI_CODING_AGENT_DIR = main;
    await mkdir(join(main, "sessions"), { recursive: true });
    await mkdir(home, { recursive: true });
    await writeFile(join(main, "settings.json"), "{}");
    await writeFile(join(home, "zerosub.json"), JSON.stringify({ key: "sk-ant-test-4242" }));
    const adapter = new PiAdapter();
    await adapter.prepareHome(home);
    const launchEnv = join(home, ["zerosub", "env"].join("."));
    expect(await readFile(launchEnv, "utf8")).not.toContain("127.0.0.1:7890");

    // The sync's settings read pauses; the proxy edit queues behind the home lock.
    const reached = new Promise<void>((resolve) => (gate.reached = resolve));
    gate.path = join(main, "settings.json");
    const sync = adapter.prepareHome(home);
    await reached;
    const entered = vi.fn(async () => true);
    const edit = adapter.setProxy(home, "http://127.0.0.1:7890", entered);
    await Promise.resolve();
    const startedWhileSyncWasPaused = entered.mock.calls.length;
    gate.release();
    await Promise.all([sync, edit]);

    expect(startedWhileSyncWasPaused).toBe(0);
    expect(entered).toHaveBeenCalledOnce();
    // Whichever ran last, the launcher env names the account's proxy now.
    expect(await readFile(launchEnv, "utf8")).toContain("export https_proxy='http://127.0.0.1:7890'");
    expect(JSON.parse(await readFile(join(home, "zerosub.json"), "utf8")).proxy).toBe("http://127.0.0.1:7890");
  });
});
