#!/usr/bin/env bun
// Automated restore drill: copies a data directory to a temp folder, deletes the live
// registry, ledger and readings there (and corrupts the CLI-login proxy file), and proves
// the newest snapshots / kept copies restore them
// (see docs/backup-restore.md). Exit 0 pass, 1 drill failure, 2 usage error.

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * CLI declaration (clispec): exit 0 pass, 1 drill failure, 2 usage error. The
 * PASS/FAIL check lines are the output on stdout; every diagnostic (including
 * the `--keep` drill-copy path) goes to stderr only. Effects: read_only apart
 * from the temp drill copy (`--keep` leaves it). `--data-dir` beats
 * `$PASEO_HOME`. No pagination, field selector, schema subcommand, or terminal
 * requirement: never prompts, runs unattended.
 */
const USAGE = `Usage: bun scripts/restore-drill.mjs [--data-dir <path>] [--keep]
       bun scripts/restore-drill.mjs --help | --version
       bun run restore:drill [-- --data-dir <path>] [--keep]

Copies the data directory (default: $PASEO_HOME/paseo-subscriptions/data) to a temp
folder, skipping symbolic links in the data directory. Deletes state.json, api-usage.json
and usage.json there and corrupts cli-login.json when a kept copy exists. Proves the newest
backups/ snapshots and kept copies restore each one. When claude-settings-*.json backups exist, it also
corrupts a synthetic main settings file and proves its env restores from the newest
backup. Nothing in the live data directory is modified. PASS/FAIL check lines go to
stdout; every diagnostic goes to stderr.

Options:
  --data-dir <path>  Data directory to drill (also: --data-dir=<path>); overrides $PASEO_HOME
  --keep             Keep the drill copy and print its path to stderr
  --help, -h         Print this help to stdout and exit 0
  --version          Print the restore-drill script version to stdout and exit 0

Environment:
  PASEO_HOME         Daemon home (default ~/.paseo) when --data-dir is not given; flags win

Exit codes: 0 pass, 1 drill failure, 2 usage error.
Effects: read_only (writes only the temp drill copy; --keep leaves it). See docs/backup-restore.md.`;

const args = process.argv.slice(2);
// End-of-options marker, as passed through `bun run -- <args>` (bun strips a
// leading `--`; node and a later `--` keep it). Drop only the first one.
const sep = args.indexOf("--");
if (sep !== -1) args.splice(sep, 1);
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
/** @param {string} label @returns {string} */
const readVersion = (label) => {
  try {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return version;
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
    console.error(`${label}: could not read package.json: ${why}`);
    process.exit(1);
  }
};
/** @param {string} bad @param {string[]} flags @returns {string | undefined} */
const near = (bad, flags) => {
  if (!bad.startsWith("--") || bad.length <= 2) return undefined;
  /** @type {string | undefined} */
  let best;
  let bestDist = Infinity;
  for (const flag of flags) {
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
  return flags.find((f) => f.startsWith(bad) || bad.startsWith(f));
};
if (args.length === 1 && args[0] === "--version") {
  console.log(`restore-drill ${readVersion("restore-drill")} (paseo-subscriptions)`);
  process.exit(0);
}

/** @param {string} message @returns {never} */
const usageError = (message) => {
  console.error(`restore-drill: ${message}`);
  console.error(USAGE);
  process.exit(2);
};

/** @type {string | undefined} */
let dataDir;
let keep = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i] ?? "";
  if (arg === "--data-dir") {
    const value = args[++i];
    if (value === undefined || !value) usageError("'--data-dir' requires a path");
    if (value.startsWith("-") && value !== "-")
      usageError(`'--data-dir' path must not start with '-': '${value}' (use '--data-dir=${value}')`);
    if (dataDir !== undefined) usageError(`duplicate '--data-dir'`);
    dataDir = value;
  } else if (arg.startsWith("--data-dir=")) {
    const value = arg.slice("--data-dir=".length);
    if (!value) usageError("'--data-dir=' requires a path");
    if (value.startsWith("-") && value !== "-") usageError(`'--data-dir=' path must not start with '-': '${value}'`);
    if (dataDir !== undefined) usageError(`duplicate '--data-dir'`);
    dataDir = value;
  } else if (arg === "--keep") {
    if (keep) usageError("duplicate argument '--keep'");
    keep = true;
  } else if (arg === "--help" || arg === "-h" || arg === "--version") {
    // `--help extra` / `--version extra` are defined alone; name the first
    // other token, never the help/version flag itself (it self-suggested).
    const other = args[i === 0 ? 1 : 0];
    if (other !== undefined) usageError(`unexpected argument '${other}'`);
    const suggestion = near(arg, ["--data-dir", "--keep", "--help", "--version"]);
    usageError(`unknown argument '${arg}'${suggestion && suggestion !== arg ? `. Did you mean '${suggestion}'?` : ""}`);
  } else {
    const suggestion = near(arg, ["--data-dir", "--keep", "--help", "--version"]);
    usageError(`unknown argument '${arg}'${suggestion ? `. Did you mean '${suggestion}'?` : ""}`);
  }
}

const paseoHome = process.env.PASEO_HOME?.trim() ? resolve(process.env.PASEO_HOME.trim()) : join(homedir(), ".paseo");
dataDir = dataDir ? resolve(dataDir) : join(paseoHome, "paseo-subscriptions", "data");
let drill;
try {
  drill = mkdtempSync(resolve(tmpdir(), "zerosub-restore-drill-"));
} catch (error) {
  const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
  console.error(`restore-drill: could not create drill copy in '${tmpdir()}': ${why}`);
  process.exit(1);
}
const liveCopy = join(drill, "paseo", "paseo-subscriptions", "data");
/** @type {boolean[]} */
const checks = [];

/**
 * @param {string} path
 * @returns {any}
 */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * @param {string} name
 * @param {boolean} ok
 * @param {string} detail
 */
function report(name, ok, detail) {
  checks.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
}

const STATE_TS = new URL("../server/storage/state.ts", import.meta.url).href;
const MAIN_PROXY_TS = new URL("../server/runtime/main-proxy.ts", import.meta.url).href;
const READINGS_TS = new URL("../server/usage/readings.ts", import.meta.url).href;
const API_USAGE_TS = new URL("../server/usage/api-usage.ts", import.meta.url).href;
const JSON_FILE_TS = new URL("../server/storage/json-file.ts", import.meta.url).href;

// `process.exit` skips `finally`, so failures set the exit code instead of exiting
// inline: the drill copy is removed (or kept, with its path on stderr) on every path.
let exitCode = 0;
try {
  if (!existsSync(join(dataDir, "state.json"))) {
    console.error(
      `restore-drill: no registry at ${join(dataDir, "state.json")} (start the plugin once, or pass --data-dir)`,
    );
    exitCode = 1;
  } else {
    mkdirSync(join(drill, "paseo", "paseo-subscriptions"), { recursive: true });
    cpSync(realpathSync(dataDir), liveCopy, {
      recursive: true,
      filter: (source) => !lstatSync(source).isSymbolicLink(),
    });
    const liveState = readJson(join(liveCopy, "state.json"));
    const liveAccounts = Array.isArray(liveState?.accounts) ? liveState.accounts.length : -1;
    // Live ledger/readings counts, taken before the drill deletes anything in the copy: the
    // restore checks below compare against these, so an empty snapshot can't pass against itself.
    const liveLedger = readJson(join(liveCopy, "api-usage.json"));
    const liveLedgerAccounts =
      liveLedger && typeof liveLedger === "object" ? Object.keys(liveLedger.accounts ?? {}).length : -1;
    const liveReadings = readJson(join(liveCopy, "usage.json"));
    const liveReadingCount = liveReadings && typeof liveReadings === "object" ? Object.keys(liveReadings).length : -1;
    const childEnv = { ...process.env, PASEO_HOME: join(drill, "paseo") };

    // CLI-login proxy: corrupt the live file, let its reader restore the newest `.before-` copy
    // (a deleted file is no outage: saving anew recreates it). The kept copy holds the proxy from
    // before the last write, so that is the expected value. Reported only when a live file or a
    // kept copy exists, so a dir with neither doesn't fail on a setting never made.
    {
      const path = join(liveCopy, "cli-login.json");
      const kept = readdirSync(liveCopy)
        .filter((name) => name.startsWith("cli-login.json.before-"))
        .sort();
      if (existsSync(path) || kept.length) {
        const keptName = kept.at(-1);
        const expectedProxy = keptName ? readJson(join(liveCopy, keptName))?.proxy : undefined;
        if (keptName && typeof expectedProxy === "string" && expectedProxy) {
          writeFileSync(path, "{ not json");
          const child = `
            const { readMainProxy } = await import(${JSON.stringify(MAIN_PROXY_TS)});
            console.log(JSON.stringify(await readMainProxy(Promise.resolve({}))));
          `;
          try {
            const out = execFileSync(process.execPath, ["-e", child], {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
              env: childEnv,
            });
            const got = JSON.parse(out.trim());
            report(
              "cli-login.json",
              got.proxy === expectedProxy,
              got.proxy === expectedProxy
                ? `restored proxy from ${keptName} after corrupting the live file`
                : `restored proxy differs from ${keptName}`,
            );
          } catch {
            report("cli-login.json", false, `restore could not read the proxy from ${keptName}`);
          }
        } else if (existsSync(path)) {
          report("cli-login.json", false, "no cli-login.json.before-* kept copy to restore a corrupt file from");
        }
      }
    }

    // Main Claude settings: corrupt a synthetic settings file and prove `mainSettingsEnv`
    // restores its env from the newest claude-settings backup in the copy. Reported only
    // when such a backup exists, so a host that never set a proxy there is not failed.
    {
      const backupsDir = join(liveCopy, "backups");
      const names = existsSync(backupsDir)
        ? readdirSync(backupsDir)
            .filter((name) => name.startsWith("claude-settings-") && name.endsWith(".json"))
            .sort()
            .reverse()
        : [];
      let snapName = null;
      let expectedEnv = null;
      for (const name of names) {
        const saved = readJson(join(backupsDir, name));
        if (saved && typeof saved === "object" && !Array.isArray(saved)) {
          snapName = name;
          expectedEnv = saved.env && typeof saved.env === "object" ? saved.env : {};
          break;
        }
      }
      if (snapName) {
        const mainDir = join(drill, "main-settings");
        mkdirSync(mainDir, { recursive: true });
        writeFileSync(join(mainDir, "settings.json"), "{ not json");
        const child = `
          const { mainSettingsEnv } = await import(${JSON.stringify(MAIN_PROXY_TS)});
          console.log(JSON.stringify(await mainSettingsEnv()));
        `;
        try {
          const out = execFileSync(process.execPath, ["-e", child], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...childEnv, CLAUDE_CONFIG_DIR: mainDir },
          });
          const got = JSON.parse(out.trim());
          const ok = Object.entries(expectedEnv).every(
            ([key, value]) => typeof value === "string" && got[key] === value,
          );
          report(
            "claude-settings",
            ok,
            ok
              ? `restored env from ${snapName} after corrupting the main settings file`
              : `restored env differs from ${snapName}`,
          );
        } catch {
          report("claude-settings", false, `restore could not read the env from ${snapName}`);
        }
      }
    }

    // No-proxy record: corrupt it and clear a proxy written into a synthetic main settings
    // file; the next proxy write must restore the pre-proxy no-proxy values from the newest
    // kept copy, not the plugin's list (the fallback when the record is simply lost).
    {
      const recordPath = join(liveCopy, "cli-login-no-proxy.json");
      const kept = readdirSync(liveCopy)
        .filter((name) => name.startsWith("cli-login-no-proxy.json.before-"))
        .sort();
      if (existsSync(recordPath) || kept.length) {
        const keptName = kept.at(-1);
        const expected = keptName ? readJson(join(liveCopy, keptName)) : null;
        const expectedBefore = expected && typeof expected === "object" ? expected.before : undefined;
        if (keptName && expectedBefore && typeof expectedBefore === "object") {
          const mainDir = join(drill, "main");
          mkdirSync(mainDir, { recursive: true });
          const mainSettings = join(mainDir, "settings.json");
          writeFileSync(
            mainSettings,
            JSON.stringify({
              env: {
                HTTPS_PROXY: "http://127.0.0.1:7891",
                NO_PROXY: typeof expected.wrote === "string" ? expected.wrote : "",
                no_proxy: typeof expected.wrote === "string" ? expected.wrote : "",
              },
            }),
          );
          writeFileSync(recordPath, "{ not json");
          const child = `
            const { writeMainProxy } = await import(${JSON.stringify(MAIN_PROXY_TS)});
            await writeMainProxy(null);
            const fs = await import("node:fs");
            console.log(fs.readFileSync(${JSON.stringify(mainSettings)}, "utf8"));
          `;
          try {
            const out = execFileSync(process.execPath, ["-e", child], {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
              env: { ...childEnv, CLAUDE_CONFIG_DIR: mainDir },
            });
            const restored = JSON.parse(out.trim());
            const gotEnv = restored?.env ?? {};
            const ok = Object.entries(expectedBefore).every(([key, value]) => gotEnv[key] === value);
            report(
              "cli-login-no-proxy.json",
              ok,
              ok
                ? `restored pre-proxy no-proxy values from ${keptName} after corrupting the live file`
                : `restored no-proxy values differ from ${keptName}`,
            );
          } catch {
            report("cli-login-no-proxy.json", false, `restore could not read the no-proxy values from ${keptName}`);
          }
        } else if (existsSync(recordPath)) {
          report(
            "cli-login-no-proxy.json",
            false,
            "no cli-login-no-proxy.json.before-* kept copy to restore a corrupt file from",
          );
        }
      }
    }

    // Registry + ledger + readings: delete the live file, let the store's own loader restore it.
    // The registry rewrites the file on load; the ledger and readings restore in memory and only
    // rewrite on the next save, so the drill writes once from the restored content (the way the
    // next real save would) to prove the restored bytes reach disk. `saveReadings` has no path
    // parameter, so the child runs with PASEO_HOME pointed at the copy's parent.
    /** @type {[string, string][]} */
    const files = [
      ["state.json", "state-"],
      ["api-usage.json", "api-usage-"],
      ["usage.json", "usage-"],
    ];
    const pending = [];
    for (const [file, snapshot] of files) {
      const path = join(liveCopy, file);
      const backups = join(liveCopy, "backups");
      const names = existsSync(backups)
        ? readdirSync(backups)
            .filter((name) => name.startsWith(snapshot) && name.endsWith(".json"))
            .sort()
        : [];
      // The stores skip an unreadable newest snapshot and restore the newest readable one, so the
      // drill must expect that snapshot, not `names.at(-1)`: a zero-byte newest file left by a
      // crash is exactly what the tiering is for. A snapshot holding no data (empty registry /
      // ledger / readings) must not shadow live data either — it fails below against live counts.
      let snapPath = null;
      for (const name of [...names].reverse()) {
        if (readJson(join(backups, name)) !== null) {
          snapPath = join(backups, name);
          break;
        }
      }
      if (!snapPath) {
        report(file, false, `no readable backups/${snapshot}*.json snapshot to restore from`);
        continue;
      }
      rmSync(path, { force: true });
      pending.push({ file, path, snapName: snapPath.split("/").pop() });
    }

    // Load the stores once in an isolated process. Only counts cross the boundary.
    const restore = `
      const { dataDir } = await import(${JSON.stringify(new URL("../server/storage/paths.ts", import.meta.url).href)});
      if (dataDir() !== ${JSON.stringify(liveCopy)}) throw new Error("Unexpected restore directory");
      const { StateStore } = await import(${JSON.stringify(STATE_TS)});
      const { loadReadings, saveReadings } = await import(${JSON.stringify(READINGS_TS)});
      const { ApiUsageStore } = await import(${JSON.stringify(API_USAGE_TS)});
      const { writeJsonAtomic } = await import(${JSON.stringify(JSON_FILE_TS)});
      const counts = {};
      for (const { file, path } of ${JSON.stringify(pending)}) {
        try {
          if (file === "state.json") {
            counts[file] = (await new StateStore(path).read()).accounts.length;
          } else if (file === "api-usage.json") {
            const ledger = await new ApiUsageStore(path).read();
            await writeJsonAtomic(path, ledger);
            counts[file] = Object.keys(ledger.accounts).length;
          } else {
            const readings = await loadReadings(path);
            await saveReadings(readings);
            counts[file] = readings.size;
          }
        } catch {
          counts[file] = null;
        }
      }
      console.log(JSON.stringify(counts));
    `;
    /** @type {Record<string, number | null>} */
    let counts = {};
    if (pending.length) {
      try {
        const out = execFileSync(process.execPath, ["-e", restore], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: childEnv,
        });
        counts = JSON.parse(out);
      } catch {
        // The child may have logged private data. Report missing results per file below.
      }
    }
    for (const { file, path, snapName } of pending) {
      const count = counts[file];
      if (typeof count !== "number") {
        report(file, false, `could not restore from ${snapName}`);
        continue;
      }
      const restored = readJson(path);
      if (file === "state.json") {
        const ok = Array.isArray(restored?.accounts) && restored.accounts.length === count && count === liveAccounts;
        report(file, ok, `restored ${count} accounts (live: ${liveAccounts}), snapshot ${snapName}`);
      } else if (file === "api-usage.json") {
        // Against the live count, not the snapshot's: an empty newest snapshot restored over a
        // deleted live file would pass against itself while losing every account's totals.
        const ok =
          restored?.accounts && Object.keys(restored.accounts).length === count && count === liveLedgerAccounts;
        report(file, ok, `restored ${count} ledger accounts (live: ${liveLedgerAccounts}), snapshot ${snapName}`);
      } else {
        const ok = restored && Object.keys(restored).length === count && count === liveReadingCount;
        report(file, ok, `restored ${count} readings (live: ${liveReadingCount}), snapshot ${snapName}`);
      }
    }
    if (!(checks.length > 0 && checks.every(Boolean))) exitCode = 1;
  }
} catch (error) {
  console.error(`restore-drill: ${error instanceof Error ? error.message : String(error)}`);
  exitCode = 1;
} finally {
  if (!keep) rmSync(drill, { recursive: true, force: true });
  else console.error(`restore-drill: kept drill copy at ${liveCopy}`);
}
process.exit(exitCode);
