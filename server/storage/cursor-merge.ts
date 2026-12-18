import { basename, dirname, join } from "node:path";

/**
 * Registry records saved before Cursor merged into Grok (grok 2.0 installs `cursor-agent` as Grok
 * Build's binary, which keeps its login in `GROK_HOME`, not `XDG_CONFIG_HOME`), rewritten as Grok
 * ones. Runs on the raw JSON before validation; returns `raw` itself when nothing names Cursor, so a
 * second pass changes nothing.
 *
 * - The Cursor CLI login (`home: null`) is the Grok CLI login now: merged into `grok-main`.
 * - An added Cursor account the same person and team as a Grok account (`cursor|team|member` and
 *   `grok|team|member`, or the same email within the team) merges into it: the Grok account keeps
 *   its settings and takes the Cursor one's priority, weight, quota maximums and plan only where it
 *   has none. References to the Cursor account move to it; its home is cleaned up.
 * - Any other added Cursor account becomes a signed-out Grok account (`mergedFromCursor`, no
 *   identity) with a new home: its old one held only the Cursor login, which the merged CLI doesn't read, and the
 *   old home is cleaned up.
 */
export interface CursorMerge {
  raw: unknown;
  /** One line per account, without emails or tokens. */
  report: string[];
}

type Rec = Record<string, unknown>;

const isRec = (value: unknown): value is Rec => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const GROK_MAIN = "grok-main";

/** `team|member` of a `cursor|…` or `grok|…` identity. */
function tail(identity: unknown): string | null {
  if (typeof identity !== "string") return null;
  const at = identity.indexOf("|");
  return at > 0 ? identity.slice(at + 1) : null;
}

function team(identity: unknown): string | null {
  const rest = tail(identity);
  return rest ? (rest.split("|")[0] ?? null) : null;
}

const folded = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim().normalize("NFC").toLowerCase() : null;

function sameUser(cursor: Rec, grok: Rec): boolean {
  if (grok.home === null || grok.family !== "grok") return false;
  const cursorTail = tail(cursor.identity);
  if (cursorTail && cursorTail === tail(grok.identity)) return true;
  const email = folded(cursor.email);
  return Boolean(email) && email === folded(grok.email) && team(cursor.identity) === team(grok.identity);
}

function grokHomeFor(home: string): string {
  const name = basename(home);
  return join(dirname(home), `grok-${name.startsWith("cursor-") ? name.slice("cursor-".length) : name}`);
}

export function mergeCursorAccounts(raw: unknown, now: () => string = () => new Date().toISOString()): CursorMerge {
  if (!isRec(raw)) return { raw, report: [] };
  const accounts = Array.isArray(raw.accounts) ? raw.accounts : [];
  const named = (value: unknown) => isRec(value) && value.family === "cursor";
  const keyed = (value: unknown) => isRec(value) && Object.hasOwn(value, "cursor");
  const inRecords = (value: unknown) => isRec(value) && Object.values(value).some(named);
  if (
    !accounts.some(named) &&
    !keyed(raw.defaults) &&
    !keyed(raw.nextAgent) &&
    !inRecords(raw.sessions) &&
    !inRecords(raw.cleanup) &&
    !inRecords(raw.moves)
  )
    return { raw, report: [] };

  const state = structuredClone(raw);
  const report: string[] = [];
  const list = (Array.isArray(state.accounts) ? state.accounts : []) as unknown[];
  /** Cursor account id → the Grok account id it became part of. */
  const into = new Map<string, string>();
  const dropped = new Set<string>();
  const cleanup: Rec = isRec(state.cleanup) ? state.cleanup : {};
  const at = now();

  for (const entry of list) {
    if (!isRec(entry) || entry.family !== "cursor" || typeof entry.id !== "string") continue;
    const home = typeof entry.home === "string" ? entry.home : null;
    const target =
      home === null
        ? list.find((other) => isRec(other) && other.family === "grok" && other.home === null)
        : list.find((other) => isRec(other) && sameUser(entry, other));
    if (isRec(target) && typeof target.id === "string") {
      for (const key of ["priority", "weight", "quotaCeilings", "plan"]) {
        if ((target[key] === undefined || target[key] === null) && entry[key] !== undefined) target[key] = entry[key];
      }
      into.set(entry.id, target.id);
      dropped.add(entry.id);
      if (home !== null) cleanup[home] = { family: "grok", accountId: entry.id, why: "removed", at };
      report.push(`merged Cursor account ${entry.id} into Grok account ${target.id}`);
      continue;
    }
    entry.family = "grok";
    if (home === null) {
      // The Cursor CLI login without a Grok one: it is the Grok CLI login now.
      into.set(entry.id, GROK_MAIN);
      entry.id = GROK_MAIN;
      report.push("Cursor CLI login is now the Grok CLI login");
      continue;
    }
    entry.home = grokHomeFor(home);
    entry.signedIn = false;
    entry.mergedFromCursor = true;
    // Cursor's user ids aren't Grok's: the next Grok sign-in sets it.
    entry.identity = null;
    entry.limitedUntil = null;
    entry.limitKind = null;
    entry.limitedAt = null;
    delete entry.limitSource;
    cleanup[home] = { family: "grok", accountId: entry.id, why: "removed", at };
    report.push(`Cursor account ${entry.id} is now a Grok account and needs a Grok sign-in`);
  }

  state.accounts = list.filter((entry) => !(isRec(entry) && typeof entry.id === "string" && dropped.has(entry.id)));
  const point = (id: unknown) => (typeof id === "string" ? (into.get(id) ?? id) : id);
  for (const account of state.accounts as unknown[])
    if (isRec(account) && account.pausedFor !== undefined) account.pausedFor = point(account.pausedFor);
  if (Array.isArray(state.pausedCliLogins))
    state.pausedCliLogins = [...new Set((state.pausedCliLogins as unknown[]).map(point))];
  for (const name of ["bindings", "sessions"]) {
    const records = state[name];
    if (!isRec(records)) continue;
    for (const record of Object.values(records)) {
      if (!isRec(record)) continue;
      record.accountId = point(record.accountId);
      if (record.family === "cursor") record.family = "grok";
    }
  }
  for (const record of Object.values(cleanup)) if (isRec(record) && record.family === "cursor") record.family = "grok";
  state.cleanup = cleanup;
  if (isRec(state.moves)) {
    const moves: Rec = {};
    for (const [id, move] of Object.entries(state.moves)) {
      // A Cursor home being moved is cleaned up instead (see above).
      if (into.has(id) || (isRec(move) && move.family === "cursor")) continue;
      moves[id] = move;
    }
    state.moves = moves;
  }
  for (const name of ["defaults", "nextAgent"]) {
    const picks = state[name];
    if (!isRec(picks) || !Object.hasOwn(picks, "cursor")) continue;
    const cursor = picks.cursor;
    delete picks.cursor;
    if (picks.grok !== undefined && picks.grok !== null) continue;
    if (name === "defaults") picks.grok = point(cursor);
    else picks.grok = isRec(cursor) ? { ...cursor, accountId: point(cursor.accountId) } : cursor;
  }
  return { raw: state, report };
}
