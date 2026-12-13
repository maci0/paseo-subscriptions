import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const DRILL = new URL("./restore-drill.mjs", import.meta.url).pathname;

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
    // The drill copies; the live files stay untouched.
    expect(JSON.parse(await readFile(join(dir, "state.json"), "utf8")).accounts).toHaveLength(1);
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

it("rejects unknown arguments with exit 2", async () => {
  await expect(execFileAsync("bun", [DRILL, "--bogus"], { encoding: "utf8" })).rejects.toMatchObject({ code: 2 });
});
