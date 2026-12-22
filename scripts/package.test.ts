import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

/**
 * Pins the shipped artifact: Paseo installs this repo via `paseo plugin install git:...`, so
 * `package.json` `files` is the allowlist that decides what reaches user hosts. A shipped
 * source file importing a file the allowlist excludes would load on the dev machine (full
 * checkout) and fail at plugin load everywhere else. No test previously rendered the pack,
 * so the exclusion patterns were trusted blind.
 */
const ROOT = resolve(import.meta.dirname, "..");
const readJson = (rel: string) => JSON.parse(readFileSync(join(ROOT, rel), "utf8")) as Record<string, unknown>;

function globToRegExp(glob: string): RegExp {
  // Supports the shapes in `files`: literal paths, trailing `/`, `*`, and `**`.
  if (glob.endsWith("/")) glob += "**";
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else out += "[^/]*";
    } else if ("+|()^$ {}.[]?\\".replace(" ", "").includes(c ?? "")) out += `\\${c}`;
    else out += c;
  }
  return new RegExp(`^${out}$`);
}

function shippedFiles(): string[] {
  const pkg = readJson("package.json");
  const entries = pkg.files as string[];
  const includes = entries.filter((e) => !e.startsWith("!")).map(globToRegExp);
  const excludes = entries.filter((e) => e.startsWith("!")).map((e) => globToRegExp(e.slice(1)));
  const always = new Set(["package.json", "README.md", "LICENSE"]);
  const found = new Set<string>([...always].filter((f) => existsSync(join(ROOT, f))));
  const walk = (dir: string): void => {
    for (const name of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${name.name}` : name.name;
      if (name.isDirectory()) walk(rel);
      else if (includes.some((re) => re.test(rel)) && !excludes.some((re) => re.test(rel))) found.add(rel);
    }
  };
  // `includes` match full paths; walk the repo once. No dot folder ships, and scratch ones change under the walk.
  expect(entries.filter((entry) => /^!?\.[^/]*\//.test(entry))).toEqual([]);
  for (const name of readdirSync(ROOT, { withFileTypes: true })) {
    if (name.isDirectory() && (name.name === "node_modules" || name.name.startsWith("."))) continue;
    if (name.isDirectory()) walk(name.name);
    else if (includes.some((re) => re.test(name.name)) && !excludes.some((re) => re.test(name.name)))
      found.add(name.name);
  }
  return [...found].sort();
}

const SOURCE = /\.(?:ts|tsx|mjs)$/;
const SPECIFIER = /(?:from\s+|import\s+|import\s*\(\s*|require\s*\(\s*)["'](\.[^"']+)["']/g;

it("ships the Paseo manifest and every file it names", () => {
  const shipped = new Set(shippedFiles());
  expect(shipped.has("paseo-plugin.json")).toBe(true);
  const manifest = readJson("paseo-plugin.json") as {
    icon?: string;
    media?: string[];
    requirements?: Record<string, string>;
  };
  for (const rel of [manifest.icon, ...(manifest.media ?? [])]) {
    if (rel) expect(shipped.has(rel), rel).toBe(true);
  }
  // The declared Paseo floor is the install gate; keep it honest and present.
  expect(manifest.requirements?.paseo).toMatch(/^>=\d+\.\d+\.\d+$/);
  expect(manifest.requirements?.app).toBe(">=0.20.2");
  // User-facing guides tell installed users to run these against the live data dir, so both
  // scripts must ship in the installed copy, not only exist in a contributor clone.
  expect(shipped.has("scripts/migrate.ts")).toBe(true);
  expect(shipped.has("scripts/restore-drill.mjs")).toBe(true);
  // The drill's usage documents direct invocation (`bun scripts/restore-drill.mjs` and
  // `./scripts/restore-drill.mjs`); its `#!/usr/bin/env bun` shebang is inert at mode 0644
  // (direct exec fails with EACCES), so the shipped mode must stay executable.
  expect(statSync(join(ROOT, "scripts/restore-drill.mjs")).mode & 0o111).toBe(0o111);
});

it("ships no test files and every shipped source import resolves inside the pack", () => {
  const shipped = shippedFiles();
  const shippedSet = new Set(shipped);
  for (const rel of shipped) {
    expect(rel).not.toMatch(/\.test\.tsx?$|test-support\.tsx?$|^server\/testing\/|^server\/integration\//);
  }
  const resolveLocal = (from: string, spec: string): boolean => {
    const base = join(dirname(from), spec).replaceAll("\\", "/");
    const clean = base.startsWith("./") ? base.slice(2) : base;
    const candidates = [clean, `${clean}.ts`, `${clean}.tsx`, `${clean}.js`, `${clean}/index.ts`, `${clean}/index.tsx`];
    return candidates.some((c) => shippedSet.has(c));
  };
  for (const rel of shipped.filter((f) => SOURCE.test(f))) {
    const text = readFileSync(join(ROOT, rel), "utf8");
    for (const match of text.matchAll(SPECIFIER)) {
      expect(resolveLocal(rel, match[1] ?? ""), `${rel} -> ${match[1]}`).toBe(true);
    }
  }
});

it("declares the runtime dependency the shipped sources import", () => {
  const pkg = readJson("package.json") as {
    dependencies?: Record<string, string>;
    license?: string;
  };
  expect(pkg.dependencies?.zod, "zod").toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
  expect(pkg.license).toBe("MIT");
  expect(existsSync(join(ROOT, "LICENSE"))).toBe(true);
});

/**
 * Dependency hygiene (the lockfile is the integrity pin; this stops manifest
 * drift re-opening supply-chain surface silently): every direct and
 * `overrides` entry is an exact version pin (no ranges, tags, or off-registry
 * specs), and install scripts stay allowlisted to esbuild.
 */
it("pins every direct and override dependency exactly and allowlists install scripts", () => {
  const pkg = readJson("package.json") as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    overrides?: Record<string, string>;
    trustedDependencies?: string[];
    bundledDependencies?: unknown;
    optionalDependencies?: Record<string, string>;
  };
  const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  for (const [label, group] of [
    ["dependencies", pkg.dependencies ?? {}],
    ["devDependencies", pkg.devDependencies ?? {}],
    ["overrides", pkg.overrides ?? {}],
    ["optionalDependencies", pkg.optionalDependencies ?? {}],
  ] as const) {
    for (const [name, value] of Object.entries(group)) {
      expect(EXACT.test(value), `${label} ${name}@${value} must be an exact version pin`).toBe(true);
    }
  }
  expect(new Set(pkg.trustedDependencies ?? [])).toEqual(new Set(["esbuild"]));
  expect(pkg.bundledDependencies).toBeUndefined();
});

/**
 * Supply-chain surface the manifest pins alone do not cover: the resolver
 * must not fall through to a private registry or a forked index (Bun reads
 * `bunfig.toml`; nothing else in the checkout may pin a registry), transitive
 * specs must stay on-registry with sha512 integrity in the lockfile, and the
 * SBOM (the only per-release inventory downstream scanners get) must be
 * generated in CI, not left to whoever remembers. No provenance/signing is
 * claimed: this package is `private`, installs from a git ref, and publishes
 * no npm artifact.
 */
it("pins the registry, keeps lockfile specs on-registry, and generates the SBOM in CI", () => {
  const bunfig = readFileSync(join(ROOT, "bunfig.toml"), "utf8");
  expect(bunfig).toContain('registry = "https://registry.npmjs.org/"');
  // Bare `bun install` must honour the lockfile, not drift it: frozen by
  // default in bunfig.toml (verified: a manifest/lock drift fails with
  // "lockfile is frozen" and leaves bun.lock untouched). CI passes
  // --frozen-lockfile explicitly; this pins the local default too.
  expect(bunfig).toContain("frozenLockfile = true");
  // Fresh-release quarantine: any (re)install refuses versions published
  // <7 days ago (604800s), so a hijacked/typosquat publish cannot enter via
  // a lockfile refresh before the ecosystem has reacted. Exact pins and the
  // frozen lockfile already bound what can move; this bounds how fast.
  expect(bunfig).toContain("minimumReleaseAge = 604800");
  const lock = readFileSync(join(ROOT, "bun.lock"), "utf8");
  for (const bad of ["github:", "git+", "file:", "link:"]) {
    expect(lock.includes(bad), `bun.lock must not reference ${bad}`).toBe(false);
  }
  // Every package entry carries a sha512 integrity hash (workspace/config
  // lines are not package entries and are skipped).
  const packageLines = lock.split("\n").filter((l) => /^\s+"[^"]+": \["/.test(l));
  expect(packageLines.length).toBeGreaterThan(300);
  for (const line of packageLines) {
    expect(line, line.slice(0, 80)).toContain('"sha512-');
  }
  const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  expect(ci).toContain("bun scripts/sbom.mjs --out sbom.cdx.json");
  expect(ci).toContain("bun install --frozen-lockfile");
  expect(ci).not.toContain("grep -v '^glob@'");
  // sqlite3-gated copy tests skip silently without the binary; CI must fail
  // loudly if the runner image drops it instead of greening by skipping.
  expect(ci).toContain("sqlite3 --version");
});

it("excludes test-only trees from the pack despite the broad server/ include", () => {
  // `files` includes `server/` wholesale; the `!**/*.test.ts` /
  // `!**/*.test-support.ts` exclusions alone still ship non-test-shaped
  // helpers under server/testing/ (and would ship any future
  // server/integration/*.ts non-test). Pin the exclusions so the pack
  // cannot silently gain a fixture or integration file.
  const pkg = readJson("package.json");
  const entries = pkg.files as string[];
  expect(new Set(entries).size, "package.json files must not contain duplicates").toBe(entries.length);
  expect(entries).toContain("!server/testing/");
  expect(entries).toContain("!server/integration/");
});

it("pins the README install to the released tag and declares host tools the shipped code spawns", () => {
  const pkg = readJson("package.json") as { version?: string };
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  const lines = readme.split("\n").filter((l) => l.includes("paseo plugin install git:"));
  expect(lines.length, "README install line").toBeGreaterThan(0);
  for (const line of lines) expect(line, line).toContain(`--ref v${pkg.version}`);
  const installDocs = [readme, readFileSync(join(ROOT, "OVERVIEW.md"), "utf8")].join("\n");
  const providers = readFileSync(join(ROOT, "docs/providers.md"), "utf8");
  for (const tool of ["sqlite3", "secret-tool", "gdbus"]) {
    expect(installDocs, tool).toContain(tool);
    expect(providers, tool).toContain(tool);
  }
  expect(providers).toContain("libglib2.0-bin");
  // Optional host CLIs spawned for opt-in features only: `aws` for Bedrock
  // credential checks (absent = save with a warning, server/providers/bedrock.ts)
  // and `gcloud` for Vertex discovery (server/providers/vertex.ts). Declare
  // them at install so hosts using those features expect that path.
  const apiAccounts = readFileSync(join(ROOT, "docs/api-accounts.md"), "utf8");
  const usageDocs = readFileSync(join(ROOT, "docs/usage.md"), "utf8");
  for (const tool of ["`aws`", "`gcloud`"]) expect(installDocs, tool).toContain(tool);
  expect(apiAccounts, "aws").toContain("`aws sts");
  expect(usageDocs, "gcloud").toContain("`gcloud`");
  // macOS home-process checks spawn the absolute `/bin/ps` (server/runtime/home-processes.ts);
  // it ships with stock macOS, but the install docs must say so rather than leave the spawn
  // undeclared (the same class as sqlite3/secret-tool/gdbus above).
  expect(installDocs, "/bin/ps").toContain("/bin/ps");
});

it("keeps the local verify/test path in step with CI", () => {
  // A green local `bun run verify` must mean the same checks CI runs
  // (toolchain guard, guards, lint/format/typecheck, mobile audit, tests,
  // SBOM generation), and `bun run test` must fail fast on a missing/stale
  // install instead of dying inside the SBOM suite minutes in. Pinning the
  // script strings stops the local/CI split from silently re-opening.
  const pkg = readJson("package.json") as { scripts?: Record<string, string> };
  const scripts = pkg.scripts ?? {};
  expect(scripts.verify).toContain("bun run guard:toolchain");
  expect(scripts.verify).toContain("bun run preflight");
  expect(scripts.verify).toContain("bun run audit:mobile");
  expect(scripts.verify).toContain("bun scripts/sbom.mjs --out sbom.cdx.json");
  expect(scripts.verify).toContain("rm -f sbom.cdx.json");
  expect(scripts.test).toContain("bun run guard:context");
  expect(scripts.test).toContain("bun run preflight");
  expect(scripts.test).toContain("vitest run");
  // Local/CI parity for reproducibility: CI sets TZ/LC_ALL/SOURCE_DATE_EPOCH=0
  // in the job env; local verify must default the same values (explicit
  // SOURCE_DATE_EPOCH still wins) or the same source yields different SBOM bytes.
  expect(scripts.verify).toContain("TZ=UTC LC_ALL=C.UTF-8 bun run audit:mobile");
  expect(scripts.verify).toContain("TZ=UTC LC_ALL=C.UTF-8 vitest run");
  expect(scripts.verify).toContain("SOURCE_DATE_EPOCH=$" + "{SOURCE_DATE_EPOCH:-0} bun scripts/sbom.mjs");
  expect(scripts.test).toContain("TZ=UTC LC_ALL=C.UTF-8 vitest run");
  expect(scripts.preflight).toBe("bun scripts/preflight.mjs");
  const tsconfig = JSON.parse(readFileSync(join(ROOT, "tsconfig.scripts.json"), "utf8")) as { include?: string[] };
  for (const f of [
    "scripts/preflight.mjs",
    "scripts/preflight.test.ts",
    "scripts/guard-toolchain.mjs",
    "scripts/cli.test.ts",
  ]) {
    expect(tsconfig.include, f).toContain(f);
  }
});

it("keeps plugin manifest metadata in sync with package metadata and ships a 512px icon", () => {
  const pkg = readJson("package.json") as { description?: string };
  const manifest = readJson("paseo-plugin.json") as { name?: string; description?: string; icon?: string };
  expect(manifest.name).toBe("Paseo Subscriptions");
  expect(manifest.description).toBe(pkg.description);
  const icon = readFileSync(join(ROOT, manifest.icon ?? ""));
  expect(icon.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
  expect(icon.readUInt32BE(16)).toBe(512);
  expect(icon.readUInt32BE(20)).toBe(512);
});

it("runs the mobile audit against DOM globals, HTML tags and React Native code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zerosub-mobile-audit-"));
  try {
    const pkg = readJson("package.json");
    await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: pkg.scripts }));
    await mkdir(join(dir, "client"));
    for (const [source, status] of [
      ["const title = document.title;", 1],
      ["const route = window.location.pathname;", 1],
      ["const node = <div />;", 1],
      ["const title = $document.title; const node = <View />;", 0],
    ] as const) {
      await writeFile(join(dir, "client", "screen.tsx"), source);
      const audit = spawnSync("bun", ["run", "audit:mobile"], { cwd: dir, encoding: "utf8" });
      expect(audit.status, `${source}\n${audit.stderr}`).toBe(status);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
