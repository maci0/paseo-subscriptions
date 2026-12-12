import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, readlink, rename, rmdir, symlink, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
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

export async function migrate(resume = false) {
  const home = paseoHome();
  const old = join(home, "zerosub");
  const target = dataDir();
  const root = dirname(target);
  const settings = join(home, "plugin-settings");
  const prefs = join(settings, "zerosub", "preferences.json");
  const next = join(settings, "paseo-subscriptions");
  const backup = join(root, "pre-migration-state.json");
  const marker = join(root, ".migrating");
  const source = await stat(old);
  const destination = await stat(target);
  const movedAlready = resume && destination?.isDirectory();
  const base = movedAlready ? target : old;
  const registry = join(base, "state.json");
  const file = await stat(registry);
  const pending = await stat(marker);
  const existing = await stat(next);
  if (!resume && !source?.isDirectory()) throw new Error("Expected a local zerosub/state.json registry.");
  if ((await stat(root))?.isSymbolicLink() || await stat(backup) || (destination && !movedAlready) ||
      (!resume && (pending || existing))) {
    throw new Error("Destination already exists or is linked. Refusing to merge installations.");
  }
  if (resume && !pending?.isFile()) throw new Error("No interrupted migration to resume.");
  if (!file?.isFile() || (movedAlready ? source && (!source.isSymbolicLink() || await readlink(old) !== target) : !source?.isDirectory())) {
    throw new Error("Unexpected migration paths. Refusing to overwrite existing data.");
  }

  const state = await readJson(resume ? marker : registry) as StoredState;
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

  // The marker pins the original registry inode until the final atomic replacement.
  if (pending && (file.dev !== pending.dev || file.ino !== pending.ino) &&
      !(movedAlready && source && isDeepStrictEqual(await readJson(registry), state))) {
    throw new Error("Registry changed during migration.");
  }
  const backups = join(base, "backups");
  if ((await stat(backups))?.isSymbolicLink()) throw new Error("Expected a local backups directory.");
  const snapshot = join(target, "backups", snapshotName(new Date()));
  if (await stat(join(backups, basename(snapshot)))) throw new Error("Snapshot already exists. Retry migration.");

  const copy = join(next, "preferences.json");
  const copiedPrefs = await stat(copy);
  const config = await stat(prefs);
  if (existing && (!existing.isDirectory() || !config)) throw new Error("Conflicting destination preferences.");
  if (config && !config.isFile()) throw new Error("Expected a local preferences file.");
  if (config) {
    const saved = await readJson(prefs);
    if (copiedPrefs && (!copiedPrefs.isFile() || !isDeepStrictEqual(await readJson(copy), saved))) {
      throw new Error("Conflicting destination preferences.");
    }
    if (!saved || typeof saved !== "object" || !("values" in saved)) throw new Error("Invalid preferences.");
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!resume) await link(registry, marker);
  let created = false, copied = false, moved = false, linked = false, savedSnapshot = false;
  try {
    if (config && !existing) {
      await mkdir(next, { mode: 0o700 });
      created = true;
    }
    if (config && !copiedPrefs) {
      await copyFile(prefs, copy, constants.COPYFILE_EXCL);
      copied = true;
    }
    if (!movedAlready) {
      await rename(old, target);
      moved = true;
    }
    if (!source?.isSymbolicLink()) {
      await symlink(target, old, "junction");
      linked = true;
    }
    await writeJsonAtomic(snapshot, state);
    savedSnapshot = true;
    await writeJsonAtomic(join(target, "state.json"), state);
  } catch (error) {
    if (resume) throw error;
    if (savedSnapshot) await unlink(snapshot);
    if (linked) await unlink(old);
    if (moved) await rename(target, old);
    if (copied) await unlink(copy);
    if (created) await rmdir(next);
    await unlink(marker);
    throw error;
  }
  await rename(marker, backup);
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
  console.log(await migrate(process.argv.includes("--resume")));
}
