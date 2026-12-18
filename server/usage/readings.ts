import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Usage } from "../../shared/model";
import { isRecord } from "../../shared/record";
import { describeError } from "../storage/redact";
import {
  keepPreviousCopyLogged,
  listDirectoryNames,
  readJson,
  readRecoverableJson,
  snapshotsToKeep,
  timestampStamp,
  writeJsonAtomic,
} from "../storage/json-file";
import { dataDir } from "../storage/paths";
import { StoredUsageSchema } from "./history";

/**
 * Parse a provider timestamp as an instant (epoch ms), reading a zone-less ISO date-time as UTC.
 * `Date.parse` reads a zone-less date-time in the daemon's local zone, so the same provider string
 * would reset hours early or late (and a day off across a date line) wherever the daemon runs.
 * Provider reset/expiry strings are instants (the CLI's own wire format carries `Z` when zoned);
 * only a date-time with no offset is ambiguous, and UTC is the one reading that does not move
 * with the host. Date-only strings keep `Date.parse` semantics (UTC midnight).
 */
export function parseProviderTime(text: string): number {
  const trimmed = text.trim();
  const zoneless = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/.exec(trimmed);
  // V8 rejects an hour-only offset (`+02`, valid ISO 8601); expand it to `+02:00` before parsing.
  const hourOffset = /(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)([+-]\d{2})$/.exec(trimmed);
  const at = Date.parse(
    zoneless ? `${zoneless[1]}T${zoneless[2]}Z` : hourOffset ? `${trimmed.slice(0, -3)}${hourOffset[1]}:00` : trimmed,
  );
  if (!Number.isFinite(at)) return at;
  // `Date.parse` rolls an impossible calendar date into the next month (2026-02-30 parses as
  // Mar 2, 2026-04-31 as May 1) instead of failing, so a mistyped or corrupt provider date would
  // pin a reset/expiry days late rather than reading as unknown. Reject a date-time whose fields
  // do not round-trip; instants with an offset keep their written fields only after conversion.
  // An hour-only offset (`+02`) is valid ISO 8601 but V8 rejects it, so normalize it first.
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?/.exec(text.trim());
  if (!iso) return at;
  const [, year, month, day, hour, minute, second] = iso;
  // The written calendar day must exist in its own month (Feb 29 only in a leap year, never
  // Apr 31 or Feb 30), whatever offset follows; `Date.UTC` rolls an impossible day forward.
  const y = Number(year);
  const m = Number(month);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (m < 1 || m > 12 || Number(day) < 1 || Number(day) > daysInMonth) return Number.NaN;
  // Hour 24 is ISO end-of-day midnight only at exactly 24:00 with no nonzero seconds.
  const endOfDay = hour === "24" && minute === "00" && (second === undefined || /^0+(?:\.0+)?$/.test(second));
  if (
    (hour !== undefined && Number(hour) > 23 && !endOfDay) ||
    (minute !== undefined && Number(minute) > 59) ||
    (second !== undefined && Number(second) > 59)
  )
    return Number.NaN;
  // With no offset (zone-less, now read as UTC, or `Z`) the written fields are the UTC fields, so
  // they must round-trip through the instant; with an offset they shift by it and were checked above.
  if (!endOfDay && !/(?:Z|[+-]\d{2}(?::?\d{2})?)\s*$/i.test(text.trim())) {
    const fields = new Date(at).toISOString();
    if (
      fields.slice(0, 4) !== year ||
      fields.slice(5, 7) !== month ||
      fields.slice(8, 10) !== day ||
      (hour !== undefined && fields.slice(11, 13) !== hour) ||
      (minute !== undefined && fields.slice(14, 16) !== minute) ||
      (second !== undefined && fields.slice(17, 19) !== second)
    )
      return Number.NaN;
  }
  return at;
}

/**
 * Whether a wall-clock-stamped in-memory entry is still within its TTL. A backward clock step
 * (NTP correction, manual change) makes the elapsed time negative, which reads as fresh forever
 * for a short cache; freshness therefore requires a non-negative elapsed time below the TTL.
 */
export function withinTtl(at: number, now: number, ttlMs: number): boolean {
  const elapsed = now - at;
  return elapsed >= 0 && elapsed < ttlMs;
}

/**
 * Elapsed wall-clock ms since `at`, never negative. A backward step (NTP correction, manual
 * change) would otherwise read as "not yet due" for spacing checks (`elapsed >= spacing` stays
 * false for the step) or as fresh-forever for recency checks (`elapsed < window` stays true).
 * Clamping to zero keeps both reading as "just happened": spacing waits out its interval from
 * the step, and recency expires at the step instead of living through it. Persisted stamps (a
 * reading's `fetchedAt`, a limit's `limitedAt`) keep the plain comparison: there both sides are
 * wall-clock instants, and a negative age means the step already passed the event — settled, not
 * fresh — which the direct comparison already gives.
 */
export function elapsedMs(at: number, now: number): number {
  const elapsed = now - at;
  return Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0;
}

/** How close a limit notice's reset time must be to a window's for that window to be the full one. */
const MATCH_MS = 20 * 60_000;

/** How long to wait after the provider asks us to slow down (HTTP 429), from its `Retry-After`. */
export function retryDelayMs(retryAfter: string | null, now: number = Date.now()): number {
  const fallback = 2 * 60_000;
  const text = retryAfter?.trim();
  if (!text) return fallback;
  // Delay-seconds is digits only (RFC 9110); anything else is a date, which is GMT by definition,
  // so a zone-less date must not be read in the daemon's local zone.
  const seconds = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : Number.NaN;
  let ms = seconds * 1_000;
  if (!Number.isFinite(ms)) {
    // A zone-less date is GMT (dates are only used for Retry-After, which is GMT by definition);
    // engines reject "GMT" appended to an ISO time, so append it only to the HTTP-date shape.
    const hourOffset = /(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)([+-]\d{2})$/.exec(text);
    const hasOffset = /(?:GMT|UTC|Z|[+-]\d{2}(?::?\d{2})?)\s*$/i.test(text);
    const zoned = hasOffset
      ? hourOffset
        ? `${text.slice(0, -3)}${hourOffset[1]}:00`
        : text
      : /^\d{4}-\d{2}-\d{2}T/.test(text)
        ? `${text}Z`
        : `${text} GMT`;
    // V8 rolls an impossible calendar day into the next month (Feb 30 -> Mar 2) instead of
    // failing, which would clamp to a 30-minute wait; an impossible date reads as unknown.
    const httpDate = /^(?:[A-Za-z]{3},\s*)?(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?/.exec(
      text,
    );
    const isoDate = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(text);
    const months: Record<string, number> = {
      jan: 1,
      feb: 2,
      mar: 3,
      apr: 4,
      may: 5,
      jun: 6,
      jul: 7,
      aug: 8,
      sep: 9,
      oct: 10,
      nov: 11,
      dec: 12,
    };
    const fields = httpDate
      ? {
          year: Number(httpDate[3] ?? 0),
          month: months[(httpDate[2] ?? "").toLowerCase()] ?? 0,
          day: Number(httpDate[1] ?? 0),
          hour: Number(httpDate[4] ?? 0),
          minute: Number(httpDate[5] ?? 0),
          second: httpDate[6] === undefined ? 0 : Number(httpDate[6]),
        }
      : isoDate
        ? {
            year: Number(isoDate[1]),
            month: Number(isoDate[2]),
            day: Number(isoDate[3]),
            hour: isoDate[4] === undefined ? 0 : Number(isoDate[4]),
            minute: isoDate[5] === undefined ? 0 : Number(isoDate[5]),
            second: isoDate[6] === undefined ? 0 : Number(isoDate[6]),
          }
        : null;
    const impossible =
      fields !== null &&
      (fields.month < 1 ||
        fields.month > 12 ||
        fields.day < 1 ||
        fields.day > new Date(Date.UTC(fields.year, fields.month, 0)).getUTCDate() ||
        fields.hour > 23 ||
        fields.minute > 59 ||
        fields.second > 59);
    ms = impossible ? Number.NaN : Date.parse(zoned) - now;
  }
  if (!Number.isFinite(ms)) return fallback;
  return Math.min(30 * 60_000, Math.max(30_000, ms));
}

/**
 * The reading with the limit notice's window shown as full, since the notice is the freshest word
 * on usage. That window is the one resetting when the notice says; when several do, the fullest.
 */
export function showLimit(usage: Usage, resetsAt: string | null): Usage {
  const at = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  if (!Number.isFinite(at)) return usage;
  let match = -1;
  for (const [index, window] of usage.windows.entries()) {
    const distance = window.resetsAt ? Math.abs(Date.parse(window.resetsAt) - at) : Infinity;
    const previous = usage.windows[match];
    if (distance <= MATCH_MS && (!previous || window.usedPercent > previous.usedPercent)) match = index;
  }
  const window = usage.windows[match];
  if (!window || window.usedPercent >= 100) return usage;
  const windows = usage.windows.slice();
  windows[match] = { ...window, usedPercent: 100 };
  return { ...usage, windows };
}

/**
 * Keep the last windows on partial or failed reads. Only a live partial read can replace reset
 * and credit metadata, and a cached copy replaces windows only when it is newer.
 */
export function mergeUsage(previous: Usage | undefined, next: Usage, retrying = false): Usage {
  // Antigravity reads credits separately from quota windows.
  if (next.agyCredits === undefined && previous?.agyCredits !== undefined) {
    next = { ...next, agyCredits: previous.agyCredits, agyCreditsCached: true };
  }
  if (!previous) return next;
  // A spend read can clear extra usage with null; reads without spend keep the last value.
  const extraUsage = next.extraUsage === undefined ? previous.extraUsage : next.extraUsage;
  if (next.windows.length === 0) {
    const live = !retrying && !next.cached && next.error === null;
    if (!live || previous.windows.length > 0) {
      return {
        ...(live ? next : previous),
        windows: previous.windows,
        fetchedAt: previous.fetchedAt,
        cached: previous.cached,
        error: next.error,
        agyCredits: next.agyCredits,
        agyCreditsCached: next.agyCreditsCached,
        extraUsage,
      };
    }
  } else if (previous.windows.length && next.cached && Date.parse(next.fetchedAt) <= Date.parse(previous.fetchedAt)) {
    return previous;
  }
  return extraUsage === next.extraUsage ? next : { ...next, extraUsage };
}

/**
 * A window in the reading has already reset, so its numbers are out of date. An idle account's
 * sign-in can expire while it sits full, and only a renewed sign-in reads it again.
 */
export function pastReset(usage: Usage | undefined, now: number): boolean {
  return Boolean(usage?.windows.some((window) => window.resetsAt && Date.parse(window.resetsAt) <= now));
}

function usagePath(): string {
  return join(dataDir(), "usage.json");
}

const USAGE_SNAPSHOT = /^usage-\d{4}-\d{2}-\d{2}T[\d-]+Z\.json$/;

function parseReadings(saved: unknown): Map<string, Usage> {
  const readings = new Map<string, Usage>();
  if (!saved || typeof saved !== "object") return readings;
  for (const [accountId, value] of Object.entries(saved)) {
    const parsed = StoredUsageSchema.safeParse(value);
    if (parsed.success) readings.set(accountId, parsed.data);
    // A reading saved before a window's percent was bounded (or hand-edited) can carry a
    // value outside 0–100 once the schema rejects the whole record. Keep its in-range
    // windows: dropping only the bad window beats blanking the card for a percent the
    // provider never sent.
    else if (isRecord(value)) {
      const record = value;
      if (!Array.isArray(record.windows)) continue;
      const windows = record.windows.filter(
        (window) =>
          window &&
          typeof window === "object" &&
          typeof (window as { usedPercent?: unknown }).usedPercent === "number" &&
          (window as { usedPercent: number }).usedPercent >= 0 &&
          (window as { usedPercent: number }).usedPercent <= 100,
      );
      const salvaged = StoredUsageSchema.safeParse({ ...record, windows });
      if (salvaged.success) readings.set(accountId, salvaged.data);
    }
  }
  return readings;
}

/** Each account's last reading, as `saveReadings` left it, so a reload never blanks the cards. */
export async function loadReadings(path: string = usagePath()): Promise<Map<string, Usage>> {
  let saved: unknown;
  try {
    saved = await readJson(path);
  } catch (error) {
    // A corrupt file (not valid JSON, so no fs error code) restores from the newest snapshot
    // below. A read failure other than a missing file (ENOENT handled in readJson) propagates:
    // the caller seeded `this.usage` from these, and treating a broken file as empty would
    // blank the cards.
    if ((error as NodeJS.ErrnoException).code !== undefined) throw error;
  }
  // A valid object file wins even when empty: an identity change deleting the last reading saves
  // `{}`, and falling back to snapshots would resurrect it — including when every entry present is
  // unreadable. Only a missing/corrupt/non-object file falls back.
  if (saved && typeof saved === "object" && !Array.isArray(saved)) return parseReadings(saved);
  const readings = new Map<string, Usage>();
  // A missing/corrupt file restores from the newest snapshot rather than blanking every card.
  // The damaged file is kept aside first (as the registry's and ledger's are), so the next
  // save over it never destroys its only copy; `keepPreviousCopy` is a no-op when it's missing.
  const backups = join(dirname(path), "backups");
  const names = (await listDirectoryNames(backups))
    .filter((name) => USAGE_SNAPSHOT.test(name))
    .sort()
    .reverse();
  for (const name of names) {
    const fromSnapshot = parseReadings(await readRecoverableJson(join(backups, name)));
    if (fromSnapshot.size) {
      await keepPreviousCopyLogged(path);
      return fromSnapshot;
    }
  }
  return readings;
}

export async function saveReadings(readings: ReadonlyMap<string, Usage>): Promise<void> {
  const path = usagePath();
  // Materialize once: the caller may mutate the map while the writes below await, and the file and
  // its snapshot must hold the same readings.
  const entries = Object.fromEntries(readings);
  await writeJsonAtomic(path, entries);
  // The readings themselves are saved; a snapshot that can't be written only costs a backup.
  await snapshotReadings(path, entries).catch((error: unknown) =>
    console.error("[Paseo Subscriptions] could not back up usage.json", describeError(error)),
  );
}

async function snapshotReadings(path: string, entries: Record<string, Usage>): Promise<void> {
  const backups = join(dirname(path), "backups");
  // An empty save must not leave older snapshots behind to resurrect deleted readings on a later
  // missing/corrupt restore.
  if (Object.keys(entries).length === 0) {
    const names = (await listDirectoryNames(backups)).filter((name) => USAGE_SNAPSHOT.test(name));
    await Promise.all(names.map((name) => rm(join(backups, name), { force: true })));
    return;
  }
  // Not synced: a snapshot lost to a crash doesn't parse and is skipped, and usage.json itself is.
  await writeJsonAtomic(join(backups, `usage-${timestampStamp(new Date())}.json`), entries, { durable: false });
  const names = (await listDirectoryNames(backups)).filter((name) => USAGE_SNAPSHOT.test(name));
  const keep = snapshotsToKeep(names, "usage-".length);
  await Promise.all(names.filter((name) => !keep.has(name)).map((name) => rm(join(backups, name), { force: true })));
}
