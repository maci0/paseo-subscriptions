import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, rename, rmdir, symlink, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { dataDir, paseoHome } from "../server/storage/paths";
import { readJson, writeJsonAtomic } from "../server/storage/json-file";
import { snapshotName, StoredStateSchema, type StoredState } from "../server/storage/state";

async function stat(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

export async function migrate() {
  const home = paseoHome();
  const old = join(home, "zerosub");
  const target = dataDir();
  const root = dirname(target);
  const settings = join(home, "plugin-settings");
  const prefs = join(settings, "zerosub", "preferences.json");
  const next = join(settings, "paseo-subscriptions");
  const backup = join(root, "pre-migration-state.json");
  const registry = join(old, "state.json");
  if (!(await stat(old))?.isDirectory() || !(await stat(registry))?.isFile()) throw new Error("Expected a local zerosub/state.json registry.");
  if ((await stat(root))?.isSymbolicLink() || await stat(target) || await stat(backup) || await stat(next)) {
    throw new Error("Destination already exists or is linked. Refusing to merge installations.");
  }

  const state = await readJson(registry) as StoredState;
  if (!StoredStateSchema.safeParse(state).success || !Array.isArray(state.accounts)) throw new Error("Invalid registry. Repair the old installation first.");
  if (Object.keys(state.moves ?? {}).length || Object.keys(state.cleanup ?? {}).length) {
    throw new Error("Finish pending account moves and cleanup before migrating.");
  }
  for (const account of state.accounts) {
    if (!account.home || dirname(account.home) !== join(old, "homes")) continue;
    if (resolve(account.home) !== account.home) throw new Error("Noncanonical managed account path.");
    if (process.platform === "darwin" && account.family === "claude") {
      throw new Error("Move managed Claude homes through Provider setup first to preserve macOS Keychain access.");
    }
    account.home = join(target, "homes", basename(account.home));
  }

  const backups = join(old, "backups");
  if ((await stat(backups))?.isSymbolicLink()) throw new Error("Expected a local backups directory.");
  const snapshot = join(target, "backups", snapshotName(new Date()));
  if (await stat(join(backups, basename(snapshot)))) throw new Error("Snapshot already exists. Retry migration.");

  const config = await stat(prefs);
  if (config && !config.isFile()) throw new Error("Expected a local preferences file.");
  if (config) {
    const saved = await readJson(prefs);
    if (!saved || typeof saved !== "object" || !("values" in saved)) throw new Error("Invalid preferences.");
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  await copyFile(registry, backup, constants.COPYFILE_EXCL);
  let created = false, copied = false, moved = false, linked = false, savedSnapshot = false;
  try {
    if (config) {
      await mkdir(next, { mode: 0o700 });
      created = true;
      await copyFile(prefs, join(next, "preferences.json"), constants.COPYFILE_EXCL);
      copied = true;
    }
    await rename(old, target);
    moved = true;
    await symlink(target, old, "junction");
    linked = true;
    await writeJsonAtomic(snapshot, state);
    savedSnapshot = true;
    await writeJsonAtomic(join(target, "state.json"), state);
  } catch (error) {
    if (savedSnapshot) await unlink(snapshot);
    if (linked) await unlink(old);
    if (moved) await rename(target, old);
    if (copied) await unlink(join(next, "preferences.json"));
    if (created) await rmdir(next);
    await unlink(backup);
    throw error;
  }
  return { accounts: state.accounts.length, sessions: Object.keys(state.sessions ?? {}).length, target };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const cli = process.env.PASEO_CLI || "paseo";
  const plugins = JSON.parse(execFileSync(cli, ["plugin", "ls", "--home", paseoHome(), "--json"], { encoding: "utf8" }));
  for (const plugin of plugins) {
    if (plugin.id === "paseo-subscriptions" || (plugin.id === "zerosub" && (plugin.enabled || plugin.status === "running"))) {
      throw new Error("Disable zerosub and migrate before installing paseo-subscriptions.");
    }
  }
  console.log(await migrate());
}
