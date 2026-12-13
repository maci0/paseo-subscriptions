import { execFileSync } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import { copyFile, link, lstat, mkdir, readlink, rename, rmdir, symlink, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readJson, writeJsonAtomic } from "../server/storage/json-file";
import { dataDir, paseoHome } from "../server/storage/paths";
import { type StoredState, StoredStateSchema, snapshotName } from "../server/storage/state";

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
  const backup = join(dirname(root), "paseo-subscriptions-pre-migration-state.json");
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
  if (
    (await stat(root))?.isSymbolicLink() ||
    (await stat(backup)) ||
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

  const state = (await readJson(resume ? marker : registry)) as StoredState;
  if (!StoredStateSchema.safeParse(state).success || !Array.isArray(state.accounts))
    throw new Error("Invalid registry. Repair the old installation first.");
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
  if (
    pending &&
    (file.dev !== pending.dev || file.ino !== pending.ino) &&
    !(movedAlready && source && isDeepStrictEqual(await readJson(registry), state))
  ) {
    throw new Error("Registry changed during migration.");
  }
  const backups = join(base, "backups");
  if ((await stat(backups))?.isSymbolicLink()) throw new Error("Expected a local backups directory.");
  const snapshot = join(target, "backups", snapshotName(new Date()));
  const snapshotCopy = join(backups, basename(snapshot));
  if (
    (await stat(snapshotCopy)) &&
    !(resume && isDeepStrictEqual(await readJson(snapshotCopy).catch(() => null), state))
  )
    throw new Error("Snapshot already exists. Retry migration.");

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
  let created = false,
    copied = false,
    moved = false,
    linked = false,
    savedSnapshot = false;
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
    // A resume in the same millisecond as the interrupted run finds this snapshot already saved:
    // keep it when it holds the same state instead of failing the retry.
    if (resume && (await stat(snapshot))?.isFile() && isDeepStrictEqual(await readJson(snapshot), state)) {
      savedSnapshot = true;
    } else {
      await writeJsonAtomic(snapshot, state);
      savedSnapshot = true;
    }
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

/**
 * CLI declaration (clispec): exit 0 success, 1 runtime failure (including the paseo
 * preflight and refusal to merge/migrate), 2 usage error. Success prints one JSON
 * object to stdout; every diagnostic goes to stderr and nothing else mixes in.
 * Effects: non_idempotent (moves the registry; `--resume` finishes an interrupted
 * move). No pagination, field selector, schema subcommand, or terminal requirement:
 * a single bounded result, never prompts, runs unattended.
 */
const MIGRATE_USAGE = `Usage: bun scripts/migrate.ts [--resume] [--json]
       bun scripts/migrate.ts --help | --version
       bun run migrate -- [--resume] [--json]

Migrate a ZeroSub installation to Paseo Subscriptions, once per daemon host.
Moves $PASEO_HOME/zerosub to $PASEO_HOME/paseo-subscriptions/data, copies host
preferences, saves a recovery snapshot and leaves a compatibility link.
Prints one JSON object: {"accounts": <count>, "sessions": <count>, "target": <path>}.

Options:
  --resume     Finish an interrupted migration (see docs/migration.md Recovery)
  --json       Output JSON (the default; accepted for explicit scripting)
  --help, -h   Print this help to stdout and exit 0
  --version    Print the migrate script version to stdout and exit 0

Environment:
  PASEO_HOME   Daemon home (default ~/.paseo); the paseo CLI gets --home <dir>
  PASEO_CLI    Paseo CLI to run for the plugin preflight (default: paseo)

Exit codes: 0 success, 1 migration/preflight failure, 2 usage error.
Effects: non_idempotent. A second run without --resume fails; rerun with
--resume only to finish an interrupted move. See docs/migration.md.`;

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  // Drop a surviving `--` separator (see sbom.mjs); bun strips a leading one.
  const sep = args.indexOf("--");
  if (sep !== -1) args.splice(sep, 1);
  const json = args.includes("--json");
  const usageError = (message: string): never => {
    console.error(`migrate: ${message}`);
    console.error(MIGRATE_USAGE);
    if (json) console.error(JSON.stringify({ kind: "usage", message, hint: "see --help" }));
    process.exit(2);
  };
  const near = (bad: string) => {
    if (!bad.startsWith("--") || bad.length <= 2) return undefined;
    let best: string | undefined;
    let bestDist = Infinity;
    for (const flag of ["--resume", "--json", "--help", "--version"]) {
      let prev = Array.from({ length: flag.length + 1 }, (_, i) => i);
      for (let j = 1; j <= bad.length; j++) {
        const cur = [j];
        for (let i = 1; i <= flag.length; i++) {
          cur[i] = Math.min(
            (prev[i] ?? Infinity) + 1,
            (cur[i - 1] ?? Infinity) + 1,
            (prev[i - 1] ?? Infinity) + (bad[j - 1] === flag[i - 1] ? 0 : 1),
          );
        }
        prev = cur;
      }
      const dist = prev[flag.length] ?? Infinity;
      if (dist < bestDist) {
        bestDist = dist;
        best = flag;
      }
    }
    if (bestDist <= 2) return best;
    return ["--resume", "--json", "--help", "--version"].find((f) => f.startsWith(bad) || bad.startsWith(f));
  };
  // Help/version/usage never touch paseo or the filesystem.
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(MIGRATE_USAGE);
  } else if (args.length === 1 && args[0] === "--version") {
    try {
      const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
        version: string;
      };
      console.log(`migrate ${version} (paseo-subscriptions)`);
    } catch (error) {
      const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
      console.error(`migrate: could not read '../package.json': ${why}`);
      process.exit(1);
    }
  } else {
    const allowed = new Set(["--resume", "--json"]);
    const unknown = args.filter((arg) => !allowed.has(arg));
    const dupes = args.filter((arg, i) => args.indexOf(arg) !== i);
    if (dupes.length) usageError(`duplicate argument '${dupes[0]}'`);
    if ((args[0] === "--help" || args[0] === "-h" || args[0] === "--version") && args.length > 1) {
      usageError(`unexpected argument '${args[1]}'`);
    }
    if (unknown.length) {
      const bad = unknown[0] ?? "";
      const suggestion = near(bad);
      usageError(`unknown argument '${bad}'${suggestion ? `. Did you mean '${suggestion}'?` : ""}`);
    }
    try {
      // Blank is a set-but-empty mistake, not unset: silently using `paseo` would preflight
      // against the wrong CLI. Unset alone defaults (see docs/development.md env table).
      if (process.env.PASEO_CLI !== undefined && !process.env.PASEO_CLI.trim())
        throw new Error("PASEO_CLI is set but blank; unset it or set it to the paseo CLI path.");
      const cli = process.env.PASEO_CLI?.trim() || "paseo";
      let plugins: unknown;
      try {
        plugins = JSON.parse(
          execFileSync(cli, ["plugin", "ls", "--home", paseoHome(), "--json"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }),
        );
      } catch (error) {
        const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
        throw new Error(`Could not list plugins with '${cli} plugin ls': ${why}`, { cause: error });
      }
      if (!Array.isArray(plugins)) throw new Error(`'${cli} plugin ls --json' did not return a plugin list.`);
      for (const plugin of plugins as Array<{ id?: unknown; enabled?: unknown; status?: unknown }>) {
        if (
          plugin.id === "paseo-subscriptions" ||
          (plugin.id === "zerosub" && (plugin.enabled || plugin.status === "running"))
        ) {
          throw new Error("Disable zerosub and migrate before installing paseo-subscriptions.");
        }
      }
      const result = await migrate(args.includes("--resume"));
      // One JSON document on stdout (declared default). Bun's console.log would print
      // util.inspect ({ accounts: 1, ... } unquoted), which scripts cannot parse.
      console.log(JSON.stringify(result));
      void json;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (json) console.error(JSON.stringify({ kind: "error", message, hint: "see docs/migration.md" }));
      else console.error(`migrate: ${message}`);
      process.exit(1);
    }
  }
}
