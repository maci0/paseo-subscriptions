import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  type ApiMonth,
  ApiMonthSchema,
  type ApiPrice,
  ApiPriceSchema,
  type Plan,
  PlanSchema,
  type TokenCount,
  TokenCountSchema,
  usageMonth,
} from "../../shared/model";
import { nfc } from "../../shared/text";
import {
  fileVersion,
  keepPreviousCopyLogged,
  listDirectoryNames,
  Mutex,
  parseJson,
  readRecoverableJson,
  readText,
  snapshotsToKeep,
  timestampStamp,
  writeJsonAtomic,
  writeTextAtomic,
} from "../storage/json-file";
import { dataDir } from "../storage/paths";
import { describeError } from "../storage/redact";
import { cycleKey } from "./planning";

/**
 * Monthly token totals of the paid API accounts under ChatGPT and Claude, counted per turn from the
 * CLIs' own session files, in `$PASEO_HOME/paseo-subscriptions/data/api-usage.json`.
 * No keys, no text. The totals and per-thread/session marks cannot be rebuilt once lost (the
 * session files are gone), so each write also leaves a snapshot beside it in `backups/`: the
 * newest parseable one restores a missing/corrupt file (marks are kept as-is, so restored
 * tokens are never double-counted).
 */

/** What one Codex thread had used by the last time its tokens were counted (see `countThread`). */
const ThreadMarkSchema = TokenCountSchema.extend({ at: z.string() });

/** A set persisted as a list (`countMessages`/`noteUncounted` membership): each entry once, in first-seen order. */
function uniqueStrings(entries: string[]): string[] {
  return [...new Set(entries)];
}

/** The messages of one Claude Code session already counted (see `countMessages`). */
const MessageMarkSchema = z
  .object({ ids: z.array(z.string()).default([]), at: z.string() })
  .transform((mark) => ({ ...mark, ids: uniqueStrings(mark.ids) }));
/** Turn keys already noted uncounted per account (see `noteUncounted`): a redelivered turn-ended hook must not count twice. */
const UncountedTurnsSchema = z
  .object({ keys: z.array(z.string()).default([]), at: z.string() })
  .transform((mark) => ({ ...mark, keys: uniqueStrings(mark.keys) }));

const Ledger = z.object({
  plan: PlanSchema,
  cycle: z.string().optional(),
  spent: z.number().finite().nonnegative().default(0),
  uncounted: z.number().int().nonnegative().default(0),
});

export interface ApiUsageFile {
  plans?: Record<string, z.infer<typeof Ledger>>;
  accounts: Record<string, ApiMonth>;
  threads: Record<string, TokenCount & { at: string }>;
  /** By Claude Code session id. Missing in files written before Bedrock accounts. */
  messages?: Record<string, { ids: string[]; at: string }>;
  /** Per account, turn keys already noted uncounted, so a redelivered turn-ended hook counts once. */
  uncountedTurns?: Record<string, { keys: string[]; at: string }>;
}

type ApiUsageSnapshot = ApiUsageFile & Required<Pick<ApiUsageFile, "messages" | "uncountedTurns">>;

/**
 * How long a session's counted messages are kept. Codex threads' totals are kept for good: a thread
 * resumed without one would be charged for everything it ever used.
 */
const MARK_KEEP_MS = 62 * 24 * 60 * 60_000;
/** Message ids kept per Claude Code session: far more than one turn writes. */
const MESSAGE_IDS_KEPT = 2_000;
/** Uncounted turn keys kept per account: far more than hooks are redelivered within a month. */
const UNCOUNTED_KEYS_KEPT = 512;

const EMPTY_COUNT: TokenCount = { input: 0, cachedInput: 0, cacheWrite: 0, output: 0 };

export function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** A price table as read back from a file: entries that don't parse, or have no model name, are left out. */
export function cleanPrices(value: unknown): Record<string, ApiPrice> {
  const prices: Record<string, ApiPrice> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return prices;
  for (const [name, entry] of Object.entries(value)) {
    const model = nfc(name.trim());
    if (!model || model === "__proto__") continue;
    const parsed = ApiPriceSchema.safeParse(entry);
    if (parsed.success) prices[model] = parsed.data;
  }
  return prices;
}

function emptyMonth(now: number): ApiMonth {
  return { month: usageMonth(now), models: {}, uncounted: 0, updatedAt: null };
}

/** Adds `delta` tokens of `model` to the account's month, starting a new month (UTC) when it has turned. */
export function addApiTokens(month: ApiMonth | undefined, model: string, delta: TokenCount, now: number): ApiMonth {
  const current = month && month.month === usageMonth(now) ? structuredClone(month) : emptyMonth(now);
  accumulate(current.models, model, delta);
  current.updatedAt = new Date(now).toISOString();
  return current;
}

function accumulate(models: ApiMonth["models"], rawModel: string, delta: TokenCount): void {
  // Model names arrive from CLI payloads and session files in either NFC or NFD (macOS); keying the
  // ledger in NFC keeps one bucket per model, matching `cleanPrices` keys and `estimateApiCost` lookup.
  const model = nfc(rawModel);
  const previous = Object.hasOwn(models, model) ? models[model] : undefined;
  const entry = previous ?? EMPTY_COUNT;
  const total: TokenCount = {
    input: Math.min(Number.MAX_VALUE, entry.input + delta.input),
    cachedInput: Math.min(Number.MAX_VALUE, entry.cachedInput + delta.cachedInput),
    cacheWrite: Math.min(Number.MAX_VALUE, entry.cacheWrite + delta.cacheWrite),
    output: Math.min(Number.MAX_VALUE, entry.output + delta.output),
  };
  // Assigning `__proto__` would replace the prototype instead of adding an entry.
  if (model === "__proto__") {
    Object.defineProperty(models, model, { value: total, enumerable: true, writable: true, configurable: true });
  } else {
    models[model] = total;
  }
}

/** Notes a turn whose tokens couldn't be read, in the account's month. */
function addUncounted(month: ApiMonth | undefined, now: number): ApiMonth {
  const current = currentMonth(month, now) ?? emptyMonth(now);
  return { ...current, uncounted: current.uncounted + 1, updatedAt: new Date(now).toISOString() };
}

/** The month as it shows now: an earlier month's totals don't count any more. */
export function currentMonth(month: ApiMonth | undefined, now: number): ApiMonth | null {
  return month && month.month === usageMonth(now) ? month : null;
}

/** How much more a thread used since `previous`; all of `total` when it's new or its count went back. */
export function tokenDelta(previous: TokenCount | undefined, total: TokenCount): TokenCount {
  if (!previous || total.input < previous.input || total.output < previous.output) return { ...total };
  const input = total.input - previous.input;
  const cachedInput = Math.max(0, total.cachedInput - previous.cachedInput);
  return {
    input,
    cachedInput,
    // A mark from before Codex's cache writes were read has none: only this growth's can be new.
    cacheWrite: Math.min(Math.max(0, total.cacheWrite - previous.cacheWrite), Math.max(0, input - cachedInput)),
    output: total.output - previous.output,
  };
}

function budgetForCharge(file: ApiUsageFile, id: string, now: number) {
  const plans = file.plans;
  if (!plans) return;
  const previous = plans[id];
  if (previous?.plan.kind !== "budget") return;
  const cycle = cycleKey(previous.plan, now);
  if (previous.cycle && cycle < previous.cycle) return;
  const entry = { ...previous, plan: previous.plan, cycle };
  if (previous.cycle !== cycle) {
    entry.spent = 0;
    entry.uncounted = 0;
  }
  plans[id] = entry;
  return entry;
}

function charge(entry: ReturnType<typeof budgetForCharge>, count: TokenCount | null) {
  if (!entry) return;
  if (!count) {
    entry.uncounted++;
    return;
  }
  const rates = entry.plan;
  const input = Math.max(0, count.input - count.cachedInput - count.cacheWrite);
  // Without a rate of their own, cache writes are input, as in `estimateApiCost`.
  const cacheWrite = rates.cacheWrite || rates.input;
  // Divide each term before multiplying, like `estimateApiCost`: `tokens * rate` can overflow to
  // Infinity (then the turn counts as unmeasured) for a charge that itself fits.
  const charge =
    (input / 1_000_000) * rates.input +
    (count.cachedInput / 1_000_000) * rates.cachedInput +
    (count.cacheWrite / 1_000_000) * cacheWrite +
    (count.output / 1_000_000) * rates.output;
  // A non-finite charge (overflow) must not persist: JSON stores Infinity/NaN as null and reloads it as 0.
  const next = entry.spent + charge;
  if (Number.isFinite(next)) entry.spent = next;
  else entry.uncounted++;
}

export function planView(file: ApiUsageFile, id: string, now: number) {
  const entry = file.plans?.[id];
  if (!entry) return {};
  if (entry.plan.kind === "renewal") return { planSettings: entry.plan };
  const current = entry.cycle === cycleKey(entry.plan, now);
  return { planSettings: entry.plan, spent: current ? entry.spent : 0, uncounted: current ? entry.uncounted : 0 };
}

/** Drops the account's plan from `draft`, handing a renewal date to `heirId` (see `ApiUsageStore.leavePlan`). False without one. */
function dropPlan({ plans }: ApiUsageSnapshot, accountId: string, heirId?: string): boolean {
  const entry = plans?.[accountId];
  if (!plans || !entry) return false;
  if (heirId && entry.plan.kind === "renewal") plans[heirId] ??= entry;
  delete plans[accountId];
  return true;
}

function usagePath(): string {
  return join(dataDir(), "api-usage.json");
}

const API_USAGE_SNAPSHOT = /^api-usage-\d{4}-\d{2}-\d{2}T[\d-]+Z\.json$/;
const LEDGER_SECTIONS = ["accounts", "threads", "plans", "messages", "uncountedTurns"] as const;

export class ApiUsageStore {
  private cached: ApiUsageSnapshot | null = null;
  /** The last read or written file text, including when a read recovered from a snapshot. */
  private cachedText: string | null = null;
  /** `fileVersion` of the text in `cachedText`; unchanged version skips the full re-read below. */
  private cachedVersion: string | null = null;
  private loading: Promise<ApiUsageFile> | null = null;
  private readonly mutex = new Mutex();

  /**
   * `now` is the ledger's clock: the wall clock in production, a pinned/virtual instant in a
   * replay. It defaults every `now` parameter below and stamps snapshot names and the
   * cycle/prune decisions, so one pinned clock replays the ledger byte-for-byte. Methods keep
   * their explicit `now` overrides; production callers omit them and get this clock.
   */
  constructor(
    private readonly path: string = usagePath(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  async read(): Promise<ApiUsageFile> {
    if (this.cached) return this.cached;
    // Single flight: concurrent first readers, and an `update` started alongside one, share one
    // load. Without it, an update builds on an empty snapshot while the load is still reading,
    // and saves over the real ledger; a finishing load could likewise overwrite a saved draft.
    this.loading ??= this.load()
      .then(({ file, text, version }) => {
        this.cached = file;
        this.cachedText = text;
        this.cachedVersion = version;
        return file;
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  private async load(): Promise<{ file: ApiUsageSnapshot; text: string | null; version: string | null }> {
    const version = await fileVersion(this.path);
    const text = (await readText(this.path)) ?? null;
    let file: ApiUsageSnapshot | null = null;
    if (text !== null) {
      let raw: unknown;
      try {
        raw = parseJson(text, this.path);
      } catch {
        // Invalid JSON can be restored from a snapshot. Read errors propagate above.
      }
      file = this.parseLedger(raw);
    }
    if (!file) {
      if (text?.trim()) await keepPreviousCopyLogged(this.path, this.now);
      file = await this.newestSnapshot(join(dirname(this.path), "backups"));
    }
    return { file: file ?? { accounts: {}, threads: {}, messages: {}, uncountedTurns: {} }, text, version };
  }

  private async newestSnapshot(backups: string): Promise<ApiUsageSnapshot | null> {
    const names = (await listDirectoryNames(backups))
      .filter((name) => API_USAGE_SNAPSHOT.test(name))
      .sort()
      .reverse();
    let fallback: ApiUsageSnapshot | null = null;
    for (const name of names) {
      const file = this.parseLedger(await readRecoverableJson(join(backups, name)));
      if (!file) continue;
      // Empty or unreadable entries should not mask the last backup holding usable data.
      if (LEDGER_SECTIONS.some((key) => Object.keys(file[key] ?? {}).length > 0)) return file;
      fallback ??= file;
    }
    return fallback;
  }

  private async snapshot(draft: ApiUsageSnapshot): Promise<void> {
    const backups = join(dirname(this.path), "backups");
    // Not synced: a snapshot lost to a crash doesn't parse and is skipped, and the ledger itself is.
    await writeJsonAtomic(join(backups, `api-usage-${timestampStamp(new Date(this.now()))}.json`), draft, {
      durable: false,
    });
    const names = (await listDirectoryNames(backups)).filter((name) => API_USAGE_SNAPSHOT.test(name));
    const keep = snapshotsToKeep(names, "api-usage-".length);
    await Promise.all(names.filter((name) => !keep.has(name)).map((name) => rm(join(backups, name), { force: true })));
  }

  /** Reloads the ledger when the file changed since this instance last read or wrote it, so a
   *  write builds on the current file rather than a stale cache (as in `StateStore`). */
  private async refreshIfChangedExternally(): Promise<ApiUsageFile> {
    const cached = await this.read();
    const version = await fileVersion(this.path);
    if (version !== null && version === this.cachedVersion) return cached;
    // A missing file is not an external edit. Any other read failure stops the write, as in
    // `StateStore`: writing from the stale cache could overwrite a file never seen.
    let text: string | undefined;
    try {
      text = await readText(this.path);
    } catch (error) {
      throw new Error(`${this.path} couldn't be read; refusing to overwrite it from the cache`, { cause: error });
    }
    if (text === undefined || text === this.cachedText || !text.trim()) {
      this.cachedVersion = version;
      return cached;
    }
    let raw: unknown;
    try {
      raw = parseJson(text, this.path);
    } catch {
      // Another program changed the file and it no longer parses. Writing from the stale cache
      // would destroy the only copy of what is there, so refuse: the next cold load restores
      // the newest snapshot.
      throw new Error(`${this.path} changed externally and isn't valid JSON; refusing to overwrite it`);
    }
    const loaded = this.parseLedger(raw);
    if (!loaded) throw new Error(`${this.path} changed externally and isn't a valid ledger; refusing to overwrite it`);
    this.cached = loaded;
    this.cachedText = text;
    this.cachedVersion = version;
    return loaded;
  }

  private parseLedger(raw: unknown): ApiUsageSnapshot | null {
    if (!raw || typeof raw !== "object") return null;
    const record = raw as Record<string, unknown>;
    if (!LEDGER_SECTIONS.some((key) => Object.hasOwn(record, key))) return null;
    const file: ApiUsageSnapshot = { accounts: {}, threads: {}, messages: {}, uncountedTurns: {} };
    const put = <T>(entries: Record<string, T>, id: string, entry: T): void => {
      if (id === "__proto__")
        Object.defineProperty(entries, id, { value: entry, enumerable: true, writable: true, configurable: true });
      else entries[id] = entry;
    };
    for (const [id, value] of Object.entries((record.plans ?? {}) as Record<string, unknown>)) {
      const parsed = Ledger.safeParse(value);
      if (!parsed.success) continue;
      if (parsed.data.plan.kind === "budget") {
        try {
          cycleKey(parsed.data.plan, this.now());
        } catch {
          continue;
        }
      }
      file.plans ??= {};
      put(file.plans, id, parsed.data);
    }
    for (const [id, value] of Object.entries((record.accounts ?? {}) as Record<string, unknown>)) {
      const parsed = ApiMonthSchema.safeParse(value);
      if (parsed.success) put(file.accounts, id, parsed.data);
    }
    for (const [id, value] of Object.entries((record.threads ?? {}) as Record<string, unknown>)) {
      const parsed = ThreadMarkSchema.safeParse(value);
      if (parsed.success) put(file.threads, id, parsed.data);
    }
    for (const [id, value] of Object.entries((record.messages ?? {}) as Record<string, unknown>)) {
      const parsed = MessageMarkSchema.safeParse(value);
      if (parsed.success) put(file.messages, id, parsed.data);
    }
    for (const [id, value] of Object.entries((record.uncountedTurns ?? {}) as Record<string, unknown>)) {
      const parsed = UncountedTurnsSchema.safeParse(value);
      if (parsed.success) put(file.uncountedTurns, id, parsed.data);
    }
    return file;
  }

  private update(change: (draft: ApiUsageSnapshot) => boolean): Promise<ApiUsageFile> {
    return this.mutex.run(async () => {
      const snapshot = await this.refreshIfChangedExternally();
      // Copy individual records where they change; old readers keep the last saved snapshot.
      const draft = {
        accounts: { ...snapshot.accounts },
        threads: { ...snapshot.threads },
        messages: { ...snapshot.messages },
        uncountedTurns: { ...snapshot.uncountedTurns },
        ...(snapshot.plans && { plans: { ...snapshot.plans } }),
      };
      if (!change(draft)) return snapshot;
      const now = this.now();
      for (const [id, mark] of Object.entries(draft.messages))
        if (now - Date.parse(mark.at) > MARK_KEEP_MS) delete draft.messages[id];
      for (const [id, mark] of Object.entries(draft.uncountedTurns))
        if (now - Date.parse(mark.at) > MARK_KEEP_MS) delete draft.uncountedTurns[id];
      const text = `${JSON.stringify(draft, null, 2)}\n`;
      await writeTextAtomic(this.path, text);
      // The ledger itself is saved; a snapshot that can't be written only costs a backup.
      await this.snapshot(draft).catch((error: unknown) =>
        console.error("[Paseo Subscriptions] could not back up api-usage.json", describeError(error)),
      );
      this.cached = draft;
      this.cachedText = text;
      // Stat could see an external replacement made while the backup was saving.
      this.cachedVersion = null;
      return draft;
    });
  }

  /**
   * Counts what a Codex thread used since it was last counted, against `accountId`'s month. Each thread
   * runs on one account (an API account's can't change accounts), so its whole growth is that account's.
   */
  async countThread(
    accountId: string,
    threadId: string,
    reading: { model: string | null; total: TokenCount; inherited?: TokenCount | null },
    fallbackModel: string,
    now = this.now(),
  ): Promise<TokenCount> {
    let delta: TokenCount = EMPTY_COUNT;
    await this.update((draft) => {
      delta = tokenDelta(draft.threads[threadId] ?? reading.inherited ?? undefined, reading.total);
      charge(budgetForCharge(draft, accountId, now), delta);
      draft.threads[threadId] = { ...reading.total, at: new Date(now).toISOString() };
      if (delta.input > 0 || delta.cachedInput > 0 || delta.cacheWrite > 0 || delta.output > 0)
        draft.accounts[accountId] = addApiTokens(draft.accounts[accountId], reading.model ?? fallbackModel, delta, now);
      return true;
    });
    return delta;
  }

  /**
   * Counts a Claude Code session's messages against `accountId`'s month, each once. A Claude
   * conversation can move between accounts, so only messages of turns run on the account are passed
   * in; one already counted (Claude Code can write a message's usage on several lines, and a turn's
   * file is reread at the next) is skipped. Returns how many were new.
   */
  async countMessages(
    accountId: string,
    sessionId: string,
    messages: ReadonlyArray<{ id: string; model: string; count: TokenCount }>,
    now = this.now(),
  ): Promise<number> {
    let added = 0;
    await this.update((draft) => {
      const at = new Date(now).toISOString();
      const previousIds = draft.messages[sessionId]?.ids;
      const seen = new Set(previousIds);
      let month: ApiMonth | undefined;
      let budget: ReturnType<typeof budgetForCharge>;
      for (const message of messages) {
        if (seen.has(message.id)) continue;
        seen.add(message.id);
        if (!month) {
          const current = currentMonth(draft.accounts[accountId], now);
          month = draft.accounts[accountId] = current ? { ...current, models: { ...current.models } } : emptyMonth(now);
          month.updatedAt = at;
          budget = budgetForCharge(draft, accountId, now);
        }
        accumulate(month.models, message.model, message.count);
        charge(budget, message.count);
        added += 1;
      }
      const ids = added ? [...seen] : (previousIds ?? []);
      draft.messages[sessionId] = { ids: ids.length > MESSAGE_IDS_KEPT ? ids.slice(-MESSAGE_IDS_KEPT) : ids, at };
      return true;
    });
    return added;
  }

  /**
   * Notes one turn whose tokens couldn't be read. With a `turnKey` (agent + turn id), a redelivered
   * turn-ended hook for the same turn counts once; without one, every call counts (as before).
   */
  async noteUncounted(accountId: string, turnKey?: string, now = this.now()): Promise<boolean> {
    let noted = false;
    await this.update((draft) => {
      if (turnKey) {
        const previous = draft.uncountedTurns[accountId];
        if (previous?.keys.includes(turnKey)) return false;
        const keys = [...(previous?.keys ?? []), turnKey];
        draft.uncountedTurns[accountId] = {
          keys: keys.length > UNCOUNTED_KEYS_KEPT ? keys.slice(-UNCOUNTED_KEYS_KEPT) : keys,
          at: new Date(now).toISOString(),
        };
      }
      noted = true;
      charge(budgetForCharge(draft, accountId, now), null);
      draft.accounts[accountId] = addUncounted(draft.accounts[accountId], now);
      return true;
    });
    return noted;
  }

  async setPlan(accountId: string, plan: Plan | null) {
    const now = this.now();
    const cycle = plan?.kind === "budget" ? cycleKey(plan, now) : undefined;
    await this.update((draft) => {
      if (!plan && !draft.plans?.[accountId]) return false;
      draft.plans ??= {};
      if (!plan) delete draft.plans[accountId];
      else {
        // A new rollover can give the current cycle another key; what it has counted stays.
        const { spent = 0, uncounted = 0 } = plan.kind === "budget" ? planView(draft, accountId, now) : {};
        draft.plans[accountId] = { plan, cycle, spent, uncounted };
      }
      return true;
    });
  }

  /** Drops an account's plan. Its renewal date goes to `heirId`, which has the same subscription, unless that has a plan. */
  async leavePlan(accountId: string, heirId?: string): Promise<void> {
    await this.update((draft) => dropPlan(draft, accountId, heirId));
  }

  /** Drops a removed account's counts and plan. Its renewal date goes to `heirId`, which has the same subscription, unless that has a plan. */
  async forget(accountId: string, heirId?: string): Promise<void> {
    // The ledger's snapshots are taken after the write, so a forget would otherwise leave no
    // copy holding the removed account's totals: keep the file itself aside first, as the
    // registry and credential files do before they replace a secret.
    await keepPreviousCopyLogged(this.path, this.now);
    await this.update((draft) => {
      if (!draft.accounts[accountId] && !draft.plans?.[accountId] && !draft.uncountedTurns[accountId]) return false;
      dropPlan(draft, accountId, heirId);
      delete draft.accounts[accountId];
      delete draft.uncountedTurns[accountId];
      return true;
    });
  }
}
