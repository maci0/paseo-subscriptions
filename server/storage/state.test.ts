import { writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { required } from "../../shared/required.test-support";
import { StateStore, StoredStateSchema, salvageState, stateSnapshotsToKeep } from "./state";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "zerosub-state-"));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await chmod(join(dir, "state.json"), 0o600).catch(() => undefined);
  // Retry because a background test write may still be pending.
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const account = {
  id: "claude-main",
  family: "claude",
  label: "me",
  kind: "main",
  home: null,
  createdAt: "2026-09-01T00:00:00Z",
};

describe("salvageState", () => {
  it("keeps valid entries and drops only the broken ones", () => {
    const { state, dropped } = salvageState({
      accounts: [account, { id: "broken", family: "gemini" }],
      bindings: { a: { accountId: "claude-main", source: "thread", at: "x" }, b: { accountId: 7 } },
      sessions: {},
      defaults: { claude: "claude-main", codex: null, pi: null },
    });
    expect(dropped).toBe(true);
    expect(state.accounts.map((entry) => entry.id)).toEqual(["claude-main"]);
    expect(Object.keys(state.bindings)).toEqual(["a"]);
    expect(state.defaults.claude).toBe("claude-main");
  });

  it("drops references to a missing account, keeping cleanup for its home", () => {
    const at = "2026-09-01T00:00:00Z";
    const { state } = salvageState({
      accounts: [
        { ...account, id: "broken", family: "gemini" },
        { ...account, pausedFor: "ghost" },
        { ...account, id: "codex-main", family: "codex" },
      ],
      bindings: {
        kept: { accountId: "claude-main", source: "thread", at },
        orphan: { accountId: "ghost", source: "user", at },
      },
      sessions: {
        kept: { accountId: "claude-main", family: "claude", openedAt: at },
        orphan: { accountId: "ghost", family: "claude", openedAt: at },
      },
      defaults: { claude: "ghost", codex: "codex-main", pi: null },
      pausedCliLogins: ["ghost", "claude-main", "claude-main"],
      nextAgent: {
        claude: { accountId: "ghost", until: "2999-01-01T00:00:00.000Z" },
        codex: { accountId: "codex-main", until: "2999-01-01T00:00:00.000Z" },
        pi: null,
      },
      moves: {
        ghost: { from: "/a", to: "/b", at },
        "claude-main": { from: "/a", to: "/b", at },
      },
      cleanup: { "/gone": { family: "claude", accountId: "ghost", why: "removed", at } },
    });
    expect(Object.keys(state.bindings)).toEqual(["kept"]);
    expect(Object.keys(state.sessions)).toEqual(["kept"]);
    expect(state.defaults).toMatchObject({ claude: null, codex: "codex-main" });
    expect(state.pausedCliLogins).toEqual(["claude-main"]);
    expect(state.nextAgent.claude).toBeNull();
    expect(state.nextAgent.codex?.accountId).toBe("codex-main");
    expect(Object.keys(state.moves)).toEqual(["claude-main"]);
    expect(state.accounts.find((entry) => entry.id === "claude-main")?.pausedFor).toBeUndefined();
    expect(Object.keys(state.cleanup)).toEqual(["/gone"]);
    expect(StoredStateSchema.safeParse(state).success).toBe(true);
    expect(
      StoredStateSchema.safeParse({ accounts: [account], pausedCliLogins: ["claude-main", "claude-main"] }).success,
    ).toBe(false);
  });

  it("drops a default or pick naming an account of another family, and a pick whose expiry cannot be read", () => {
    const codex = { ...account, id: "codex-main", family: "codex" };
    // Same-family references stay; cross-family ones routing can never follow go, as unknown ones do.
    const { state, dropped } = salvageState({
      accounts: [account, codex],
      defaults: { claude: "claude-main", codex: "claude-main", pi: null },
      nextAgent: {
        claude: { accountId: "claude-main", until: "whenever" },
        codex: { accountId: "claude-main", until: "2999-01-01T00:00:00.000Z" },
        pi: null,
      },
    });
    expect(dropped).toBe(true);
    expect(state.defaults).toMatchObject({ claude: "claude-main", codex: null });
    expect(state.nextAgent.claude).toBeNull();
    expect(state.nextAgent.codex).toBeNull();
    expect(StoredStateSchema.safeParse(state).success).toBe(true);
    // The schema itself refuses both, so a whole file naming them cannot load as valid.
    expect(
      StoredStateSchema.safeParse({ accounts: [account, codex], defaults: { codex: "claude-main" } }).success,
    ).toBe(false);
    expect(
      StoredStateSchema.safeParse({
        accounts: [account],
        nextAgent: { claude: { accountId: "claude-main", until: "whenever" }, codex: null, pi: null },
      }).success,
    ).toBe(false);
  });

  it("rejects references to an unknown account, but not a session or binding left by a removed one", () => {
    const at = "2026-09-01T00:00:00Z";
    const base = { accounts: [account] };
    // The references `Service.remove` clears with the account: persisting one would let routing
    // follow it to nothing, so the schema refuses it and load falls back to salvage/snapshot.
    for (const orphan of [
      { defaults: { claude: "ghost", codex: null, pi: null } },
      { nextAgent: { claude: { accountId: "ghost", until: at }, codex: null, pi: null } },
      { pausedCliLogins: ["ghost"] },
      { moves: { ghost: { from: "/a", to: "/b", at } } },
    ])
      expect(StoredStateSchema.safeParse({ ...base, ...orphan }).success).toBe(false);
    expect(StoredStateSchema.safeParse({ ...base, accounts: [{ ...account, id: "" }] }).success).toBe(false);
    expect(salvageState({ accounts: [{ ...account, id: "" }] }).state.accounts).toEqual([]);
    expect(StoredStateSchema.safeParse({ ...base, accounts: [{ ...account, pausedFor: "ghost" }] }).success).toBe(
      false,
    );
    expect(StoredStateSchema.safeParse({ ...base, accounts: [{ ...account, pausedFor: account.id }] }).success).toBe(
      false,
    );
    // A pausedFor naming a kept peer stays: it is the pairing `remove` restores from.
    expect(
      StoredStateSchema.safeParse({
        accounts: [account, { ...account, id: "claude-other", home: "/x", pausedFor: "claude-main" }],
      }).success,
    ).toBe(true);
    expect(
      salvageState({ accounts: [{ ...account, pausedFor: "ghost" }] }).state.accounts[0]?.pausedFor,
    ).toBeUndefined();
    // A Codex thread's way back goes with the account it leads to; the thread stays where it is.
    const b = { ...account, id: "codex-b", family: "codex", kind: "managed", home: "/b" };
    const binding = { accountId: "codex-b", source: "thread", at };
    const back = (id: string) => ({
      ...binding,
      unproven: { fromAccountId: id, previousBinding: { ...binding, accountId: id }, members: [], reason: "limit" },
    });
    const moved = salvageState({
      accounts: [b, { ...b, id: "codex-a", home: "/a" }, { ...b, id: "codex-c", kind: "nonsense" }],
      bindings: { kept: back("codex-a"), lost: back("codex-c") },
    }).state.bindings;
    expect(moved.kept?.unproven?.fromAccountId).toBe("codex-a");
    expect(moved.lost).toEqual(binding);
    // Nothing else would enable the account its lost peer stood in for.
    expect(
      salvageState({ accounts: [{ ...account, disabled: true, pausedFor: "ghost" }] }).state.accounts[0],
    ).toMatchObject({ disabled: false });
    // A pausedFor naming an account of another family is no pairing either: the schema refuses it
    // and salvage drops it; a same-family peer stays valid.
    const codex = { ...account, id: "codex-main", family: "codex" };
    expect(StoredStateSchema.safeParse({ accounts: [account, codex] }).success).toBe(true);
    expect(StoredStateSchema.safeParse({ accounts: [account, { ...codex, pausedFor: "claude-main" }] }).success).toBe(
      false,
    );
    expect(
      salvageState({ accounts: [account, { ...codex, pausedFor: "claude-main" }] }).state.accounts.find(
        (entry) => entry.id === "codex-main",
      )?.pausedFor,
    ).toBeUndefined();
    // A session outlives its removed account until home cleanup ends it, and a binding written
    // while its account was removed reads back through a fallback: both stay valid records.
    expect(
      StoredStateSchema.safeParse({
        ...base,
        sessions: { "agent-1": { accountId: "ghost", family: "claude", openedAt: at } },
        bindings: { "agent-1": { accountId: "ghost", source: "thread", at } },
        cleanup: { "/gone": { family: "claude", accountId: "ghost", why: "removed", at } },
      }).success,
    ).toBe(true);
  });

  it("keeps the first account when ids or homes are duplicated", () => {
    const twin = { ...account, label: "twin" };
    const sameHome = { ...account, id: "claude-other", kind: "managed", home: "/x", label: "other" };
    const { state, dropped } = salvageState({ accounts: [account, twin, { ...sameHome, home: "/x" }] });
    expect(state.accounts.map((entry) => entry.id)).toEqual(["claude-main", "claude-other"]);
    expect(dropped).toBe(true);
    const homes = salvageState({ accounts: [sameHome, { ...account, id: "claude-third", home: "/x" }] });
    expect(homes.state.accounts.map((entry) => entry.id)).toEqual(["claude-other"]);
  });

  it("keeps a valid next-agent pick when an unrelated record is malformed", () => {
    const pick = { accountId: "claude-main", until: "2999-01-01T00:00:00.000Z" };
    const grok = { ...account, id: "grok-main", family: "grok" };
    const grokPick = { accountId: "grok-main", until: "2999-01-01T00:00:00.000Z" };
    const { state, dropped } = salvageState({
      accounts: [account, grok, { id: "broken", family: "gemini" }],
      defaults: { claude: "claude-main", codex: null, pi: null },
      nextAgent: { claude: pick, codex: { accountId: 7 }, pi: null, grok: grokPick },
    });
    expect(dropped).toBe(true);
    expect(state.nextAgent.claude).toEqual(pick);
    expect(state.nextAgent.grok).toEqual(grokPick);
    expect(state.nextAgent.codex).toBeNull();
  });

  it("clears stale limit fields beside a missing or unparsable limitedUntil, keeping a real limit", () => {
    const stale = {
      ...account,
      limitedUntil: null,
      limitKind: "budget",
      limitedAt: "2026-09-01T00:00:00Z",
      limitSource: "reading",
    };
    const { state } = salvageState({ accounts: [stale] });
    expect(state.accounts[0]).toMatchObject({ limitedUntil: null, limitKind: null, limitedAt: null });
    expect(state.accounts[0]?.limitSource).toBeUndefined();
    const bad = { ...account, limitedUntil: "not-a-date", limitKind: "window", limitedAt: "2026-09-01T00:00:00Z" };
    expect(salvageState({ accounts: [bad] }).state.accounts[0]).toMatchObject({
      limitedUntil: null,
      limitKind: null,
      limitedAt: null,
    });
    const real = {
      ...account,
      limitedUntil: "2020-01-01T00:00:00.000Z",
      limitKind: "window",
      limitedAt: "2019-12-31T00:00:00Z",
    };
    expect(salvageState({ accounts: [real] }).state.accounts[0]).toMatchObject({
      limitedUntil: "2020-01-01T00:00:00.000Z",
      limitKind: "window",
      limitedAt: "2019-12-31T00:00:00Z",
    });
  });

  it("drops an unparsable limitedAt beside a real limit, leaving the limit unsettled", () => {
    const { state } = salvageState({
      accounts: [
        {
          ...account,
          limitedUntil: "2026-09-02T00:00:00Z",
          limitKind: "window",
          limitedAt: "not-a-date",
          limitSource: "reading",
        },
      ],
    });
    expect(state.accounts[0]).toMatchObject({
      limitedUntil: "2026-09-02T00:00:00Z",
      limitKind: "window",
      limitedAt: null,
    });
    expect(state.accounts[0]?.limitSource).toBeUndefined();
  });

  it("drops a stored Fast zone it cannot use, keeping the date as UTC, and keeps a named zone", () => {
    // A fixed offset freezes across DST and an unknown zone cannot bound the picked day; either
    // beside a real date must not fail the load or come back as a fixed-offset deadline.
    for (const zone of ["+02:00", "Not/AZone"]) {
      const { state } = salvageState({
        accounts: [{ ...account, family: "codex", codexFastUntil: "2026-11-24", codexFastZone: zone }],
      });
      expect(state.accounts[0]?.codexFastUntil).toBe("2026-11-24");
      expect(state.accounts[0]?.codexFastZone).toBeUndefined();
    }
    const { state } = salvageState({
      accounts: [{ ...account, family: "codex", codexFastUntil: "2026-11-24", codexFastZone: "Europe/Warsaw" }],
    });
    expect(state.accounts[0]?.codexFastZone).toBe("Europe/Warsaw");
  });

  it("drops model limits it cannot read, keeping the ones it can", () => {
    const { state } = salvageState({
      accounts: [
        {
          ...account,
          modelLimits: {
            fable: { until: "not-a-date", at: "2026-09-01T00:00:00Z", source: "turn" },
            opus: { until: "2026-09-02T00:00:00Z", at: "also-bad", source: "turn" },
            sonnet: { until: "2026-09-02T00:00:00Z", at: "2026-09-01T00:00:00Z", source: "reading" },
          },
        },
      ],
    });
    expect(state.accounts[0]?.modelLimits).toEqual({
      sonnet: { until: "2026-09-02T00:00:00Z", at: "2026-09-01T00:00:00Z", source: "reading" },
    });
    expect(StoredStateSchema.safeParse(state).success).toBe(true);
  });

  it("keeps valid OpenCode fork records when an unrelated record is malformed", () => {
    const record = {
      forkAgentId: "fork-1",
      seen: { epoch: "epoch-1", seq: 3 },
      pending: {
        stage: "sending",
        targetId: "fork-1",
        messageId: "zerosub-handoff-m1",
        seen: { epoch: "epoch-1", seq: 3 },
        sentDigest: "abc",
      },
    };
    const { state, dropped } = salvageState({
      accounts: [account],
      defaults: { claude: "claude-main", codex: null },
      opencodeForks: { good: record, bad: { forkAgentId: 7 } },
    });
    expect(state.opencodeForks).toEqual({ good: record });
    expect(dropped).toBe(true);
  });

  it("drops orphan defaults, picks, bindings, sessions, moves and paused ids in a file that otherwise parses", () => {
    const at = "2026-09-01T00:00:00Z";
    const families = ["claude", "codex", "pi", "grok", "antigravity"] as const;
    const mains = families.map((family) => ({
      id: `${family}-main`,
      family,
      label: family,
      kind: "main",
      home: null,
      createdAt: at,
    }));
    const pick = (accountId: string) => ({ accountId, until: "2999-01-01T00:00:00.000Z" });
    for (const family of families) {
      const ghostDefaults = { claude: null, codex: null, pi: null } as Record<string, string | null>;
      const ghostPicks = { claude: null, codex: null, pi: null } as Record<string, unknown>;
      ghostDefaults[family] = "ghost";
      ghostPicks[family] = pick("ghost");
      const { state, dropped } = salvageState({
        accounts: mains,
        defaults: ghostDefaults,
        nextAgent: ghostPicks,
        bindings: { a1: { accountId: "ghost", source: "user", at } },
        sessions: { s1: { accountId: "ghost", family: "claude", openedAt: at } },
        moves: { ghost: { from: "/a", to: "/b", at } },
        pausedCliLogins: ["ghost", "claude-main", "claude-main"],
      });
      expect(dropped, family).toBe(true);
      expect(state.defaults[family], family).toBeNull();
      expect(state.nextAgent[family], family).toBeNull();
      expect(state.bindings, family).toEqual({});
      expect(state.sessions, family).toEqual({});
      expect(state.moves, family).toEqual({});
      expect(state.pausedCliLogins, family).toEqual(["claude-main"]);
      // Salvaging the cleaned state again is a no-op.
      expect(salvageState(state).dropped, family).toBe(false);
    }
    // One broken sibling field does not wipe the valid defaults beside it.
    const salvaged = salvageState({
      accounts: [...mains, { id: "broken" }],
      defaults: { claude: "claude-main", codex: null, pi: null, grok: 7, antigravity: "antigravity-main" },
      nextAgent: {
        claude: null,
        codex: null,
        pi: null,
        grok: pick("ghost"),
        antigravity: pick("antigravity-main"),
      },
    });
    expect(salvaged.dropped).toBe(true);
    expect(salvaged.state.defaults).toEqual({
      claude: "claude-main",
      codex: null,
      pi: null,
      grok: null,
      antigravity: "antigravity-main",
    });
    expect(salvaged.state.nextAgent.grok).toBeNull();
    expect(salvaged.state.nextAgent.antigravity).toEqual(pick("antigravity-main"));
    // Later families stay absent when the file has no entry for them.
    const absent = salvageState({
      accounts: [...mains, { id: "broken" }],
      defaults: { claude: null, codex: null, pi: null },
      nextAgent: { claude: null, codex: null, pi: null },
    });
    expect(Object.hasOwn(absent.state.defaults, "grok")).toBe(false);
    expect(Object.hasOwn(absent.state.nextAgent, "antigravity")).toBe(false);
  });
});

describe("StateStore", () => {
  it("replays a recovery byte-for-byte from a pinned clock (holds, snapshot and bad copy)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pinned = Date.parse("2026-10-28T12:00:00.000Z");
    const path = join(dir, "state.json");
    await writeFile(
      path,
      JSON.stringify({
        accounts: [account, { id: "broken", family: "gemini" }],
        opencodeForks: { "agent-1": { forkAgentId: 7 } },
      }),
    );

    const state = await new StateStore(path, () => pinned).read();

    // The recovered hold is persisted, so its stamp is part of the replayed bytes.
    expect(state.opencodeHolds["agent-1"]?.at).toBe(new Date(pinned).toISOString());
    expect(await readFile(path, "utf8")).toContain(new Date(pinned).toISOString());
    expect((await readdir(dir)).filter((name) => name.startsWith("state.json.bad-"))).toEqual([
      `state.json.bad-${pinned}`,
    ]);
    const snapshots = await readdir(join(dir, "backups"));
    expect(snapshots).toEqual([`state-${new Date(pinned).toISOString().replace(/[:.]/g, "-")}.json`]);
  });

  it("applies an update to an external edit made while its cache was warm", async () => {
    const path = join(dir, "state.json");
    const store = new StateStore(path);
    await store.update((draft) => Object.assign(draft, { accounts: [account] }));
    // Another process (or a hand edit) changes the file under this store's warm cache.
    const live = JSON.parse(await readFile(path, "utf8")) as { accounts: unknown[] };
    live.accounts.push({ ...account, id: "external", home: "/home/external" });
    await writeFile(path, `${JSON.stringify(live, null, 2)}\n`);
    await store.update((draft) => {
      const first = draft.accounts[0];
      if (first) first.label = "edited";
    });
    const final = JSON.parse(await readFile(path, "utf8")) as { accounts: { id: string; label: string }[] };
    expect(final.accounts.map((entry) => entry.id)).toEqual([account.id, "external"]);
    expect(final.accounts[0]?.label).toBe("edited");
  });

  it("sees a replacement registry with the same size and modification time", async () => {
    const path = join(dir, "state.json");
    const time = new Date("2026-10-28T12:00:00Z");
    await writeFile(path, JSON.stringify({ accounts: [{ ...account, label: "First" }] }));
    await utimes(path, time, time);
    const store = new StateStore(path);
    await store.read();

    const replacement = join(dir, "replacement.json");
    await writeFile(replacement, JSON.stringify({ accounts: [{ ...account, label: "Other" }] }));
    await utimes(replacement, time, time);
    await rename(replacement, path);
    const updated = await store.update((draft) => {
      draft.defaults.claude = account.id;
    });

    expect(updated.accounts[0]?.label).toBe("Other");
    expect(updated.defaults.claude).toBe(account.id);
  });

  it("sees a registry created after the first read found no file", async () => {
    const path = join(dir, "state.json");
    const store = new StateStore(path);
    expect((await store.read()).accounts).toEqual([]);

    await writeFile(path, JSON.stringify({ accounts: [account] }));
    const updated = await store.update((draft) => {
      draft.claudeLaunchers = "both";
    });

    expect(updated.accounts).toEqual([expect.objectContaining({ id: account.id })]);
    expect(updated.claudeLaunchers).toBe("both");
  });

  it("sees an external registry edit made while the previous snapshot was being written", async () => {
    const path = join(dir, "state.json");
    const pinned = Date.parse("2026-10-28T12:00:00Z");
    const now = vi
      .fn(() => pinned)
      .mockImplementationOnce(() => {
        writeFileSync(path, JSON.stringify({ accounts: [{ ...account, label: "External" }] }));
        return pinned;
      });
    await writeFile(path, JSON.stringify({ accounts: [account] }));
    const store = new StateStore(path, now);
    await store.update((draft) => {
      draft.claudeLaunchers = "both";
    });

    const updated = await store.update((draft) => {
      draft.defaults.claude = account.id;
    });

    expect(updated.accounts[0]?.label).toBe("External");
    expect(updated.defaults.claude).toBe(account.id);
  });

  it("refuses to overwrite an external edit that no longer validates, instead of replacing it with its cached copy", async () => {
    const path = join(dir, "state.json");
    const store = new StateStore(path);
    await store.update((draft) => Object.assign(draft, { accounts: [account] }));
    await writeFile(path, "{ not json");
    await expect(
      store.update((draft) => {
        const first = draft.accounts[0];
        if (first) first.label = "edited";
      }),
    ).rejects.toThrow("changed externally");
    expect(await readFile(path, "utf8")).toBe("{ not json");
  });

  it("backs up a file it can't parse instead of silently discarding it", async () => {
    const path = join(dir, "state.json");
    await writeFile(path, "{ not json");
    const store = new StateStore(path);
    expect((await store.read()).accounts).toEqual([]);
    const backups = (await readdir(dir)).filter((name) => name.startsWith("state.json.bad-"));
    expect(backups).toHaveLength(1);
    expect(await readFile(join(dir, backups[0] ?? ""), "utf8")).toBe("{ not json");
  });

  it.skipIf(process.getuid?.() === 0)("never overwrites a file it couldn't read", async () => {
    const path = join(dir, "state.json");
    await writeFile(path, JSON.stringify({ accounts: [account] }));
    await chmod(path, 0o000);
    const store = new StateStore(path);
    await expect(store.update(() => undefined)).rejects.toThrow();
    await chmod(path, 0o600);
    expect(JSON.parse(await readFile(path, "utf8")).accounts).toHaveLength(1);
  });

  it("refuses to overwrite the registry from a warm cache when the file changed and can't be read", async () => {
    const path = join(dir, "state.json");
    const store = new StateStore(path);
    await store.update((draft) => Object.assign(draft, { accounts: [account] }));
    // An external change replaces the file with a directory: stat still answers (a new
    // version), but the re-read fails. Writing from the stale cache must be refused.
    await rm(path);
    await mkdir(path);
    await expect(
      store.update((draft) => {
        const first = draft.accounts[0];
        if (first) first.label = "edited";
      }),
    ).rejects.toThrow("couldn't be read");
    expect((await stat(path)).isDirectory()).toBe(true);
  });

  it("recreates the registry from a warm cache when the file is missing", async () => {
    const path = join(dir, "state.json");
    const store = new StateStore(path);
    await store.update((draft) => Object.assign(draft, { accounts: [account] }));
    await rm(path);
    await store.update((draft) => {
      const first = draft.accounts[0];
      if (first) first.label = "edited";
    });
    expect(JSON.parse(await readFile(path, "utf8")).accounts[0].label).toBe("edited");
  });

  it.skipIf(process.getuid?.() === 0)("steps past no snapshot it couldn't read", async () => {
    const backups = join(dir, "backups");
    await mkdir(backups, { recursive: true });
    await writeFile(join(dir, "state.json"), "{ not json");
    const newest = join(backups, "state-2026-10-01T00-00-02-000Z.json");
    await writeFile(newest, JSON.stringify({ accounts: [account] }));
    await writeFile(join(backups, "state-2026-10-01T00-00-01-000Z.json"), JSON.stringify({ accounts: [] }));
    await chmod(newest, 0o000);
    try {
      // A snapshot that couldn't be read is not a corrupt one: the read fails instead of
      // silently restoring the older snapshot and losing what the newest held.
      await expect(new StateStore(join(dir, "state.json")).read()).rejects.toThrow();
    } finally {
      await chmod(newest, 0o600);
    }
  });
});

describe("StateStore backups", () => {
  const path = () => join(dir, "state.json");
  const backups = () => join(dir, "backups");
  const snapshots = async () =>
    (await readdir(backups()).catch(() => [] as string[])).filter((name) => name.startsWith("state-")).sort();
  const labelled = (label: string) => (store: StateStore) =>
    store.update((draft) => Object.assign(draft, { accounts: [{ ...account, label }] }));

  it("snapshots every write, readable only by the owner", async () => {
    const store = new StateStore(path());
    const saved = await labelled("me")(store);
    expect(
      await store.update((draft) => {
        required(draft.accounts[0]).label = "me";
      }),
    ).toBe(saved);
    const [name] = await snapshots();
    expect(name).toMatch(/^state-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/);
    expect((await stat(join(backups(), name ?? ""))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(backups(), name ?? ""), "utf8")).toBe(await readFile(path(), "utf8"));
  });

  it.each([
    ["not valid JSON", "{ not json"],
    ["empty", ""],
    ["partly invalid", JSON.stringify({ accounts: [account, { id: "broken", family: "gemini" }] })],
    ["missing", null],
  ])("restores a file that is %s from the newest snapshot", async (problem, damage) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-01T00:00:00Z"));
    const writer = new StateStore(path());
    await labelled("older")(writer);
    vi.setSystemTime(new Date("2026-10-01T00:00:01Z"));
    await labelled("newest")(writer);
    if (damage === null) await rm(path());
    else await writeFile(path(), damage);

    const state = await new StateStore(path()).read();
    expect(state.accounts.map((entry) => entry.label)).toEqual(["newest"]);
    expect(String(errors.mock.calls[0]?.[0])).toContain(`was ${problem}`);
    expect(String(errors.mock.calls[0]?.[0])).toContain("restored it from");
    // The restored registry is written back, and a damaged file kept as it was.
    expect(JSON.parse(await readFile(path(), "utf8")).accounts[0].label).toBe("newest");
    const kept = (await readdir(dir)).filter((name) => name.startsWith("state.json.bad-"));
    expect(kept).toHaveLength(damage === null ? 0 : 1);
    if (damage !== null) expect(await readFile(join(dir, kept[0] ?? ""), "utf8")).toBe(damage);
  });

  it("reads a registry file with a UTF-8 BOM instead of restoring a snapshot", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const writer = new StateStore(path());
    await labelled("newest")(writer);
    const saved = await readFile(path(), "utf8");
    await writeFile(path(), `\uFEFF${saved}`);
    const state = await new StateStore(path()).read();
    expect(state.accounts.map((entry) => entry.label)).toEqual(["newest"]);
    expect(errors).not.toHaveBeenCalled();
    const kept = (await readdir(dir)).filter((name) => name.startsWith("state.json.bad-"));
    expect(kept).toHaveLength(0);
  });

  const MARK = { epoch: "epoch-1", seq: 3 };
  const reservation = (stage: "creating" | "sending") => ({
    forkAgentId: "fork-1",
    seen: MARK,
    pending: {
      stage,
      targetId: "fork-1",
      messageId: "zerosub-handoff-m2",
      seen: { epoch: "epoch-1", seq: 9 },
      ...(stage === "creating"
        ? {
            config: {
              provider: "opencode/glm",
              modeId: "build",
              workspaceId: "ws",
              cwd: null,
              parentId: null,
              title: "Fix the build (continued on OpenCode)",
              why: "the work was moved to OpenCode",
            },
          }
        : {}),
      sentDigest: "digest-m2",
    },
  });

  it.each(["creating", "sending"] as const)(
    "keeps the file's current %s reservation over a lagging snapshot when an unrelated record is broken",
    async (stage) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const writer = new StateStore(path());
      await writer.update((draft) =>
        Object.assign(draft, {
          accounts: [{ ...account, label: "older" }],
          opencodeForks: { "agent-1": { forkAgentId: "fork-1", seen: MARK } },
        }),
      );
      // Registry writes precede snapshots. A tolerated snapshot failure leaves the file newer.
      await writeFile(
        path(),
        JSON.stringify({
          accounts: [account, { id: "broken", family: "gemini" }],
          opencodeForks: { "agent-1": reservation(stage) },
        }),
      );

      const state = await new StateStore(path()).read();
      expect(state.accounts.map((entry) => entry.label)).toEqual(["older"]);
      expect(state.opencodeForks).toEqual({ "agent-1": reservation(stage) });
      expect(JSON.parse(await readFile(path(), "utf8")).opencodeForks["agent-1"].pending.messageId).toBe(
        "zerosub-handoff-m2",
      );
    },
  );

  it("holds every OpenCode source when the registry can't be read at all", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const writer = new StateStore(path());
    await writer.update((draft) =>
      Object.assign(draft, { accounts: [account], opencodeForks: { "agent-1": reservation("sending") } }),
    );
    await writeFile(path(), "{ not json");

    const state = await new StateStore(path()).read();
    expect(state.accounts.map((entry) => entry.id)).toEqual(["claude-main"]);
    expect(state.opencodeForks).toEqual({});
    expect(Object.keys(state.opencodeHolds)).toEqual(["*"]);
    // The hold is written back, so a second restart still knows authority was lost.
    expect(Object.keys((await new StateStore(path()).read()).opencodeHolds)).toEqual(["*"]);
  });

  it("holds only the source whose record didn't validate, keeping the others", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const writer = new StateStore(path());
    await writer.update((draft) =>
      Object.assign(draft, { accounts: [account], opencodeForks: { "agent-1": reservation("sending") } }),
    );
    await writeFile(
      path(),
      JSON.stringify({
        accounts: [account],
        opencodeForks: {
          "agent-1": { forkAgentId: "fork-1", pending: { stage: "bogus" } },
          "agent-2": reservation("sending"),
        },
      }),
    );

    const state = await new StateStore(path()).read();
    expect(state.accounts.map((entry) => entry.id)).toEqual(["claude-main"]);
    expect(state.opencodeForks).toEqual({ "agent-2": reservation("sending") });
    expect(Object.keys(state.opencodeHolds)).toEqual(["agent-1"]);
  });

  it.each([
    ["a source's hold doesn't validate", { "agent-1": { at: 7 } }, ["agent-1"]],
    ["the holds themselves are unreadable", "holds", ["*"]],
  ])("keeps holding when %s", async (_, holds, expected) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const writer = new StateStore(path());
    await writer.update((draft) => Object.assign(draft, { accounts: [account] }));
    await writeFile(path(), JSON.stringify({ accounts: [account], opencodeHolds: holds }));
    const state = await new StateStore(path()).read();
    expect(Object.keys(state.opencodeHolds)).toEqual(expected);
    expect(Object.values(state.opencodeHolds).every((hold) => !hold.told)).toBe(true);
  });

  it("resets an earlier acknowledgement when the source's record is lost again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const writer = new StateStore(path());
    await writer.update((draft) => Object.assign(draft, { accounts: [account] }));
    await writeFile(
      path(),
      JSON.stringify({
        accounts: [account],
        opencodeForks: { "agent-1": { forkAgentId: 7 } },
        opencodeHolds: { "agent-1": { at: "2026-01-01", told: true } },
      }),
    );
    expect((await new StateStore(path()).read()).opencodeHolds["agent-1"]?.told).toBeUndefined();
  });

  it("holds nothing when the fork records are intact", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const writer = new StateStore(path());
    await writer.update((draft) => Object.assign(draft, { accounts: [account] }));
    await writeFile(
      path(),
      JSON.stringify({
        accounts: [account, { id: "broken", family: "gemini" }],
        opencodeForks: { "agent-2": reservation("sending") },
      }),
    );
    expect((await new StateStore(path()).read()).opencodeHolds).toEqual({});
  });

  it("keeps only the newest few damaged copies aside", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const path = join(dir, "state.json");
    await writeFile(path, "{ not json");
    for (let i = 0; i < 8; i++) await writeFile(join(dir, `state.json.bad-${1000 + i}`), `{ bad ${i}`);
    await new StateStore(path).read();
    const kept = (await readdir(dir)).filter((name) => name.startsWith("state.json.bad-")).sort();
    expect(kept).toHaveLength(5);
  });

  it("starts empty on a new install, without writing anything", async () => {
    expect((await new StateStore(path()).read()).accounts).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("throws instead of answering empty when the backups folder can't be listed", async () => {
    // A regular file where the backups folder belongs: listing fails with ENOTDIR, not ENOENT, and
    // answering "no backup" here would let the next write replace a registry that only needed its
    // folder fixed.
    await writeFile(path(), "{ not json");
    await writeFile(backups(), "occupied");
    await expect(new StateStore(path()).read()).rejects.toThrow();
  });

  it("keeps the file's valid records when no snapshot validates whole (another version wrote them)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await mkdir(backups(), { recursive: true });
    const other = {
      id: "claude-other",
      family: "claude",
      label: "other",
      kind: "managed",
      home: "/x",
      createdAt: "2026-09-01T00:00:00Z",
    };
    await writeFile(
      join(backups(), "state-2026-10-01T00-00-00-000Z.json"),
      JSON.stringify({ accounts: [other], defaults: { claude: 7 } }),
    );
    await writeFile(
      join(backups(), "state-2026-10-02T00-00-00-000Z.json"),
      JSON.stringify({ accounts: [account], defaults: { claude: 7 } }),
    );
    await writeFile(path(), JSON.stringify({ accounts: [account, { ...other, kind: "future" }] }));

    const state = await new StateStore(path()).read();
    expect(state.accounts.map((entry) => entry.id)).toEqual(["claude-main"]);
  });

  it("does not let a newer empty invalid snapshot shadow an older one with accounts", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await mkdir(backups(), { recursive: true });
    await writeFile(
      join(backups(), "state-2026-10-01T00-00-00-000Z.json"),
      JSON.stringify({ accounts: [account], defaults: { claude: 7 } }),
    );
    await writeFile(
      join(backups(), "state-2026-10-02T00-00-00-000Z.json"),
      JSON.stringify({ accounts: [], defaults: { claude: 7 } }),
    );
    await writeFile(path(), "{ not json");
    const state = await new StateStore(path()).read();
    expect(state.accounts.map((entry) => entry.id)).toEqual(["claude-main"]);
  });

  it("restores the newest whole snapshot even when a newer snapshot doesn't validate", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await mkdir(backups(), { recursive: true });
    const other = {
      id: "claude-other",
      family: "claude",
      label: "other",
      kind: "managed",
      home: "/x",
      createdAt: "2026-09-01T00:00:00Z",
    };
    await writeFile(join(backups(), "state-2026-10-01T00-00-00-000Z.json"), JSON.stringify({ accounts: [other] }));
    await writeFile(
      join(backups(), "state-2026-10-02T00-00-00-000Z.json"),
      JSON.stringify({ accounts: [account], defaults: { claude: 7 } }),
    );
    await writeFile(path(), JSON.stringify({ accounts: [account, { ...other, kind: "future" }] }));

    const state = await new StateStore(path()).read();
    expect(state.accounts.map((entry) => entry.id)).toEqual(["claude-other"]);
  });

  it("keeps a bounded rotation: the latest writes, then the last of each hour and day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-10-01T00:00:00.000Z");
    const at = (index: number) => new Date(start + index * 83 * 60_000);
    const written = Array.from(
      { length: 120 },
      (_, index) => `state-${at(index).toISOString().replace(/[:.]/g, "-")}.json`,
    );
    await writeFile(path(), "{}");
    await mkdir(backups());
    await Promise.all(written.slice(0, -1).map((name) => writeFile(join(backups(), name), "{}", { mode: 0o600 })));

    vi.setSystemTime(at(written.length - 1));
    await labelled("newest")(new StateStore(path()));
    const kept = await snapshots();
    expect(kept).toEqual([...stateSnapshotsToKeep(written)].sort());
    expect(kept.length).toBeLessThanOrEqual(5 + 12 + 7);
    expect(kept.at(-1)).toBe(written.at(-1));
    expect(kept[0]?.slice(0, 16)).toBe("state-2026-10-01"); // the oldest day is still there
  });

  it("lists validated snapshots with label diffs and restores safely after backing up current state", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-01T00:00:00Z"));
    const store = new StateStore(path());
    await store.update((draft) =>
      Object.assign(draft, {
        accounts: [{ ...account, id: "a1", label: "Work", email: "secret@example.com" }],
      }),
    );
    vi.setSystemTime(new Date("2026-10-01T00:05:00Z"));
    await store.update((draft) =>
      Object.assign(draft, {
        accounts: [
          { ...account, id: "a1", label: "Work", email: "secret@example.com" },
          { ...account, id: "a2", label: "Personal", kind: "managed", home: "/homes/p" },
        ],
      }),
    );

    const list = await store.listBackups();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      accountCount: 2,
      addedLabels: [],
      removedLabels: [],
    });
    expect(list[1]).toMatchObject({
      accountCount: 1,
      addedLabels: [],
      removedLabels: ["Personal"],
    });
    // Never leaks emails into backup summaries.
    expect(JSON.stringify(list)).not.toContain("secret@example.com");

    // Rejects path traversal and non-snapshot filenames.
    await expect(store.restoreBackup("../state.json")).rejects.toThrow("Invalid backup snapshot name");
    await expect(store.restoreBackup("state-2099-01-01T00-00-00-000Z.json")).rejects.toThrow("could not be read");

    vi.setSystemTime(new Date("2026-10-01T00:10:00Z"));
    const restored = await store.restoreBackup(required(list[1]).name);
    expect(restored.accounts.map((a) => a.label)).toEqual(["Work"]);
    // Restoring writes a fresh snapshot of the pre-restore state first.
    const afterList = await store.listBackups();
    expect(afterList.length).toBeGreaterThanOrEqual(3);
  });
});

describe("stateSnapshotsToKeep", () => {
  it("keeps the last five writes, then the last of each hour and day", () => {
    const names = [
      "2026-10-03T10-50",
      "2026-10-03T10-40",
      "2026-10-03T10-30",
      "2026-10-03T10-20",
      "2026-10-03T10-10",
      "2026-10-03T10-00",
      "2026-10-03T09-50",
      "2026-10-03T08-00",
      "2026-10-02T23-00",
      "2026-10-02T05-00",
      "2026-10-01T12-00",
    ].map((at) => `state-${at}-00-000Z.json`);
    const keep = stateSnapshotsToKeep(names);
    // Only the sixth write of the 10:00 hour goes: it's neither recent nor the last of its hour or day.
    expect(names.filter((name) => !keep.has(name))).toEqual(["state-2026-10-03T10-00-00-000Z.json"]);
  });

  it("never keeps more than the tiers add up to", () => {
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    const names = Array.from(
      { length: 2_000 },
      (_, index) => `state-${new Date(start + index * 10 * 60_000).toISOString().replace(/[:.]/g, "-")}.json`,
    );
    expect(stateSnapshotsToKeep(names).size).toBeLessThanOrEqual(5 + 12 + 7);
  });
});
