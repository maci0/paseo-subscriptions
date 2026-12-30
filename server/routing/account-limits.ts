import type { Usage, UsageWindow } from "../../shared/model";
import type { LimitHit } from "../providers/adapter";
import { isLimited, modelQuotaLimit, quotaCeilingHit } from "../storage/eligibility";
import type { StoredAccount } from "../storage/state";

/** Assumed length of a window limit whose reset time couldn't be read. */
const WINDOW_LIMIT_MS = 60 * 60_000;
/** Budget limits (spend caps, credits) don't show in usage; retry after this long. */
const BUDGET_LIMIT_MS = 3 * 60 * 60_000;

/** When a limit ends, by the notice or, without a time in it, the assumed length of its kind. */
export function limitUntil(hit: LimitHit, now: number): string {
  return hit.resetsAt ?? new Date(now + (hit.kind === "budget" ? BUDGET_LIMIT_MS : WINDOW_LIMIT_MS)).toISOString();
}

export function latestReset(windows: readonly UsageWindow[], now: number): string | null {
  let latest: string | null = null;
  let end = now;
  for (const window of windows) {
    if (!window.resetsAt) continue;
    const at = Date.parse(window.resetsAt);
    if (at > end) {
      latest = window.resetsAt;
      end = at;
    }
  }
  return latest;
}

/**
 * Whether a reading's limit goes in place of the account's: it has none, or an earlier reading set it and the
 * end differs. Providers give the same end a few seconds apart, so one up to a minute earlier is the same.
 */
export function replacesReading(account: StoredAccount, until: string, now: number): boolean {
  if (!isLimited(account, now)) return true;
  const later = Date.parse(until) - Date.parse(account.limitedUntil ?? "");
  return account.limitSource === "reading" && account.limitKind === "window" && (later > 0 || later < -60_000);
}

export function accountLimitEnd(
  until: string | null,
  ceiling: UsageWindow | undefined,
  modelReset?: string | null,
): string | null {
  if (ceiling?.resetsAt === null || modelReset === null) return null;
  const reset = ceiling?.resetsAt;
  const end = reset && (!until || Date.parse(reset) > Date.parse(until)) ? reset : until;
  return modelReset && (!end || Date.parse(modelReset) > Date.parse(end)) ? modelReset : end;
}

export function limitEnd(
  account: StoredAccount | undefined,
  model: string | null | undefined,
  now: number,
  usage: Usage | undefined,
): string | null {
  if (!account) return null;
  return accountLimitEnd(
    isLimited(account, now) ? account.limitedUntil : null,
    quotaCeilingHit(account, usage, now),
    modelQuotaLimit(account, now, model, usage)?.until,
  );
}

export type Limit = Pick<StoredAccount, "limitedUntil" | "limitKind" | "limitedAt" | "limitSource">;

/** Lifts the limit on the whole account; the limits of single models stay. */
export function liftLimit(account: StoredAccount): void {
  account.limitedUntil = null;
  account.limitKind = null;
  account.limitedAt = null;
  delete account.limitSource;
}

export function liftLimits(account: StoredAccount): void {
  liftLimit(account);
  account.modelLimits = {};
}
