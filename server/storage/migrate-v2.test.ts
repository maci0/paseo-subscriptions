import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { assertAccountsMigrated, previousIds } from "./account-root";
import { migrateV2 } from "./migrate-v2";
import { StateStore } from "./state";

it.each(previousIds)("moves %s into accounts without aliases or lost bindings", async (id) => {
  const home = await mkdtemp(join(tmpdir(), "accounts-upgrade-"));
  vi.stubEnv("PASEO_HOME", home);
  try {
    const source = join(home, id);
    const settings = join(home, "plugin-settings", id);
    const fixture = await readFile(
      join(import.meta.dirname, "../integration/fixtures/subscriptions-2.31.1.json"),
      "utf8",
    );
    const legacy = JSON.parse(fixture) as { accounts: { home: string; id: string }[] };
    for (const account of legacy.accounts) {
      account.home = join(source, "data", "homes", account.id);
      await mkdir(account.home, { recursive: true });
      await writeFile(join(account.home, "marker"), account.id);
    }
    const text = JSON.stringify(legacy);
    await writeFile(join(source, "data", "state.json"), text);
    await mkdir(settings, { recursive: true });
    await writeFile(join(settings, "preferences.json"), '{"values":{"autoSwitch":false}}');
    expect(() => assertAccountsMigrated(home)).toThrow();
    await mkdir(join(home, "accounts"));
    await expect(migrateV2()).rejects.toThrow(/destination/);
    expect(await readFile(join(source, "data", "state.json"), "utf8")).toBe(text);
    await rm(join(home, "accounts"), { recursive: true });
    expect((await migrateV2()).accounts).toBe(2);
    assertAccountsMigrated(home);
    for (const path of [source, settings]) await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(home, "plugin-settings/accounts/preferences.json"), "utf8")).toContain(
      '"autoSwitch":false',
    );
    for (const account of legacy.accounts) {
      account.home = join(home, "accounts", "data", "homes", account.id);
      expect(await readFile(join(account.home, "marker"), "utf8")).toBe(account.id);
    }
    expect(await new StateStore().read()).toMatchObject(legacy);
    await expect(migrateV2()).rejects.toThrow();
    expect(await new StateStore().read()).toMatchObject(legacy);
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
