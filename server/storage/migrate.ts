import { constants } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, readlink, rename, rmdir, symlink, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { mergeCursorAccounts } from "./cursor-merge";
import { readJson, writeJsonAtomic } from "./json-file";
import { dataDir, paseoHome } from "./paths";
import { type StoredState, StoredStateSchema, snapshotName } from "./state";

async function lstatIfThere(path: string) {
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
  const backup = join(dirname(root), "paseo-subscriptions-pre-migration-state.json");
  const marker = join(root, ".migrating");
  const source = await lstatIfThere(old);
  const destination = await lstatIfThere(target);
  const movedAlready = resume && destination?.isDirectory();
  const base = movedAlready ? target : old;
  const registry = join(base, "state.json");
  const file = await lstatIfThere(registry);
  const pending = await lstatIfThere(marker);
  const existing = await lstatIfThere(next);
  if (!resume && !source?.isDirectory()) throw new Error("Expected a local zerosub/state.json registry.");
  if (
    (await lstatIfThere(root))?.isSymbolicLink() ||
    (await lstatIfThere(backup)) ||
    (destination && !movedAlready) ||
    (!resume && (pending || existing))
  ) {
    throw new Error("Destination already exists or is linked. Refusing to merge installations.");
  }
  if (resume && !pending?.isFile()) throw new Error("No interrupted migration to resume.");
  if (
    !file?.isFile() ||
    (movedAlready ? source && (!source.isSymbolicLink() || (await readlink(old)) !== target) : !source?.isDirectory())
  ) {
    throw new Error("Unexpected migration paths. Refusing to overwrite existing data.");
  }

  const saved = (await readJson(resume ? marker : registry)) as StoredState;
  // Dated by the registry, so a resumed migration makes the same records.
  const savedAt = (pending ?? file).mtime.toISOString();
  const state = mergeCursorAccounts(saved, () => savedAt).raw as StoredState;
  if (!StoredStateSchema.safeParse(state).success || !Array.isArray(state.accounts))
    throw new Error("Invalid registry. Repair the old installation first.");
  if (Object.keys(saved.moves ?? {}).length || Object.keys(saved.cleanup ?? {}).length) {
    throw new Error("Finish pending account moves and cleanup before migrating.");
  }
  // Only former Cursor accounts have homes to clean up here.
  if (state.cleanup)
    state.cleanup = Object.fromEntries(
      Object.entries(state.cleanup).map(([path, entry]) => [
        dirname(path) === join(old, "homes") ? join(target, "homes", basename(path)) : path,
        entry,
      ]),
    );
  for (const account of state.accounts) {
    if (!account.home || dirname(account.home) !== join(old, "homes")) continue;
    if (resolve(account.home) !== account.home) throw new Error("Noncanonical managed account path.");
    if (process.platform === "darwin" && account.family === "claude") {
      throw new Error("Move managed Claude homes through Provider setup first to preserve macOS Keychain access.");
    }
    account.home = join(target, "homes", basename(account.home));
  }
  if (!StoredStateSchema.safeParse(state).success)
    throw new Error("Migration would give accounts conflicting account homes.");

  // The marker pins the original registry inode until the final atomic replacement.
  if (
    pending &&
    (file.dev !== pending.dev || file.ino !== pending.ino) &&
    !(movedAlready && source && isDeepStrictEqual(await readJson(registry), state))
  ) {
    throw new Error("Registry changed during migration.");
  }
  const backups = join(base, "backups");
  if ((await lstatIfThere(backups))?.isSymbolicLink()) throw new Error("Expected a local backups directory.");
  const snapshot = join(target, "backups", snapshotName(new Date()));
  const snapshotCopy = join(backups, basename(snapshot));
  if (
    (await lstatIfThere(snapshotCopy)) &&
    !(resume && isDeepStrictEqual(await readJson(snapshotCopy).catch(() => null), state))
  )
    throw new Error("Snapshot already exists. Retry migration.");

  const copy = join(next, "preferences.json");
  const copiedPrefs = await lstatIfThere(copy);
  const config = await lstatIfThere(prefs);
  if (existing && (!existing.isDirectory() || !config)) throw new Error("Conflicting destination preferences.");
  if (config && !config.isFile()) throw new Error("Expected a local preferences file.");
  if (config) {
    const values = await readJson(prefs);
    if (copiedPrefs && (!copiedPrefs.isFile() || !isDeepStrictEqual(await readJson(copy), values))) {
      throw new Error("Conflicting destination preferences.");
    }
    if (!values || typeof values !== "object" || !("values" in values)) throw new Error("Invalid preferences.");
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!resume) await link(registry, marker);
  let created = false,
    copied = false,
    moved = false;
  try {
    await chmod(marker, 0o600);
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
    if (!source?.isSymbolicLink()) await symlink(target, old, "junction");
  } catch (error) {
    if (resume) throw error;
    if (moved) await rename(target, old);
    if (copied) await unlink(copy);
    if (created) await rmdir(next);
    await unlink(marker);
    throw error;
  }
  // A write can reach rename before failing to sync. Keep the move and marker for --resume.
  if (!(resume && (await lstatIfThere(snapshot))?.isFile() && isDeepStrictEqual(await readJson(snapshot), state))) {
    await writeJsonAtomic(snapshot, state);
  }
  await writeJsonAtomic(join(target, "state.json"), state);
  await rename(marker, backup);
  return { accounts: state.accounts.length, sessions: Object.keys(state.sessions ?? {}).length, target };
}
