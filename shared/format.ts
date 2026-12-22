import {
  type AccountView,
  type AgentRoute,
  type AzureSummary,
  type Credits,
  type Egress,
  type ExtraUsage,
  estimateApiCost,
  FAMILY_LABEL,
  type Family,
  onAnthropicApi,
  type PaceView,
  type ReopenSummary,
  type StateView,
  totalTokens,
  type UsageWindow,
  WEEK_NEARLY_USED_PERCENT,
} from "./model";
import { capitalizeFirst, fold, truncate } from "./text";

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

/** Reset time local: "18:00" today, "Fri 09:00" this week, else "Nov 4 09:00". Null once passed. */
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

/** Time to reset, Claude Code status-line style: "3h26m", "17h26m", "1d17h" from a day, "26m"
 * in the last hour. Null once passed. */
export function formatCountdown(resetsAt: string | null, now: number = Date.now()): string | null {
  if (!resetsAt) return null;
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at) || at <= now) return null;
  const minutes = Math.floor((at - now) / 60_000);
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d${hours % 24}h`;
  return hours > 0 ? `${hours}h${minutes % 60}m` : `${minutes}m`;
}

/** "5h", "7d": status-line window name (see `windowLabel`, server/providers/codex.ts). */
export function shortWindowLabel(label: string): string {
  if (label === "Weekly") return "7d";
  const [, count, unit] = /^(\d+)-(hour|day|minute)$/.exec(label) ?? [];
  return count && unit ? `${count}${unit[0]}` : label;
}

export function formatPercent(value: number): string {
  // NaN would otherwise print as "NaN%"; non-finite inputs reach here only from unvalidated provider data.
  return `${Math.round(Math.min(100, Math.max(0, value || 0)))}%`;
}

/** "57,714 ChatGPT credits left", "Unlimited…", or "…credits available" when balance unknown. */
export function formatCredits(credits: Credits): string {
  if (credits.unlimited) return "Unlimited ChatGPT credits";
  if (credits.balance === null || !(Number.isFinite(credits.balance) && credits.balance >= 0))
    return "ChatGPT credits available";
  // Rounding fractional credits down can falsely show zero.
  if (credits.balance < 1) return "Less than 1 ChatGPT credit left";
  // `String(1e21)` is exponential; locale grouping prints the full digits at any magnitude.
  const whole = Math.floor(credits.balance).toLocaleString("en-US");
  return `${whole} ChatGPT credit${whole === "1" ? "" : "s"} left`;
}

/** USD with two decimals at any magnitude ("$1e+21"/"$Infinity" from `toFixed` never print). */
export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd)) return "$0.00";
  const amount = Math.abs(usd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${usd < 0 ? "-" : ""}$${amount}`;
}

const CURRENCY_SIGNS: Record<string, string> = { USD: "$", EUR: "€", GBP: "£" };

/** An amount in minor units of `currency` (cents for USD): "$12.34", "1,234.50 CAD". */
function formatMoney(minor: number, currency: string | null): string {
  // A non-finite amount would print "Infinity"; read it as unknown (0).
  const sane = Number.isFinite(minor) ? minor : 0;
  // Round the minor amount itself to whole cents first: dividing by 100 then multiplying
  // back loses the half-cent crossing (100.5c -> $1.005 -> 100.4999…c -> "$1.00"), and
  // `toFixed` prints exponential from 1e21 dollars on ("$1e+22"). Integer cents split
  // exactly for safe integers; above 2^53 the double's own digits group correctly.
  const cents = Math.round(Math.max(0, sane));
  const amount = Number.isSafeInteger(cents)
    ? `${Math.floor(cents / 100).toLocaleString("en-US")}.${String(cents % 100).padStart(2, "0")}`
    : // Past safe integers the low cents are already lost in the double; whole dollars only.
      `${Math.trunc(cents / 100).toLocaleString("en-US")}.00`;
  const code = currency?.toUpperCase();
  const sign = code ? CURRENCY_SIGNS[code] : undefined;
  if (sign) return `${sign}${amount}`;
  return code ? `${amount} ${code}` : amount;
}

/** "Extra usage on · $37.66 left of $50.00 this month" (or "…$12.34 spent…"), bare "Extra usage on"
 * when spend unknown. `null` when off. */
export function formatExtraUsage(extra: ExtraUsage): string | null {
  if (!extra.enabled) return null;
  if (extra.spend === null || !Number.isFinite(extra.spend) || extra.spend < 0) return "Extra usage on";
  const limit = extra.limit !== null && Number.isFinite(extra.limit) && extra.limit >= 0 ? extra.limit : null;
  return limit === null
    ? `Extra usage on · ${formatMoney(extra.spend, extra.currency)} spent this month`
    : `Extra usage on · ${formatMoney(limit - extra.spend, extra.currency)} left of ${formatMoney(limit, extra.currency)} this month`;
}

/** Account-wide window ids (Claude's pair, Codex's two). Unknown windows count as narrow. */
const ACCOUNT_WINDOWS = new Set(["five_hour", "seven_day", "primary", "secondary"]);

/** Full window stops the whole account. Others cap one model/surface ("Weekly · Opus"); the rest
 * works, and a turn hitting one says so. Unknown windows count as narrow. */
export function capsAccount(window: UsageWindow): boolean {
  return ACCOUNT_WINDOWS.has(window.id);
}

/** Narrow window's model/surface, lowercase ("fable" for "Weekly · Fable", else window id):
 * the account's `modelLimits` key. */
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

/** The fullest of `windows` that limits headroom for all models (account-wide, not one model's). */
export function accountPeak(windows: readonly UsageWindow[]): UsageWindow | null {
  let peak: UsageWindow | null = null;
  for (const limit of windows) {
    if (capsAccount(limit) && (!peak || limit.usedPercent > peak.usedPercent)) peak = limit;
  }
  return peak;
}

/** The fullest of `windows`, regardless of scope. */
export function peakUsage(windows: readonly UsageWindow[]): UsageWindow | null {
  let peak: UsageWindow | null = null;
  for (const limit of windows) {
    if (!peak || limit.usedPercent > peak.usedPercent) peak = limit;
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

export function formatPlan(plan: string | null): string | null {
  if (!plan) return null;
  const known = PLAN_LABELS[fold(plan)];
  return typeof known === "string" ? known : capitalizeFirst(plan);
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

/** "Claude account" / "ChatGPT account": distinguishes same-named accounts across providers. */
export function accountTitle(family: Family): string {
  return `${FAMILY_LABEL[family]} account`;
}

/** Pill label and tooltip; while moving, names both accounts and when the move happens. */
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

/** Move outcome after `prefix`: "work is now the default · 2 agents switched · …". */
export function describeReopen(prefix: string, summary: ReopenSummary): string {
  const parts = [prefix];
  if (summary.continuedIn) parts.push(`continuing in “${summary.continuedIn.title}”`);
  if (summary.reopened.length > 0)
    parts.push(`${summary.reopened.length} agent${summary.reopened.length === 1 ? "" : "s"} switched`);
  if (summary.pending.length > 0)
    parts.push(`${summary.pending.length} still switching (their timelines will say when)`);
  if (summary.deferred.length > 0) parts.push(`${summary.deferred.length} will switch after their current turn`);
  if (summary.failed.length > 0)
    parts.push(`${summary.failed.length} couldn't be reloaded and will switch when their session next starts`);
  return parts.join(" · ");
}

/** Why moving one agent to `to` didn't happen now (button and `/account`); null when it did/will alone. */
export function moveProblem(summary: ReopenSummary, to: string): string | null {
  const failed = summary.failed[0];
  if (!failed) return null;
  return `Couldn't reload this agent onto ${to} (${failed.error.replace(/\.$/, "")}), so it moves when its session next starts.`;
}

/** Why an agent can't move onto a limited account while automatic switching is on. */
export function limitedPick(label: string, ceilingHit?: boolean): string {
  if (ceilingHit) return `${label} reached its quota maximum. Raise it in Accounts or pick another account.`;
  return `${label} is at its limit, and with automatic switching on the agent would move straight off it again. Pick another account, or mark ${label} as available again on its card in Accounts if it has room.`;
}

/** Why an agent can't move onto an account at its limit for its model (others can run there). */
export function limitedModelPick(label: string, scope: string): string {
  const name = capitalizeFirst(scope);
  return `${label} has reached its ${name} limit, so this agent's model can't run there now. Pick another account or another model.`;
}

/** Email plus organization, unless the organization merely repeats the email. */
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
  // Floor each unit: at 1h59m "2h ago" overstates.
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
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

/** The accounts a client lists: disabled CLI logins are left out while the user hides them. */
export function shownAccounts({ accounts, hideCliLogins }: Pick<StateView, "accounts" | "hideCliLogins">) {
  return hideCliLogins ? accounts.filter((account) => account.kind !== "main" || !isDisabled(account)) : accounts;
}

/** Provider reports windows (5-hour, weekly): Claude/ChatGPT subscriptions only. Not API accounts
 * (billed per use), Grok (never send windows), or Pi (CLI reports none). */
export function reportsUsage(account: Pick<AccountView, "auth" | "family">): boolean {
  return account.auth !== "api" && (account.family === "claude" || account.family === "codex");
}

/**
 * May take work unprompted: ready (or wire-compat `checking`, which contracts say to treat like
 * `ready`) and not per-use, or a paid stand-in with fallback on. Never Pi.
 */
export function canStandIn(
  account: Pick<AccountView, "status" | "auth" | "family" | "azure" | "bedrock" | "api" | "fallbackEligible">,
  paidFallback = false,
): boolean {
  return (
    (account.status === "ready" || account.status === "checking") &&
    account.family !== "pi" &&
    (account.auth !== "api" || (paidFallback && paidStandIn(account)))
  );
}

/** Qualifies as a paid stand-in: Azure, Bedrock, Anthropic-API Claude key, or OpenAI ChatGPT key. */
export function paidStandIn(
  account: Pick<AccountView, "family" | "auth" | "azure" | "bedrock" | "api" | "fallbackEligible">,
): boolean {
  if (account.fallbackEligible === false) return false;
  if (account.azure || account.bedrock) return true;
  if (account.auth !== "api" || account.api === null) return false;
  return account.family === "codex" || (account.family === "claude" && onAnthropicApi(account.api.baseUrl));
}

/** Note over unanswered state: "Showing data from 3m ago · couldn't refresh: …". */
export function staleNotice(updatedAt: number | null, error: string, now: number = Date.now()): string {
  if (updatedAt === null) return `Couldn't refresh: ${error}`;
  const age = formatAge(new Date(updatedAt).toISOString(), now);
  return `Showing data from ${age === "just now" ? "a moment ago" : age} · couldn't refresh: ${error}`;
}

/** "1,234", "56.7K", "8.90M" tokens. Rounding to 1000 of a unit shows the next unit. */
export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count < 10_000) return Math.round(count).toLocaleString("en-US");
  const units = ["K", "M", "B", "T"] as const;
  let unit = count < 1_000_000 ? 0 : count < 1_000_000_000 ? 1 : count < 1_000_000_000_000 ? 2 : 3;
  // Bounded by `units.length`: the last unit always returns (even past 1000T).
  for (let index = 0; index < units.length; index++, unit = Math.min(unit + 1, units.length - 1)) {
    const divisor = 10 ** ((unit + 1) * 3);
    const shown = count / divisor;
    const decimals = unit === 0 ? (count < 100_000 ? 1 : 0) : count < divisor * 100 ? 2 : 0;
    const text = shown.toFixed(decimals);
    // At the top unit `toFixed` switches to exponential from 1e21 shown on ("1e+296T" for
    // a corrupt 1e308 count); grouping the truncated integer keeps plain digits.
    if (unit === units.length - 1 && shown >= 1e21) return `${Math.trunc(shown).toLocaleString("en-US")}${units[unit]}`;
    if (Number(text) < 1_000 || unit === units.length - 1) return `${text}${units[unit]}`;
  }
  return "0"; // Unreachable: the last unit always returns above.
}

let utcMonthName: Intl.DateTimeFormat | undefined;

/** Paid API month on its card: tokens and price-table cost ("cost unknown" while a used model lacks a price). */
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
      : `≈ ${formatUsd(usd)} this month${complete ? "" : " (some models have no price yet)"}`;
  const uncounted = month?.uncounted ?? 0;
  const note =
    uncounted > 0
      ? `${uncounted} turn${uncounted === 1 ? "" : "s"} couldn't be counted (no session file found), so these totals are short.`
      : null;
  return { tokens, cost, note };
}

/** Pacing view in a few words (menu row). `next`: pacing picks it for the next new agent. */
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

/** Why the agent started here, in the words its list and account menu say. */
export function selectionNote(reason: AgentRoute["selectionReason"]): string | undefined {
  return reason === "weekly_reset"
    ? "Weekly reset was near"
    : reason === "weekly_room"
      ? "Week would reset unused"
      : undefined;
}
