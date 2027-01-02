import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { paseoHome } from "../server/storage/paths";
import { answerInfoFlag, argumentProblem, cliArgs, reason } from "./cli.mjs";

/**
 * CLI declaration (clispec): exit 0 success, 1 runtime failure (including the paseo
 * preflight and refusal to merge/migrate), 2 usage error. Success prints one JSON
 * object to stdout; every diagnostic goes to stderr and nothing else mixes in.
 * Effects: non_idempotent (moves the registry; `--resume` finishes an interrupted
 * move). No pagination, field selector, schema subcommand, or terminal requirement:
 * a single bounded result, never prompts, runs unattended.
 */
const MIGRATE_USAGE = `Usage: bun scripts/migrate.ts [--from-v2] [--resume] [--json]
       bun scripts/migrate.ts --help | --version
       bun run migrate -- [--from-v2] [--resume] [--json]

Migrate a ZeroSub installation to Accounts, once per daemon host.
Moves $PASEO_HOME/zerosub to $PASEO_HOME/accounts/data, copies host
preferences, saves a recovery snapshot and leaves a compatibility link.
Prints one JSON object: {"accounts": <count>, "sessions": <count>, "target": <path>}.

Options:
  --from-v2    Move a disabled v2 installation and its settings to accounts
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
  const args = cliArgs();
  // Help, version and usage errors never touch paseo or the filesystem.
  answerInfoFlag("migrate", MIGRATE_USAGE, args);
  const json = args.includes("--json");
  const flags = ["--from-v2", "--resume", "--json"];
  const duplicate = args.find((arg, i) => args.indexOf(arg) !== i);
  const unknown = args.findIndex((arg) => !flags.includes(arg));
  if (duplicate !== undefined || unknown !== -1) {
    const message =
      duplicate !== undefined ? `duplicate argument '${duplicate}'` : argumentProblem(args, unknown, flags);
    console.error(`migrate: ${message}`);
    console.error(MIGRATE_USAGE);
    if (json) console.error(JSON.stringify({ kind: "usage", message, hint: "see --help" }));
    process.exit(2);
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
      throw new Error(`Could not list plugins with '${cli} plugin ls': ${reason(error)}`, { cause: error });
    }
    if (!Array.isArray(plugins)) throw new Error(`'${cli} plugin ls --json' did not return a plugin list.`);
    for (const plugin of plugins as Array<{ id?: unknown; enabled?: unknown; status?: unknown }>) {
      if (
        plugin.id === "accounts" ||
        (["subscriptions", "paseo-subscriptions"].includes(String(plugin.id)) &&
          (plugin.enabled || plugin.status === "running")) ||
        (plugin.id === "zerosub" && (plugin.enabled || plugin.status === "running"))
      ) {
        throw new Error("Disable previous plugins and migrate before installing accounts.");
      }
    }
    const migrate = args.includes("--from-v2")
      ? (await import("../server/storage/migrate-v2")).migrateV2
      : (await import("../server/storage/migrate")).migrate;
    const result = await migrate(args.includes("--resume"));
    // One JSON document on stdout (declared default). Bun's console.log would print
    // util.inspect ({ accounts: 1, ... } unquoted), which scripts cannot parse.
    console.log(JSON.stringify(result));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) console.error(JSON.stringify({ kind: "error", message, hint: "see docs/migration.md" }));
    else console.error(`migrate: ${message}`);
    process.exit(1);
  }
}
