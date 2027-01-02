import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import contribute from "../../index.server";
import { dataDir, launcherDir, paseoBin, piLauncherDir } from "../storage/paths";
import { StateStore } from "../storage/state";

vi.mock("../../shared/mode", () => ({ sideBySide: true }));

it("leaves v2 in control of agent routing with a separate Accounts registry", async () => {
  const root = await mkdtemp(join(tmpdir(), "accounts-preview-"));
  vi.stubEnv("PASEO_HOME", root);
  const legacy = join(root, "paseo-subscriptions", "data");
  await mkdir(legacy, { recursive: true });
  const fixture = await readFile(join(import.meta.dirname, "fixtures/subscriptions-2.31.1.json"), "utf8");
  await writeFile(join(legacy, "state.json"), fixture);
  const hooks = vi.fn();
  const methods = new Set<string>();
  const stop = contribute({
    registerSettings: () => ({ read: async () => ({ status: "missing" }), subscribe: () => () => {} }),
    addHook: hooks,
    handle: ({ name }: { name: string }) => methods.add(name),
    registerUsageSource: vi.fn(),
    notifications: { send: vi.fn() },
  } as never);
  try {
    expect(hooks).not.toHaveBeenCalled();
    expect(methods.has("accounts.login.start")).toBe(true);
    expect(methods.has("accounts.browser.open")).toBe(true);
    expect([...methods].every((name) => name.startsWith("accounts.") && !name.startsWith("accounts.agents."))).toBe(
      true,
    );
    expect(dataDir()).toBe(join(root, "accounts-preview", "data"));
    expect(launcherDir()).toBe(join(dataDir(), "launchers", "claude"));
    expect(piLauncherDir()).toBe(join(dataDir(), "launchers", "pi"));
    expect(paseoBin()).toBeNull();
    const store = new StateStore();
    expect((await store.read()).accounts).toEqual([]);
    await store.update((draft) => {
      draft.claudeLaunchers = "paseo";
    });
    expect(await readFile(join(legacy, "state.json"), "utf8")).toBe(fixture);
  } finally {
    await stop();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
