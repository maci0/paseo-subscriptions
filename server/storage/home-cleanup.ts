import { isAbsolute } from "node:path";
import type { Family } from "../../shared/model";
import type { FamilyAdapter } from "../providers/adapter";
import { isAzureHome, isBedrockHome } from "./account-files";
import { removeBrowserProfileDir } from "./browser-profiles";
import { isAccountHome, removeHome } from "./homes";
import { isOwnHome, reachesCliHome, shownPath } from "./paths";
import type { Cleanup, StateStore, StoredState } from "./state";
import { withinTtl } from "../usage/readings";
import { type PaseoApi, lookUpAgent } from "../routing/agent-snapshots";
import { logLine, log } from "../runtime/service-log";

export const LOGIN_GRACE_MS = 3_000;
/** Failed home sign-out or sign-in check passes allowed before cleanup gives up. */
const CLEANUP_TRIES = 3;

export interface HomeLogin {
  /** CLI credential home. Null for the CLI login. */
  home: string | null;
  finishedAt: number | null;
  /** The registry write keeps the home in use until it finishes. */
  saving: boolean;
}

export class HomeCleanup {
  private readonly cleanupFailures = new Map<string, number>();

  constructor(
    private readonly store: StateStore,
    private readonly adapters: Record<Family, FamilyAdapter>,
    private readonly logins: ReadonlyMap<string, HomeLogin>,
    private readonly creatingHomes: ReadonlySet<string>,
  ) {}

  async run(paseo: PaseoApi): Promise<void> {
    const state = await this.store.read();
    if (!Object.keys(state.cleanup).length) return;
    const owned = new Set(state.accounts.map((account) => account.home));
    const busy = new Set<string>();
    for (const login of this.logins.values()) {
      const active = !login.finishedAt || login.saving || withinTtl(login.finishedAt, Date.now(), LOGIN_GRACE_MS);
      if (active && login.home) busy.add(login.home);
    }
    for (const home of this.creatingHomes) busy.add(home);
    for (const [home, entry] of Object.entries(state.cleanup)) {
      if (busy.has(home)) continue;
      // Malformed sign-out-only requests are rejected, never fall through to managed cleanup.
      // Removed accounts in user folders are signed out, not deleted. Managed cleanup requires a
      // plugin-created folder in homes/. CLI homes are rejected in both cases, even hand-edited
      // entries, to protect the CLI login and its Keychain entry.
      const eligible = entry.signOutOnly
        ? entry.why === "removed" && isAbsolute(home)
        : isAccountHome(home, entry.family) && (await isOwnHome(home));
      if (!eligible || (await reachesCliHome(home))) {
        await this.store.update((draft) => {
          delete draft.cleanup[home];
        });
        console.error(logLine(`[Paseo Subscriptions] left ${shownPath(home)} alone: unsafe cleanup entry`));
        continue;
      }
      if (owned.has(home)) {
        // An account uses it again (put back manually, say), so it's never signed out from under it.
        await this.store.update((draft) => {
          if (draft.accounts.some((account) => account.home === home)) delete draft.cleanup[home];
        });
        continue;
      }
      await this.cleanUpHome(paseo, home, entry, state).catch((error: unknown) =>
        log(`cleaning up ${shownPath(home)} failed`, error),
      );
    }
  }

  private async cleanUpHome(paseo: PaseoApi, home: string, entry: Cleanup, state: StoredState): Promise<void> {
    const users = Object.entries(state.sessions)
      .filter(([, session]) => session.accountId === entry.accountId)
      .map(([agentId]) => agentId);
    // The lookups are independent; doing them one at a time made cleanup pay their sum.
    // A failed lookup (a thrown failure here) proves nothing about the agent, so it holds
    // the home like a live one; only a clean null (agent gone) lets deletion proceed. The
    // first thrown failure is logged after every lookup settles, not skipped past.
    const errors: unknown[] = [];
    const infos = await Promise.all(
      users.map((agentId) =>
        lookUpAgent(paseo, agentId).catch((error: unknown) => {
          errors.push({ agentId, error });
          return null;
        }),
      ),
    );
    if (errors.length > 0) {
      const first = errors[0] as { agentId: string; error: unknown };
      log(`could not check whether ${first.agentId} still uses ${shownPath(home)}; keeping its home`, first.error);
      return;
    }
    for (const info of infos) {
      if (info === null) continue; // A clean null: Paseo doesn't know the agent, so it can't be using the home.
      if (!info.archived && info.status !== "closed") return; // Still in use: a later pass.
    }
    // The registry this pass read may be out of date by now (Paseo took a while to answer, say).
    if (!(await this.stillToCleanUp(home))) return;
    // A sign-in this run saw end without an account is its own to undo. One left by an earlier run
    // only goes if it isn't signed in: a registry restored from an older copy can still list a
    // sign-in that has since become an account the registry no longer knows.
    // An API account (every Pi one) is saved, and its entry dropped, in one write (see `addApiAccount`):
    // an entry left means it never became an account, so its home goes, key and all, though Claude
    // Code calls a home with a key signed in.
    // So is an Azure OpenAI or AWS Bedrock account's (its home holds azure.json or bedrock.json):
    // nothing in it signs in.
    const apiRead = this.adapters[entry.family].api;
    const apiSummary = apiRead
      ? await apiRead(home).catch((error: unknown) => {
          log(`could not check whether ${shownPath(home)} is an API home; keeping it until it can be read`, error);
          return undefined;
        })
      : null;
    // An unreadable API summary proves nothing: hold the home like a live agent (above), rather
    // than reading it as "no API key" and deleting a home that may hold the only copy of a key.
    if (apiRead && apiSummary === undefined) return;
    const apiHome =
      entry.family === "pi" ||
      (entry.family === "codex" && isAzureHome(home)) ||
      (entry.family === "claude" && isBedrockHome(home)) ||
      apiSummary != null;
    const earlier = entry.why === "unfinished" && !apiHome && !this.endedHere(home);
    // The user's folder stays (see `remove`); only its sign-in goes.
    const keep = entry.signOutOnly === true;
    let deleteFolder = !keep;
    let outcome: string;
    try {
      if (earlier) {
        const signedIn = (await this.adapters[entry.family].identity(home)).signedIn;
        if (signedIn) deleteFolder = false;
        outcome = signedIn
          ? `left ${shownPath(home)} alone: no account uses it, but it's signed in, so it may be an account missing from the registry`
          : `deleted ${shownPath(home)}, left by a sign-in that never finished`;
      } else {
        await this.adapters[entry.family].logout(home);
        // The folder stays, so a sign-out that didn't take would leave the account working: one that
        // still reads as signed in (or can't be read) fails like a sign-out that threw, and is retried.
        if (keep && (await this.adapters[entry.family].identity(home)).signedIn)
          throw new Error(`${shownPath(home)} is still signed in after signing out`);
        outcome = keep
          ? `signed out ${shownPath(home)}; its folder is the user's, so it stays`
          : entry.why === "unfinished" && apiHome
            ? `deleted ${shownPath(home)}, left by an API account that was never saved`
            : `signed out and deleted ${shownPath(home)}`;
      }
    } catch (error) {
      const failures = (this.cleanupFailures.get(home) ?? 0) + 1;
      this.cleanupFailures.set(home, failures);
      log(`cleaning up ${shownPath(home)} failed`, error);
      if (failures < CLEANUP_TRIES) return;
      // A removed account's home goes anyway; one that may be a lost account stays.
      if (earlier) deleteFolder = false;
      outcome = earlier
        ? `gave up checking whether ${shownPath(home)} is signed in, and left it alone`
        : keep
          ? `gave up signing out ${shownPath(home)}, so its sign-in may still be valid; its folder stays`
          : `gave up signing out ${shownPath(home)}, so its sign-in may still be valid; deleted it anyway`;
    }
    this.cleanupFailures.delete(home);
    // Checked again just before the folder goes: signing out can take a while too.
    if (deleteFolder && !(await this.stillToCleanUp(home))) return;
    // A home that couldn't be moved to the trash is still on disk: keep its cleanup entry so a
    // later pass retries (and its sign-out isn't lost), and say so instead of reporting it gone.
    if (deleteFolder && !(await removeHome(home))) {
      console.log(
        logLine(
          `[Paseo Subscriptions] left ${shownPath(home)} alone: it could not be moved to the trash, so it stays on the cleanup list`,
        ),
      );
      return;
    }
    if (
      entry.browserProfileDir &&
      !state.accounts.some((account) => account.browserProfile?.profileDir === entry.browserProfileDir)
    ) {
      await removeBrowserProfileDir(entry.browserProfileDir).catch((error: unknown) =>
        log(`cleaning up browser profile for ${entry.accountId} failed`, error),
      );
    }
    await this.store.update((draft) => {
      delete draft.cleanup[home];
      for (const agentId of users)
        if (draft.sessions[agentId]?.accountId === entry.accountId) delete draft.sessions[agentId];
    });
    console.log(logLine(`[Paseo Subscriptions] ${outcome}`));
  }

  /**
   * Whether `home` is still listed for cleanup with no account using it, read from the registry as it
   * is now. Reclaimed homes leave the cleanup list.
   */
  private async stillToCleanUp(home: string): Promise<boolean> {
    const state = await this.store.read();
    if (!state.cleanup[home]) return false;
    if (!state.accounts.some((account) => account.home === home)) return true;
    await this.store.update((draft) => {
      if (draft.accounts.some((account) => account.home === home)) delete draft.cleanup[home];
    });
    return false;
  }

  /** Whether a sign-in into `home` ran in this process and has ended. */
  private endedHere(home: string): boolean {
    return [...this.logins.values()].some((login) => login.home === home && login.finishedAt !== null);
  }
}
