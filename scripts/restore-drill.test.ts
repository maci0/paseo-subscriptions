import { execFile, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const DRILL = fileURLToPath(new URL("./restore-drill.mjs", import.meta.url));
const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync("bun", [DRILL, ...args], { encoding: "utf8", env: { ...process.env, ...env } });

const ACCOUNT = {
  id: "a1",
  family: "claude",
  label: "A",
  kind: "managed",
  home: null,
  createdAt: "2026-01-01T00:00:00Z",
};

async function fixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zerosub-drill-test-"));
  await mkdir(join(dir, "backups"), { recursive: true });
  const stamp = "2026-01-01T00-00-00-000Z";
  await writeFile(join(dir, "state.json"), JSON.stringify({ accounts: [ACCOUNT] }));
  await writeFile(join(dir, `backups/state-${stamp}.json`), JSON.stringify({ accounts: [ACCOUNT] }));
  const ledger = { accounts: { a1: { month: "2026-01", models: {} } } };
  await writeFile(join(dir, "api-usage.json"), JSON.stringify(ledger));
  await writeFile(join(dir, `backups/api-usage-${stamp}.json`), JSON.stringify(ledger));
  const readings = { a1: { fetchedAt: "2026-01-01T00:00:00Z", windows: [], error: null } };
  await writeFile(join(dir, "usage.json"), JSON.stringify(readings));
  await writeFile(join(dir, `backups/usage-${stamp}.json`), JSON.stringify(readings));
  await writeFile(join(dir, "cli-login.json"), JSON.stringify({ proxy: "http://127.0.0.1:7891" }));
  await writeFile(
    join(dir, `cli-login.json.before-${stamp}-ab12cd34`),
    JSON.stringify({ proxy: "http://127.0.0.1:7890" }),
  );
  const noProxy = {
    before: { NO_PROXY: "localhost" },
    wrote: "localhost,127.0.0.1,::1,downloads.claude.ai",
  };
  await writeFile(join(dir, "cli-login-no-proxy.json"), JSON.stringify(noProxy));
  await writeFile(join(dir, `cli-login-no-proxy.json.before-${stamp}-ab12cd34`), JSON.stringify(noProxy));
  await writeFile(
    join(dir, `backups/claude-settings-${stamp}.json`),
    JSON.stringify({ env: { HTTPS_PROXY: "http://127.0.0.1:7893" } }),
  );
  return dir;
}

it("restores registry, ledger and readings from their snapshots alone", async () => {
  const dir = await fixture();
  try {
    const { stdout } = await execFileAsync("bun", [DRILL, "--data-dir", dir], { encoding: "utf8" });
    expect(stdout).toContain("PASS state.json");
    expect(stdout).toContain("PASS api-usage.json");
    expect(stdout).toContain("PASS usage.json");
    expect(stdout).toContain("PASS cli-login.json");
    expect(stdout).toContain("PASS cli-login-no-proxy.json");
    expect(stdout).toContain("PASS claude-settings: restored env from claude-settings-2026-01-01T00-00-00-000Z.json");
    // The drill copies; the live files stay untouched.
    expect(JSON.parse(await readFile(join(dir, "state.json"), "utf8")).accounts).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps linked files and the ambient Claude settings outside the drill", async () => {
  const dir = await fixture();
  try {
    const proxyFile = join(dir, "cli-login.json");
    const saved = await readFile(proxyFile, "utf8");
    const target = join(dir, "linked-proxy.json");
    await writeFile(target, saved);
    await rm(proxyFile);
    await symlink(target, proxyFile);
    const host = join(dir, "host");
    await mkdir(host);
    await writeFile(join(host, "settings.json"), JSON.stringify({ env: { HTTPS_PROXY: "http://127.0.0.1:7999" } }));

    const result = run(["--data-dir", dir], { CLAUDE_CONFIG_DIR: host });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("PASS cli-login.json");
    expect(await readFile(target, "utf8")).toBe(saved);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("reports a settings mismatch without printing the environment", async () => {
  const dir = await fixture();
  try {
    const sentinel = "synthetic-drill-setting-value";
    await writeFile(
      join(dir, "backups/claude-settings-2026-01-01T00-00-00-000Z.json"),
      JSON.stringify({ env: { TEST_SETTING: sentinel, INVALID_SETTING: 1 } }),
    );

    const result = run(["--data-dir", dir]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL claude-settings");
    expect(result.stdout).not.toContain(sentinel);
    expect(result.stderr).not.toContain(sentinel);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("fails when a snapshot is missing, naming the file it could not restore", async () => {
  const dir = await fixture();
  try {
    await rm(join(dir, "backups", "api-usage-2026-01-01T00-00-00-000Z.json"));
    await expect(execFileAsync("bun", [DRILL, "--data-dir", dir], { encoding: "utf8" })).rejects.toMatchObject({
      code: 1,
    });
    const err = await execFileAsync("bun", [DRILL, "--data-dir", dir], { encoding: "utf8" }).catch((e) => e);
    expect(String(err.stdout ?? "")).toContain("FAIL api-usage.json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("skips an unreadable newest snapshot and restores the newest readable one, as the stores do", async () => {
  const dir = await fixture();
  try {
    await writeFile(join(dir, "backups", "api-usage-2026-01-02T00-00-00-000Z.json"), "");
    await writeFile(join(dir, "backups", "usage-2026-01-02T00-00-00-000Z.json"), "{ not json");
    const { stdout } = await execFileAsync("bun", [DRILL, "--data-dir", dir], { encoding: "utf8" });
    expect(stdout).toContain("PASS api-usage.json");
    expect(stdout).toContain("PASS usage.json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("fails when no snapshot holds the data the live file has", async () => {
  const dir = await fixture();
  try {
    // Every snapshot empty: the stores' skip-empty fallback has nothing left to restore, and
    // the drill must not pass an empty restore against live counts it never compared to.
    await writeFile(join(dir, "backups", "api-usage-2026-01-01T00-00-00-000Z.json"), JSON.stringify({ accounts: {} }));
    await writeFile(join(dir, "backups", "usage-2026-01-01T00-00-00-000Z.json"), JSON.stringify({}));
    const err = await execFileAsync("bun", [DRILL, "--data-dir", dir], { encoding: "utf8" }).catch((e) => e);
    expect(err.code).toBe(1);
    expect(String(err.stdout ?? "")).toContain("FAIL api-usage.json");
    expect(String(err.stdout ?? "")).toContain("FAIL usage.json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("rejects unknown arguments with exit 2", async () => {
  await expect(execFileAsync("bun", [DRILL, "--bogus"], { encoding: "utf8" })).rejects.toMatchObject({ code: 2 });
});

it("prints help and version to stdout, exit 0, matching the sibling scripts", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const args of [["--help"], ["-h"]] as const) {
    const help = run([...args]);
    expect(help.status, args.join(" ")).toBe(0);
    expect(help.stdout).toContain("Usage:");
    expect(help.stdout).toContain("--data-dir");
    expect(help.stdout).toContain("Effects:");
    expect(help.stderr).toBe("");
  }
  const ver = run(["--version"]);
  expect(ver.status).toBe(0);
  expect(ver.stdout).toMatch(new RegExp(`^restore-drill ${version.replaceAll(".", "\\.")} `));
  expect(ver.stderr).toBe("");
});

it("rejects unknown, duplicate, empty, and flag-like arguments with exit 2 plus usage on stderr", () => {
  for (const args of [
    ["--bogus"],
    ["--hel"],
    ["--datadir", "x"],
    ["--help", "extra"],
    ["--version", "extra"],
    ["--data-dir"],
    ["--data-dir", "--keep"],
    ["--data-dir="],
    ["--data-dir", "a", "--data-dir", "b"],
    ["--keep", "--keep"],
  ]) {
    const r = run(args);
    expect(r.status, args.join(" ")).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("Usage:");
  }
  expect(run(["--hel"]).stderr).toContain("Did you mean '--help'?");
  expect(run(["--datadir", "x"]).stderr).toContain("Did you mean '--data-dir'?");
  expect(run(["--help", "extra"]).stderr).toContain("unexpected argument 'extra'");
  expect(run(["--version", "extra"]).stderr).toContain("unexpected argument 'extra'");
  // Help after another flag names that flag, never itself (no self-suggestion).
  expect(run(["--keep", "--help"]).stderr).toContain("unexpected argument '--keep'");
  expect(run(["--keep", "--help"]).stderr).not.toContain("Did you mean '--help'?");
  expect(run(["--data-dir", "x", "--help"]).stderr).toContain("unexpected argument '--data-dir'");
  expect(run(["--data-dir", "--keep"]).stderr).toContain("must not start with '-'");
  expect(run(["--data-dir", "a", "--data-dir", "b"]).stderr).toContain("duplicate '--data-dir'");
  expect(run(["--keep", "--keep"]).stderr).toContain("duplicate argument '--keep'");
});

it("accepts --data-dir=<path> and keeps the drill copy path on stderr with --keep", async () => {
  const dir = await fixture();
  try {
    const kept = run([`--data-dir=${dir}`, "--keep"]);
    expect(kept.status, kept.stderr).toBe(0);
    expect(kept.stdout).toContain("PASS state.json");
    expect(kept.stdout).not.toContain("kept drill copy");
    const keptLine = kept.stderr.trimEnd().split("\n").at(-1) ?? "";
    expect(keptLine).toContain("kept drill copy at ");
    const keptCopy = keptLine.replace(/^.*kept drill copy at /, "");
    expect(statSync(join(keptCopy, "state.json")).isFile()).toBe(true);
    await rm(join(keptCopy, "..", "..", ".."), { recursive: true, force: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("reports an uncreatable drill temp dir on stderr with exit 1 and no stack dump", () => {
  const r = run(["--data-dir", "/tmp"], { TMPDIR: "/nonexistent-dir-xyz-drill" });
  expect(r.status).toBe(1);
  expect(r.stdout).toBe("");
  expect(r.stderr).toContain("could not create drill copy");
  expect(r.stderr).not.toContain("at ");
  expect(r.stderr).not.toContain("Bun v");
});

it("removes the temp drill copy on failure instead of leaking it", () => {
  const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("zerosub-restore-drill-")));
  const r = run(["--data-dir", "/nonexistent-xyz-drill"]);
  expect(r.status).toBe(1);
  expect(r.stdout).toBe("");
  expect(r.stderr).toContain("no registry at /nonexistent-xyz-drill/state.json");
  const leaked = readdirSync(tmpdir()).filter((n) => n.startsWith("zerosub-restore-drill-") && !before.has(n));
  expect(leaked).toEqual([]);
});
