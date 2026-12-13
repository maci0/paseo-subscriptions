import {
  estimateApiCost,
  FAMILY_LABEL,
  onAnthropicApi,
  totalTokens,
  type AccountView,
  type PaceView,
  WEEK_NEARLY_USED_PERCENT,
  type AgentRoute,
  type AzureSummary,
  type Credits,
  type Egress,
  type ExtraUsage,
  type Family,
  type UsageWindow,
} from "./model";
import type { ReopenSummary } from "./rpc";
import { fold, truncate } from "./text";

/** "in 2h 14m", "in 3d 4h", "now". */
export function formatResetIn(resetsAt: string | null, now: number = Date.now()): string | null {
  if (!resetsAt) return null;
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at)) return null;
  const minutes = Math.round((at - now) / 60_000);
  if (minutes <= 0) return "now";
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest === 0 ? `in ${hours}h` : `in ${hours}h ${rest}m`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours === 0 ? `in ${days}d` : `in ${days}d ${restHours}h`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Reset time in local time: "18:00" today, "Fri 09:00" within the week, else "Nov 4 09:00". Null once passed. */
export function formatResetAt(resetsAt: string | null, now: number = Date.now()): string | null {
  if (!resetsAt) return null;
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at) || at <= now) return null;
  const when = new Date(Math.round(at / 60_000) * 60_000);
  const time = `${String(when.getHours()).padStart(2, "0")}:${String(when.getMinutes()).padStart(2, "0")}`;
  const today = new Date(now);
  const days =
    (Date.UTC(when.getFullYear(), when.getMonth(), when.getDate()) -
      Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) /
    86_400_000;
  if (days <= 0) return time;
  if (days < 7) return `${WEEKDAYS[when.getDay()]} ${time}`;
  return `${MONTHS[when.getMonth()]} ${when.getDate()} ${time}`;
}

/**
 * Time to reset as Claude Code's status line counts it: "3h26m", "17h26m", "1d17h" from a day on,
 * "26m" in the last hour. Null once passed.
 */
export function formatCountdown(resetsAt: string | null, now: number = Date.now()): string | null {
  if (!resetsAt) return null;
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at) || at <= now) return null;
  const minutes = Math.floor((at - now) / 60_000);
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d${hours % 24}h`;
  return hours > 0 ? `${hours}h${minutes % 60}m` : `${minutes}m`;
}

/** "5h", "7d": a window's name the way a status line writes it (see `windowLabel` in server/providers/codex.ts). */
export function shortWindowLabel(label: string): string {
  if (label === "Weekly") return "7d";
  const [, count, unit] = /^(\d+)-(hour|day|minute)$/.exec(label) ?? [];
  return count && unit ? `${count}${unit[0]}` : label;
}

export function formatPercent(value: number): string {
  // NaN would otherwise print as "NaN%"; non-finite inputs reach here only from unvalidated provider data.
  return `${Math.round(Math.min(100, Math.max(0, value || 0)))}%`;
}

/** "57,714 ChatGPT credits left", "Unlimited ChatGPT credits", or "ChatGPT credits available" when the balance isn't given. */
export function formatCredits(credits: Credits): string {
  if (credits.unlimited) return "Unlimited ChatGPT credits";
  if (credits.balance === null || !(Number.isFinite(credits.balance) && credits.balance >= 0))
    return "ChatGPT credits available";
  // Rounding fractional credits down can falsely show zero.
  if (credits.balance < 1) return "Less than 1 ChatGPT credit left";
  const whole = String(Math.floor(credits.balance)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${whole} ChatGPT credit${whole === "1" ? "" : "s"} left`;
}

const CURRENCY_SIGNS: Record<string, string> = { USD: "$", EUR: "€", GBP: "£" };

/** An amount in minor units of `currency` (cents for USD): "$12.34", "1,234.50 CAD". */
function formatMoney(minor: number, currency: string | null): string {
  // A non-finite amount would print "Infinity"; read it as unknown (0).
  const sane = Number.isFinite(minor) ? minor : 0;
  // `(x / 100).toFixed(2)` prints exponential notation from 1e21 dollars on ("$1e+22").
  // Below that, round to whole cents first so grouping works at any magnitude.
  const dollars = Math.max(0, sane) / 100;
  const amount =
    dollars < 1e21
      ? (Math.round(dollars * 100) / 100).toFixed(2).replace(/\B(?=(?:\d{3})+\.)/g, ",")
      : `${Math.trunc(dollars).toLocaleString("en-US")}.00`;
  const code = currency?.toUpperCase();
  const sign = code ? CURRENCY_SIGNS[code] : undefined;
  if (sign) return `${sign}${amount}`;
  return code ? `${amount} ${code}` : amount;
}

/**
 * "Extra usage on · $37.66 left of $50.00 this month", "Extra usage on · $12.34 spent this month", or
 * "Extra usage on" when spend is unknown. `null` when off.
 */
export function formatExtraUsage(extra: ExtraUsage): string | null {
  if (!extra.enabled) return null;
  if (extra.spend === null || !Number.isFinite(extra.spend) || extra.spend < 0) return "Extra usage on";
  const limit = extra.limit !== null && Number.isFinite(extra.limit) && extra.limit >= 0 ? extra.limit : null;
  return limit === null
    ? `Extra usage on · ${formatMoney(extra.spend, extra.currency)} spent this month`
    : `Extra usage on · ${formatMoney(limit - extra.spend, extra.currency)} left of ${formatMoney(limit, extra.currency)} this month`;
}

/** Claude's 5-hour and weekly windows, and Codex's two (see `parseUsage`, `parseRateLimits`). */
const ACCOUNT_WINDOWS = new Set(["five_hour", "seven_day", "primary", "secondary"]);

/**
 * Whether a full window stops the whole account. Others cap one model or surface (Claude's
 * "Weekly · Opus"): the rest still works, and a turn that hits one says so. Unknown windows count as narrow.
 */
export function capsAccount(window: UsageWindow): boolean {
  return ACCOUNT_WINDOWS.has(window.id);
}

/** A narrow window's model or surface, lowercase ("fable" for "Weekly · Fable", else the window id): the account's `modelLimits` key. */
export function windowScope(window: UsageWindow): string {
  if (window.id.startsWith("agy-")) {
    return window.id
      .slice(4)
      .replace(/-(weekly|5-hour)$/, "")
      .replace(/-models$/, "")
      .replace(/^claude-(and-)?gpt$/, "claude/gpt");
  }
  const named = window.label.match(/^Weekly\s*·\s*(.+)$/i)?.[1]?.trim();
  return fold(named || window.id);
}

/** The fullest account-wide window, which limits headroom for all models. */
export function accountPeak(windows: readonly UsageWindow[]): UsageWindow | null {
  return peakUsage(windows, true);
}

/** The fullest of `windows`, regardless of scope. */
export function peakUsage(windows: readonly UsageWindow[], accountWide = false): UsageWindow | null {
  let peak: UsageWindow | null = null;
  for (const limit of windows) {
    if ((!peak || limit.usedPercent > peak.usedPercent) && (!accountWide || capsAccount(limit))) peak = limit;
  }
  return peak;
}

const PLAN_LABELS: Record<string, string> = {
  max: "Max",
  pro: "Pro",
  prolite: "Pro Lite",
  team: "Team",
  enterprise: "Enterprise",
  plus: "Plus",
  go: "Go",
  business: "Business",
  self_serve_business_prolite: "Business",
  self_serve_business_usage_based: "Business",
  enterprise_cbp_automation: "Enterprise",
  enterprise_cbp_usage_based: "Enterprise",
  ent26: "Enterprise",
  edu: "Edu",
  edu_plus: "Edu Plus",
  edu_pro: "Edu Pro",
  free: "Free",
};

/** First code point uppercased (surrogate pairs stay together); empty stays empty. */
function capitalize(text: string): string {
  if (!text) return text;
  const first = String.fromCodePoint(text.codePointAt(0) ?? 0);
  // NFC the result so `e` + combining acute uppercases to one composed `É` code point.
  return (first.toUpperCase() + text.slice(first.length)).normalize("NFC");
}

export function formatPlan(plan: string | null): string | null {
  if (!plan) return null;
  const known = PLAN_LABELS[fold(plan)];
  return typeof known === "string" ? known : capitalize(plan);
}

/** Trim the nickname to fit the composer pill. */
export function shortLabel(account: Pick<AccountView, "label">, max = 18): string {
  const label = account.label.trim();
  if (label.length <= max) return label;
  return `${truncate(label, max - 1)}…`;
}

const MOVES_WHEN: Record<NonNullable<AgentRoute["waiting"]>, string> = {
  idle: "once it's idle",
  turn: "when its current turn ends",
  background: "once the background work it left running stops",
  restart: "when its session next starts",
};

/**
 * Account button tooltip prefix and Account control name for `family`'s agents: "Claude account",
 * "ChatGPT account". Claude and ChatGPT accounts can share a name (one person on both), and Paseo
 * (0.17) doesn't share provider icons with plugins, so this is what tells them apart, also when read out.
 */
export function accountTitle(family: Family): string {
  return `${FAMILY_LABEL[family]} account`;
}

/**
 * Composer pill label and tooltip for an agent routed to `account`; the tooltip names the provider
 * first (see `accountTitle`). While the session still runs on another account, both are named so the
 * pill never claims an account not yet in use, and the tooltip says when the move happens.
 */
export function pillText(
  account: Pick<AccountView, "label" | "email" | "family">,
  running: Pick<AccountView, "label"> | null,
  waiting: AgentRoute["waiting"],
): { label: string; title: string } {
  const named = `${account.label}${account.email && account.email !== account.label ? ` (${account.email})` : ""}`;
  const title = accountTitle(account.family);
  if (!running) return { label: shortLabel(account), title: `${title}: ${named}` };
  return {
    label: `${shortLabel(running, 12)} → ${shortLabel(account, 12)}`,
    title: `${title}: ${running.label}, moving to ${named} ${MOVES_WHEN[waiting ?? "idle"]}`,
  };
}

/** What moving agents came to, after `prefix`: "work is now the default · 2 agent(s) switched · …". */
export function describeReopen(prefix: string, summary: ReopenSummary): string {
  const parts = [prefix];
  if (summary.continuedIn) parts.push(`continuing in “${summary.continuedIn.title}”`);
  if (summary.reopened.length > 0) parts.push(`${summary.reopened.length} agent(s) switched`);
  if (summary.pending.length > 0)
    parts.push(`${summary.pending.length} still switching (their timelines will say when)`);
  if (summary.deferred.length > 0) parts.push(`${summary.deferred.length} will switch after their current turn`);
  if (summary.failed.length > 0)
    parts.push(`${summary.failed.length} couldn't be reloaded and will switch when their session next starts`);
  return parts.join(" · ");
}

/** Why moving one agent to `to` didn't happen now, for its account button and `/account`; null when it did or will by itself. */
export function moveProblem(summary: ReopenSummary, to: string): string | null {
  const failed = summary.failed[0];
  if (!failed) return null;
  return `Couldn't reload this agent onto ${to} (${failed.error.replace(/\.$/, "")}), so it moves when its session next starts.`;
}

/** Why an agent can't be moved onto an account at its limit while automatic switching is on. */
export function limitedPick(label: string, ceilingHit?: boolean): string {
  if (ceilingHit) return `${label} reached its quota maximum. Raise it in Accounts or pick another account.`;
  return `${label} is at its limit, and with automatic switching on the agent would move straight off it again. Pick another account, or mark ${label} as available again on its card in Accounts if it has room.`;
}

/** Why an agent can't be moved onto an account whose limit for its model is reached, while others can run there. */
export function limitedModelPick(label: string, scope: string): string {
  const name = capitalize(scope);
  return `${label} has reached its ${name} limit, so this agent's model can't run there now. Pick another account or another model.`;
}

/** Line under an account's name: email, plus organization unless it's a personal one ("…'s Organization"), which only repeats it. */
export function accountSubtitle(account: Pick<AccountView, "email" | "organization">): string | null {
  const email = account.email;
  const organization = account.organization?.trim() || null;
  const telling =
    organization &&
    fold(organization) !== (email == null ? null : fold(email)) &&
    !/['’]s organi[sz]ation$/i.test(organization)
      ? organization
      : null;
  return email && telling ? `${email} · ${telling}` : email || telling;
}

/** "just now", "6m ago", "3h ago", "2d ago". */
export function formatAge(at: string, now: number = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(at)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  // Floor each unit: at 1h59m "2h ago" overstates, and at 1d23h59m the day count must not jump early.
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

/** Address age threshold for display. Checks run every half hour. */
const EGRESS_FRESH_MS = 60 * 60_000;

/** "IP: 203.0.113.7 (US)", with its age once that's an hour; null before the first check. */
export function egressText(egress: Egress | null, now: number = Date.now()): string | null {
  if (!egress) return null;
  if (!egress.ip) return egress.error ? "IP: couldn't check" : null;
  const old =
    egress.checkedAt && now - Date.parse(egress.checkedAt) >= EGRESS_FRESH_MS ? formatAge(egress.checkedAt, now) : null;
  const country = egress.country;
  const notes = country && old ? `${country}, ${old}` : country || old;
  return `IP: ${egress.ip}${notes ? ` (${notes})` : ""}`;
}

/** Account headroom, for example "42% of 5-hour used · resets in 2h". */
export function usageSummary(account: AccountView, now: number = Date.now()): string | null {
  if (account.status === "disabled") return "Disabled for now";
  if (account.status === "limited") {
    const reset = formatResetIn(account.limitedUntil, now);
    const status = account.ceilingHit ? "Quota maximum reached" : "Limit reached";
    return reset ? `${status} · resets ${reset}` : status;
  }
  const peak = account.usage ? peakUsage(account.usage.windows) : null;
  if (!peak) return null;
  const reset = formatResetIn(peak.resetsAt, now);
  const base = `${formatPercent(peak.usedPercent)} of ${peak.label.toLowerCase()} used`;
  return reset ? `${base} · resets ${reset}` : base;
}

/** User-disabled regardless of `status`. Older servers report this only via `status`. */
export function isDisabled(account: Pick<AccountView, "status" | "disabled">): boolean {
  return account.disabled || account.status === "disabled";
}

/**
 * The provider reports usage windows (5-hour, weekly): Claude or ChatGPT subscription accounts only.
 * Not API accounts (billed per use), Grok or Cursor (never send windows), or Pi (CLI reports none).
 */
export function reportsUsage(account: Pick<AccountView, "auth" | "family">): boolean {
  return account.auth !== "api" && (account.family === "claude" || account.family === "codex");
}

/**
 * Paseo Subscriptions may move work onto this account unprompted: ready and not billed per use, or a
 * paid stand-in (`paidStandIn`) with paid API fallback on; never Pi (its login may be an API key).
 * Client side of `canStandIn`/`isPaidStandIn` in server/routing/selection.ts, which pick where forks
 * and switches go; any other API key is used only when picked.
 */
export function canStandIn(
  account: Pick<AccountView, "status" | "auth" | "family" | "azure" | "bedrock" | "api" | "fallbackEligible">,
  paidFallback = false,
): boolean {
  return (
    account.status === "ready" &&
    account.family !== "pi" &&
    (account.auth !== "api" || (paidFallback && paidStandIn(account)))
  );
}

/**
 * Allowed to stand in by "Use paid APIs as a last resort" (server `isPaidStandIn`
 * with it on): Azure OpenAI, AWS Bedrock, Claude on an Anthropic API key or token, or ChatGPT on an
 * OpenAI API key. A key with unreadable settings counts as going elsewhere.
 */
export function paidStandIn(
  account: Pick<AccountView, "family" | "auth" | "azure" | "bedrock" | "api" | "fallbackEligible">,
): boolean {
  if (account.fallbackEligible === false) return false;
  if (account.azure || account.bedrock) return true;
  if (account.auth !== "api" || account.api === null) return false;
  return account.family === "codex" || (account.family === "claude" && onAnthropicApi(account.api.baseUrl));
}

/** The note over state the daemon stopped answering for: "Showing data from 3m ago · couldn't refresh: …". */
export function staleNotice(updatedAt: number | null, error: string, now: number = Date.now()): string {
  if (updatedAt === null) return `Couldn't refresh: ${error}`;
  const age = formatAge(new Date(updatedAt).toISOString(), now);
  return `Showing data from ${age === "just now" ? "a moment ago" : age} · couldn't refresh: ${error}`;
}

/** "1,234", "56.7K", "8.90M" tokens. A value rounding to 1000 of a unit shows as the next unit. */
export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count < 10_000) return Math.round(count).toLocaleString("en-US");
  const units = ["K", "M", "B", "T"] as const;
  let unit = count < 1_000_000 ? 0 : count < 1_000_000_000 ? 1 : count < 1_000_000_000_000 ? 2 : 3;
  for (;;) {
    const divisor = 10 ** ((unit + 1) * 3);
    const shown = count / divisor;
    const decimals = unit === 0 ? (count < 100_000 ? 1 : 0) : count < divisor * 100 ? 2 : 0;
    const text = shown.toFixed(decimals);
    if (Number(text) < 1_000 || unit === units.length - 1) return `${text}${units[unit]}`;
    unit += 1;
  }
}

let utcMonthName: Intl.DateTimeFormat | undefined;

/** A paid API account's month on its card: tokens and price-table cost ("cost unknown" until a model with tokens has a price). */
export function apiUsageLines(
  account: Pick<AzureSummary, "prices" | "usage">,
  now: number = Date.now(),
): { tokens: string; cost: string; note: string | null } {
  const month = account.usage;
  utcMonthName ??= new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });
  const name = utcMonthName.format(now);
  const total = totalTokens(month);
  const cache =
    total.cacheWrite > 0
      ? `${formatTokens(total.cachedInput)} cache read, ${formatTokens(total.cacheWrite)} cache write`
      : `${formatTokens(total.cachedInput)} cached`;
  const tokens = `${name}: ${formatTokens(total.input)} input (${cache}) · ${formatTokens(total.output)} output tokens`;
  const { usd, complete } = estimateApiCost(month, account.prices);
  const cost =
    usd === null
      ? total.input + total.output > 0
        ? "Cost unknown: add prices for its models in the account's settings"
        : "No tokens used yet this month"
      : `≈ $${usd.toFixed(usd < 10 ? 2 : 0)} this month${complete ? "" : " (some models have no price yet)"}`;
  const uncounted = month?.uncounted ?? 0;
  const note =
    uncounted > 0
      ? `${uncounted} turn${uncounted === 1 ? "" : "s"} couldn't be counted (no session file found), so these totals are short.`
      : null;
  return { tokens, cost, note };
}

/** What pacing makes of an account, in a few words for a menu row. `next`: pacing picks it for the next new agent. */
export function paceVerdict(pace: PaceView, next: boolean): string {
  if (next) return "Picks next";
  if (pace.gated) return "Held back: busy hour";
  if (pace.weeklyUsed !== null && pace.weeklyUsed >= WEEK_NEARLY_USED_PERCENT) return "Week nearly used";
  // Match the card's `describePace` status.
  if (
    pace.weeklyUsed !== null &&
    pace.weekElapsed !== null &&
    Math.round(pace.weeklyUsed + pace.pendingWeekly) > Math.round(pace.weekElapsed)
  ) {
    return "Using week fast";
  }
  return "Room to spare";
}

/** Why the agent started on its account, in the few words its list and its account button's menu say. */
export function selectionNote(reason: AgentRoute["selectionReason"]): string | undefined {
  return reason === "weekly_reset"
    ? "Weekly reset was near"
    : reason === "weekly_room"
      ? "Week would reset unused"
      : undefined;
}
