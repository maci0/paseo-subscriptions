import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Usage, UsageSchema } from "../../shared/model";
import { describeError } from "../runtime/redact";
import {
  keepPreviousCopyLogged,
  listDirectoryNames,
  readJson,
  readRecoverableJson,
  snapshotsToKeep,
  writeJsonAtomic,
} from "../storage/json-file";
import { dataDir } from "../storage/paths";

/**
 * Parse a provider timestamp as an instant (epoch ms), reading a zone-less ISO date-time as UTC.
 * `Date.parse` reads a zone-less date-time in the daemon's local zone, so the same provider string
 * would reset hours early or late (and a day off across a date line) wherever the daemon runs.
 * Provider reset/expiry strings are instants (the CLI's own wire format carries `Z` when zoned);
 * only a date-time with no offset is ambiguous, and UTC is the one reading that does not move
 * with the host. Date-only strings keep `Date.parse` semantics (UTC midnight).
 */
export function parseProviderTime(text: string): number {
  const zoneless = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/.exec(text.trim());
  const at = Date.parse(zoneless ? `${zoneless[1]}T${zoneless[2]}Z` : text);
  if (!Number.isFinite(at)) return at;
  // `Date.parse` rolls an impossible calendar date into the next month (2026-02-30 parses as
  // Mar 2, 2026-04-31 as May 1) instead of failing, so a mistyped or corrupt provider date would
  // pin a reset/expiry days late rather than reading as unknown. Reject a date-time whose fields
  // do not round-trip; instants with an offset keep their written fields only after conversion.
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?/.exec(text.trim());
  if (!iso) return at;
  const [, year, month, day, hour, minute, second] = iso;
  // The written calendar day must exist in its own month (Feb 29 only in a leap year, never
  // Apr 31 or Feb 30), whatever offset follows; `Date.UTC` rolls an impossible day forward.
  const y = Number(year);
  const m = Number(month);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (m < 1 || m > 12 || Number(day) < 1 || Number(day) > daysInMonth) return Number.NaN;
  if (
    (hour !== undefined && Number(hour) > 23) ||
    (minute !== undefined && Number(minute) > 59) ||
    (second !== undefined && Number(second) > 59)
  )
    return Number.NaN;
  // With no offset (zone-less, now read as UTC, or `Z`) the written fields are the UTC fields, so
  // they must round-trip through the instant; with an offset they shift by it and were checked above.
  if (!/(?:Z|[+-]\d{2}:?\d{2})\s*$/i.test(text.trim())) {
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
    const zoned = /(?:GMT|UTC|Z|[+-]\d{2}:?\d{2})\s*$/i.test(text)
      ? text
      : /^\d{4}-\d{2}-\d{2}T/.test(text)
        ? `${text}Z`
        : `${text} GMT`;
    ms = Date.parse(zoned) - now;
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
 * The reading to show after a refresh. A failed or rate-limited refresh keeps the last windows, and
 * the CLI's own cached copy only replaces a reading it is newer than.
 */
export function mergeUsage(previous: Usage | undefined, next: Usage): Usage {
  // Antigravity reads credits separately from quota windows.
  if (next.agyCredits === undefined && previous?.agyCredits !== undefined) {
    next = { ...next, agyCredits: previous.agyCredits, agyCreditsCached: true };
  }
  if (!previous || previous.windows.length === 0) return next;
  if (next.windows.length === 0) {
    return { ...previous, error: next.error, agyCredits: next.agyCredits, agyCreditsCached: next.agyCreditsCached };
  }
  if (next.cached && Date.parse(next.fetchedAt) <= Date.parse(previous.fetchedAt)) return previous;
  // A spend read can clear extra usage with null; reads without spend keep the last value.
  if (next.extraUsage === undefined && previous.extraUsage != null) return { ...next, extraUsage: previous.extraUsage };
  return next;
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
    const parsed = UsageSchema.safeParse(value);
    if (parsed.success) readings.set(accountId, parsed.data);
    // A reading saved before a window's percent was bounded (or hand-edited) can carry a
    // value outside 0–100 once the schema rejects the whole record. Keep its in-range
    // windows: dropping only the bad window beats blanking the card for a percent the
    // provider never sent.
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (!Array.isArray(record.windows)) continue;
      const windows = record.windows.filter(
        (window) =>
          window &&
          typeof window === "object" &&
          typeof (window as { usedPercent?: unknown }).usedPercent === "number" &&
          (window as { usedPercent: number }).usedPercent >= 0 &&
          (window as { usedPercent: number }).usedPercent <= 100,
      );
      const salvaged = UsageSchema.safeParse({ ...record, windows });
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
  await writeJsonAtomic(join(backups, `usage-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), entries, {
    durable: false,
  });
  const names = (await listDirectoryNames(backups)).filter((name) => USAGE_SNAPSHOT.test(name));
  const keep = snapshotsToKeep(names, "usage-".length);
  await Promise.all(names.filter((name) => !keep.has(name)).map((name) => rm(join(backups, name), { force: true })));
}
