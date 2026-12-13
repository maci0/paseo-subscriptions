#!/usr/bin/env bun
// Automated restore drill: copies a data directory to a temp folder, deletes the live
// registry, ledger and readings there (and corrupts the CLI-login proxy file), and proves
// the newest snapshots / kept copies restore them
// (see docs/backup-restore.md). Exit 0 pass, 1 drill failure, 2 usage error.

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const USAGE = `Usage: bun scripts/restore-drill.mjs [--data-dir <path>] [--keep]
       bun scripts/restore-drill.mjs --help

Copies the data directory (default: $PASEO_HOME/paseo-subscriptions/data) to a temp
folder, deletes state.json, api-usage.json and usage.json there, corrupts
cli-login.json when a kept copy exists, and proves the newest backups/ snapshots
restore each one. Nothing in the live data directory is
modified. Exit 0 pass, 1 drill failure, 2 usage error.`;

const args = process.argv.slice(2);
const sep = args.indexOf("--");
if (sep !== -1) args.splice(sep, 1);
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log(USAGE);
  process.exit(0);
}

/** @type {string | undefined} */
let dataDir;
let keep = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--data-dir") {
    if (i + 1 >= args.length) {
      console.error("restore-drill: --data-dir needs a path");
      process.exit(2);
    }
    dataDir = args[++i] ?? "";
  } else if (arg === "--keep") {
    keep = true;
  } else {
    console.error(`restore-drill: unknown argument ${arg}`);
    process.exit(2);
  }
}

const paseoHome = process.env.PASEO_HOME?.trim()
  ? resolve(process.env.PASEO_HOME.trim())
  : join(process.env.HOME ?? "~", ".paseo");
dataDir = dataDir ? resolve(dataDir) : join(paseoHome, "paseo-subscriptions", "data");
const drill = mkdtempSync(join(tmpdir(), "zerosub-restore-drill-"));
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

try {
  if (!existsSync(join(dataDir, "state.json"))) {
    console.error(
      `restore-drill: no registry at ${join(dataDir, "state.json")} (start the plugin once, or pass --data-dir)`,
    );
    process.exit(1);
  }
  mkdirSync(join(drill, "paseo", "paseo-subscriptions"), { recursive: true });
  cpSync(dataDir, liveCopy, { recursive: true });
  const liveState = readJson(join(liveCopy, "state.json"));
  const liveAccounts = Array.isArray(liveState?.accounts) ? liveState.accounts.length : -1;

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
          console.log(JSON.stringify(await readMainProxy()));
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
              : `restored proxy ${JSON.stringify(got.proxy)}, expected kept copy's ${JSON.stringify(expectedProxy)}`,
          );
        } catch (error) {
          report("cli-login.json", false, `restore crashed: ${String(error instanceof Error ? error.message : error)}`);
        }
      } else if (existsSync(path)) {
        report("cli-login.json", false, "no cli-login.json.before-* kept copy to restore a corrupt file from");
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
  for (const [file, snapshot] of files) {
    const path = join(liveCopy, file);
    const backups = join(liveCopy, "backups");
    const names = existsSync(backups)
      ? readdirSync(backups)
          .filter((name) => name.startsWith(snapshot) && name.endsWith(".json"))
          .sort()
      : [];
    const snapName = names.at(-1);
    const snapPath = snapName ? join(backups, snapName) : null;
    if (!snapPath) {
      report(file, false, `no backups/${snapshot}*.json snapshot to restore from`);
      continue;
    }
    const expected = readJson(snapPath);
    unlinkSync(path);
    const restore = `
      const { StateStore } = await import(${JSON.stringify(STATE_TS)});
      const { loadReadings, saveReadings } = await import(${JSON.stringify(READINGS_TS)});
      const { ApiUsageStore } = await import(${JSON.stringify(API_USAGE_TS)});
      const { writeJsonAtomic } = await import(${JSON.stringify(JSON_FILE_TS)});
      const file = ${JSON.stringify(path)};
      if (file.endsWith("state.json")) {
        const state = await new StateStore(file).read();
        console.log(JSON.stringify({ accounts: state.accounts.length }));
      } else if (file.endsWith("api-usage.json")) {
        const ledger = await new ApiUsageStore(file).read();
        await writeJsonAtomic(file, ledger);
        console.log(JSON.stringify({ accounts: Object.keys(ledger.accounts).length }));
      } else {
        const readings = await loadReadings(file);
        await saveReadings(readings);
        console.log(JSON.stringify({ readings: readings.size }));
      }
    `;
    let out;
    try {
      out = execFileSync(process.execPath, ["-e", restore], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
      });
    } catch (error) {
      report(file, false, `restore crashed: ${String(error instanceof Error ? error.message : error)}`);
      continue;
    }
    const restored = readJson(path);
    const got = JSON.parse(out.trim());
    if (file === "state.json") {
      const ok = restored && got.accounts === liveAccounts && liveAccounts >= 0;
      report(
        file,
        ok,
        `restored ${got.accounts} accounts (live: ${liveAccounts}), snapshot ${snapPath.split("/").pop()}`,
      );
    } else if (file === "api-usage.json") {
      const ok = restored && got.accounts === Object.keys(expected?.accounts ?? {}).length;
      report(file, ok, `restored ${got.accounts} ledger accounts, snapshot ${snapPath.split("/").pop()}`);
    } else {
      const ok = restored && got.readings === Object.keys(expected ?? {}).length;
      report(file, ok, `restored ${got.readings} readings, snapshot ${snapPath.split("/").pop()}`);
    }
  }
} catch (error) {
  console.error(`restore-drill: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
} finally {
  if (!keep) rmSync(drill, { recursive: true, force: true });
}

if (keep) console.log(`kept drill copy at ${liveCopy}`);
process.exit(checks.length > 0 && checks.every(Boolean) ? 0 : 1);
