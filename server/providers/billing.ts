import type { Billing } from "../../shared/model";
import { isRecord } from "../../shared/record";

/** Earliest and latest instants accepted from a provider's billing fields. */
const MIN_AT = Date.UTC(2015, 0, 1);
const MAX_AT = Date.UTC(2100, 0, 1);

/**
 * Strict instant from an untrusted field: an RFC 3339 string with a zone, or Unix seconds, within
 * 2015..2100. Anything else (date-only, no zone, junk, out of range) is null.
 */
export function billingInstant(value: unknown): number | null {
  let at: number;
  if (typeof value === "number") at = value * 1000;
  else if (
    typeof value === "string" &&
    value.length <= 40 &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
  ) {
    at = Date.parse(value);
    // Date.parse rolls 2026-02-31 into March; refuse dates and times that don't exist.
    const [year = 0, month = 0, day = 0] = value.slice(0, 10).split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || Number(value.slice(11, 13)) > 23) return null;
  } else return null;
  return Number.isFinite(at) && at >= MIN_AT && at < MAX_AT ? at : null;
}

/** The UTC calendar date of an instant. */
export function utcDate(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/**
 * The first monthly anniversary of `began` after `now`, as a UTC date. A start on the 31st lands on
 * the last day of a shorter month (and the 29th to 31st on February's last day).
 */
export function nextMonthly(began: number, now: number): string {
  const start = new Date(began);
  const day = start.getUTCDate();
  const time = began - Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), day);
  // Start a month before `now`'s month; the loop steps to the first anniversary after it.
  const today = new Date(now);
  let months = Math.max(
    1,
    (today.getUTCFullYear() - start.getUTCFullYear()) * 12 + today.getUTCMonth() - start.getUTCMonth() - 1,
  );
  for (; ; months++) {
    const year = start.getUTCFullYear();
    const month = start.getUTCMonth() + months;
    const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const at = Date.UTC(year, month, Math.min(day, last)) + time;
    if (at > now) return utcDate(at);
  }
}

/**
 * Claude's estimated renewal from `/api/oauth/profile`'s `organization`: the next monthly
 * anniversary of `subscription_created_at` while `subscription_status` is `active`. Claude states no
 * renewal date, so it is marked estimated. Null for anything else.
 */
export function claudeBilling(organization: unknown, now: number): Billing | null {
  if (!isRecord(organization) || organization.subscription_status !== "active") return null;
  const began = billingInstant(organization.subscription_created_at);
  if (began === null || began > now) return null;
  return { date: nextMonthly(began, now), estimated: true };
}
