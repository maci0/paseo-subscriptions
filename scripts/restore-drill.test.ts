import { execFile, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";

// Each test starts several bun processes; the limit bounds a hang, not the work (5.2 s measured on a
// host at load 70, past the 5 s default).
vi.setConfig({ testTimeout: 60_000 });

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
    expect(stdout).toContain(
      "PASS claude-settings: restored env, less the proxy, from claude-settings-2026-01-01T00-00-00-000Z.json",
    );
    // The drill copies; the live files stay untouched.
    expect(JSON.parse(await readFile(join(dir, "state.json"), "utf8")).accounts).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("skips readings emptied together with their snapshots", async () => {
  const dir = await fixture();
  try {
    await writeFile(join(dir, "usage.json"), "{}\n");
    await rm(join(dir, "backups/usage-2026-01-01T00-00-00-000Z.json"));
    const { status, stdout, stderr } = run(["--data-dir", dir]);
    expect(status, stderr).toBe(0);
    expect(stdout).not.toContain("usage.json: no readable");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("doesn't pass a settings backup that was never read, also when it holds only a proxy", async () => {
  const dir = await fixture();
  try {
    // A name `newestSettingsBackup` doesn't take: nothing is restored from it.
    const backup = join(dir, "backups/claude-settings-2026-01-01T00-00-00-000Z.json");
    await rename(backup, join(dir, "backups/claude-settings-copy.json"));
    const { status, stdout, stderr } = run(["--data-dir", dir]);
    expect(status).toBe(1);
    expect(`${stdout}${stderr}`).toContain("claude-settings: restored env differs");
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
    const settings = JSON.stringify({ env: { HTTPS_PROXY: "http://127.0.0.1:7999" } });
    await writeFile(join(host, "settings.json"), settings);

    const result = run(["--data-dir", dir], { CLAUDE_CONFIG_DIR: host, PASEO_HOME: host });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("PASS cli-login.json");
    expect(await readFile(target, "utf8")).toBe(saved);
    expect(await readFile(join(host, "settings.json"), "utf8")).toBe(settings);
    expect(readdirSync(host)).toEqual(["settings.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("leaves account homes and Pi sign-ins out of the copy", async () => {
  const dir = await fixture();
  const home = join(dir, "homes", "claude-a1");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, ".credentials.json"), "{}");
  await writeFile(join(dir, "backups", "pi-auth-2026-01-01T00-00-00-000Z.json"), "{}");
  // A socket, such as a keyring's, can't be copied.
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject).listen(join(home, "s"), resolve);
    });
    const result = run(["--data-dir", dir, "--keep"]);
    expect(result.status, result.stderr).toBe(0);
    const copy = /kept drill copy at (.+)/.exec(result.stderr)?.[1] ?? "";
    try {
      expect(await readdir(copy)).not.toContain("homes");
      expect((await readdir(join(copy, "backups"))).filter((name) => name.startsWith("pi-"))).toEqual([]);
    } finally {
      await rm(join(copy, "..", "..", ".."), { recursive: true, force: true });
    }
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("passes on a host that never recorded API usage", async () => {
  const dir = await fixture();
  try {
    await rm(join(dir, "api-usage.json"));
    await rm(join(dir, "backups", "api-usage-2026-01-01T00-00-00-000Z.json"));
    const result = run(["--data-dir", dir]);
    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).not.toContain("api-usage.json");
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
      JSON.stringify({ env: [sentinel] }),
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
    const result = run(["--data-dir", dir]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL api-usage.json");
    expect(result.stdout).toContain("PASS state.json");
    expect(result.stdout).toContain("PASS usage.json");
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

it("fails when the ledger's snapshot lost its renewal dates and budgets", async () => {
  const dir = await fixture();
  try {
    const plans = { a1: { plan: { kind: "renewal", date: "2027-01-01", estimated: false }, spent: 0, uncounted: 0 } };
    await writeFile(join(dir, "api-usage.json"), JSON.stringify({ accounts: {}, threads: {}, plans }));
    const snapshot = join(dir, "backups", "api-usage-2026-01-01T00-00-00-000Z.json");
    await writeFile(snapshot, JSON.stringify({ accounts: {}, threads: {} }));
    const lost = run(["--data-dir", dir]);
    expect(lost.stdout).toContain("FAIL api-usage.json: restored 0 ledger entries (live: 1)");
    expect(lost.status).toBe(1);
    await writeFile(snapshot, JSON.stringify({ accounts: {}, threads: {}, plans }));
    expect(run(["--data-dir", dir]).stdout).toContain("PASS api-usage.json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("passes with a ledger emptied since its newest snapshot that held something", async () => {
  const dir = await fixture();
  try {
    await writeFile(join(dir, "api-usage.json"), JSON.stringify({ accounts: {}, threads: {} }));
    const { status, stdout } = run(["--data-dir", dir]);
    expect(stdout).toContain("PASS api-usage.json: restored 1 ledger entries (live: 0)");
    expect(status, stdout).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("copies a data folder whose own name ends in .tmp", async () => {
  const dir = await fixture();
  const renamed = `${dir}.tmp`;
  try {
    await rename(dir, renamed);
    const { status, stdout } = run(["--data-dir", renamed]);
    expect(stdout).toContain("PASS state.json");
    expect(status, stdout).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(renamed, { recursive: true, force: true });
  }
});

it("reads the plugin's dated backup, not a copy made by hand beside it, and no temporary file", async () => {
  const dir = await fixture();
  try {
    await writeFile(join(dir, "cli-login.json.before-upgrade"), JSON.stringify({ proxy: "http://127.0.0.1:1111" }));
    await writeFile(join(dir, "backups/claude-settings-old.json"), JSON.stringify({ env: { A: "2" } }));
    await writeFile(join(dir, ".0123456789ab.tmp"), "");
    const { status, stdout, stderr } = run(["--data-dir", dir, "--keep"]);
    expect(status, stdout).toBe(0);
    expect(stdout).toContain("from claude-settings-2026-01-01T00-00-00-000Z.json");
    const copy = /kept drill copy at (.+)/.exec(stderr)?.[1] ?? "";
    expect(readdirSync(copy)).not.toContain(".0123456789ab.tmp");
    await rm(join(copy, "..", "..", ".."), { recursive: true, force: true });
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

it.each([
  { args: ["--bogus"], message: "unknown argument '--bogus'" },
  { args: ["--hel"], message: "Did you mean '--help'?" },
  { args: ["--datadir", "x"], message: "Did you mean '--data-dir'?" },
  { args: ["--help", "extra"], message: "unexpected argument 'extra'" },
  { args: ["--version", "extra"], message: "unexpected argument 'extra'" },
  { args: ["--keep", "--help"], message: "unexpected argument '--keep'" },
  { args: ["--data-dir", "x", "--help"], message: "unexpected argument '--data-dir'" },
  { args: ["--data-dir"], message: "'--data-dir' requires a path" },
  { args: ["--data-dir", "--keep"], message: "must not start with '-'" },
  { args: ["--data-dir="], message: "'--data-dir=' requires a path" },
  { args: ["--data-dir", "a", "--data-dir", "b"], message: "duplicate '--data-dir'" },
  { args: ["--keep", "--keep"], message: "duplicate argument '--keep'" },
])("rejects $args with exit 2 and usage on stderr", ({ args, message }) => {
  const r = run(args);
  expect(r.status).toBe(2);
  expect(r.stdout).toBe("");
  expect(r.stderr).toContain("Usage:");
  expect(r.stderr).toContain(message);
  if (args.includes("--help")) expect(r.stderr).not.toContain("Did you mean '--help'?");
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

it.each(["cli-login.json", "cli-login-no-proxy.json"])("passes on a host whose %s was saved once", async (name) => {
  const dir = await fixture();
  try {
    await rm(join(dir, `${name}.before-2026-01-01T00-00-00-000Z-ab12cd34`));
    const { status, stdout } = run(["--data-dir", dir]);
    expect({ status, checked: stdout.includes(` ${name}`) }).toEqual({ status: 0, checked: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("restores the proxy from the newest kept copy that parses", async () => {
  const dir = await fixture();
  try {
    await writeFile(join(dir, "cli-login.json.before-2026-01-02T00-00-00-000Z-ab12cd34"), "{ not json");
    const { status, stdout } = run(["--data-dir", dir]);
    expect(stdout).toContain("PASS cli-login.json: restored proxy from cli-login.json.before-2026-01-01");
    expect(status).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("passes with a number in the main settings' env, which Paseo Subscriptions doesn't read", async () => {
  const dir = await fixture();
  try {
    await writeFile(
      join(dir, "backups/claude-settings-2026-01-01T00-00-00-000Z.json"),
      JSON.stringify({ env: { HTTPS_PROXY: "http://127.0.0.1:7893", BASH_DEFAULT_TIMEOUT_MS: 300_000 } }),
    );
    const result = run(["--data-dir", dir]);
    expect(result.stdout).toContain("PASS claude-settings");
    expect(result.status).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
