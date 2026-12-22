import { describe, expect, it } from "vitest";
import type { ApiUsageFile } from "../usage/api-usage";
import {
  applyRoutingImport,
  exportRoutingSettings,
  planRoutingImport,
  ROUTING_SETTINGS_FORMAT,
  type RoutingSettingsEntry,
  type RoutingSettingsFile,
  RoutingSettingsFileSchema,
} from "./routing-settings";
import { StoredStateSchema } from "./state";

const FAKE_KEY = "sk-ant-fake-key-0123456789";
const FAKE_TOKEN = "fake-oauth-token-abcdef";
const FAKE_PROXY_PASSWORD = "fake-proxy-password";

function state() {
  return StoredStateSchema.parse({
    accounts: [
      {
        id: "a1",
        family: "claude",
        label: "Work",
        kind: "managed",
        home: `/tmp/homes/${FAKE_TOKEN}`,
        email: "a@example.test",
        identity: "personal|a@example.test",
        priority: 2,
        quotaCeilings: { five_hour: 80 },
        excludedModels: ["opus"],
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "a2",
        family: "claude",
        label: "Key",
        kind: "managed",
        auth: "api",
        home: "/tmp/homes/a2",
        identity: "api|anthropic|0123456789abcdef",
        createdAt: "2026-01-01T00:00:00Z",
      },
      { id: "a3", family: "codex", label: "Nobody", kind: "managed", home: null, createdAt: "2026-01-01T00:00:00Z" },
    ],
    defaults: { claude: "a1", codex: null, pi: null },
  });
}

function at(file: RoutingSettingsFile, index: number): RoutingSettingsEntry {
  const entry = file.accounts[index];
  if (!entry) throw new Error(`no entry ${index}`);
  return entry;
}

const ledger = (): ApiUsageFile => ({
  accounts: {},
  threads: {},
  plans: { a1: { plan: { kind: "renewal", date: "2026-02-01", estimated: false }, spent: 0, uncounted: 0 } },
});

describe("exportRoutingSettings", () => {
  it("keeps settings and identities but no secrets, homes or ids", () => {
    const raw = { ...state(), cliLogin: { proxy: `http://u:${FAKE_PROXY_PASSWORD}@proxy` }, key: FAKE_KEY };
    const { file, unmatched } = exportRoutingSettings(raw, ledger(), new Date("2026-03-01T00:00:00Z"));
    expect(unmatched).toBe(1);
    expect(file.accounts).toEqual([
      {
        family: "claude",
        identity: "personal|a@example.test",
        label: "Work",
        priority: 2,
        weight: 1,
        excludedModels: ["opus"],
        quotaCeilings: { five_hour: 80 },
        disabled: false,
        plan: { kind: "renewal", date: "2026-02-01", estimated: false },
        default: true,
      },
      expect.objectContaining({ identity: "api|anthropic|0123456789abcdef", plan: null, default: false }),
    ]);
    const text = JSON.stringify(file);
    for (const secret of [FAKE_KEY, FAKE_TOKEN, FAKE_PROXY_PASSWORD, "/tmp/homes", '"a1"', '"home"'])
      expect(text).not.toContain(secret);
  });
});

describe("accounts sharing an identity", () => {
  it("are left out and counted, as an import couldn't tell them apart", () => {
    const shared = state();
    const [first] = shared.accounts;
    if (!first) throw new Error("no account");
    shared.accounts.push({ ...first, id: "claude-main", kind: "main", home: null, label: "CLI login" });
    const exported = exportRoutingSettings(shared, ledger(), new Date("2026-01-02T00:00:00Z"));
    expect(exported).toMatchObject({ unmatched: 1, shared: 2 });
    expect(exported.file.accounts.map((entry) => entry.identity)).toEqual(["api|anthropic|0123456789abcdef"]);
  });
});

describe("RoutingSettingsFileSchema", () => {
  const entry = {
    family: "claude",
    identity: "personal|a@example.test",
    label: "Work",
    priority: null,
    weight: 1,
    excludedModels: [],
    quotaCeilings: {},
    disabled: false,
    plan: null,
    default: false,
  };
  const file = (accounts: unknown[], extra: object = {}) => ({
    format: ROUTING_SETTINGS_FORMAT,
    version: 1,
    exportedAt: "2026-03-01T00:00:00.000Z",
    accounts,
    ...extra,
  });

  it("accepts an export", () => {
    expect(RoutingSettingsFileSchema.safeParse(file([entry])).success).toBe(true);
  });

  it.each([
    ["an unknown top-level field", file([entry], { home: "/x" })],
    ["a secret field on an entry", file([{ ...entry, apiKey: FAKE_KEY }])],
    [
      "a prototype key",
      JSON.parse(JSON.stringify(file([entry])).replace('"quotaCeilings":{}', '"quotaCeilings":{"__proto__":50}')),
    ],
    [
      "a prototype key on an entry",
      JSON.parse(JSON.stringify(file([entry])).replace('"label"', '"__proto__":{},"label"')),
    ],
    ["too many accounts", file(Array.from({ length: 501 }, (_, i) => ({ ...entry, identity: `id${i}` })))],
    ["an oversized identity", file([{ ...entry, identity: "x".repeat(513) }])],
    ["a control character in a label", file([{ ...entry, label: "a\u0007b" }])],
    ["a duplicate account", file([entry, entry])],
    [
      "two defaults of a family",
      file([
        { ...entry, default: true },
        { ...entry, identity: "b", default: true },
      ]),
    ],
    ["an out-of-range ceiling", file([{ ...entry, quotaCeilings: { w: 100 } }])],
    ["another format", { ...file([entry]), format: "other" }],
  ])("refuses %s", (_name, value) => {
    expect(RoutingSettingsFileSchema.safeParse(value).success).toBe(false);
  });
});

describe("planRoutingImport", () => {
  const exported = () => exportRoutingSettings(state(), ledger(), new Date("2026-03-01T00:00:00Z")).file;

  it("changes nothing when importing a host's own export", () => {
    const plan = planRoutingImport(state(), ledger(), exported());
    expect(plan).toEqual({ changes: [], unchanged: 2, skipped: [] });
  });

  it("previews and applies changes to matched accounts only", () => {
    const file = exported();
    file.accounts[0] = { ...at(file, 0), label: "Renamed", priority: null, quotaCeilings: {}, default: true };
    file.accounts[1] = { ...at(file, 1), priority: 1, default: true, excludedModels: ["Haiku"] };
    file.accounts.push({ ...at(file, 1), identity: "api|anthropic|ffffffffffffffff", label: "Elsewhere" });
    const target = state();
    const plan = planRoutingImport(target, ledger(), file);
    expect(plan.skipped).toEqual([{ family: "claude", label: "Elsewhere", reason: "no account with this identity" }]);
    expect(plan.changes.map((c) => [c.accountId, c.fields.map((f) => f.field)])).toEqual([
      ["a1", ["label", "priority", "quotaCeilings"]],
      ["a2", ["priority", "excludedModels", "default"]],
    ]);
    const before = structuredClone(target);
    const plans = applyRoutingImport(target, plan);
    expect(plans.size).toBe(0);
    const [a1, a2] = target.accounts;
    expect(a1).toMatchObject({ label: "Renamed", autoLabel: false, home: before.accounts[0]?.home });
    expect(a1?.priority).toBeUndefined();
    expect(a1?.quotaCeilings).toBeUndefined();
    expect(a2).toMatchObject({ priority: 1, excludedModels: ["haiku"] });
    expect(target.defaults.claude).toBe("a2");
    expect(target.accounts).toHaveLength(3);
    expect(StoredStateSchema.safeParse(target).success).toBe(true);
  });

  it("refuses settings the account can't take", () => {
    const file = exported();
    file.accounts[0] = {
      ...at(file, 0),
      plan: {
        kind: "budget",
        usd: 10,
        day: 1,
        time: "00:00",
        zone: "UTC",
        input: 1,
        output: 1,
        cachedInput: 1,
        cacheWrite: 1,
      },
    };
    file.accounts[1] = {
      ...at(file, 1),
      disabled: true,
      plan: { kind: "renewal", date: "2026-02-01", estimated: true },
    };
    const plan = planRoutingImport(state(), ledger(), file);
    expect(plan.changes.map((c) => c.refused)).toEqual([
      [{ field: "plan", reason: "budgets need a Claude or Codex API account" }],
      [{ field: "plan", reason: "renewal dates need a subscription" }],
    ]);
    // a1 is still usable, so a2 may be disabled; disabling a1 too would leave none.
    expect(plan.changes[1]?.fields).toEqual([{ field: "disabled", from: false, to: true }]);
    file.accounts[0] = { ...at(file, 0), plan: null, disabled: true };
    const both = planRoutingImport(state(), ledger(), file);
    expect(both.changes[0]?.fields).toContainEqual({ field: "disabled", from: false, to: true });
    expect(both.changes[1]?.refused).toContainEqual({
      field: "disabled",
      reason: "no other usable account of this provider would be left",
    });
  });

  it("sends plan changes to the ledger", () => {
    const file = exported();
    file.accounts[0] = { ...at(file, 0), plan: null };
    const plans = applyRoutingImport(state(), planRoutingImport(state(), ledger(), file));
    expect([...plans]).toEqual([["a1", null]]);
  });
});
