import { link, lstat, rename, unlink } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { migrationMarker, previousIds } from "./account-root";
import { readJson, writeJsonAtomic } from "./json-file";
import { paseoHome } from "./paths";
import { StoredStateSchema } from "./state";

async function exists(path: string, directory = true) {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!entry) return false;
  if (directory ? !entry.isDirectory() : !entry.isFile())
    throw new Error("Migration requires local files and directories.");
  return true;
}

async function legacyDirectory(parent: string) {
  const ids: string[] = [];
  for (const id of previousIds) if (await exists(join(parent, id))) ids.push(id);
  if (ids.length > 1) throw new Error("Multiple v2 installations found. Refusing to merge.");
  return ids[0];
}

export async function migrateV2(resume = false) {
  const home = paseoHome();
  const settings = join(home, "plugin-settings");
  const root = join(home, "accounts");
  const prefs = join(settings, "accounts");
  const marker = join(home, migrationMarker);
  const backup = join(home, "accounts-pre-v3-state.json");
  if ((await exists(marker, false)) !== resume)
    throw new Error("Use --resume only for an interrupted Accounts migration.");
  await exists(settings);
  const old = await legacyDirectory(home);
  const config = await legacyDirectory(settings);
  const installed = await exists(root);
  const configured = await exists(prefs);
  if ((installed && (!resume || old)) || (configured && (!resume || config)))
    throw new Error("Accounts destination exists. Refusing to merge.");
  if (!old && !installed) throw new Error("No v2 installation found.");
  const from = old ? join(home, old) : root;
  const data = join(from, "data");
  const file = join(data, "state.json");
  if (!(await exists(data)) || !(await exists(file, false)) || (await exists(join(from, ".migrating"), false)))
    throw new Error("Expected a complete v2 registry.");
  if (config) await exists(join(settings, config, "preferences.json"), false);
  const pending = resume ? await readJson(marker) : { old, config: config ?? null };
  if (
    !pending ||
    typeof pending !== "object" ||
    !("old" in pending) ||
    typeof pending.old !== "string" ||
    !previousIds.includes(pending.old) ||
    (old && pending.old !== old) ||
    !("config" in pending) ||
    (config && pending.config !== config) ||
    (!config && !!pending.config !== configured)
  )
    throw new Error("Migration paths changed.");
  const original = join(home, pending.old);
  const relocate = (path: string) => {
    if (path !== original && !path.startsWith(original + sep)) return path;
    if (resolve(path) !== path) throw new Error("Noncanonical managed path.");
    return root + path.slice(original.length);
  };
  const hasBackup = await exists(backup, false);
  if (!resume && hasBackup) throw new Error("Pre-migration backup already exists.");
  if (!hasBackup && installed) throw new Error("Missing pre-migration backup.");
  const parsed = StoredStateSchema.safeParse(await readJson(hasBackup ? backup : file));
  if (!parsed.success) throw new Error("Invalid v2 registry.");
  const state = parsed.data;
  if (Object.keys(state.moves).length || Object.keys(state.cleanup).length)
    throw new Error("Finish account moves and cleanup first.");
  for (const account of state.accounts) {
    if (account.home) {
      const path = relocate(account.home);
      if (process.platform === "darwin" && account.family === "claude" && path !== account.home)
        throw new Error("Move Claude homes with Provider setup first to preserve Keychain access.");
      account.home = path;
    }
    if (account.browserProfile) account.browserProfile.profileDir = relocate(account.browserProfile.profileDir);
  }
  for (const homes of [state.claudeHomes, state.piHomes]) {
    if (homes.dir) homes.dir = relocate(homes.dir);
    homes.from = homes.from.map(relocate);
  }
  if (!StoredStateSchema.safeParse(state).success) throw new Error("Conflicting migrated account paths.");
  if (!resume) await writeJsonAtomic(marker, pending);
  if (!hasBackup) await link(file, backup);
  if (old) await rename(from, root);
  if (config) await rename(join(settings, config), prefs);
  const target = join(root, "data");
  await writeJsonAtomic(join(target, "state.json"), state);
  await unlink(marker);
  return { accounts: state.accounts.length, sessions: Object.keys(state.sessions).length, target };
}
