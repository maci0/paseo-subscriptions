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
const moveTarget = vi.hoisted(() => ({ path: "" }));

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
  const rename: typeof actual.rename = async (from, to) => {
    if (to !== moveTarget.path) return actual.rename(from, to);
    await actual.mkdir(moveTarget.path);
    await actual.writeFile(join(moveTarget.path, "existing"), "destination user's file");
    throw Object.assign(new Error("Cross-device move"), { code: "EXDEV" });
  };
  return { ...actual, readFile, rename, default: { ...actual, readFile, rename } };
});

const { moveHome, prepareClaudeHome, writeAccountProxy } = await import("./homes");
const { PiAdapter } = await import("../providers/pi");

let root: string;
const previous = process.env.CLAUDE_CONFIG_DIR;
const previousPi = process.env.PI_CODING_AGENT_DIR;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "zerosub-lock-")));
});

afterEach(async () => {
  moveTarget.path = "";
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
