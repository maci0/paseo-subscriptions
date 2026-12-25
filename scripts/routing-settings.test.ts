import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("./routing-settings.ts", import.meta.url));
const run = (args: string[]) => spawnSync("bun", [CLI, ...args], { encoding: "utf8", timeout: 30_000 });
const FAKE_KEY = "sk-fake-routing-key-42";

const account = (id: string, extra: object) => ({
  id,
  family: "codex",
  kind: "managed",
  home: `/tmp/fake-home-${id}`,
  createdAt: "2026-01-01T00:00:00Z",
  ...extra,
});

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function host(accounts: object[], defaults: object = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "routing-settings-test-"));
  dirs.push(dir);
  await mkdir(join(dir, "backups"));
  await writeFile(join(dir, "state.json"), JSON.stringify({ accounts, defaults }));
  // A secret the plugin keeps beside the registry; export must never read it into its output.
  await writeFile(join(dir, "cli-login.json"), JSON.stringify({ proxy: `http://u:${FAKE_KEY}@proxy:1` }));
  return dir;
}

describe("copying routing settings between hosts", () => {
  let out: string;
  const targetHost = () =>
    host([
      account("t1", { label: "Other name", identity: "codex|team|a@example.test" }),
      account("t2", { label: "Spare", identity: "codex|spare|c@example.test" }),
    ]);

  beforeAll(async () => {
    const source = await host(
      [
        account("s1", { label: "Team", identity: "codex|team|a@example.test", priority: 1, weight: 3 }),
        account("s2", { label: "Solo", identity: "codex|solo|b@example.test", apiError: FAKE_KEY }),
      ],
      { codex: "s1" },
    );
    out = join(source, "export.json");
    const exported = run(["export", "--data-dir", source, "--out", out]);
    expect(exported.status, exported.stderr).toBe(0);
  });

  it("prints one JSON document although loading the registry logs what it migrates", async () => {
    const dir = await host([account("c1", { family: "cursor", label: "Old", identity: "cursor|t|m" })]);
    const { status, stdout, stderr } = run(["export", "--data-dir", dir]);
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)).toHaveProperty("accounts");
    expect(stderr).toContain("[Paseo Subscriptions]");
  });

  it("exports a private file without secrets or host-specific paths and IDs", () => {
    const text = readFileSync(out, "utf8");
    expect(statSync(out).mode & 0o777).toBe(0o600);
    for (const secret of [FAKE_KEY, "/tmp/fake-home", '"s1"']) expect(text).not.toContain(secret);
  });

  it("previews matching accounts without writing to the target", async () => {
    const target = await targetHost();
    const before = readFileSync(join(target, "state.json"), "utf8");
    const preview = run(["import", out, "--data-dir", target]);
    expect(preview.status, preview.stderr).toBe(0);
    const shown = JSON.parse(preview.stdout);
    expect(shown.applied).toBe(false);
    expect(shown.skipped).toEqual([{ family: "codex", label: "Solo", reason: "no account with this identity" }]);
    expect(shown.changes[0].fields.map((f: { field: string }) => f.field)).toEqual([
      "label",
      "priority",
      "weight",
      "default",
    ]);
    expect(readFileSync(join(target, "state.json"), "utf8")).toBe(before);
  });

  it("applies the export once and preserves the target account home", async () => {
    const target = await targetHost();
    const applied = run(["import", out, "--data-dir", target, "--apply"]);
    expect(applied.status, applied.stderr).toBe(0);
    expect(JSON.parse(applied.stdout).applied).toBe(true);
    const state = JSON.parse(readFileSync(join(target, "state.json"), "utf8"));
    expect(state.accounts).toHaveLength(2);
    expect(state.accounts[0]).toMatchObject({ label: "Team", priority: 1, weight: 3, home: "/tmp/fake-home-t1" });
    expect(state.defaults.codex).toBe("t1");
    const again = run(["import", out, "--data-dir", target]);
    expect(again.status, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout).changes).toEqual([]);
  });
});

it("rejects an invalid file without echoing its values", async () => {
  const target = await host([account("t1", { label: "A", identity: "codex|x|a@example.test" })]);
  const bad = join(target, "bad.json");
  await writeFile(bad, JSON.stringify({ format: "paseo-subscriptions-routing-settings", key: FAKE_KEY }));
  const result = run(["import", bad, "--data-dir", target, "--apply"]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("invalid routing settings file");
  expect(result.stderr).not.toContain(FAKE_KEY);
});

it("rejects an oversized import before parsing it", async () => {
  const target = await host([]);
  const big = join(target, "big.json");
  await writeFile(big, " ".repeat(1024 * 1024 + 1));
  const result = run(["import", big, "--data-dir", target]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("larger than");
});

it.each(["import", "bogus"])("rejects %s without a valid command and file", (command) => {
  const result = run([command]);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("Usage:");
});
