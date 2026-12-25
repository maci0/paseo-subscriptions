import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { writeTextAtomic } from "../server/storage/json-file";
import { dataDir } from "../server/storage/paths";
import {
  applyRoutingImport,
  exportRoutingSettings,
  planRoutingImport,
  ROUTING_SETTINGS_MAX_BYTES,
  RoutingSettingsFileSchema,
} from "../server/storage/routing-settings";
import { StateStore } from "../server/storage/state";
import { ApiUsageStore } from "../server/usage/api-usage";
import type { Plan } from "../shared/model";
import { answerInfoFlag, cliArgs, usageError } from "./cli.mjs";

/**
 * CLI declaration (clispec): exit 0 success, 1 runtime failure, 2 usage error. stdout carries one
 * JSON document (the export, or the import preview/result); diagnostics go to stderr. Effects:
 * `export` and `import` without `--apply` change no routing settings, though loading a registry from
 * another version migrates it, as the plugin does; `import --apply` is idempotent.
 */
const USAGE = `Usage: bun scripts/routing-settings.ts export [--data-dir <path>] [--out <file>]
       bun scripts/routing-settings.ts import <file> [--data-dir <path>] [--apply]
       bun scripts/routing-settings.ts --help | --version

Copies account routing settings between hosts without secrets: label, priority, weight,
model exclusions, quota maximums, disabled flag, renewal date or budget, and default
account, keyed by provider and stored identity (email-based id or API key digest).

import prints what would change; --apply writes it. Only accounts that already exist on
this host are updated; unknown ones are listed under "skipped". Disable the plugin first
(see docs/backup-restore.md).

Options:
  --data-dir <path>  Data directory (default: $PASEO_HOME/paseo-subscriptions/data)
  --out <file>       Write the export to <file> (0600) instead of stdout
  --apply            Write the import instead of previewing it
  --help, -h         Print this help to stdout and exit 0
  --version          Print the routing-settings script version to stdout and exit 0

Exit codes: 0 success, 1 failure, 2 usage error.`;

function refuse(message: string): never {
  return usageError("routing-settings", USAGE, message);
}

interface Options {
  command: "export" | "import";
  file?: string;
  dataDir?: string;
  out?: string;
  apply: boolean;
}

function parseArgs(args: string[]): Options {
  const [command, ...rest] = args;
  if (command !== "export" && command !== "import") refuse("expected 'export' or 'import'");
  const options: Options = { command, apply: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    const value = () => {
      const next = rest[++i];
      if (!next || next.startsWith("-")) refuse(`'${arg}' requires a path`);
      return next;
    };
    if (arg === "--data-dir" && options.dataDir === undefined) options.dataDir = value();
    else if (arg === "--out" && command === "export" && options.out === undefined) options.out = value();
    else if (arg === "--apply" && command === "import" && !options.apply) options.apply = true;
    else if (command === "import" && !arg.startsWith("-") && options.file === undefined) options.file = arg;
    else refuse(`unexpected argument '${arg}'`);
  }
  if (command === "import" && !options.file) refuse("import needs a file");
  return options;
}

function readImport(path: string): unknown {
  const size = statSync(path).size;
  if (size > ROUTING_SETTINGS_MAX_BYTES) throw new Error(`${path} is larger than ${ROUTING_SETTINGS_MAX_BYTES} bytes`);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path} isn't valid JSON`);
  }
}

export async function run(options: Options): Promise<unknown> {
  const dir = resolve(options.dataDir ?? dataDir());
  const statePath = join(dir, "state.json");
  if (!existsSync(statePath)) throw new Error(`no registry at ${statePath}`);
  const store = new StateStore(statePath);
  const ledger = new ApiUsageStore(join(dir, "api-usage.json"));
  if (options.command === "export") {
    const { file, unmatched, shared } = exportRoutingSettings(await store.read(), await ledger.read(), new Date());
    if (unmatched) console.error(`routing-settings: left out accounts with no identity of their own: ${unmatched}`);
    if (shared) console.error(`routing-settings: left out accounts that share a sign-in with another: ${shared}`);
    if (!options.out) return file;
    await writeTextAtomic(resolve(options.out), `${JSON.stringify(file, null, 2)}\n`);
    return { written: resolve(options.out), accounts: file.accounts.length };
  }
  const parsed = RoutingSettingsFileSchema.safeParse(readImport(options.file ?? ""));
  if (!parsed.success) {
    // Paths and messages only: the rejected values are untrusted and not echoed.
    const issues = parsed.error.issues.slice(0, 10).map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`invalid routing settings file:\n  ${issues.join("\n  ")}`);
  }
  const usage = await ledger.read();
  const preview = planRoutingImport(await store.read(), usage, parsed.data);
  if (!options.apply) return { applied: false, ...preview };
  let plans = new Map<string, Plan | null>();
  // Re-planned against the registry as it is when written.
  await store.update((draft) => {
    plans = applyRoutingImport(draft, planRoutingImport(draft, usage, parsed.data));
  });
  for (const [accountId, plan] of plans) await ledger.setPlan(accountId, plan);
  return { applied: true, ...preview };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = cliArgs();
  answerInfoFlag("routing-settings", USAGE, args);
  const options = parseArgs(args);
  // The registry logs what it migrates or repairs while loading; stdout carries only the JSON document.
  console.log = console.error;
  try {
    process.stdout.write(`${JSON.stringify(await run(options), null, 2)}\n`);
  } catch (error) {
    console.error(`routing-settings: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
