import { z } from "zod";

/** A ChatGPT account's Fast mode end date: a real YYYY-MM-DD, or empty to clear it. */
export const CodexFastUntilSchema = z.union([z.iso.date(), z.literal("")]);

/** Named zone a client picked the date in; fixed offsets freeze across DST. */
export const CodexFastZoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((zone) => {
    if (/^[+-]\d{2}/.test(zone)) return false;
    try {
      Intl.DateTimeFormat(undefined, { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  })
  .optional();

/** `[year, month, day]` of a real `YYYY-MM-DD`; null when it does not exist (never rolled over). */
function calendarDay(until: string | undefined): [number, number, number] | null {
  if (!until || !/^\d{4}-\d{2}-\d{2}$/.test(until)) return null;
  const [y = 0, mo = 0, d = 0] = until.split("-").map(Number);
  const dim = mo >= 1 && mo <= 12 ? new Date(Date.UTC(y, mo, 0)).getUTCDate() : 0;
  return y && mo && d && d <= dim ? [y, mo, d] : null;
}

/** Exclusive UTC deadline for an inclusive calendar date (zone-less stored dates read as UTC). */
export function codexFastExpiresAt(until: string | undefined): number {
  const day = calendarDay(until);
  return day ? Date.UTC(day[0], day[1] - 1, day[2]) + 24 * 60 * 60_000 : Number.NaN;
}

/** Wall-clock fields of an instant in `zone`, encoded as UTC ms for offset arithmetic. */
function wallOf(zone: string, at: number): number {
  const fields: Record<string, number> = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const part of new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at))
    if (part.type !== "literal") fields[part.type] = Number(part.value);
  return Date.UTC(
    fields.year ?? 0,
    (fields.month ?? 0) - 1,
    fields.day ?? 0,
    fields.hour ?? 0,
    fields.minute ?? 0,
    fields.second ?? 0,
  );
}

/**
 * Exclusive deadline in `zone` for an inclusive calendar date: the end of the picked day
 * there, across DST. UTC (the pre-zone meaning) when zone-less or UTC. Server scheduling.
 */
export function codexFastDeadline(until: string | undefined, zone: string | undefined): number {
  const day = calendarDay(until);
  if (!day) return Number.NaN;
  if (!zone || zone === "UTC") return codexFastExpiresAt(until);
  const [y, mo, d] = day;
  const end = new Date(Date.UTC(y, mo - 1, d) + 24 * 60 * 60_000);
  const wall = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
  let guess = wall;
  const seen = new Set<number>();
  try {
    for (let i = 0; i < 3; i++) {
      if (seen.has(guess)) break;
      seen.add(guess);
      guess = wall - (wallOf(zone, guess) - guess);
    }
    // A midnight skipped by spring-forward at 00:00 (Santiago) makes iteration oscillate and land
    // inside the picked day; the day ends at the first instant reaching the deadline wall time.
    if (wallOf(zone, guess) === wall) return guess;
    let lo = Math.min(...seen);
    let hi = Math.max(...seen);
    // Bounded: a real zone offset is within ±14h of UTC, so the answer sits within a day of
    // `wall`; stepping hourly past 48 cannot reach it (no such zone), so fail as UTC instead
    // of looping forever on a wall time a zone can never produce.
    let steps = 0;
    while (wallOf(zone, hi) < wall) {
      if (++steps > 48) return codexFastExpiresAt(until);
      hi += 3_600_000;
    }
    steps = 0;
    while (wallOf(zone, lo) >= wall) {
      if (++steps > 48) return codexFastExpiresAt(until);
      lo -= 3_600_000;
    }
    while (hi - lo > 1_000) {
      const mid = lo + Math.floor((hi - lo) / 2_000) * 1_000;
      if (wallOf(zone, mid) >= wall) hi = mid;
      else lo = mid;
    }
    return hi;
  } catch {
    // Unknown stored zone must not throw out of every Fast check: read as UTC until re-picked.
    return codexFastExpiresAt(until);
  }
}

/** Whether `now` is still within date `until` picked in `zone` (its local calendar day, else UTC). */
export function codexFastLive(until: string | undefined, zone: string | undefined, now: number): boolean {
  return now < codexFastDeadline(until, zone);
}
