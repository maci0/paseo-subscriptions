import { access, constants, lstat, mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { nfc } from "../../shared/text";
import { describeError } from "./redact";
import { idSuffix, kindName, slug, type LauncherKind } from "./launchers";
import {
  dataDir,
  homesDir,
  inHomesDir,
  launcherDir,
  mainClaudeDir,
  mainCodexHome,
  mainConfigHome,
  mainCursorConfigDir,
  mainGrokHome,
  mainPiDir,
  piLauncherDir,
  samePath,
  shownPath,
  within,
} from "./paths";
import type { Homes, StoredAccount } from "./state";

/** The families whose added accounts' homes Paseo Subscriptions keeps outside its own folder: Claude's and Pi's. */
export type PlacedFamily = LauncherKind;
export const PLACED: readonly PlacedFamily[] = ["claude", "pi"];

/**
 * Added accounts start in `homes/`. Once saved, they move to the selected folder or the
 * configured default (normally `~/.claude-config` or `~/.pi-config`). See `Service.placeHomes`.
 */
export function homesDirFor(family: PlacedFamily, homes: Homes): string {
  return homes.dir ?? (family === "pi" ? piLauncherDir() : launcherDir());
}

/**
 * `path` with symlinks resolved, for comparing against folders Paseo Subscriptions owns: a typed path
 * through a link into one of those folders (or into an account's) must be refused like the folder
 * itself, which the lexical checks alone miss. A path that doesn't exist yet resolves through its
 * nearest existing ancestor. The typed (lexical) path is still what gets returned and stored.
 */
async function canonical(path: string): Promise<string> {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      return join(await realpath(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.push(basename(current));
      current = parent;
    }
  }
}

/** A path typed in the app, as a full path (`~` expansion), refused unless it's one, with `example`. */
function typedPath(typed: string, example: string): string {
  const expanded = typed === "~" ? homedir() : typed.startsWith("~/") ? join(homedir(), typed.slice(2)) : typed;
  if (!isAbsolute(expanded)) throw new Error(`Enter a full path, like ${example}.`);
  return nfc(resolve(expanded));
}

/**
 * The folder typed in the app for `family`'s added accounts' homes, as a full path (`~` is the home
 * folder), made if it isn't there yet; null for the default (empty, or the default typed out). Refused,
 * saying why: a path that isn't full; the home folder or `/` itself; anywhere in the plugin's
 * folder, where homes it may delete live; in a CLI's own home or an account's; a file; a folder it
 * can't write to.
 */
export async function chooseHomesDir(
  input: string,
  accounts: readonly StoredAccount[],
  family: PlacedFamily = "claude",
): Promise<string | null> {
  const typed = input.trim();
  if (!typed) return null;
  const dir = typedPath(
    typed,
    family === "pi" ? "~/.pi-config or /Volumes/Data/pi-accounts" : "~/.claude-config or /Volumes/Data/claude-accounts",
  );
  if (dir === resolve(homedir()) || dir === resolve("/"))
    throw new Error(`Pick a folder of their own for the accounts, not ${shownPath(dir)} itself.`);
  if (within(dir, dataDir()))
    throw new Error(
      `${shownPath(dir)} is inside Paseo Subscriptions's own folder (${shownPath(dataDir())}). Pick one outside it.`,
    );
  // ~/.config and Cursor's folder are mirrored into every Cursor account's home: accounts kept there would be too.
  for (const main of [
    mainClaudeDir(),
    mainCodexHome(),
    mainPiDir(),
    mainGrokHome(),
    mainCursorConfigDir(),
    mainConfigHome(),
  ]) {
    if (within(dir, main))
      throw new Error(`${shownPath(dir)} is inside ${shownPath(main)}, a CLI's own folder. Pick one outside it.`);
  }
  const holder = accounts.find((account) => account.home && within(dir, account.home));
  if (holder) throw new Error(`${shownPath(dir)} is inside the folder of ${holder.label}. Pick one outside it.`);
  // The same refusals through a symlink: the lexical checks above see the link's path, not its target.
  const canon = await canonical(dir);
  if (canon === (await canonical(homedir())) || canon === resolve("/"))
    throw new Error(`Pick a folder of their own for the accounts, not ${shownPath(dir)} itself.`);
  if (within(canon, await canonical(dataDir())))
    throw new Error(
      `${shownPath(dir)} is inside Paseo Subscriptions's own folder (${shownPath(dataDir())}). Pick one outside it.`,
    );
  for (const main of [
    mainClaudeDir(),
    mainCodexHome(),
    mainPiDir(),
    mainGrokHome(),
    mainCursorConfigDir(),
    mainConfigHome(),
  ]) {
    if (within(canon, await canonical(main)))
      throw new Error(`${shownPath(dir)} is inside ${shownPath(main)}, a CLI's own folder. Pick one outside it.`);
  }
  for (const account of accounts) {
    if (account.home && within(canon, await canonical(account.home)))
      throw new Error(`${shownPath(dir)} is inside the folder of ${account.label}. Pick one outside it.`);
  }
  const entry = await stat(dir).catch(() => null);
  if (entry && !entry.isDirectory()) throw new Error(`${shownPath(dir)} is a file, not a folder.`);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await access(dir, constants.W_OK);
  } catch (error) {
    throw new Error(`Paseo Subscriptions can't use ${shownPath(dir)}: ${describeError(error, homedir())}`);
  }
  if (dir === resolve(homesDirFor(family, { dir: null, from: [] }))) return null;
  return canon === (await canonical(homesDirFor(family, { dir: null, from: [] }))) ? null : dir;
}

/**
 * The folder typed in the app to add as-is as a Claude account (see `Service.importAccount`), as a
 * full path. Refused, saying why: not a full path or not a folder; the CLI login's own; already
 * added, inside an added account's folder or holding one; in the plugin's folder other
 * than directly in `homes/` (where a removed account's folder is kept); or lacking the `.claude.json`
 * Claude Code keeps in a folder it's started with, so a mistyped folder (a project, say) never gets
 * Claude Code's files.
 */
export async function chooseImportedHome(input: string, accounts: readonly StoredAccount[]): Promise<string> {
  const home = typedPath(input.trim(), "~/.claude-config/claude-work");
  const shown = shownPath(home);
  const notClaudeCode = `${shown} isn't a Claude Code folder`;
  const example = "Enter the folder Claude Code was started with as CLAUDE_CONFIG_DIR.";
  if (home === resolve(homedir()) || home === resolve("/")) throw new Error(`${notClaudeCode}. ${example}`);
  const cliHome = resolve(mainClaudeDir());
  const cliFolder = `${shown} is the CLI login's own folder, which Paseo Subscriptions has already as the CLI login.`;
  if (home === cliHome) throw new Error(cliFolder);
  const added = accounts.find((account) => account.home && samePath(account.home, home));
  if (added) throw new Error(`${shown} is already added, as ${added.label}.`);
  const holder = accounts.find((account) => account.home && within(home, account.home));
  if (holder) throw new Error(`${shown} is inside the folder of ${holder.label}. Enter the account's folder itself.`);
  const held = accounts.find((account) => account.home && within(account.home, home));
  if (held)
    throw new Error(`${shown} holds the folder of ${held.label}. Enter the folder of the account to add itself.`);
  if (within(home, dataDir()) && !samePath(dirname(home), homesDir()))
    throw new Error(`${shown} is inside Paseo Subscriptions's own folder (${shownPath(dataDir())}).`);
  // The same refusals through a symlink: the lexical checks above see the link's path, not its target,
  // and registering a folder another account (or the CLI login) already uses would share one home
  // between two accounts.
  const canon = await canonical(home);
  if (canon === (await canonical(homedir())) || canon === resolve("/")) throw new Error(`${notClaudeCode}. ${example}`);
  if (canon === (await canonical(cliHome))) throw new Error(cliFolder);
  const canonData = await canonical(dataDir());
  if (within(canon, canonData) && (await canonical(dirname(canon))) !== (await canonical(homesDir())))
    throw new Error(`${shown} is inside Paseo Subscriptions's own folder (${shownPath(dataDir())}).`);
  for (const account of accounts) {
    if (!account.home) continue;
    const heldCanon = await canonical(account.home);
    if (canon === heldCanon) throw new Error(`${shown} is already added, as ${account.label}.`);
    if (within(canon, heldCanon))
      throw new Error(`${shown} is inside the folder of ${account.label}. Enter the account's folder itself.`);
    if (within(heldCanon, canon))
      throw new Error(`${shown} holds the folder of ${account.label}. Enter the folder of the account to add itself.`);
  }
  const entry = await stat(home).catch(() => null);
  if (!entry) throw new Error(`There's no folder at ${shown}.`);
  if (!entry.isDirectory()) throw new Error(`${shown} is a file, not a folder.`);
  const cliEntry = await stat(cliHome).catch(() => null);
  if (cliEntry && entry.dev === cliEntry.dev && entry.ino === cliEntry.ino) throw new Error(cliFolder);
  if (!(await stat(join(home, ".claude.json")).catch(() => null))?.isFile())
    throw new Error(`${notClaudeCode}: there's no .claude.json in it. ${example}`);
  return home;
}

/**
 * The folder typed in the app to add back as a Pi account (one Paseo Subscriptions set up, kept when its account
 * was removed), as a full path. Refused, saying why: a path that isn't full, or isn't a folder; Pi's
 * own; one already added, inside an added account's folder or holding one; anywhere in the plugin's
 * folder but directly in `homes/`; and a folder without the `zerosub.json` Paseo Subscriptions keeps an
 * account's key in.
 */
export async function chooseImportedPiHome(input: string, accounts: readonly StoredAccount[]): Promise<string> {
  const home = typedPath(input.trim(), "~/.pi-config/pi-work");
  const shown = shownPath(home);
  if (home === resolve(homedir()) || home === resolve("/") || home === resolve(mainPiDir()))
    throw new Error(`${shown} isn't a Pi account's folder.`);
  const added = accounts.find((account) => account.home && samePath(account.home, home));
  if (added) throw new Error(`${shown} is already added, as ${added.label}.`);
  const holder = accounts.find((account) => account.home && (within(home, account.home) || within(account.home, home)));
  if (holder)
    throw new Error(`${shown} is inside or holds the folder of ${holder.label}. Enter the account's folder itself.`);
  if (within(home, dataDir()) && !samePath(dirname(home), homesDir()))
    throw new Error(`${shown} is inside Paseo Subscriptions's own folder (${shownPath(dataDir())}).`);
  // The same refusals through a symlink (see `chooseImportedHome`).
  const canon = await canonical(home);
  if (canon === (await canonical(homedir())) || canon === resolve("/") || canon === (await canonical(mainPiDir())))
    throw new Error(`${shown} isn't a Pi account's folder.`);
  if (within(canon, await canonical(dataDir())) && (await canonical(dirname(canon))) !== (await canonical(homesDir())))
    throw new Error(`${shown} is inside Paseo Subscriptions's own folder (${shownPath(dataDir())}).`);
  for (const account of accounts) {
    if (!account.home) continue;
    const heldCanon = await canonical(account.home);
    if (canon === heldCanon) throw new Error(`${shown} is already added, as ${account.label}.`);
    if (within(canon, heldCanon) || within(heldCanon, canon))
      throw new Error(`${shown} is inside or holds the folder of ${account.label}. Enter the account's folder itself.`);
  }
  const entry = await stat(home).catch(() => null);
  if (!entry) throw new Error(`There's no folder at ${shown}.`);
  if (!entry.isDirectory()) throw new Error(`${shown} is a file, not a folder.`);
  if (!(await stat(join(home, "zerosub.json")).catch(() => null))?.isFile()) {
    throw new Error(
      `${shown} isn't a Pi account's folder: there's no zerosub.json in it. Add a new account with its API key instead.`,
    );
  }
  return home;
}

/**
 * Where an account's home goes in `dir`. One Paseo Subscriptions set up inside `homes/` is named after the
 * account, `claude-<name>` or `pi-<name>` like its script; one from a folder picked before keeps its name. A name
 * already there, or in `taken` (other accounts' homes and places), gets the first six hex digits of
 * the account's ID added, then a number. The name stays when the account is renamed later.
 */
export async function placeFor(
  account: StoredAccount & { home: string },
  dir: string,
  taken: ReadonlySet<string>,
): Promise<string> {
  const kind: LauncherKind = account.family === "pi" ? "pi" : "claude";
  const suffix = idSuffix(account.id);
  const base = inHomesDir(account.home)
    ? slug(account.label)
      ? kindName(kind, account.label)
      : `${kind}-${suffix}`
    : basename(account.home);
  const free = async (name: string) =>
    !taken.has(resolve(dir, name)) && (await lstat(join(dir, name)).catch(() => null)) === null;
  let name = base;
  if (!(await free(name))) name = `${base}-${suffix}`;
  // Bounded: accounts in a target folder are finite (`taken` plus on-disk entries), so a free
  // name appears well before this; past it the folder holds implausibly many name collisions.
  for (let n = 2; !(await free(name)); n++) {
    if (n > 10_000) throw new Error(`No free folder name for ${account.label} in ${dir} after 10,000 attempts.`);
    name = `${base}-${suffix}-${n}`;
  }
  return join(dir, name);
}
