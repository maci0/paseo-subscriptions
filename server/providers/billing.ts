import type { Billing } from "../../shared/model";
import { isRecord } from "../../shared/record";
import { hasControlCharacter, nfc, truncate, wellFormed } from "../../shared/text";
import { proxiedFetch } from "../runtime/proxy";
import { bypassesProxy, noProxyFromEnv, proxyFromEnv } from "../storage/proxy-env";

/**
 * Billing read from a provider: the renewal `date` (UTC), whether it is `estimated`, the plan it
 * changes to then (`next`) or that it `ends`, and the current plan's monthly list price (`price`,
 * tax included). Every field comes from an untrusted response and is validated here; a read that
 * fails or states nothing gives null, shown as no read renewal.
 */
export interface BillingRead {
  date: string;
  estimated: boolean;
  next?: string;
  ends?: boolean;
  price?: { amount: number; currency: string };
}

/** Give an end or change its own title so reminders never call it a renewal. */
export function billingView(read: BillingRead): Billing {
  const title = read.ends ? "Subscription ends" : read.next ? "Plan change" : undefined;
  const note = [
    !read.ends && read.next ? `then ${read.next}` : null,
    read.price
      ? `${read.price.currency} ${Number.isInteger(read.price.amount) ? read.price.amount : read.price.amount.toFixed(2)}/mo`
      : null,
  ].filter(Boolean);
  return {
    date: read.date,
    estimated: read.estimated,
    ...(title && { title }),
    ...(note.length ? { note: note.join(" · ") } : {}),
  };
}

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

/** The proxy the account's CLI would use for `target`, from the environment it runs with. */
export function billingProxy(env: Record<string, string | undefined>, target: string): string | null {
  const proxy = proxyFromEnv(env);
  return proxy && !bypassesProxy(noProxyFromEnv(env), target) ? proxy : null;
}

/** The only hosts a billing read sends a provider token to. */
const BILLING_HOSTS: ReadonlySet<string> = new Set(["chatgpt.com", "grok.com", "api2.cursor.sh"]);
const BILLING_TIMEOUT_MS = 10_000;

/**
 * GETs `url` with the account's bearer token and returns the parsed JSON. Refuses any URL that is
 * not https on a pinned host with the default port. Redirects are never followed (`proxiedFetch`),
 * the body is capped at 1 MiB and the request at 10 s. Errors carry only the status, never the token.
 */
export async function billingGet(
  proxy: string | null,
  url: string,
  token: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<unknown> {
  const target = new URL(url);
  if (target.protocol !== "https:" || !BILLING_HOSTS.has(target.hostname) || target.port || target.username)
    throw new Error("Billing reads go only to their provider's host");
  const response = await proxiedFetch(proxy, target.href, {
    ...(body === undefined ? {} : { method: "POST", body }),
    headers: { ...headers, Accept: "application/json", Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(BILLING_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Billing read failed (HTTP ${response.status})`);
  }
  return response.json();
}

/** A provider-named label: control and format characters refused, NFC, at most 40 units. */
export function planLabel(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 200 || hasControlCharacter(value)) return null;
  const text = truncate(wellFormed(nfc(value)).trim(), 40).trim();
  return text || null;
}

const PLAN_CODE = /^[a-z0-9][a-z0-9._-]{0,39}$/i;

const CODEX_PLAN_NAMES: Record<string, string> = { plus: "Plus", pro: "Pro", prolite: "Pro Lite" };

/** A ChatGPT plan type's name, else the type itself. */
function codexPlanName(planType: string): string | null {
  return Object.hasOwn(CODEX_PLAN_NAMES, planType) ? (CODEX_PLAN_NAMES[planType] ?? null) : planLabel(planType);
}

/**
 * ChatGPT's `/backend-api/subscriptions` reply: the renewal, a cancellation or scheduled plan
 * change, and, for an undiscounted monthly plan billed in a plain ISO currency, the plan type and
 * currency to price it in (a yearly or discounted plan's monthly list price is not its charge).
 */
export function parseCodexSubscription(
  value: unknown,
): { billing: BillingRead; planType: string | null; currency: string | null } | null {
  if (!isRecord(value) || value.is_active !== true) return null;
  const entitlement = isRecord(value.entitlement) ? value.entitlement : {};
  const renews = billingInstant(entitlement.renews_at);
  const cancels = billingInstant(entitlement.cancels_at);
  const change = isRecord(entitlement.scheduled_plan_change) ? entitlement.scheduled_plan_change : null;
  const next =
    typeof change?.plan_type === "string" && PLAN_CODE.test(change.plan_type) ? codexPlanName(change.plan_type) : null;
  const changes = next ? billingInstant(change?.changes_at) : null;
  const at = cancels ?? changes ?? renews;
  if (at === null) return null;
  const billing: BillingRead = { date: utcDate(at), estimated: false };
  if (cancels !== null) billing.ends = true;
  else if (changes !== null && next) billing.next = next;
  const planType = typeof value.plan_type === "string" && PLAN_CODE.test(value.plan_type) ? value.plan_type : null;
  const applied = entitlement.applied_discounts;
  const undiscounted =
    (entitlement.discount === undefined || entitlement.discount === null) &&
    (applied === undefined || applied === null || (Array.isArray(applied) && applied.length === 0));
  const currency =
    value.billing_period === "monthly" &&
    undiscounted &&
    typeof value.billing_currency === "string" &&
    /^[A-Z]{3}$/.test(value.billing_currency)
      ? value.billing_currency
      : null;
  return { billing, planType, currency };
}

/** A plan's monthly price, tax included, from ChatGPT's `checkout_pricing_config` reply; null when not listed. */
export function parseCodexPrice(value: unknown, planType: string, currency: string): BillingRead["price"] | null {
  if (!isRecord(value) || !isRecord(value.currency_config) || !Object.hasOwn(value.currency_config, planType))
    return null;
  const plan = value.currency_config[planType];
  const month = isRecord(plan) && isRecord(plan.month) ? plan.month : null;
  const amount = month?.amount;
  if (month?.tax !== "inclusive" || typeof amount !== "number" || !Number.isFinite(amount)) return null;
  if (amount < 0 || amount >= 1e9) return null;
  return { amount: Math.round(amount * 100) / 100, currency };
}

/** Names grok.com shows for plan codes a scheduled change names. */
const GROK_PLAN_NAMES: Record<string, string> = { "supergrok.lite": "Plus", "supergrok.heavy": "SuperGrok Heavy" };

/**
 * grok.com's `/rest/subscriptions` reply: the active paid subscription of the dominant plan, its
 * period end as the renewal, and a cancellation or scheduled change. Grok states no price.
 */
export function parseGrokSubscription(value: unknown, now = 0): BillingRead | null {
  if (!isRecord(value) || !Array.isArray(value.subscriptions)) return null;
  const dominant =
    isRecord(value.dominantPlan) && typeof value.dominantPlan.plan === "string" ? value.dominantPlan.plan : "";
  let legacy: BillingRead | null = null;
  for (const entry of value.subscriptions.slice(0, 100)) {
    if (!isRecord(entry) || entry.status !== "SUBSCRIPTION_STATUS_ACTIVE") continue;
    const end = billingInstant(entry.billingPeriodEnd);
    // The list keeps past periods; an X subscription has no period end, a legacy one no plan code.
    if (end === null || end <= now || (typeof entry.plan === "string" && entry.plan !== "" && entry.plan !== dominant))
      continue;
    const billing: BillingRead = { date: utcDate(end), estimated: false };
    if (entry.cancelAtPeriodEnd === true) billing.ends = true;
    else if (isRecord(entry.scheduledChange) && typeof entry.scheduledChange.targetPlan === "string") {
      const code = entry.scheduledChange.targetPlan;
      const next = Object.hasOwn(GROK_PLAN_NAMES, code)
        ? GROK_PLAN_NAMES[code]
        : PLAN_CODE.test(code)
          ? planLabel(code)
          : null;
      if (next) billing.next = next;
    }
    if (entry.plan) return billing;
    legacy ??= billing;
  }
  return legacy;
}

/** Match identity and billing to one login, preferring the unified binary's session. */
export function grokLogin(value: unknown): { scope: string; entry: Record<string, unknown> } | null {
  if (!isRecord(value)) return null;
  const session = value["cursor::session"];
  if (isRecord(session) && grokSessionToken(value)) return { scope: "cursor::session", entry: session };
  const entries = Object.entries(value).filter((entry): entry is [string, Record<string, unknown>] =>
    isRecord(entry[1]),
  );
  const own = entries.filter(([name]) => name.startsWith("https://auth.x.ai::"));
  let best: { scope: string; entry: Record<string, unknown>; expires: string } | null = null;
  for (const [scope, entry] of own.length ? own : entries) {
    if (![entry.key, entry.refresh_token].some((key) => typeof key === "string" && key.trim())) continue;
    const expires = typeof entry.expires_at === "string" ? entry.expires_at : "";
    if (!best || expires > best.expires || (expires === best.expires && scope < best.scope))
      best = { scope, entry, expires };
  }
  return best;
}

export function grokAccessToken(value: unknown): string | null {
  const key = grokLogin(value)?.entry.key;
  return typeof key === "string" && key.trim() && key.length <= 8192 && !/\s/.test(key.trim()) ? key.trim() : null;
}

/** The ChatGPT access token and account id of a Codex `auth.json`; null without both. */
export function codexAccessToken(value: unknown): { token: string; accountId: string } | null {
  const tokens = isRecord(value) && isRecord(value.tokens) ? value.tokens : null;
  const token = typeof tokens?.access_token === "string" ? tokens.access_token.trim() : "";
  const accountId = typeof tokens?.account_id === "string" ? tokens.account_id : "";
  if (!token || token.length > 8192 || /\s/.test(token) || !/^[A-Za-z0-9_-]{1,100}$/.test(accountId)) return null;
  return { token, accountId };
}

export const CODEX_SUBSCRIPTION_URL = "https://chatgpt.com/backend-api/subscriptions?account_id=";
export const CODEX_PRICES_URL = "https://chatgpt.com/backend-api/checkout_pricing_config/configs/";
export const GROK_SUBSCRIPTIONS_URL = "https://grok.com/rest/subscriptions";

interface PlanRead {
  plan?: string | null;
  billing: Billing | null;
}

/** ChatGPT billing: the subscription, then its plan's price when one applies. */
export async function codexBilling(proxy: string | null, auth: unknown, workspace?: string): Promise<PlanRead | null> {
  const login = codexAccessToken(auth);
  if (!login || (workspace && login.accountId.toLowerCase() !== workspace.toLowerCase())) return null;
  const headers = { "ChatGPT-Account-Id": login.accountId };
  const reply = await billingGet(
    proxy,
    CODEX_SUBSCRIPTION_URL + encodeURIComponent(login.accountId),
    login.token,
    headers,
  );
  if (!isRecord(reply)) return null;
  if (reply.is_active === false) return { billing: null, plan: null };
  if (reply.is_active !== true) return null;
  const plan = typeof reply.plan_type === "string" && PLAN_CODE.test(reply.plan_type) ? reply.plan_type : undefined;
  const read = parseCodexSubscription(reply);
  if (!read || read.billing.date < utcDate(Date.now())) return { billing: null, plan };
  if (read.planType && read.currency) {
    const prices = await billingGet(proxy, CODEX_PRICES_URL + read.currency, login.token, headers).catch(() => null);
    const price = parseCodexPrice(prices, read.planType, read.currency);
    if (price) read.billing.price = price;
  }
  return { plan, billing: billingView(read.billing) };
}

/** The plan the unified Grok Build binary reads with its Cursor session (`grok usage` shows the same plan). */
export const GROK_PLAN_INFO_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo";

/** The `cursor::session` key the unified binary writes to `auth.json`; null without one. */
export function grokSessionToken(value: unknown): string | null {
  const entry = isRecord(value) ? value["cursor::session"] : null;
  const key = isRecord(entry) && typeof entry.key === "string" ? entry.key.trim() : "";
  return key && key.length <= 8192 && !/\s/.test(key) ? key : null;
}

/** `GetPlanInfo`'s reply: `planInfo.billingCycleEnd` (Unix milliseconds as a string) is the renewal. */
export function parseGrokPlanInfo(value: unknown): BillingRead | null {
  const info = isRecord(value) && isRecord(value.planInfo) ? value.planInfo : null;
  const end =
    info && typeof info.billingCycleEnd === "string" && /^\d{12,14}$/.test(info.billingCycleEnd)
      ? billingInstant(Number(info.billingCycleEnd) / 1000)
      : null;
  return end === null ? null : { date: utcDate(end), estimated: false };
}

/**
 * Grok billing: with the unified binary's Cursor session, its plan info; else grok.com's
 * subscription list with Grok's own sign-in. `proxyFor` gives the proxy for each URL.
 */
export async function grokBilling(proxyFor: (url: string) => string | null, auth: unknown): Promise<PlanRead | null> {
  const session = grokSessionToken(auth);
  if (session) {
    const reply = await billingGet(
      proxyFor(GROK_PLAN_INFO_URL),
      GROK_PLAN_INFO_URL,
      session,
      {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
      },
      "{}",
    );
    const read = parseGrokPlanInfo(reply);
    if (!isRecord(reply) || !isRecord(reply.planInfo)) return null;
    const plan = planLabel(reply.planInfo.planName);
    return { plan: plan ?? undefined, billing: read && read.date >= utcDate(Date.now()) ? billingView(read) : null };
  }
  if (!grokLogin(auth)?.scope.startsWith("https://auth.x.ai::")) return null;
  const token = grokAccessToken(auth);
  if (!token) return null;
  const reply = await billingGet(proxyFor(GROK_SUBSCRIPTIONS_URL), GROK_SUBSCRIPTIONS_URL, token);
  if (!isRecord(reply)) return null;
  const read = parseGrokSubscription(reply, Date.now());
  const dominant = isRecord(reply.dominantPlan) ? reply.dominantPlan : null;
  const names = isRecord(dominant?.surfaceNames) ? dominant.surfaceNames : null;
  const code = dominant?.plan;
  const plan =
    planLabel(names?.SURFACE_DISPLAY) ??
    (typeof code === "string" && PLAN_CODE.test(code)
      ? Object.hasOwn(GROK_PLAN_NAMES, code)
        ? GROK_PLAN_NAMES[code]
        : code
      : undefined);
  return {
    plan: plan ?? (Array.isArray(reply.subscriptions) && !reply.subscriptions.length ? null : undefined),
    billing: read ? billingView(read) : null,
  };
}
