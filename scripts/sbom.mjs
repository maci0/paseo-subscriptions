#!/usr/bin/env bun
// Emit a CycloneDX 1.5 SBOM from bun.lock and installed package.json files.
// No network, no extra dependency: the lockfile already pins sha512 integrity.
// Deterministic: honours SOURCE_DATE_EPOCH; serial derives from content, never random/time (when unset, timestamp omitted).
// Hermetic: requires `bun install --frozen-lockfile` first and fails closed without it —
// licenses come from the installed tree, so an uninstalled checkout would emit a
// different document for the same lockfile.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * CLI declaration (clispec): exit 0 success, 1 runtime failure (bad
 * SOURCE_DATE_EPOCH, unwritable --out), 2 usage error. The SBOM is the only
 * stdout output; the component count is a stderr diagnostic. Effects:
 * read_only to stdout; to `--out <path>` it writes that one file (unbounded
 * collection, bounded by the lockfile). No pagination, field selector,
 * schema subcommand, or terminal requirement: a single bounded document,
 * never prompts, runs unattended.
 */
const USAGE = `Usage: bun scripts/sbom.mjs [--out <path>]
       bun scripts/sbom.mjs --help | --version
       bun run sbom [-- --out <path>]

Emit a CycloneDX 1.5 SBOM from bun.lock to stdout (or --out <path>).
One JSON document on stdout; the component count goes to stderr.

Arguments:
  <path>         Output path, same as --out <path> (compat; '-' = stdout)

Options:
  --out <path>   Write the SBOM to <path> instead of stdout (also: -o <path>, --out=<path>)
  --help, -h     Print this help to stdout and exit 0
  --version      Print the sbom script version to stdout and exit 0

Environment:
  SOURCE_DATE_EPOCH   Fixed timestamp (seconds) for a reproducible SBOM

Exit codes: 0 success, 1 runtime failure, 2 usage error.
Effects: read_only (writes only the --out file when given).`;

const args = process.argv.slice(2);
// End-of-options: a surviving `--` ends option parsing; the rest are
// positional paths. Bun strips a leading `--` from `bun run --`, so a
// flag-shaped name after it still reads as a flag and is refused below.
const sep = args.indexOf("--");
const optArgs = sep === -1 ? args : args.slice(0, sep);
const rest = sep === -1 ? [] : args.slice(sep + 1);
if (optArgs.length === 1 && rest.length === 0 && (optArgs[0] === "--help" || optArgs[0] === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
if (optArgs.length === 1 && rest.length === 0 && optArgs[0] === "--version") {
  try {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    console.log(`sbom ${version} (paseo-subscriptions)`);
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
    console.error(`sbom: could not read '../package.json': ${why}`);
    process.exit(1);
  }
  process.exit(0);
}

/** @param {string} message @returns {never} */
const usageError = (message) => {
  console.error(`sbom: ${message}`);
  console.error(USAGE);
  process.exit(2);
};
/** @param {string} bad */
const near = (bad) => {
  if (!bad.startsWith("--") || bad.length <= 2) return undefined;
  const flags = ["--out", "--help", "--version"];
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

let out = "-";
let outSeen = false;
/** @param {string} value @param {string} [what] */
const setOut = (value, what = "--out") => {
  if (!value) usageError(`'${what}' requires a path`);
  if (outSeen) usageError(`duplicate --out '${value}'`);
  outSeen = true;
  out = value;
};
for (let i = 0; i < optArgs.length; i++) {
  const arg = optArgs[i] ?? "";
  if (arg === "--out" || arg === "-o") {
    // The value may itself be past `--` only when attached (--out=<path>).
    const value = optArgs[i + 1];
    if (value === undefined) usageError(`'${arg}' requires a path`);
    if (!value) usageError(`'${arg}' requires a path`);
    if (value.startsWith("-") && value !== "-")
      usageError(`'${arg}' path must not start with '-': '${value}' (use '${arg}=${value}')`);
    setOut(value, arg);
    i++;
  } else if (arg.startsWith("--out=")) {
    const value = arg.slice("--out=".length);
    if (!value) usageError("'--out=' requires a path");
    if (value.startsWith("-") && value !== "-") usageError(`'--out=' path must not start with '-': '${value}'`);
    setOut(value);
  } else if (arg.startsWith("-o") && arg.length > 2) {
    const value = arg.slice(2);
    if (value.startsWith("-") && value !== "-") usageError(`'-o' path must not start with '-': '${value}'`);
    setOut(value, "-o");
  } else if (arg === "-") {
    setOut(arg); // bare '-' is the stdout sentinel, not a filename
  } else if (!arg.startsWith("-")) {
    if (outSeen) usageError(`unexpected argument '${arg}'`);
    setOut(arg);
  } else {
    // `--help extra` / `--version extra` are defined alone; name the first
    // other token, never a value already consumed or the flag itself.
    if (arg === "--help" || arg === "-h" || arg === "--version") {
      // Name the extra token next to the flag; values consumed by an earlier
      // `--out <path>` are not extras, but `--out` itself offends the alone rule.
      const other = optArgs[i === 0 ? 1 : 0] ?? rest[0];
      if (other !== undefined) usageError(`unexpected argument '${other}'`);
    }
    const suggestion = near(arg);
    usageError(`unknown argument '${arg}'${suggestion && suggestion !== arg ? `. Did you mean '${suggestion}'?` : ""}`);
  }
}
for (const arg of rest) {
  if (outSeen) usageError(`unexpected argument '${arg}'`);
  setOut(arg);
}

function loadLockfile() {
  let text;
  try {
    text = readFileSync(new URL("../bun.lock", import.meta.url), "utf8");
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
    console.error(`sbom: could not read '../bun.lock': ${why} (run from a full checkout)`);
    process.exit(1);
  }
  // bun.lock is JSONC: tolerate trailing commas.
  const json = text.replace(/,\s*([}\]])/g, "$1");
  try {
    return JSON.parse(json);
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
    console.error(`sbom: could not parse '../bun.lock': ${why}`);
    process.exit(1);
  }
}

/** @param {string} pkgPath @returns {string | null} */
function licenseOfPkg(pkgPath) {
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const lic = pkg.license;
    if (typeof lic === "string" && lic.trim()) return lic.trim();
    if (lic && typeof lic === "object" && lic.type) return lic.type;
    if (Array.isArray(pkg.licenses) && pkg.licenses[0]?.type) return pkg.licenses[0].type;
  } catch {
    // Installed metadata is best-effort; the lockfile still pins name/version/hash.
  }
  return null;
}

/**
 * Map of `name@version` -> license(s) from every installed copy in the tree.
 * Duplicate names at different versions carry different licenses (minimatch
 * 11 is BlueOak-1.0.0, its nested 3.1.5 copy is ISC), so keying by name
 * alone would mislabel every copy but the top-level one. Nested copies
 * under a parent's `node_modules` are walked too: bun hoists the common
 * copy but nests conflicting versions there.
 * @returns {{ byIdent: Map<string, Set<string>>, byName: Map<string, Set<string>> }}
 */
function installedLicenses() {
  // fileURLToPath, not .pathname: a checkout under a path with spaces/`#`/`%`
  // percent-encodes in .pathname, so the walk silently found no node_modules
  // and every license dropped out (same bytes only from a plain path).
  const root = fileURLToPath(new URL("../node_modules", import.meta.url));
  const byIdent = new Map();
  const byName = new Map();
  /** @param {string} dir */
  const walk = (dir) => {
    /** @type {import("node:fs").Dirent[]} */
    let names;
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of names) {
      if (ent.name === ".bin") continue;
      if (ent.name.startsWith("@")) {
        walk(join(dir, ent.name));
        continue;
      }
      if (!ent.isDirectory()) continue;
      const pkgPath = join(dir, ent.name, "package.json");
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (typeof pkg.name === "string" && typeof pkg.version === "string") {
          const lic = licenseOfPkg(pkgPath);
          const key = `${pkg.name}@${pkg.version}`;
          if (!byIdent.has(key)) byIdent.set(key, new Set());
          if (!byName.has(pkg.name)) byName.set(pkg.name, new Set());
          if (lic) {
            byIdent.get(key).add(lic);
            byName.get(pkg.name).add(lic);
          }
        }
      } catch {
        // Not a package dir (or unreadable metadata); still descend for nested copies.
      }
      walk(join(dir, ent.name, "node_modules"));
    }
  };
  walk(root);
  return { byIdent, byName };
}

// Platform binaries ship no package.json of their own on this host; the parent
// package carries the license. Fall back to the parent's license.
// fsevents (darwin-only) and napi-windows-process-start-time (win32-only) are absent
// on this host, so their license would depend on the generating OS; pin the published
// MIT license by name instead of reading (or missing) the installed tree.
/** @type {Record<string, string>} */
const PINNED_LICENSES = {
  fsevents: "MIT",
  "napi-windows-process-start-time": "MIT",
};
/** @param {string} name @returns {string | null} */
function parentNameOf(name) {
  if (name.startsWith("@biomejs/cli-")) return "@biomejs/biome";
  if (name.startsWith("@esbuild/")) return "esbuild";
  if (name.startsWith("@rolldown/binding-")) return "rolldown";
  if (name.startsWith("lightningcss-")) return "lightningcss";
  return null;
}

/** @param {string} name @param {string} version */
function purl(name, version) {
  const enc = name.startsWith("@") ? `%40${name.slice(1).replace("/", "%2F")}` : name;
  return `pkg:npm/${enc}@${version}`;
}

const lock = loadLockfile();
let manifest;
try {
  manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
} catch (error) {
  const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
  console.error(`sbom: could not read '../package.json': ${why} (run from a full checkout)`);
  process.exit(1);
}
// Fail closed: without the installed tree every license silently drops out, so the
// same lockfile would produce a different SBOM per checkout state (or host OS).
if (!existsSync(new URL("../node_modules", import.meta.url))) {
  console.error(
    "sbom: node_modules missing; run `bun install --frozen-lockfile` first (licenses come from the installed tree).",
  );
  process.exit(1);
}
const installed = installedLicenses();
const packages = lock.packages ?? {};
// bun.lock keys nest a copy under its parent (e.g. "pkg/dep" -> dep@x.y.z); the same
// version is also top-level. Key components by the lockfile identity (name@version
// from entry[0]) so each real package appears once, with its own license.
const byIdent = new Map();
for (const entry of Object.values(packages)) {
  const ident = Array.isArray(entry) ? entry[0] : "";
  const at = ident.lastIndexOf("@");
  if (at <= 0) continue;
  const name = ident.slice(0, at);
  const version = ident.slice(at + 1);
  const key = `${name}@${version}`;
  if (!byIdent.has(key)) byIdent.set(key, { name, version, entry });
}
const components = [];
const unlicensed = [];
// Codepoint order, not localeCompare: sort must not depend on host locale/ICU data.
for (const { name, version, entry } of [...byIdent.values()].sort((a, b) => {
  const ka = `${a.name}@${a.version}`;
  const kb = `${b.name}@${b.version}`;
  return ka < kb ? -1 : ka > kb ? 1 : 0;
})) {
  const integrity = Array.isArray(entry) && typeof entry[3] === "string" ? entry[3] : null;
  const sha = integrity?.startsWith("sha512-") ? integrity.slice(7) : integrity;
  /** @type {{type: string, "bom-ref": string, name: string, version: string, purl: string, licenses?: {expression: string}[], hashes?: {alg: string, content: string}[]}} */
  const comp = {
    type: "library",
    "bom-ref": purl(name, version),
    name,
    version,
    purl: purl(name, version),
  };
  const parent = parentNameOf(name);
  const parentLic = parent ? [...(installed.byName.get(parent) ?? [])].sort()[0] : undefined;
  const licSet = installed.byIdent.get(`${name}@${version}`);
  const lic = PINNED_LICENSES[name] ?? (licSet && licSet.size === 1 ? [...licSet][0] : undefined) ?? parentLic;
  if (lic) comp.licenses = [{ expression: lic }];
  else if (!PINNED_LICENSES[name] && !parent) unlicensed.push(`${name}@${version}`);
  if (sha) comp.hashes = [{ alg: "SHA-512", content: sha }];
  components.push(comp);
}
// Fail closed on a stale or partial install: a missing license usually means
// `bun install` has not (fully) run against this lockfile, not that the
// package is genuinely unlicensed. Naming the packages (capped) beats
// emitting a silently wrong inventory or failing later in a test.
if (unlicensed.length > 0) {
  const shown = unlicensed.slice(0, 10).join(", ");
  const more = unlicensed.length > 10 ? `, … (+${unlicensed.length - 10} more)` : "";
  console.error(
    `sbom: no license found for ${unlicensed.length} component(s): ${shown}${more}. ` +
      "Run `bun install --frozen-lockfile` first (licenses come from the installed tree).",
  );
  process.exit(1);
}

const rootPurl = purl(manifest.name, manifest.version);
// SOURCE_DATE_EPOCH (reproducible-builds.org): fixed timestamp; serial is a content hash so rebuilds compare equal.
const epochRaw = process.env.SOURCE_DATE_EPOCH;
// Blank means unset (see header). Anything else must be decimal seconds: Number("0x10")/Number("1e3")
// would silently change the timestamp, and a negative epoch would be dropped instead of failing.
if (epochRaw !== undefined && epochRaw.trim() !== "" && !/^\d+$/.test(epochRaw.trim())) {
  console.error(`sbom: SOURCE_DATE_EPOCH must be a non-negative integer (seconds), got ${JSON.stringify(epochRaw)}`);
  process.exit(1);
}
const epoch = epochRaw === undefined || epochRaw.trim() === "" ? Number.NaN : Number(epochRaw.trim());
const timestamp = Number.isFinite(epoch) ? new Date(epoch * 1000).toISOString() : undefined;
const serialHex = createHash("sha256")
  .update(JSON.stringify({ rootPurl, timestamp: timestamp ?? null, components }))
  .digest("hex");
const serialNumber = `urn:uuid:${serialHex.slice(0, 8)}-${serialHex.slice(8, 12)}-5${serialHex.slice(13, 16)}-${serialHex.slice(16, 20)}-${serialHex.slice(20, 32)}`;
const bom = {
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  serialNumber,
  version: 1,
  metadata: {
    ...(timestamp ? { timestamp } : {}),
    tools: [{ vendor: "paseo-subscriptions", name: "sbom.mjs", version: manifest.version }],
    component: {
      type: "application",
      "bom-ref": rootPurl,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      purl: rootPurl,
    },
  },
  components,
  dependencies: [
    {
      ref: rootPurl,
      dependsOn: components.map((c) => c.purl),
    },
  ],
};

const rendered = `${JSON.stringify(bom, null, 2)}\n`;
// Piped stdout fails asynchronously (stream 'error'), not by throwing here.
process.stdout.on("error", (error) => {
  // A closed pipe (`| head`) is not a failure: the consumer asked to stop.
  if (error instanceof Error && "code" in error && error.code === "EPIPE") process.exit(0);
  console.error(
    `sbom: could not write stdout: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
  );
  process.exit(1);
});
try {
  if (out === "-") process.stdout.write(rendered);
  else writeFileSync(out, rendered);
} catch (error) {
  if (out === "-" && error instanceof Error && "code" in error && error.code === "EPIPE") process.exit(0);
  const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
  console.error(`sbom: could not write ${out === "-" ? "stdout" : `'${out}'`}: ${why}`);
  process.exit(1);
}
console.error(`sbom: ${components.length} components -> ${out === "-" ? "stdout" : out}`);
