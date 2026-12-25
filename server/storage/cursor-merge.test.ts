import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tileOrder } from "../../shared/preferences";
import { SwitchRowSchema } from "../../shared/timeline";
import { mergeCursorAccounts } from "./cursor-merge";
import { StateStore, StoredStateSchema, salvageState } from "./state";

const AT = "2026-12-01T00:00:00.000Z";
const NOW = () => "2026-12-18T00:00:00.000Z";
const HOMES = "/p/data/homes";

const account = (id: string, family: string, home: string | null, extra: Record<string, unknown> = {}) => ({
  id,
  family,
  label: id,
  kind: home === null ? "main" : "managed",
  home,
  createdAt: AT,
  ...extra,
});

/** A registry saved before the merge, with fake identities only. */
function saved() {
  return {
    version: 1,
    accounts: [
      account("grok-main", "grok", null),
      account("grok-aaaa", "grok", `${HOMES}/grok-aaaa`, { identity: "grok|personal|u1", email: "one@example.com" }),
      account("cursor-main", "cursor", null),
      // Same person and team as grok-aaaa: merged, its priority taken (grok-aaaa has none), its plan not.
      account("cursor-bbbb", "cursor", `${HOMES}/cursor-bbbb`, {
        identity: "cursor|personal|u1",
        priority: 2,
        plan: "Pro",
      }),
      // Someone else: becomes a signed-out Grok account with a new home.
      account("cursor-cccc", "cursor", `${HOMES}/cursor-cccc`, {
        identity: "cursor|team9|u2",
        email: "two@example.com",
        limitedUntil: "2999-01-01T00:00:00.000Z",
        limitKind: "window",
        limitedAt: AT,
      }),
    ],
    defaults: { claude: null, codex: null, pi: null, grok: null, cursor: "cursor-bbbb" },
    nextAgent: {
      claude: null,
      codex: null,
      pi: null,
      cursor: { accountId: "cursor-cccc", until: "2999-01-01T00:00:00Z" },
    },
    bindings: {
      a1: { accountId: "cursor-bbbb", source: "user", at: AT },
      a2: { accountId: "cursor-cccc", source: "user", at: AT },
      a3: { accountId: "cursor-main", source: "user", at: AT },
    },
    sessions: {
      a1: { accountId: "cursor-bbbb", family: "cursor", openedAt: AT },
      a2: { accountId: "cursor-cccc", family: "cursor", openedAt: AT },
    },
    cleanup: {
      [`${HOMES}/cursor-dddd`]: { family: "cursor", accountId: "cursor-dddd", why: "unfinished", at: AT },
    },
    pausedCliLogins: ["cursor-main", "grok-main"],
  };
}

describe("mergeCursorAccounts", () => {
  it("turns Cursor accounts into Grok ones, merging the same person and team into the Grok account", () => {
    const { raw, report } = mergeCursorAccounts(saved(), NOW);
    const state = StoredStateSchema.parse(raw);
    expect(state.accounts.map((entry) => [entry.id, entry.family])).toEqual([
      ["grok-main", "grok"],
      ["grok-aaaa", "grok"],
      ["cursor-cccc", "grok"],
    ]);
    const merged = state.accounts.find((entry) => entry.id === "grok-aaaa");
    expect(merged).toMatchObject({ priority: 2, identity: "grok|personal|u1", plan: "Pro" });
    const moved = state.accounts.find((entry) => entry.id === "cursor-cccc");
    expect(moved).toMatchObject({
      home: `${HOMES}/grok-cccc`,
      signedIn: false,
      mergedFromCursor: true,
      identity: null,
      limitedUntil: null,
      email: "two@example.com",
    });
    expect(state.defaults.grok).toBe("grok-aaaa");
    expect(state.nextAgent.grok).toEqual({ accountId: "cursor-cccc", until: "2999-01-01T00:00:00Z" });
    expect(state.bindings.a1?.accountId).toBe("grok-aaaa");
    expect(state.bindings.a2?.accountId).toBe("cursor-cccc");
    expect(state.bindings.a3?.accountId).toBe("grok-main");
    expect(state.sessions.a1).toMatchObject({ accountId: "grok-aaaa", family: "grok" });
    expect(state.sessions.a2).toMatchObject({ accountId: "cursor-cccc", family: "grok" });
    expect(state.pausedCliLogins).toEqual(["grok-main"]);
    // Old homes held only the Cursor login: cleaned up as Grok's, a merged one under the account its
    // agents' sessions now name, so it waits for them.
    expect(state.cleanup).toEqual({
      [`${HOMES}/cursor-dddd`]: { family: "grok", accountId: "cursor-dddd", why: "unfinished", at: AT },
      [`${HOMES}/cursor-bbbb`]: { family: "grok", accountId: "grok-aaaa", why: "removed", at: NOW() },
      [`${HOMES}/cursor-cccc`]: { family: "grok", accountId: "cursor-cccc", why: "removed", at: NOW() },
    });
    expect(report).toHaveLength(3);
    expect(report.join("\n")).not.toContain("@");
  });

  it("is idempotent and leaves a registry without Cursor untouched", () => {
    const once = mergeCursorAccounts(saved(), NOW).raw;
    const twice = mergeCursorAccounts(once, NOW);
    expect(twice.raw).toBe(once);
    expect(twice.report).toEqual([]);
    const plain = { accounts: [account("grok-main", "grok", null)] };
    expect(mergeCursorAccounts(plain).raw).toBe(plain);
    for (const odd of [undefined, null, 7, "x", [], { accounts: "x" }]) expect(mergeCursorAccounts(odd).raw).toBe(odd);
  });

  it("keeps the Grok account's settings and makes the Cursor CLI login the Grok one when none is registered", () => {
    const raw = {
      accounts: [
        account("cursor-main", "cursor", null, { priority: 3 }),
        account("grok-aaaa", "grok", `${HOMES}/grok-aaaa`, { identity: "grok|personal|u1", priority: 1 }),
        account("cursor-bbbb", "cursor", `${HOMES}/cursor-bbbb`, {
          email: "One@Example.com",
          identity: "cursor|personal|x",
          priority: 5,
        }),
      ],
      defaults: { claude: null, codex: null, pi: null, grok: "grok-aaaa", cursor: "cursor-main" },
    };
    (raw.accounts[1] as Record<string, unknown>).email = "one@example.com";
    const state = StoredStateSchema.parse(mergeCursorAccounts(raw, NOW).raw);
    expect(state.accounts.map((entry) => entry.id)).toEqual(["grok-main", "grok-aaaa"]);
    expect(state.accounts[0]).toMatchObject({ family: "grok", home: null, priority: 3 });
    expect(state.accounts[1]?.priority).toBe(1);
    expect(state.defaults.grok).toBe("grok-aaaa");
  });

  it("doesn't merge the same email across different teams", () => {
    const raw = {
      accounts: [
        account("grok-aaaa", "grok", `${HOMES}/grok-aaaa`, { identity: "grok|personal|u1", email: "one@example.com" }),
        account("cursor-bbbb", "cursor", `${HOMES}/cursor-bbbb`, {
          identity: "cursor|team9|c1",
          email: "one@example.com",
        }),
      ],
    };
    const state = StoredStateSchema.parse(mergeCursorAccounts(raw, NOW).raw);
    expect(state.accounts.map((entry) => entry.id)).toEqual(["grok-aaaa", "cursor-bbbb"]);
    expect(state.accounts[1]).toMatchObject({ family: "grok", signedIn: false, home: `${HOMES}/grok-bbbb` });
  });

  it("salvages a registry with Cursor records instead of dropping them", () => {
    const { state, dropped } = salvageState({ ...saved(), accounts: [...saved().accounts, { id: "broken" }] });
    expect(dropped).toBe(true);
    expect(state.accounts.map((entry) => entry.id)).toEqual(["grok-main", "grok-aaaa", "cursor-cccc"]);
  });
});

describe("StateStore and a registry saved before the merge", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "zerosub-cursor-merge-"));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("loads it merged and saves the result, so the file no longer names Cursor", async () => {
    const path = join(root, "data", "state.json");
    await mkdir(join(root, "data"), { recursive: true });
    await writeFile(path, JSON.stringify(saved()));
    const state = await new StateStore(path).read();
    expect(state.accounts.some((entry) => (entry.family as string) === "cursor")).toBe(false);
    const text = await readFile(path, "utf8");
    expect(text).not.toContain('"family": "cursor"');
    expect(JSON.parse(text).accounts.map((entry: { id: string }) => entry.id)).toEqual([
      "grok-main",
      "grok-aaaa",
      "cursor-cccc",
    ]);
    // A second load reads the saved file as it is.
    expect(await new StateStore(path).read()).toEqual(state);
  });
});

describe("records Paseo keeps for the plugin from before the merge", () => {
  it("reads a Cursor timeline row and tile order as Grok's", async () => {
    const row = SwitchRowSchema.parse({
      family: "cursor",
      from: "a",
      to: "b",
      reason: "manual",
      resetsAt: null,
      continued: false,
      at: AT,
    });
    expect(row).toMatchObject({ family: "grok" });
    expect(tileOrder.schema.parse({ cursor: ["c"], claude: ["a"] })).toEqual({ claude: ["a"], grok: ["c"] });
    expect(tileOrder.schema.parse({ cursor: ["c"], grok: ["g"] })).toEqual({ grok: ["g"] });
  });
});
