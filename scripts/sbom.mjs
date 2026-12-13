#!/usr/bin/env bun
// Emit a CycloneDX 1.5 SBOM from bun.lock and installed package.json files.
// No network, no extra dependency: the lockfile already pins sha512 integrity.
// Usage: bun scripts/sbom.mjs [--out <path>]   (default: stdout)
// Deterministic: honours SOURCE_DATE_EPOCH; serial derives from content, never random/time (when unset, timestamp omitted).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
let out = "-";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" && args[i + 1]) out = args[++i];
  else if (args[i] === "-o" && args[i + 1]) out = args[++i];
  else if (args[i] && !args[i].startsWith("-") && out === "-") out = args[i];
  else if (args[i] === "-h" || args[i] === "--help") {
    console.error("usage: bun scripts/sbom.mjs [--out <path>]");
    process.exit(0);
  } else {
    console.error(`sbom: unknown argument: ${args[i]}`);
    process.exit(2);
  }
}

function loadLockfile() {
  const text = readFileSync(new URL("../bun.lock", import.meta.url), "utf8");
  // bun.lock is JSONC: tolerate trailing commas.
  const json = text.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(json);
}

function licenseOf(name) {
  const p = new URL(`../node_modules/${name}/package.json`, import.meta.url);
  if (!existsSync(p)) return null;
  try {
    const pkg = JSON.parse(readFileSync(p, "utf8"));
    const lic = pkg.license;
    if (typeof lic === "string" && lic.trim()) return lic.trim();
    if (lic && typeof lic === "object" && lic.type) return lic.type;
    if (Array.isArray(pkg.licenses) && pkg.licenses[0]?.type) return pkg.licenses[0].type;
  } catch {
    // Installed metadata is best-effort; the lockfile still pins name/version/hash.
  }
  return null;
}

function purl(name, version) {
  const enc = name.startsWith("@") ? `%40${name.slice(1).replace("/", "%2F")}` : name;
  return `pkg:npm/${enc}@${version}`;
}

const lock = loadLockfile();
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const packages = lock.packages ?? {};
const components = [];
for (const [name, entry] of Object.entries(packages).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
  const ident = Array.isArray(entry) ? entry[0] : "";
  const at = ident.lastIndexOf("@");
  if (at <= 0) continue;
  const version = ident.slice(at + 1);
  const integrity = Array.isArray(entry) && typeof entry[3] === "string" ? entry[3] : null;
  const sha = integrity?.startsWith("sha512-") ? integrity.slice(7) : integrity;
  const comp = {
    type: "library",
    "bom-ref": purl(name, version),
    name,
    version,
    purl: purl(name, version),
  };
  const lic = licenseOf(name);
  if (lic) comp.licenses = [{ expression: lic }];
  if (sha) comp.hashes = [{ alg: "SHA-512", content: sha }];
  components.push(comp);
}

const rootPurl = purl(manifest.name, manifest.version);
// SOURCE_DATE_EPOCH (reproducible-builds.org): fixed timestamp; serial is a content hash so rebuilds compare equal.
const epochRaw = process.env.SOURCE_DATE_EPOCH;
const epoch = epochRaw === undefined || epochRaw.trim() === "" ? Number.NaN : Number(epochRaw);
if (epochRaw !== undefined && epochRaw.trim() !== "" && !Number.isFinite(epoch)) {
  console.error(`SOURCE_DATE_EPOCH must be a number (seconds), got ${JSON.stringify(epochRaw)}`);
  process.exit(1);
}
const timestamp = Number.isFinite(epoch) && epoch >= 0 ? new Date(epoch * 1000).toISOString() : undefined;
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
if (out === "-") {
  try {
    process.stdout.write(rendered);
  } catch (e) {
    if (e.code !== "EPIPE") throw e;
  }
} else writeFileSync(out, rendered);
console.error(`sbom: ${components.length} components -> ${out === "-" ? "stdout" : out}`);
