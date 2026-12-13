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

/** Exclusive UTC deadline for an inclusive calendar date (zone-less stored dates read as UTC). */
export function codexFastExpiresAt(until: string | undefined): number {
  return until ? Date.parse(`${until}T00:00:00Z`) + 24 * 60 * 60_000 : Number.NaN;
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
  if (!until || !/^\d{4}-\d{2}-\d{2}$/.test(until)) return Number.NaN;
  if (!zone || zone === "UTC") return codexFastExpiresAt(until);
  const [y, mo, d] = until.split("-").map(Number);
  const dim = y && mo ? new Date(Date.UTC(y, mo, 0)).getUTCDate() : 0;
  if (!y || !mo || !d || mo < 1 || mo > 12 || d < 1 || d > dim) return Number.NaN;
  const end = new Date(Date.UTC(y, mo - 1, d) + 24 * 60 * 60_000);
  const wall = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
  let guess = wall;
  for (let i = 0; i < 2; i++) guess = wall - (wallOf(zone, guess) - guess);
  return guess;
}

/** Whether `now` is still within date `until` picked in `zone` (its local calendar day, else UTC). */
export function codexFastLive(until: string | undefined, zone: string | undefined, now: number): boolean {
  return now < codexFastDeadline(until, zone);
}
