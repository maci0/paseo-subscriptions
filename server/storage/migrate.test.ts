import { chmod, link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "./migrate";
import { StateStore } from "./state";

const failedDirectorySync = vi.hoisted(() => ({ directory: "" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open: typeof actual.open = async (path, flags, mode) => {
    const handle = await actual.open(path, flags, mode);
    if (path === failedDirectorySync.directory && flags === "r") {
      handle.sync = async () => {
        throw new Error("Directory sync failed");
      };
    }
    return handle;
  };
  return { ...actual, open, default: { ...actual, open } };
});

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "zerosub-migrate-"));
});

afterEach(async () => {
  failedDirectorySync.directory = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const account = {
  id: "claude-main",
  family: "claude",
  label: "me",
  kind: "main",
  home: null,
  createdAt: "2026-09-01T00:00:00Z",
};

describe("migrate", () => {
  it("migrates homes, live sessions and preferences without merging or moving external accounts", async () => {
    vi.stubEnv("PASEO_HOME", dir);
    const old = join(dir, "zerosub");
    const root = join(dir, "paseo-subscriptions");
    const home = join(old, "homes", "grok-one");
    const settings = join(dir, "plugin-settings", "zerosub");
    const custom = join(dir, "custom");
    const state = {
      accounts: [
        { ...account, id: "one", family: "grok", kind: "managed", home },
        { ...account, id: "two", kind: "managed", home: custom },
      ],
      sessions: { active: { accountId: "one", family: "grok", openedAt: account.createdAt } },
    };
    await mkdir(home, { recursive: true });
    await mkdir(settings, { recursive: true });
    await mkdir(join(root, "bin"), { recursive: true });
    await writeFile(join(home, "probe"), "active");
    await writeFile(join(settings, "preferences.json"), '{"version":1,"values":{"autoSwitch":false}}');
    await writeFile(join(old, "state.json"), JSON.stringify(state));
    await chmod(join(old, "state.json"), 0o644);
    await writeFile(join(root, "data"), "occupied");
    await expect(migrate()).rejects.toThrow("Refusing to merge");
    await rm(join(root, "data"));
    await expect(migrate()).resolves.toMatchObject({ accounts: 2, sessions: 1 });
    const updated = await new StateStore().read();
    expect(updated.sessions).toEqual(state.sessions);
    expect(updated.accounts.map((a) => a.home)).toEqual([join(root, "data", "homes", "grok-one"), custom]);
    expect(await readFile(join(home, "probe"), "utf8")).toBe("active");
    const backup = join(dir, "paseo-subscriptions-pre-migration-state.json");
    expect(await readFile(backup, "utf8")).toBe(JSON.stringify(state));
    if (process.platform !== "win32") expect((await stat(backup)).mode & 0o777).toBe(0o600);
    expect(await readFile(join(dir, "plugin-settings", "paseo-subscriptions", "preferences.json"), "utf8")).toContain(
      '"autoSwitch":false',
    );
    await expect(migrate()).rejects.toThrow("Expected a local");
    await rm(join(root, "data", "state.json"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const restored = await new StateStore().read();
    expect(restored.accounts).toEqual(updated.accounts);
    expect(restored.sessions).toEqual(updated.sessions);
  });

  it("turns Cursor accounts into Grok ones, with their old homes to clean up at the new path", async () => {
    vi.stubEnv("PASEO_HOME", dir);
    const old = join(dir, "zerosub");
    const homes = join(dir, "paseo-subscriptions", "data", "homes");
    const cursor = (id: string, extra: object) => ({ ...account, id, family: "cursor", ...extra });
    await mkdir(join(old, "homes", "cursor-one"), { recursive: true });
    await writeFile(
      join(old, "state.json"),
      JSON.stringify({
        accounts: [
          cursor("cursor-main", {}),
          cursor("cursor-one", { kind: "managed", home: join(old, "homes", "cursor-one") }),
        ],
      }),
    );
    await expect(migrate()).resolves.toMatchObject({ accounts: 2 });
    const { accounts, cleanup } = await new StateStore().read();
    expect(accounts.map(({ id, family, home }) => ({ id, family, home }))).toEqual([
      { id: "grok-main", family: "grok", home: null },
      { id: "cursor-one", family: "grok", home: join(homes, "grok-one") },
    ]);
    expect(Object.keys(cleanup)).toEqual([join(homes, "cursor-one")]);
  });

  it("resumes after the directory move only if the registry still matches", async () => {
    vi.stubEnv("PASEO_HOME", dir);
    const root = join(dir, "paseo-subscriptions");
    const registry = join(root, "data", "state.json");
    const marker = join(root, ".migrating");
    await mkdir(dirname(registry), { recursive: true });
    await writeFile(marker, JSON.stringify({ accounts: [account] }));
    await writeFile(registry, '{"accounts":[]}');
    await expect(migrate(true)).rejects.toThrow("Registry changed");
    expect(await readFile(registry, "utf8")).toBe('{"accounts":[]}');
    await rm(registry);
    await link(marker, registry);
    await expect(migrate(true)).resolves.toMatchObject({ accounts: 1 });
    expect(await readFile(join(dir, "zerosub", "state.json"), "utf8")).toBe(await readFile(registry, "utf8"));
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("resumes if the new registry was installed before its directory sync failed", async () => {
    vi.stubEnv("PASEO_HOME", dir);
    const old = join(dir, "zerosub");
    const target = join(dir, "paseo-subscriptions", "data");
    const home = join(old, "homes", "grok-one");
    await mkdir(home, { recursive: true });
    const original = JSON.stringify({ accounts: [{ ...account, id: "one", family: "grok", kind: "managed", home }] });
    await writeFile(join(old, "state.json"), original);
    failedDirectorySync.directory = target;

    await expect(migrate()).rejects.toThrow("Directory sync failed");
    failedDirectorySync.directory = "";

    await expect(migrate(true)).resolves.toMatchObject({ accounts: 1 });
    expect((await new StateStore().read()).accounts[0]?.home).toBe(join(target, "homes", "grok-one"));
    expect(await readFile(join(dir, "paseo-subscriptions-pre-migration-state.json"), "utf8")).toBe(original);
  });

  it("refuses to move two registered accounts onto one home path", async () => {
    vi.stubEnv("PASEO_HOME", dir);
    const old = join(dir, "zerosub");
    const target = join(dir, "paseo-subscriptions", "data");
    const home = join(old, "homes", "grok-one");
    await mkdir(home, { recursive: true });
    const original = JSON.stringify({
      accounts: [
        { ...account, id: "one", family: "grok", kind: "managed", home },
        { ...account, id: "two", family: "grok", kind: "managed", home: join(target, "homes", "grok-one") },
      ],
    });
    await writeFile(join(old, "state.json"), original);

    await expect(migrate()).rejects.toThrow("conflicting account homes");
    expect(await readFile(join(old, "state.json"), "utf8")).toBe(original);
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
