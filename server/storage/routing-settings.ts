import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { holdsApiKey, usesApiKey } from "../../shared/format";
import { ExcludedModelsSchema, type Family, FamilySchema, type Plan, PlanSchema } from "../../shared/model";
import { LabelSchema } from "../../shared/rpc";
import { fold, hasControlCharacter, hasLoneSurrogate, nfc } from "../../shared/text";
import type { ApiUsageFile } from "../usage/api-usage";
import type { StoredAccount, StoredState } from "./state";

/**
 * Routing settings carried between hosts (see docs/backup-restore.md). An entry names its account by
 * family and stored `identity` only: an email-based id, or for API accounts what tells them apart (the
 * endpoint or base URL, region, AWS profile or Google Cloud project) with a truncated key digest. Homes,
 * keys, tokens, proxies and an account's other settings are never part of it.
 */
export const ROUTING_SETTINGS_FORMAT = "paseo-subscriptions-routing-settings";
/** Import refuses larger files before parsing them. */
export const ROUTING_SETTINGS_MAX_BYTES = 1024 * 1024;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const WindowIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => !FORBIDDEN_KEYS.has(value), "reserved key")
  .refine((value) => !hasControlCharacter(value) && !hasLoneSurrogate(value), "no control characters");

/** An API account's identity holds its endpoint or base URL, which can be 2,048 characters, and a key digest. */
const IdentitySchema = z
  .string()
  .min(1)
  .max(2200)
  .refine((value) => !hasControlCharacter(value) && !hasLoneSurrogate(value), "no control characters");

const EntrySchema = z.strictObject({
  family: FamilySchema,
  identity: IdentitySchema,
  label: LabelSchema,
  /** Routing order (1 first); null: unnumbered. */
  priority: z.number().int().min(1).max(9).nullable(),
  weight: z.number().int().min(1).max(9),
  excludedModels: ExcludedModelsSchema,
  /** Per usage window, the percent at which routing stops using the account. */
  quotaCeilings: z
    .record(WindowIdSchema, z.number().int().min(1).max(99))
    .refine((value) => Object.keys(value).length <= 32, "at most 32 windows"),
  disabled: z.boolean(),
  /** Renewal date or API budget; null: none. Spend so far stays on its host. */
  plan: PlanSchema.nullable(),
  /** The family's default account. */
  default: z.boolean(),
});
export type RoutingSettingsEntry = z.infer<typeof EntrySchema>;

/** Whether any object in `value` has a `__proto__`/`constructor`/`prototype` own key (JSON.parse creates them as own keys). */
function hasForbiddenKey(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== "object") return depth > 8;
  if (Array.isArray(value)) return value.some((item) => hasForbiddenKey(item, depth + 1));
  return Object.keys(value).some(
    (key) => FORBIDDEN_KEYS.has(key) || hasForbiddenKey((value as Record<string, unknown>)[key], depth + 1),
  );
}

const FileBodySchema = z
  .strictObject({
    format: z.literal(ROUTING_SETTINGS_FORMAT),
    version: z.literal(1),
    exportedAt: z.iso.datetime(),
    accounts: z.array(EntrySchema).max(500),
  })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    const defaults = new Set<Family>();
    file.accounts.forEach((entry, index) => {
      const key = `${entry.family}\n${entry.identity}`;
      if (seen.has(key))
        ctx.addIssue({ code: "custom", path: ["accounts", index, "identity"], message: "duplicate account" });
      seen.add(key);
      if (entry.default && defaults.has(entry.family))
        ctx.addIssue({ code: "custom", path: ["accounts", index, "default"], message: "second default" });
      if (entry.default) defaults.add(entry.family);
    });
  });
/** Untrusted input: no prototype keys and no nesting deeper than an export's at any level. */
export const RoutingSettingsFileSchema = z
  .unknown()
  .refine((value) => !hasForbiddenKey(value), "reserved key or nesting too deep")
  .pipe(FileBodySchema);
export type RoutingSettingsFile = z.infer<typeof FileBodySchema>;

/**
 * Settings of every account that can be matched on another host. Left out and counted: those without a
 * stored identity or on an API key (`unmatched`), and those sharing one, like the CLI login added again as an account (`shared`).
 */
export function exportRoutingSettings(
  state: StoredState,
  ledger: ApiUsageFile,
  now: Date,
): { file: RoutingSettingsFile; unmatched: number; shared: number } {
  const accounts: RoutingSettingsEntry[] = [];
  let unmatched = 0;
  let shared = 0;
  for (const account of state.accounts) {
    const { family, identity } = account;
    // A CLI login on an API key still names its earlier subscription.
    if (!identity || holdsApiKey(account)) unmatched++;
    else if (matchingAccounts(state, family, identity).length > 1) shared++;
    else accounts.push({ family, identity, ...settingsOf(state, ledger, account) });
  }
  const file = { format: ROUTING_SETTINGS_FORMAT, version: 1, exportedAt: now.toISOString(), accounts };
  return { file: RoutingSettingsFileSchema.parse(file), unmatched, shared };
}

function matchingAccounts(state: StoredState, family: Family, identity: string): StoredAccount[] {
  return state.accounts.filter(
    (account) => account.family === family && account.identity === identity && !holdsApiKey(account),
  );
}

type Settings = Omit<RoutingSettingsEntry, "family" | "identity">;
type Field = keyof Settings;

function settingsOf(state: StoredState, ledger: ApiUsageFile, account: StoredAccount): Settings {
  return {
    label: account.label,
    priority: account.priority ?? null,
    weight: account.weight ?? 1,
    excludedModels: account.excludedModels ?? [],
    quotaCeilings: { ...account.quotaCeilings },
    disabled: account.disabled,
    plan: ledger.plans?.[account.id]?.plan ?? null,
    default: state.defaults[account.family] === account.id,
  };
}

export interface RoutingChange {
  accountId: string;
  family: Family;
  label: string;
  fields: { field: Field; from: unknown; to: unknown }[];
  /** Fields left as they are, with why. */
  refused: { field: Field; reason: string }[];
}
export interface RoutingImportPlan {
  changes: RoutingChange[];
  unchanged: number;
  skipped: { family: Family; label: string; reason: string }[];
}

/**
 * What importing `file` would change on this host. Entries match an existing account by family and
 * identity; nothing is created. Settings this host's account can't take are reported under `refused`.
 */
export function planRoutingImport(
  state: StoredState,
  ledger: ApiUsageFile,
  file: RoutingSettingsFile,
): RoutingImportPlan {
  const plan: RoutingImportPlan = { changes: [], unchanged: 0, skipped: [] };
  // Accounts still usable, the ones this import enables included. Each one it disables leaves the set,
  // so the last usable one of a family is never disabled.
  const enabling = new Set(
    file.accounts.flatMap((entry) => {
      const [account, twin] = matchingAccounts(state, entry.family, entry.identity);
      return account && !twin && !entry.disabled && !hiddenCli(state, account) ? [account.id] : [];
    }),
  );
  const usable = new Set(
    state.accounts.flatMap(({ id, signedIn, disabled }) => (signedIn && (!disabled || enabling.has(id)) ? [id] : [])),
  );
  // Families whose default this file moves to another account here, so the old one isn't refused.
  const defaulted = new Set(
    file.accounts.flatMap((entry) =>
      entry.default && matchingAccounts(state, entry.family, entry.identity).length === 1 ? [entry.family] : [],
    ),
  );
  for (const entry of file.accounts) {
    const matches = matchingAccounts(state, entry.family, entry.identity);
    const account = matches[0];
    if (!account || matches.length > 1) {
      plan.skipped.push({
        family: entry.family,
        label: entry.label,
        reason: account ? "several accounts share this identity" : "no account with this identity",
      });
      continue;
    }
    const current = settingsOf(state, ledger, account);
    const change: RoutingChange = {
      accountId: account.id,
      family: account.family,
      label: account.label,
      fields: [],
      refused: [],
    };
    for (const field of Object.keys(current) as Field[]) {
      let to: unknown = entry[field];
      if (field === "label") to = nfc(entry.label);
      if (field === "excludedModels") to = [...new Set(entry.excludedModels.map((id) => fold(id)))];
      if (isDeepStrictEqual(current[field], to)) continue;
      if (field === "default" && !to && defaulted.has(entry.family)) continue;
      const reason = refusal(state, account, field, entry, usable);
      if (reason) change.refused.push({ field, reason });
      else change.fields.push({ field, from: current[field], to });
    }
    if (change.fields.some((f) => f.field === "disabled" && f.to === true)) usable.delete(account.id);
    if (change.fields.length || change.refused.length) plan.changes.push(change);
    else plan.unchanged++;
  }
  return plan;
}

/** A CLI login is kept disabled while they're hidden (see `Service.setCliLoginsHidden`). */
const hiddenCli = (state: StoredState, account: StoredAccount) => account.kind === "main" && !!state.pausedCliLogins;

function refusal(
  state: StoredState,
  account: StoredAccount,
  field: Field,
  entry: RoutingSettingsEntry,
  usable: Set<string>,
): string | null {
  // The rules of `Service.setPlan` and `Service.setAccountEnabled`, except that the account left in use
  // may be at its limit, that an account on an API key never counts as one (the settings aren't read
  // here), and that one out of use takes a renewal date.
  if (field === "plan" && entry.plan?.kind === "budget")
    return account.auth === "api" && (account.family === "claude" || account.family === "codex")
      ? null
      : "budgets need a Claude or Codex API account";
  if (field === "plan" && entry.plan?.kind === "renewal")
    return account.auth === "subscription" ? null : "renewal dates need a subscription";
  if (field === "disabled" && !entry.disabled && hiddenCli(state, account))
    return "CLI logins are hidden; show them in Account display first";
  if (field === "disabled" && entry.disabled) {
    if (account.family === "pi") return "Pi accounts can't be disabled";
    const others = state.accounts.some(
      (other) =>
        other.family === account.family && other.id !== account.id && usable.has(other.id) && !usesApiKey(other),
    );
    if (!others) return "no other subscription of this provider would be left in use";
  }
  if (field === "default" && !entry.default) return "pick another default instead";
  return null;
}

/** Applies the registry part of `plan` to `draft`; plans go to the ledger (`Plan` per account id). */
export function applyRoutingImport(draft: StoredState, plan: RoutingImportPlan): Map<string, Plan | null> {
  const plans = new Map<string, Plan | null>();
  for (const change of plan.changes) {
    const account = draft.accounts.find((a) => a.id === change.accountId);
    if (!account) throw new Error("An account changed during the import. Run it again.");
    for (const { field, to } of change.fields) {
      if (field === "label") {
        account.label = to as string;
        account.autoLabel = false;
      } else if (field === "priority") {
        if (to === null) delete account.priority;
        else account.priority = to as number;
      } else if (field === "weight") {
        if (to === 1) delete account.weight;
        else account.weight = to as number;
      } else if (field === "excludedModels") {
        if ((to as string[]).length) account.excludedModels = to as string[];
        else delete account.excludedModels;
      } else if (field === "quotaCeilings") {
        const ceilings = Object.fromEntries(Object.entries(to as Record<string, number>));
        if (Object.keys(ceilings).length) account.quotaCeilings = ceilings;
        else delete account.quotaCeilings;
      } else if (field === "disabled") {
        account.disabled = to as boolean;
        delete account.pausedFor;
        const pick = draft.nextAgent[account.family];
        if (account.disabled && pick?.accountId === account.id) draft.nextAgent[account.family] = null;
      } else if (field === "default") draft.defaults[account.family] = account.id;
      else plans.set(account.id, to as Plan | null);
    }
  }
  return plans;
}
