import { formatResetIn, isDisabled } from "../../shared/format";
import {
  type AccountView,
  estimateApiCost,
  FIVE_HOUR_MINUTES,
  type UsageWindow,
  WEEK_MINUTES,
} from "../../shared/model";
import { inOrder } from "./card-actions";

export type AccountSort = "priority" | "room" | "reset" | "cost" | "custom";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const FRESH_READING_MS = 30 * MINUTE;

function windowMinutes(limit: UsageWindow): number | null {
  if (limit.minutes != null) return limit.minutes;
  const [label] = limit.label.split(" · ");
  if (limit.id === "five_hour" || limit.id === "primary" || label === "5-hour") return FIVE_HOUR_MINUTES;
  if (limit.id === "seven_day" || limit.id === "secondary" || label === "Weekly") return WEEK_MINUTES;
  return null;
}

/** How much of the window has gone by, in whole percent, or null when its reset or length isn't known. */
export function windowElapsed(limit: UsageWindow, now: number = Date.now()): number | null {
  const left = (Date.parse(limit.resetsAt ?? "") - now) / ((windowMinutes(limit) ?? 0) * MINUTE);
  return left > 0 && left <= 1 ? Math.round((1 - left) * 100) : null;
}

function accountCost(account: AccountView): number | null {
  // A non-finite spend (overflow through float charges, or unvalidated wire data) is unknown cost,
  // not a number the dashboard prints as "$Infinity"/"$NaN" or sorts by. Extra-usage spend is
  // minor units: round to whole cents first, as `formatMoney` does, so 100.5c reads $1.01 in both
  // places instead of $1.00 here (`100.5 / 100` is 1.0049999… and `toFixed` rounds it down).
  if (account.spent != null) return Number.isFinite(account.spent) ? account.spent : null;
  const api = account.azure ?? account.bedrock;
  if (api) {
    const cost = estimateApiCost(api.usage, api.prices);
    return cost.complete ? cost.usd : null;
  }
  const extra = account.usage?.extraUsage;
  return extra?.currency?.toUpperCase() === "USD" && extra.spend !== null && Number.isFinite(extra.spend)
    ? Math.round(Math.max(0, extra.spend)) / 100
    : null;
}

export function metrics(account: AccountView, now: number) {
  const { usage } = account;
  const cost = accountCost(account);
  const fetched = Date.parse(usage?.fetchedAt ?? "");
  const age = now - fetched;
  // A negative age is this device's clock running behind the host's, not an old reading.
  const unusable = !usage || !!usage.error || usage.cached || !Number.isFinite(age) || age > FRESH_READING_MS;
  // Pi's reading always carries an error: it reports no usage.
  let stale = !!usage && unusable && account.family !== "pi";
  let room: number | null = null;
  let reset: number | null = null;
  let forecast: string | null = null;
  let waste: string | null = null;
  let weekly: number | null = null;
  let earliestLimit = Infinity;
  let mostUnused = 19;

  if (!unusable && !account.disabled && (account.status === "ready" || account.status === "limited")) {
    for (const limit of usage.windows) {
      const at = Date.parse(limit.resetsAt ?? "");
      if (limit.resetsAt !== null && (!Number.isFinite(at) || at <= now)) {
        stale = true;
        continue;
      }
      const used = limit.usedPercent;
      if (!Number.isFinite(used) || used < 0 || used > 100) continue;
      const ceiling = account.quotaCeilings?.[limit.id] ?? 100;
      const remaining = Math.max(0, ceiling - used);
      room = Math.min(room ?? Infinity, remaining);
      if (!Number.isFinite(at)) continue;
      reset = Math.min(reset ?? Infinity, at);

      const minutes = windowMinutes(limit);
      if (
        minutes === WEEK_MINUTES &&
        account.status === "ready" &&
        account.auth === "subscription" &&
        (limit.id === "seven_day" || (account.family === "codex" && limit.minutes === WEEK_MINUTES))
      ) {
        weekly = Math.min(weekly ?? Infinity, remaining);
      }
      const duration = (minutes ?? 0) * MINUTE;
      const elapsed = fetched - (at - duration);
      if (elapsed <= 0 || elapsed >= duration) continue;

      // Use a minimum observation period to keep a burst at the start of a window from dominating.
      const burn = limit.burnPerHour;
      const rate = burn != null ? burn / 60 / MINUTE : used / Math.max(elapsed, duration / 7, 30 * MINUTE);
      const reaches = remaining > 0 && rate > 0 ? fetched + remaining / rate : Infinity;
      if (reaches < Math.min(at, earliestLimit)) {
        earliestLimit = reaches;
        const when = formatResetIn(new Date(reaches).toISOString(), now);
        forecast =
          when === "now"
            ? `${limit.label}: near limit`
            : `${limit.label}: limit\u00a0${when?.replace(/\d/, "~$&")}${burn ? ` at\u00a0${burn}%/h` : ""}`;
      }

      const unused = Math.round(ceiling - used - rate * (at - fetched));
      if (elapsed >= duration / 4 && at - now <= DAY && unused > mostUnused) {
        mostUnused = unused;
        waste = `${limit.label}: ~${unused}%\u00a0unused at\u00a0reset`;
      }
    }
  }

  if (stale) {
    room = reset = null;
    forecast = waste = null;
  }
  if (account.status === "limited" || account.ceilingHit) {
    const until = Date.parse(account.limitedUntil ?? "");
    room = 0;
    if (until > now) reset = until;
  }

  return { room, reset, cost, stale, forecast, waste, weekly: stale || account.ceilingHit ? null : weekly };
}

export interface PoolHealth {
  total: number;
  ready: number;
  limited: number;
  signedOut: number;
  disabled: number;
  earliestResetAt: string | null;
}

/** Aggregate health breakdown for a provider family's accounts. */
export function poolHealth(accounts: readonly AccountView[], now: number): PoolHealth {
  let ready = 0;
  let limited = 0;
  let signedOut = 0;
  let disabled = 0;
  let earliest = Infinity;
  for (const account of accounts) {
    if (isDisabled(account)) {
      disabled++;
      continue;
    }
    if (account.status === "signed_out") {
      signedOut++;
    } else if (account.status === "limited" || account.ceilingHit) {
      limited++;
      const at = Date.parse(account.limitedUntil ?? "");
      if (Number.isFinite(at) && at > now && at < earliest) earliest = at;
    } else if (account.status === "ready") {
      ready++;
    }
  }
  return {
    total: accounts.length,
    ready,
    limited,
    signedOut,
    disabled,
    earliestResetAt: Number.isFinite(earliest) ? new Date(earliest).toISOString() : null,
  };
}

export function sortedAccounts<T extends AccountView>(
  accounts: readonly T[],
  sort: AccountSort,
  read: (account: T) => ReturnType<typeof metrics>,
  order: string[] = [],
): T[] {
  const ordered = inOrder(accounts);
  if (sort === "custom") {
    if (!order.length) return ordered;
    const rank = new Map(order.map((id, index) => [id, index]));
    return ordered.sort((a, b) => (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length));
  }
  if (sort === "priority") return ordered;
  const direction = sort === "reset" ? 1 : -1;
  return ordered
    .map((account) => ({ account, value: read(account)[sort] }))
    .sort((a, b) => {
      if (a.value === null) return b.value === null ? 0 : 1;
      if (b.value === null) return -1;
      return direction * (a.value - b.value);
    })
    .map(({ account }) => account);
}
