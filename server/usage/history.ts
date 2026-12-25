import { z } from "zod";
import { type Usage, UsageSchema, type UsageWindow, UsageWindowSchema } from "../../shared/model";

/** Points kept per window: two days of 1-hour spacing, or the last stretch of minute polls. */
export const HISTORY_POINTS = 48;
/** Pace reads the points this far back from the newest one. */
const RECENT_MS = 3 * 60 * 60_000;
/** A pace needs at least this much observed time, so two close polls cannot extrapolate noise. */
const MIN_SPAN_MS = 15 * 60_000;
/** Reset times within this of each other are the same period (providers jitter them). */
export const SAME_PERIOD_MS = 20 * 60_000;
/** Points older than this are dropped for windows whose length is unknown. */
const MAX_AGE_MS = 31 * 24 * 60 * 60_000;
const HOUR = 60 * 60_000;

/** `[epoch ms, usedPercent]` per successful read this period, oldest first. Server-only: clients get `usageView`. */
const HistorySchema = z.array(z.tuple([z.number().finite(), z.number().min(0).max(100)])).max(HISTORY_POINTS);
/** A reading as `usage.json` stores it; files written before history load without it. */
export const StoredUsageSchema = UsageSchema.extend({
  windows: z.array(UsageWindowSchema.extend({ history: HistorySchema.optional() })),
});
type Point = [at: number, usedPercent: number];
type StoredWindow = UsageWindow & { history?: Point[] };
const historyOf = (window: UsageWindow | undefined): Point[] | undefined =>
  (window as StoredWindow | undefined)?.history;

function samePeriod(previous: UsageWindow, next: UsageWindow): boolean {
  if (previous.resetsAt === null || next.resetsAt === null) return previous.resetsAt === next.resetsAt;
  return Math.abs(Date.parse(previous.resetsAt) - Date.parse(next.resetsAt)) <= SAME_PERIOD_MS;
}

/**
 * `next` with each window's history carried over from `previous` and one point added for a
 * successful read, a cached copy included. A reset (new period, or a lower percent) starts a fresh
 * history; points before the window began, beyond `HISTORY_POINTS`, or not newer than the last one
 * are dropped.
 */
export function recordHistory(previous: Usage | undefined, next: Usage): Usage {
  const at = Date.parse(next.fetchedAt);
  const successful = next.error === null && Number.isFinite(at);
  const windows = next.windows.map((window) => {
    const before = previous?.windows.find((candidate) => candidate.id === window.id);
    const kept = historyOf(before);
    let points: Point[] = before && kept && samePeriod(before, window) ? kept.slice() : [];
    const last = points.at(-1);
    if (last && window.usedPercent < last[1]) points = [];
    const newest = points.at(-1);
    if (successful && (!newest || at > newest[0])) {
      // A flat run keeps its first and newest points only.
      const prior = points.at(-2);
      if (newest && prior && newest[1] === window.usedPercent && prior[1] === window.usedPercent) points.pop();
      points.push([at, window.usedPercent]);
    }
    const reset = Date.parse(window.resetsAt ?? "");
    const start = window.minutes != null && Number.isFinite(reset) ? reset - window.minutes * 60_000 : at - MAX_AGE_MS;
    points = points.filter((point) => !(point[0] < start)).slice(-HISTORY_POINTS);
    const { history: _, ...rest } = window as StoredWindow;
    return points.length ? { ...rest, history: points } : rest;
  });
  return { ...next, windows };
}

/**
 * Recent burn rate (percentage points per hour) and when the window reaches 100% at that pace.
 * Both are absent without two points spanning `MIN_SPAN_MS`; `runsOutAt` is null at zero pace or
 * when the window resets first.
 */
export function paceOf(window: UsageWindow): Pick<UsageWindow, "burnPerHour" | "runsOutAt"> {
  const points = historyOf(window) ?? [];
  const newest = points.at(-1);
  if (!newest) return {};
  const cutoff = newest[0] - RECENT_MS;
  const index = points.findIndex((point) => point[0] >= cutoff);
  const first = points[index];
  if (!first) return {};
  // Only the ends of a flat run are kept: one that began before the cutoff was at this percent there too.
  const span = newest[0] - (points[index - 1]?.[1] === first[1] ? cutoff : first[0]);
  if (span < MIN_SPAN_MS) return {};
  const rate = ((newest[1] - first[1]) / span) * HOUR;
  if (!Number.isFinite(rate) || rate < 0) return {};
  const burnPerHour = Math.round(rate * 10) / 10;
  if (rate === 0 || newest[1] >= 100) return { burnPerHour, runsOutAt: null };
  const out = newest[0] + ((100 - newest[1]) / rate) * HOUR;
  const reset = Date.parse(window.resetsAt ?? "");
  const runsOutAt = Number.isFinite(out) && !(out >= reset) && out < 8.64e15 ? new Date(out).toISOString() : null;
  return { burnPerHour, runsOutAt };
}

/** The reading as clients see it: pace instead of the raw history. */
export function usageView(usage: Usage | undefined): Usage | null {
  if (!usage) return null;
  return {
    ...usage,
    windows: usage.windows.map((stored) => {
      const { history, ...window } = stored as StoredWindow;
      return history ? { ...window, ...paceOf(stored) } : window;
    }),
  };
}
