import { lstat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { type AccountView, FAMILY_LABEL, type Family, isBedrockAccount } from "../../shared/model";
import type { FamilyAdapter } from "../providers/adapter";
import { moveHome } from "./homes";
import type { LauncherKind } from "./launchers";
import { homesDir, shownPath } from "./paths";
import { chooseHomesDir, homesDirFor, PLACED, type PlacedFamily, placeFor } from "./placement";
import { accountsOf, findAccount, type Move, type StateStore, type StoredAccount, type StoredState } from "./state";
import { withinTtl } from "../usage/readings";
import { PROVIDER_NAME } from "../routing/agent-snapshots";
import { describe, logLine, log } from "../runtime/service-log";
import type { HomeLogin } from "./home-cleanup";

/** Delay home moves after routing because the session may still be starting. */
const ROUTED_SETTLE_MS = 30_000;
/** Recheck immovable homes after this delay (see `FamilyAdapter.homeStays`). */
const HOME_STAYS_MS = 30 * 60_000;

/** A move of an account's home under way; once `committed`, the account uses `to`. */
interface HomeMove {
  from: string;
  to: string;
  committed: boolean;
}

/** Move deferred for intervening work on the home (see `moveAccountHome`). */
class MoveGaveWay extends Error {}

/** Registry keys for the home directory of each family. */
const HOMES_KEY = { claude: "claudeHomes", pi: "piHomes" } as const satisfies Record<PlacedFamily, keyof StoredState>;

export function currentHomesDir(state: StoredState, family: PlacedFamily) {
  return homesDirFor(family, state[HOMES_KEY[family]]);
}

export class HomePlacement {
  /** Concurrent home placement calls share one pass (see `placeHomes`). */
  private placing: Promise<void> | null = null;
  /** The move of each account's home under way now (see `moveAccountHome`). */
  private readonly moving = new Map<string, HomeMove>();
  /** Recorded moves being finished, by account (see `finishOne`). */
  private readonly finishing = new Map<string, Promise<void>>();
  /** Last completed move per account for sessions routed from earlier registry reads. */
  private readonly moved = new Map<string, { from: string; to: string }>();
  /** Home moves wait for these per-home plugin calls (see `onAccount`). */
  private readonly homeCalls = new Map<string, number>();
  /** When routing last opened a session on each account. */
  private readonly routedAt = new Map<string, number>();
  /** Pending home moves by account, with blockers or errors. */
  private readonly moveNotes = new Map<string, { waiting: string | null; error: string | null }>();
  /** Immovable account homes, reasons and check times (see `whyStays`). */
  private readonly staying = new Map<string, { home: string; why: string; at: number }>();

  constructor(
    private readonly store: StateStore,
    private readonly adapters: Record<Family, FamilyAdapter>,
    private readonly logins: ReadonlyMap<string, HomeLogin>,
    private readonly creatingHomes: ReadonlySet<string>,
    private readonly stopped: () => boolean,
    private readonly refreshLaunchers: (leaving?: readonly string[], required?: LauncherKind) => Promise<void>,
  ) {}

  get pending() {
    return this.placing;
  }

  get active() {
    return this.moving.size > 0;
  }

  isMoving(accountId: string) {
    return this.moving.has(accountId);
  }

  noteRouting(accountId: string) {
    this.routedAt.set(accountId, Date.now());
  }

  forget(accountId: string) {
    this.routedAt.delete(accountId);
    this.moved.delete(accountId);
    this.staying.delete(accountId);
    this.moveNotes.delete(accountId);
  }

  async view(state: StoredState) {
    const due = new Set((await this.dueMoves(state)).map((account) => account.id));
    return (account: StoredAccount): AccountView["moving"] => {
      const move = state.moves[account.id];
      if (!move && !due.has(account.id)) return null;
      const note = this.moveNotes.get(account.id);
      const stays = this.staying.get(account.id);
      return {
        to: shownPath(move?.to ?? currentHomesDir(state, account.family === "pi" ? "pi" : "claude")),
        waiting: note?.waiting ?? null,
        error: note?.error ?? null,
        stays: !move && stays?.home === account.home ? stays.why : null,
      };
    };
  }

  /**
   * Where an account's home is right now. A move of it that's saved is followed (the registry read
   * may be from before it); one that isn't yet is left to give way to whatever asked.
   */
  homeNow(account: StoredAccount): string | null {
    const run = this.moving.get(account.id);
    if (run?.committed && account.home === run.from) return run.to;
    const done = this.moved.get(account.id);
    if (done && account.home === done.from) return done.to;
    return account.home;
  }

  /**
   * Runs `work` on an account as it is now (see `homeNow`), counting it as a call on that home so
   * no move of it is saved under it (see `moveAccountHome`). Never waits for a move.
   */
  async onAccount<T>(accountId: string, work: (account: StoredAccount | undefined) => Promise<T>): Promise<T> {
    const stored = findAccount(await this.store.read(), accountId);
    const home = stored ? this.homeNow(stored) : null;
    const account = stored && home !== stored.home ? { ...stored, home } : stored;
    if (home) this.homeCalls.set(home, (this.homeCalls.get(home) ?? 0) + 1);
    try {
      return await work(account);
    } finally {
      if (home) {
        const left = (this.homeCalls.get(home) ?? 1) - 1;
        if (left > 0) this.homeCalls.set(home, left);
        else this.homeCalls.delete(home);
      }
    }
  }

  /**
   * Changes the folder `family`'s added accounts' homes are kept in (empty: the default,
   * `~/.claude-config` or `~/.pi-config`). New accounts go there, and the accounts in the folder it
   * replaces, or still in the plugin's `homes/`, move there one at a time as nothing runs on them (see
   * `placeHomes`). Returns the folder as shown, and how many accounts are due to move.
   */
  async setHomesDir(input: string, family: PlacedFamily): Promise<{ dir: string; moving: number }> {
    const key = HOMES_KEY[family];
    const chosen = await chooseHomesDir(input, (await this.store.read()).accounts, family);
    const updated = await this.store.update((draft) => {
      const previous = resolve(homesDirFor(family, draft[key]));
      const from = new Set(draft[key].from.map((folder) => resolve(folder)));
      from.add(previous);
      from.delete(resolve(homesDirFor(family, { dir: chosen, from: [] })));
      draft[key] = { dir: chosen, from: [...from] };
    });
    this.moveNotes.clear();
    const dir = homesDirFor(family, updated[key]);
    console.log(
      logLine(`[Paseo Subscriptions] added ${FAMILY_LABEL[family]} accounts' homes are kept in ${shownPath(dir)} now`),
    );
    void this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    const moving = (await this.dueMoves(updated)).filter(
      (account) => account.family === family && this.staying.get(account.id)?.home !== account.home,
    );
    return { dir: shownPath(dir), moving: moving.length };
  }

  /**
   * Moves added Claude and Pi accounts' homes to the folder they're kept in (see `homesDirFor`): a
   * new account's from the plugin's `homes/`, where it was set up, and every account's from a
   * folder picked before. Moves cut short (the plugin stopped halfway) are finished first. Each home
   * moves only while nothing runs on it (see `moveAccountHome`); one in use waits for a later pass,
   * and the app says why. Only families whose adapter can tell what runs on a home take part. One
   * pass at a time; a call during one gets that one.
   */
  placeHomes(): Promise<void> {
    this.placing ??= this.placePass().finally(() => {
      this.placing = null;
    });
    return this.placing;
  }

  /**
   * Completes recorded moves not active in this process (interrupted by stop) before syncing homes or
   * routing, which would recreate old dirs or open agents without sign-in. Routing skips moves already
   * saved at destination.
   */
  async finishRecordedMoves(beforeRouting = false): Promise<void> {
    const state = await this.store.read();
    // Moves of different accounts are independent (each takes its own account's lock in
    // `finishOne`); finishing them one at a time made startup sum one move per account.
    await Promise.all(
      Object.entries(state.moves)
        .filter(
          ([accountId, move]) =>
            !this.moving.has(accountId) && !(beforeRouting && findAccount(state, accountId)?.home !== move.from),
        )
        .map(([accountId, move]) =>
          this.finishOne(accountId, move).catch((error: unknown) => {
            this.moveNotes.set(accountId, { waiting: null, error: describe(error) });
            log(`could not finish moving ${move.from} to ${move.to}`, error);
          }),
        ),
    );
  }

  /** `finishMove`, once at a time per account: the pass, routing and the move itself may all ask. */
  private finishOne(accountId: string, move: Move): Promise<void> {
    let finishing = this.finishing.get(accountId);
    if (!finishing) {
      finishing = this.finishMove(accountId, move).finally(() => this.finishing.delete(accountId));
      this.finishing.set(accountId, finishing);
    }
    return finishing;
  }

  private async placePass(): Promise<void> {
    await this.finishRecordedMoves();
    const state = await this.store.read();
    const due = await this.dueMoves(state);
    for (const accountId of this.moveNotes.keys()) {
      if (!due.some((account) => account.id === accountId) && !state.moves[accountId]) this.moveNotes.delete(accountId);
    }
    for (const accountId of this.staying.keys()) {
      if (!due.some((account) => account.id === accountId)) this.staying.delete(accountId);
    }
    if (due.length === 0) return this.forgetEmptiedFolders(state);
    // Skip immovable homes, even scans, until recheck (see `whyStays`). The checks are independent
    // per account; doing them one at a time made every pass sum one wait per due home.
    const movable: typeof due = (
      await Promise.all(
        due.map(async (account) =>
          this.staying.get(account.id)?.home !== account.home || !(await this.whyStays(account)) ? account : null,
        ),
      )
    ).filter((account): account is (typeof due)[number] => account !== null);
    const inUse = new Set<string>();
    const unknown = new Set<string>();
    // Each family's scan reads every process environment; the families' scans are independent.
    await Promise.all(
      PLACED.map(async (family) => {
        const homes = movable.filter((account) => account.family === family).map((account) => account.home);
        if (homes.length === 0) return;
        try {
          const adapter = this.adapters[family];
          if (!adapter.homesInUse) throw new Error(`${PROVIDER_NAME[family]} cannot check which homes are in use`);
          for (const home of await adapter.homesInUse(homes)) inUse.add(home);
        } catch (error) {
          for (const account of movable.filter((entry) => entry.family === family)) {
            unknown.add(account.id);
            this.moveNotes.set(account.id, {
              waiting: null,
              error: `Paseo Subscriptions couldn't tell whether anything runs on it: ${describe(error)}`,
            });
          }
        }
      }),
    );
    const taken = new Set(state.accounts.flatMap((account) => (account.home ? [resolve(account.home)] : [])));
    let moved = false;
    for (const account of movable) {
      if (this.stopped()) break;
      if (unknown.has(account.id)) continue;
      const family = account.family as PlacedFamily;
      const waiting = this.moveBlocker(account, inUse);
      if (waiting) {
        this.moveNotes.set(account.id, { waiting, error: null });
        continue;
      }
      // Asked once nothing else holds it back: a home that has to stay where it is would only fail again.
      if (await this.whyStays(account)) {
        this.moveNotes.delete(account.id);
        continue;
      }
      let to: string;
      try {
        to = await placeFor(account, currentHomesDir(state, family), taken);
      } catch (error) {
        this.moveNotes.set(account.id, { waiting: null, error: describe(error) });
        log(`could not find where to move the home of ${account.label}`, error);
        continue;
      }
      taken.add(resolve(to));
      try {
        if (await this.moveAccountHome(account, to)) moved = true;
      } catch (error) {
        this.moveNotes.set(account.id, { waiting: null, error: describe(error) });
        log(`could not move the home of ${account.label} to ${shownPath(to)}`, error);
      }
    }
    if (moved)
      await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
  }

  /**
   * Added Claude and Pi accounts whose homes are due to move: a folder of their own (a link stays
   * where it points) in the plugin's `homes/` or a folder picked before, and no move of theirs under way.
   * Only families whose adapter can tell what runs on a home (the real ones; not test doubles).
   */
  private async dueMoves(state: StoredState): Promise<Array<StoredAccount & { home: string }>> {
    const candidates: Array<StoredAccount & { home: string }> = [];
    for (const family of PLACED) {
      if (!this.adapters[family].homesInUse) continue;
      const homes = state[HOMES_KEY[family]];
      const dir = resolve(homesDirFor(family, homes));
      const sources = new Set([homesDir(), ...homes.from].map((folder) => resolve(folder)));
      for (const account of accountsOf(state, family)) {
        const home = account.home;
        if (account.kind !== "managed" || !home || state.moves[account.id]) continue;
        // An AWS Bedrock account's home stays in `homes/`: removing it then deletes its bedrock.json
        // (an access key's secret) with it, rather than leaving it in a folder of the user's.
        if (account.vertex || isBedrockAccount(account)) continue;
        const folder = dirname(resolve(home));
        if (folder === dir || !sources.has(folder)) continue;
        candidates.push({ ...account, home });
      }
    }
    // The lstats are independent; doing them one at a time made every tick pay their sum.
    const checked = await Promise.all(
      candidates.map(async (account) =>
        (await lstat(account.home).catch(() => null))?.isDirectory() ? account : null,
      ),
    );
    return checked.filter((account): account is StoredAccount & { home: string } => account !== null);
  }

  /** Why an account's home can't move just now, or null if it can. */
  private moveBlocker(account: StoredAccount & { home: string }, inUse: ReadonlySet<string>): string | null {
    const { home } = account;
    if ([...this.logins.values()].some((login) => login.home === home && (!login.finishedAt || login.saving)))
      return "it's being signed in";
    if (this.creatingHomes.has(home)) return "it's being set up";
    if (inUse.has(home))
      return `${PROVIDER_NAME[account.family]} runs on it (an agent or a terminal); it moves once that stops`;
    if ((this.homeCalls.get(home) ?? 0) > 0) return "Paseo Subscriptions is working on it";
    if (withinTtl(this.routedAt.get(account.id) ?? 0, Date.now(), ROUTED_SETTLE_MS))
      return "an agent has just started on it";
    return null;
  }

  /**
   * Why an account's home has to stay where it is (see `FamilyAdapter.homeStays`), or null if it
   * can move. Once it stays, it's asked again only after `HOME_STAYS_MS`, and moves once the answer
   * changes. When asking fails, the move is tried, and says what went wrong.
   */
  private async whyStays(account: StoredAccount & { home: string }): Promise<string | null> {
    const known = this.staying.get(account.id);
    if (known?.home === account.home && withinTtl(known.at, Date.now(), HOME_STAYS_MS)) return known.why;
    const why = (await this.adapters[account.family].homeStays?.(account.home).catch(() => null)) ?? null;
    if (!why) {
      this.staying.delete(account.id);
      return null;
    }
    if (known?.home !== account.home || known.why !== why)
      console.log(
        logLine(`[Paseo Subscriptions] the home of ${account.label} stays in ${shownPath(account.home)}: ${why}`),
      );
    this.staying.set(account.id, { home: account.home, why, at: Date.now() });
    return why;
  }

  /**
   * Moves an account's home to `to`, once nothing runs on it. Nothing waits for the move: a session
   * routed to the home, or a call of the plugin's on it, while the folder is being moved makes the move
   * give way (the folder goes back, and it's tried at a later pass), and once the move is saved
   * they're given the new folder (see `homeNow`). The move is recorded first (`moves`), so one
   * cut short is finished or undone at the next pass (see `finishMove`). What the CLI keeps for the
   * home outside its folder (Claude's Keychain entry) is copied before the folder moves, and the
   * copy goes again when the move gives way. False when it had to wait after all.
   */
  private async moveAccountHome(account: StoredAccount & { home: string }, to: string): Promise<boolean> {
    const adapter = this.adapters[account.family];
    const from = account.home;
    const homesInUse = adapter.homesInUse?.bind(adapter);
    if (!homesInUse) throw new Error(`${PROVIDER_NAME[account.family]} cannot check which homes are in use`);
    const waiting = this.moveBlocker(account, await homesInUse([from]));
    if (waiting) {
      this.moveNotes.set(account.id, { waiting, error: null });
      return false;
    }
    const startedAt = Date.now();
    const move: Move = { from, to, at: new Date(startedAt).toISOString(), family: account.family };
    const run: HomeMove = { from, to, committed: false };
    this.moving.set(account.id, run);
    try {
      let reserved = false;
      await this.store.update((draft) => {
        if (findAccount(draft, account.id)?.home !== from || draft.moves[account.id]) return;
        draft.moves[account.id] = move;
        reserved = true;
      });
      if (!reserved) return false;
      let copied = false;
      try {
        await adapter.copyCredentials?.(from, to);
        copied = true;
        await moveHome(from, to, async () => {
          // Checked again once the folder is there: anything that started on it meanwhile keeps it.
          const started = (await homesInUse([from])).has(from)
            ? `${PROVIDER_NAME[account.family]} started on it (an agent or a terminal); it moves once that stops`
            : [...this.logins.values()].some((login) => login.home === from && !login.finishedAt)
              ? "it's being signed in"
              : (this.homeCalls.get(from) ?? 0) > 0
                ? "Paseo Subscriptions is working on it"
                : (this.routedAt.get(account.id) ?? 0) >= startedAt
                  ? "an agent has just started on it"
                  : null;
          if (started) throw new MoveGaveWay(started);
          run.committed = true;
          try {
            await this.store.update((draft) => {
              const target = findAccount(draft, account.id);
              if (target?.home !== from)
                throw new Error(`${account.label} was removed or changed while its home was moving`);
              target.home = to;
            });
          } catch (error) {
            run.committed = false;
            throw error;
          }
        });
      } catch (error) {
        // Still where it was: the copy of its sign-in goes, and so does the record. Otherwise the
        // record stays, for `finishMove` to sort out.
        const back = (await lstat(from).catch(() => null))?.isDirectory() && !(await lstat(to).catch(() => null));
        if (back) {
          if (copied)
            await adapter
              .dropCopiedCredentials?.(from, to)
              .catch((failure: unknown) =>
                log(`could not remove the copy of ${account.label}'s sign-in for ${to}`, failure),
              );
          await this.store
            .update((draft) => void delete draft.moves[account.id])
            .catch((failure: unknown) =>
              log(`could not clear ${account.label}'s interrupted move record; finishMove sorts it out`, failure),
            );
        }
        if (!(error instanceof MoveGaveWay)) throw error;
        this.moveNotes.set(account.id, { waiting: error.message, error: null });
        return false;
      }
      this.moved.set(account.id, { from, to });
    } finally {
      this.moving.delete(account.id);
    }
    await this.finishOne(account.id, move);
    return true;
  }

  /**
   * Completes a recorded home move:
   * - Before folder moved: drop copied sign-in and retry.
   * - After move, before save: (re)copy sign-in and save new home.
   * - Both folders exist pre-save: finish only if just the new one holds credentials
   *   (`FamilyAdapter.holdsAccount`; the old was recreated after the move), leaving the old alone.
   * - Otherwise, or if neither exists: leave unchanged and tell the user, never asking to delete the
   *   folder that holds the account.
   * - Post-save: delete old Keychain entry if new home holds sign-in, log any leftover old folder,
   *   and rewrite the launcher script before clearing the move record.
   */
  private async finishMove(accountId: string, move: Move): Promise<void> {
    const forget = () => this.store.update((draft) => void delete draft.moves[accountId]);
    let account = findAccount(await this.store.read(), accountId);
    // Records of earlier versions have no family: the account says whose home it is.
    const family = move.family ?? account?.family;
    const adapter = family ? this.adapters[family] : undefined;
    const folder = async (path: string) => (await lstat(path).catch(() => null))?.isDirectory() === true;
    const [atFrom, atTo] = [await folder(move.from), await folder(move.to)];
    if (account?.home === move.from) {
      if (atFrom && !atTo) {
        await adapter?.dropCopiedCredentials?.(move.from, move.to);
        await forget();
        return;
      }
      const holds = async (path: string) => (adapter?.holdsAccount ? adapter.holdsAccount(path) : false);
      const [holdsFrom, holdsTo] = atFrom && atTo ? [await holds(move.from), await holds(move.to)] : [false, false];
      if (atFrom && atTo && holdsTo && !holdsFrom) {
        console.log(
          logLine(
            `[Paseo Subscriptions] ${shownPath(move.from)} was made again while ${account.label} moved to ${shownPath(move.to)}, which holds its sign-in or key; finishing the move and leaving ${shownPath(move.from)} alone (delete it yourself)`,
          ),
        );
      } else if (atFrom || !atTo) {
        throw new Error(
          !atFrom
            ? `Paseo Subscriptions stopped while moving ${shownPath(move.from)} to ${shownPath(move.to)}, and neither is there now. Put one of them back, or remove ${account.label}.`
            : holdsFrom
              ? `Paseo Subscriptions stopped while copying ${shownPath(move.from)} to ${shownPath(move.to)} on another disk, and both are there now. The account still uses ${shownPath(move.from)}: delete ${shownPath(move.to)}, and the move starts again at Paseo Subscriptions' next check.`
              : `Both ${shownPath(move.from)} and ${shownPath(move.to)} are there, and neither holds ${account.label}'s sign-in or key. Delete the one you don't need, and the move is finished or started again at Paseo Subscriptions' next check. Then sign it in again, or give it its key again, from its card.`,
        );
      }
      await adapter?.copyCredentials?.(move.from, move.to);
      await this.store.update((draft) => {
        const target = findAccount(draft, accountId);
        if (target?.home === move.from) target.home = move.to;
      });
      account = findAccount(await this.store.read(), accountId);
    }
    if (account?.home === move.to) {
      // Leave the move on record until its scripts point to the new home.
      if (account.family === "claude" || account.family === "pi") await this.refreshLaunchers([], account.family);
      if (adapter?.dropOldCredentials && !(await adapter.dropOldCredentials(move.from, move.to))) {
        console.log(
          logLine(
            `[Paseo Subscriptions] kept the sign-in saved for ${shownPath(move.from)}: ${shownPath(move.to)} has none of its own`,
          ),
        );
      }
    }
    await forget();
    this.moveNotes.delete(accountId);
    if (account?.home === move.to && atFrom) {
      console.log(
        logLine(
          `[Paseo Subscriptions] ${shownPath(move.from)} is still there after ${account.label} moved to ${shownPath(move.to)}; it's an old copy, left alone (delete it yourself)`,
        ),
      );
    }
    if (account?.home === move.to)
      console.log(
        logLine(
          `[Paseo Subscriptions] moved the home of ${account.label} from ${shownPath(move.from)} to ${shownPath(move.to)}`,
        ),
      );
  }

  /** Stops moving accounts out of folders picked before once none of theirs is left there. */
  private async forgetEmptiedFolders(state: StoredState): Promise<void> {
    const used = (folder: string) =>
      state.accounts.some((account) => account.home && dirname(resolve(account.home)) === resolve(folder)) ||
      Object.values(state.moves).some((move) => dirname(resolve(move.from)) === resolve(folder));
    if (PLACED.every((family) => state[HOMES_KEY[family]].from.every(used))) return;
    await this.store.update((draft) => {
      for (const family of PLACED) draft[HOMES_KEY[family]].from = draft[HOMES_KEY[family]].from.filter(used);
    });
  }
}
