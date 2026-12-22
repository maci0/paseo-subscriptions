// Argument and error handling shared by the command-line scripts.

import { readFileSync } from "node:fs";

const INFO_FLAGS = ["--help", "-h", "--version"];

/** First line of an error's message. @param {unknown} error */
export const reason = (error) => (error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error));

/**
 * The script's arguments without the first `--`: bun strips a leading one from `bun run <script> -- <args>`,
 * node and a later one keep it.
 */
export function cliArgs() {
  const args = process.argv.slice(2);
  const separator = args.indexOf("--");
  if (separator !== -1) args.splice(separator, 1);
  return args;
}

/**
 * Answers a lone `--help`, `-h` or `--version` on stdout and exits 0.
 * @param {string} name
 * @param {string} usage
 * @param {readonly string[]} args
 */
export function answerInfoFlag(name, usage, args) {
  const [flag] = args;
  if (args.length !== 1 || flag === undefined || !INFO_FLAGS.includes(flag)) return;
  if (flag === "--version") {
    try {
      const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
      console.log(`${name} ${version} (paseo-subscriptions)`);
    } catch (error) {
      console.error(`${name}: could not read package.json: ${reason(error)}`);
      process.exit(1);
    }
  } else console.log(usage);
  process.exit(0);
}

/**
 * Prints a usage error to stderr and exits 2.
 * @param {string} name
 * @param {string} usage
 * @param {string} message
 * @returns {never}
 */
export function usageError(name, usage, message) {
  console.error(`${name}: ${message}`);
  console.error(usage);
  process.exit(2);
}

/**
 * Says what is wrong with `args[at]`. Help and version flags are only valid alone, so with one of
 * them the argument beside it is the unexpected one.
 * @param {readonly string[]} args
 * @param {number} at
 * @param {readonly string[]} [flags] The script's own flags, suggested for near misses.
 */
export function argumentProblem(args, at, flags = []) {
  const arg = args[at] ?? "";
  if (INFO_FLAGS.includes(arg)) return `unexpected argument '${args[at === 0 ? 1 : 0]}'`;
  const suggestion = nearestFlag(arg, [...flags, "--help", "--version"]);
  return `unknown argument '${arg}'${suggestion ? `. Did you mean '${suggestion}'?` : ""}`;
}

/**
 * The flag at most two edits from `arg`, else one that starts with it or that it starts with.
 * @param {string} arg
 * @param {readonly string[]} flags
 */
export function nearestFlag(arg, flags) {
  if (!arg.startsWith("--") || arg.length <= 2) return undefined;
  /** @type {string | undefined} */
  let best;
  let bestDistance = 3;
  for (const flag of flags) {
    const distance = editDistance(arg, flag);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = flag;
    }
  }
  return best ?? flags.find((flag) => flag.startsWith(arg) || arg.startsWith(flag));
}

/** Levenshtein distance. @param {string} a @param {string} b */
function editDistance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let j = 1; j <= a.length; j++) {
    const current = [j];
    for (let i = 1; i <= b.length; i++) {
      current[i] = Math.min(
        (previous[i] ?? Infinity) + 1,
        (current[i - 1] ?? Infinity) + 1,
        (previous[i - 1] ?? Infinity) + (a[j - 1] === b[i - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length] ?? Infinity;
}
