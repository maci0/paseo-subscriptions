import type { Budget } from "../../shared/model";
import { DAY_MS, localClock, localMinute } from "./local-time";

export function cycleKey(budget: Budget, now: number): string {
  const clock = localClock(budget.zone);
  const wall = localMinute(clock, now);
  const local = new Date(wall);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const hour = Number(budget.time.slice(0, 2));
  const minute = Number(budget.time.slice(3));
  const day = Math.min(budget.day, new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  const cutoff = Date.UTC(year, month, day, hour, minute);
  let cycle = wall < cutoff ? -1 : 0;
  // A rollback can repeat the cutoff, including across midnight. Start at its first occurrence.
  const next = cycle === -1 ? cutoff : budget.day === 1 ? Date.UTC(year, month + 1, 1, hour, minute) : Infinity;
  if (next - wall < DAY_MS) {
    const yesterday = Math.floor(now / 60_000) * 60_000 - DAY_MS;
    const earlierCutoff = next - (localMinute(clock, yesterday) - yesterday);
    if (earlierCutoff <= now && localMinute(clock, earlierCutoff) === next) cycle++;
  }
  return new Date(Date.UTC(year, month + cycle, 1)).toISOString().slice(0, 7);
}
