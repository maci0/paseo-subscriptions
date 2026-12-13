import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Block the next read of `path` until `release` to inspect mid-sync state. */
const gate = vi.hoisted((): { path: string | null; reached: () => void; release: () => void } => ({
  path: null,
  reached: () => {},
  release: () => {},
}));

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
  return { ...actual, readFile, default: { ...actual, readFile } };
});

const { prepareClaudeHome, writeAccountProxy } = await import("./homes");
const { PiAdapter } = await import("../providers/pi");

let root: string;
const previous = process.env.CLAUDE_CONFIG_DIR;
const previousPi = process.env.PI_CODING_AGENT_DIR;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "zerosub-lock-")));
});

afterEach(async () => {
  if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previous;
  if (previousPi === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousPi;
  // Retry because a background test write may still be pending.
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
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
