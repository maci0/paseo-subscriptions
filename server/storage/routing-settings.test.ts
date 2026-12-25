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

it("exports an API account with the longest base URL", () => {
  const long = state();
  const account = long.accounts[1];
  if (!account) throw new Error("no account");
  account.identity = `api|https://gw.example.com/${"p".repeat(2023)}|0123456789abcdef`;
  const { file } = exportRoutingSettings(long, ledger(), new Date("2026-03-01T00:00:00Z"));
  expect(file.accounts.map((entry) => entry.identity)).toContain(account.identity);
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
    ["an oversized identity", file([{ ...entry, identity: "x".repeat(2201) }])],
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

  it("moves the default without refusing the old one, which stays if the new one isn't here", () => {
    const source = state();
    source.defaults.claude = "a2";
    const { file } = exportRoutingSettings(source, ledger(), new Date("2026-03-01T00:00:00Z"));
    const target = state();
    const plan = planRoutingImport(target, ledger(), file);
    expect(plan.changes).toEqual([
      expect.objectContaining({
        accountId: "a2",
        fields: [{ field: "default", from: false, to: true }],
        refused: [],
      }),
    ]);
    applyRoutingImport(target, plan);
    expect(target.defaults.claude).toBe("a2");

    const lone = state();
    lone.accounts = lone.accounts.filter((account) => account.id !== "a2");
    expect(planRoutingImport(lone, ledger(), file).changes).toEqual([
      expect.objectContaining({
        accountId: "a1",
        fields: [],
        refused: [{ field: "default", reason: "pick another default instead" }],
      }),
    ]);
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
    // The subscription a1 is still in use, so the API account a2 may be disabled.
    expect(plan.changes[1]?.fields).toEqual([{ field: "disabled", from: false, to: true }]);
    // a2 is billed per use and doesn't take over by itself, so a1 stays in use either way.
    for (const disabled of [true, false]) {
      file.accounts[0] = { ...at(file, 0), plan: null, disabled: true };
      file.accounts[1] = { ...at(file, 1), plan: null, disabled };
      const { changes } = planRoutingImport(state(), ledger(), file);
      expect(changes[0]?.fields.map(({ field }) => field)).not.toContain("disabled");
      expect(changes[0]?.refused).toContainEqual({
        field: "disabled",
        reason: "no other subscription of this provider would be left in use",
      });
    }
  });

  it("leaves a CLI login out of use while CLI logins are hidden, and the account in use with it", () => {
    const current = state();
    const [cli, added] = current.accounts;
    if (!cli || !added) throw new Error("no accounts");
    const { file } = exportRoutingSettings(current, ledger(), new Date("2026-03-01T00:00:00Z"));
    Object.assign(cli, { kind: "main", home: null, disabled: true });
    current.pausedCliLogins = [cli.id];
    file.accounts[1] = { ...at(file, 1), disabled: true };
    const plan = planRoutingImport(current, ledger(), file);
    expect(plan.changes.flatMap((change) => change.fields)).toEqual([]);
    expect(plan.changes.flatMap((change) => change.refused)).toEqual([
      { field: "disabled", reason: "CLI logins are hidden; show them in Account display first" },
      { field: "disabled", reason: "no other subscription of this provider would be left in use" },
    ]);
  });

  it("swaps which of two accounts is in use, in one run", () => {
    const current = state();
    const [first, second] = current.accounts;
    if (!first || !second) throw new Error("no accounts");
    Object.assign(second, { disabled: true, auth: "subscription", identity: "personal|b@example.test" });
    const file = exportRoutingSettings(current, ledger(), new Date("2026-03-01T00:00:00Z")).file;
    file.accounts[0] = { ...at(file, 0), disabled: true };
    file.accounts[1] = { ...at(file, 1), disabled: false };
    const plan = planRoutingImport(current, ledger(), file);
    expect(plan.changes.flatMap((change) => change.refused)).toEqual([]);
    applyRoutingImport(current, plan);
    expect([first.disabled, second.disabled]).toEqual([true, false]);
    expect(planRoutingImport(current, ledger(), file).changes).toEqual([]);
  });

  it("leaves out a CLI login on an API key, not the ChatGPT account it was signed in to before", () => {
    const current = state();
    const [first] = current.accounts;
    if (!first) throw new Error("no accounts");
    const chatgpt = { ...first, family: "codex" as const, auth: "subscription" as const, plan: "plus" };
    const cli = { ...chatgpt, id: "codex-main", kind: "main" as const, home: null, plan: "API key" };
    current.accounts = [cli, chatgpt];
    const { file, unmatched, shared } = exportRoutingSettings(current, ledger(), new Date("2026-03-01T00:00:00Z"));
    expect([file.accounts.length, unmatched, shared]).toEqual([1, 1, 0]);
    file.accounts[0] = { ...at(file, 0), priority: 7 };
    const plan = planRoutingImport(current, ledger(), file);
    expect(plan.skipped).toEqual([]);
    expect(plan.changes).toMatchObject([{ fields: [{ field: "priority", to: 7 }] }]);
  });

  it("sends plan changes to the ledger", () => {
    const file = exported();
    file.accounts[0] = { ...at(file, 0), plan: null };
    const plans = applyRoutingImport(state(), planRoutingImport(state(), ledger(), file));
    expect([...plans]).toEqual([["a1", null]]);
  });
});
