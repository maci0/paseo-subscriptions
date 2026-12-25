#!/usr/bin/env bun
// Restore drill: copies a data directory's own files and snapshots to a temp folder, deletes the
// live registry, ledger and readings there (and corrupts the CLI-login proxy files), and proves the
// newest snapshots and kept copies restore them. See docs/backup-restore.md.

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
import { join, relative, resolve, sep } from "node:path";
import { answerInfoFlag, argumentProblem, cliArgs, reason, usageError } from "./cli.mjs";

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

Copies the files and backups/ of the data directory (default:
$PASEO_HOME/paseo-subscriptions/data) to a temp folder, without account homes, Pi login
backups or symbolic links. Deletes state.json, api-usage.json
and usage.json there and corrupts cli-login.json and cli-login-no-proxy.json when a kept copy
exists. Proves the newest backups/ snapshots and kept copies restore each one. When
claude-settings-*.json backups exist, it also corrupts a synthetic main settings file and proves
its env, less the proxy, restores from the newest backup. Nothing in the live data directory is modified. PASS/FAIL check lines go to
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

const args = cliArgs();
answerInfoFlag("restore-drill", USAGE, args);

/** @param {string} message @returns {never} */
const refuse = (message) => usageError("restore-drill", USAGE, message);

/** @type {string | undefined} */
let dataDir;
let keep = false;
/** @param {string} value @param {string} flag */
const setDataDir = (value, flag) => {
  if (!value) refuse(`'${flag}' requires a path`);
  if (value.startsWith("-") && value !== "-") refuse(`'${flag}' path must not start with '-': '${value}'`);
  if (dataDir !== undefined) refuse("duplicate '--data-dir'");
  dataDir = value;
};
for (let i = 0; i < args.length; i++) {
  const arg = args[i] ?? "";
  if (arg === "--data-dir") setDataDir(args[++i] ?? "", arg);
  else if (arg.startsWith("--data-dir=")) setDataDir(arg.slice("--data-dir=".length), "--data-dir=");
  else if (arg === "--keep") {
    if (keep) refuse("duplicate argument '--keep'");
    keep = true;
  } else refuse(argumentProblem(args, i, ["--data-dir", "--keep"]));
}

const paseoHome = process.env.PASEO_HOME?.trim() ? resolve(process.env.PASEO_HOME.trim()) : join(homedir(), ".paseo");
dataDir = dataDir ? resolve(dataDir) : join(paseoHome, "paseo-subscriptions", "data");
let drill;
try {
  drill = mkdtempSync(resolve(tmpdir(), "zerosub-restore-drill-"));
} catch (error) {
  console.error(`restore-drill: could not create drill copy in '${tmpdir()}': ${reason(error)}`);
  process.exit(1);
}
const liveCopy = join(drill, "paseo", "paseo-subscriptions", "data");
// The copy holds proxies and settings. With a listener a signal no longer ends the process, so the
// `finally` below still removes it.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => undefined);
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

/**
 * Kept copies or snapshots in `dir`, newest first. One without a date, which the plugin reads last
 * or not at all, counts only when there is no other.
 * @param {string} dir @param {string} prefix @param {string} [suffix]
 */
function newestFirst(dir, prefix, suffix = "") {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(suffix))
    .sort()
    .reverse();
  const dated = names.filter((name) => /^\d{4}-\d{2}-\d{2}T/.test(name.slice(prefix.length)));
  return dated.length ? dated : names;
}

/**
 * How many accounts' totals, renewal dates and budgets a ledger holds.
 * @param {any} ledger
 */
function ledgerEntries(ledger) {
  return Object.keys(ledger.accounts ?? {}).length + Object.keys(ledger.plans ?? {}).length;
}

/**
 * Whether the drill needs `source`: the data directory's own files and its snapshots. Account homes
 * and Pi's login backups hold sign-ins no check reads, and homes can hold sockets, which can't be copied.
 * A running plugin's temporary files and rotated snapshots can be gone by now.
 * @param {string} root @param {string} source
 */
function neededForDrill(root, source) {
  const stats = lstatSync(source, { throwIfNoEntry: false });
  if (!stats) return false;
  const [top = "", name = ""] = relative(root, source).split(sep);
  if (stats.isDirectory()) return top === "" || (top === "backups" && !name);
  return stats.isFile() && !source.endsWith(".tmp") && !(top === "backups" && name.startsWith("pi-"));
}

const PATHS_TS = new URL("../server/storage/paths.ts", import.meta.url).href;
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
    const root = realpathSync(dataDir);
    cpSync(root, liveCopy, { recursive: true, filter: (source) => neededForDrill(root, source) });
    const liveState = readJson(join(liveCopy, "state.json"));
    const liveAccounts = Array.isArray(liveState?.accounts) ? liveState.accounts.length : -1;
    // Live ledger/readings counts, taken before the drill deletes anything in the copy: the
    // restore checks below compare against these, so an empty snapshot can't pass against itself.
    const liveLedger = readJson(join(liveCopy, "api-usage.json"));
    const liveLedgerEntries = liveLedger && typeof liveLedger === "object" ? ledgerEntries(liveLedger) : -1;
    const liveReadings = readJson(join(liveCopy, "usage.json"));
    const liveReadingCount = liveReadings && typeof liveReadings === "object" ? Object.keys(liveReadings).length : -1;
    /**
     * Runs `source` in a child whose daemon home is the drill copy, and parses the JSON it prints.
     * @param {string} source @param {Record<string, string>} [env] @returns {any}
     */
    const inCopy = (source, env = {}) =>
      JSON.parse(
        execFileSync(process.execPath, ["-e", source], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, PASEO_HOME: join(drill, "paseo"), ...env },
        }),
      );

    // CLI-login proxy: corrupt the live file, let its reader restore the newest `.before-` copy
    // (a deleted file is no outage: saving anew recreates it). The kept copy holds the proxy from
    // before the last write, so that is the expected value. Skipped without a kept copy: the first
    // save has nothing to keep, and off-host copies leave them out.
    {
      const path = join(liveCopy, "cli-login.json");
      const kept = newestFirst(liveCopy, "cli-login.json.before-");
      const keptName = kept.find((name) => readJson(join(liveCopy, name))) ?? kept[0];
      if (keptName) {
        const expectedProxy = readJson(join(liveCopy, keptName))?.proxy;
        if (typeof expectedProxy === "string" && expectedProxy) {
          writeFileSync(path, "{ not json");
          const child = `
            const { readMainProxy } = await import(${JSON.stringify(MAIN_PROXY_TS)});
            console.log(JSON.stringify(await readMainProxy(Promise.resolve({}))));
          `;
          try {
            const ok = inCopy(child).proxy === expectedProxy;
            report(
              "cli-login.json",
              ok,
              ok
                ? `restored proxy from ${keptName} after corrupting the live file`
                : `restored proxy differs from ${keptName}`,
            );
          } catch {
            report("cli-login.json", false, `restore could not read the proxy from ${keptName}`);
          }
        } else {
          report("cli-login.json", false, `${keptName} holds no proxy`);
        }
      }
    }

    // Main Claude settings: corrupt a synthetic settings file and prove `mainSettingsEnv`
    // restores its env from the newest claude-settings backup in the copy. Reported only
    // when such a backup exists, so a host that never set a proxy there is not failed.
    {
      const backupsDir = join(liveCopy, "backups");
      let snapName = null;
      let expectedEnv = null;
      for (const name of newestFirst(backupsDir, "claude-settings-", ".json")) {
        const saved = readJson(join(backupsDir, name));
        if (saved && typeof saved === "object" && !Array.isArray(saved)) {
          snapName = name;
          expectedEnv = saved.env && typeof saved.env === "object" ? saved.env : {};
          break;
        }
      }
      if (snapName) {
        // The proxy isn't compared, and may be all the backup holds: a value of the drill's own shows it was read.
        if (!Array.isArray(expectedEnv)) {
          expectedEnv = { ...expectedEnv, ZEROSUB_RESTORE_DRILL: snapName };
          writeFileSync(join(backupsDir, snapName), JSON.stringify({ env: expectedEnv }));
        }
        const mainDir = join(drill, "main-settings");
        mkdirSync(mainDir, { recursive: true });
        writeFileSync(join(mainDir, "settings.json"), "{ not json");
        const child = `
          const { mainSettingsEnv } = await import(${JSON.stringify(MAIN_PROXY_TS)});
          console.log(JSON.stringify(await mainSettingsEnv()));
        `;
        try {
          const got = inCopy(child, { CLAUDE_CONFIG_DIR: mainDir });
          // Only strings are read, and the proxy is the one set last, not the backup's.
          const ok = Object.entries(expectedEnv).every(
            ([key, value]) => typeof value !== "string" || /^https?_proxy$/i.test(key) || got[key] === value,
          );
          report(
            "claude-settings",
            ok,
            ok
              ? `restored env, less the proxy, from ${snapName} after corrupting the main settings file`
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
      const kept = newestFirst(liveCopy, "cli-login-no-proxy.json.before-");
      const keptName = kept.find((name) => readJson(join(liveCopy, name))) ?? kept[0];
      if (keptName) {
        const expected = readJson(join(liveCopy, keptName));
        const expectedBefore = expected && typeof expected === "object" ? expected.before : undefined;
        if (expectedBefore && typeof expectedBefore === "object") {
          const mainDir = join(drill, "main");
          mkdirSync(mainDir, { recursive: true });
          const mainSettings = join(mainDir, "settings.json");
          const wrote = typeof expected.wrote === "string" ? expected.wrote : "";
          writeFileSync(
            mainSettings,
            JSON.stringify({ env: { HTTPS_PROXY: "http://127.0.0.1:7891", NO_PROXY: wrote, no_proxy: wrote } }),
          );
          writeFileSync(recordPath, "{ not json");
          const child = `
            const { writeMainProxy } = await import(${JSON.stringify(MAIN_PROXY_TS)});
            await writeMainProxy(null);
            const fs = await import("node:fs");
            console.log(fs.readFileSync(${JSON.stringify(mainSettings)}, "utf8"));
          `;
          try {
            const gotEnv = inCopy(child, { CLAUDE_CONFIG_DIR: mainDir })?.env ?? {};
            const ok = ["no_proxy", "NO_PROXY"].every((key) => gotEnv[key] === expectedBefore[key]);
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
        } else {
          report("cli-login-no-proxy.json", false, `${keptName} holds no no-proxy values`);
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
      // The stores skip an unreadable snapshot (a zero-byte file left by a crash, say), so expect the
      // newest readable one. A snapshot holding no data fails below against the live counts.
      const snapshots = newestFirst(backups, snapshot, ".json");
      // Neither exists on a host that never had one, such as a ledger without API accounts. Dropping the
      // last account's readings deletes their snapshots too (see `saveReadings`).
      if (!snapshots.length && (!existsSync(path) || (file === "usage.json" && liveReadingCount === 0))) continue;
      const snapName = snapshots.find((name) => readJson(join(backups, name)) !== null);
      if (!snapName) {
        report(file, false, `no readable backups/${snapshot}*.json snapshot to restore from`);
        continue;
      }
      rmSync(path, { force: true });
      pending.push({ file, path, snapName });
    }

    // Load the stores once in an isolated process. Only counts cross the boundary.
    const restore = `
      const { dataDir } = await import(${JSON.stringify(PATHS_TS)});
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
            counts[file] = Object.keys(ledger.accounts).length + Object.keys(ledger.plans ?? {}).length;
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
        counts = inCopy(restore);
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
        // deleted live file would pass against itself while losing every account's totals. An emptied
        // live ledger has no snapshot of its own: the newest that holds something is restored.
        const matches = count === liveLedgerEntries || liveLedgerEntries === 0;
        const ok = Boolean(restored) && ledgerEntries(restored) === count && matches;
        report(file, ok, `restored ${count} ledger entries (live: ${liveLedgerEntries}), snapshot ${snapName}`);
      } else {
        const ok = restored && Object.keys(restored).length === count && count === liveReadingCount;
        report(file, ok, `restored ${count} readings (live: ${liveReadingCount}), snapshot ${snapName}`);
      }
    }
    if (!(checks.length > 0 && checks.every(Boolean))) exitCode = 1;
  }
} catch (error) {
  console.error(`restore-drill: ${reason(error)}`);
  exitCode = 1;
} finally {
  if (!keep) rmSync(drill, { recursive: true, force: true });
  else console.error(`restore-drill: kept drill copy at ${liveCopy}`);
}
process.exit(exitCode);
