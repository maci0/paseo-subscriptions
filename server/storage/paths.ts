import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function paseoHome(): string {
  const configured = process.env.PASEO_HOME?.trim();
  return configured ? resolve(configured) : join(homedir(), ".paseo");
}

export function paseoBin(): string | null {
  return process.env.ZEROSUB_LAUNCHER_DIR?.trim() ? null : join(paseoHome(), "paseo-subscriptions", "bin");
}

/** Registry and per-account credential homes. */
export function dataDir(): string {
  return join(paseoHome(), "paseo-subscriptions", "data");
}

export function statePath(): string {
  return join(dataDir(), "state.json");
}

export function homesDir(): string {
  return join(dataDir(), "homes");
}

/** The config directory the Claude CLI uses when `CLAUDE_CONFIG_DIR` is not set. */
export function mainClaudeDir(): string {
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".claude");
}

/**
 * Where the main login's credentials (`.credentials.json` off macOS) live: Claude Code reads
 * `CLAUDE_SECURESTORAGE_CONFIG_DIR` first (empty for `~/.claude`), else the config directory.
 */
export function claudeStorageHome(): { path: string; hashed: boolean } {
  const secure = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR?.trim();
  if (secure !== undefined)
    return secure ? { path: resolve(secure), hashed: true } : { path: join(homedir(), ".claude"), hashed: false };
  const config = process.env.CLAUDE_CONFIG_DIR?.trim();
  return config ? { path: resolve(config), hashed: true } : { path: join(homedir(), ".claude"), hashed: false };
}

export function mainClaudeStorageDir(): string {
  return claudeStorageHome().path;
}

/** Claude keeps its global config beside the config directory unless `CLAUDE_CONFIG_DIR` is set. */
export function mainClaudeGlobalConfig(): string {
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim();
  return configured ? join(resolve(configured), ".claude.json") : join(homedir(), ".claude.json");
}

export function mainCodexHome(): string {
  const configured = process.env.CODEX_HOME?.trim();
  return configured ? resolve(configured) : join(homedir(), ".codex");
}

/** Grok's home: `GROK_HOME` in the daemon's environment, else `~/.grok`. */
export function mainGrokHome(): string {
  const configured = process.env.GROK_HOME?.trim();
  return configured ? resolve(configured) : join(homedir(), ".grok");
}

/** Grok's main login file: `GROK_AUTH_PATH` (trimmed, resolved), else `$GROK_HOME/auth.json`. */
export function mainGrokAuthPath(): string {
  const configured = process.env.GROK_AUTH_PATH?.trim();
  return configured ? resolve(configured) : join(mainGrokHome(), "auth.json");
}

/** Codex's SQLite home from the daemon env: trimmed and resolved, or null when unset or blank. */
export function codexSqliteHomeFromEnv(): string | null {
  const configured = process.env.CODEX_SQLITE_HOME?.trim();
  return configured ? resolve(configured) : null;
}

/**
 * `cursor-agent`'s settings folder (`cli-config.json` and more), resolved as it does:
 * `CURSOR_CONFIG_DIR`, else `$XDG_CONFIG_HOME/cursor`, else `~/.cursor`.
 */
export function mainCursorConfigDir(): string {
  const configured = process.env.CURSOR_CONFIG_DIR?.trim();
  if (configured) return resolve(configured);
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return xdg ? join(resolve(xdg), "cursor") : join(homedir(), ".cursor");
}

/**
 * The daemon's XDG config folder, which an added Cursor account's mirrors (see `prepareCursorHome`):
 * `$XDG_CONFIG_HOME`, else `~/.config`. `cursor-agent` keeps its Linux login in `cursor/auth.json` there.
 */
export function mainConfigHome(): string {
  return resolve(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"));
}

/** Pi's agent directory: `PI_CODING_AGENT_DIR` (a leading `~` is the home folder, as Pi reads it), else `~/.pi/agent`. */
export function mainPiDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) return join(homedir(), ".pi", "agent");
  const expanded =
    configured === "~" ? homedir() : configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  return resolve(expanded);
}

/**
 * Default Claude home parent and legacy script directory (`claude-<account>.sh`, see server/storage/launchers.ts):
 * `~/.claude-config`, or `ZEROSUB_LAUNCHER_DIR`.
 */
export function launcherDir(): string {
  const configured = process.env.ZEROSUB_LAUNCHER_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".claude-config");
}

/**
 * Where each added Pi account's script goes (`pi-<account>.sh`), and where added Pi accounts' homes
 * are kept unless the user picks another folder: `~/.pi-config`, or `ZEROSUB_PI_DIR`.
 */
export function piLauncherDir(): string {
  const configured = process.env.ZEROSUB_PI_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".pi-config");
}

/** A path as shown to the user: under `~` when inside the home folder. */
export function shownPath(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

/** Whether `home` is a folder directly in `homesDir()`, where Paseo Subscriptions makes homes.
 * Compared in NFC like `within`/`samePath`: a homes folder under an NFD-spelled home (macOS) must match. */
export function inHomesDir(home: string): boolean {
  return samePath(dirname(resolve(home)), homesDir());
}

/** Whether `path` is `folder` or a descendant. Compared in NFC: filesystems may spell a name NFD (macOS). */
export function within(path: string, folder: string): boolean {
  const inside = relative(folder.normalize("NFC"), path.normalize("NFC"));
  return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/** Whether two paths name the same folder: `resolve`d, compared in NFC (macOS filesystems may spell a name NFD). */
export function samePath(left: string, right: string): boolean {
  return resolve(left).normalize("NFC") === resolve(right).normalize("NFC");
}

/**
 * Whether `home` is a CLI's own home, or holds what a Cursor account's home mirrors (which could be
 * pointed inside one): never signed out or deleted for an added account.
 */
function holdsCliHome(home: string): boolean {
  const path = resolve(home);
  if ([mainClaudeDir(), mainCodexHome(), mainPiDir(), mainGrokHome()].some((main) => samePath(path, main))) return true;
  for (const main of [mainCursorConfigDir(), mainConfigHome()]) {
    if (within(main, path)) return true;
  }
  return false;
}

/**
 * `holdsCliHome`, also through links: `home`, or what it links to, is a CLI's own home or holds what a
 * Cursor home mirrors, compared by real path (by the path itself where it doesn't exist). For signing
 * out a folder that isn't the plugin's, which may be a link to the CLI's.
 */
export async function reachesCliHome(home: string): Promise<boolean> {
  const real = (path: string) => realpath(path).catch(() => resolve(path));
  const path = await real(home);
  if (holdsCliHome(home) || holdsCliHome(path)) return true;
  const exact = [mainClaudeDir(), mainCodexHome(), mainPiDir(), mainGrokHome()];
  const held = [mainCursorConfigDir(), mainConfigHome()];
  // Independent lookups: resolve them together instead of one `realpath` round trip after another.
  const [reals, heldReals] = await Promise.all([
    Promise.all(exact.map((main) => real(main))),
    Promise.all(held.map((main) => real(main))),
  ]);
  return reals.some((main) => samePath(main, path)) || heldReals.some((main) => within(main, path));
}

/**
 * Whether Paseo Subscriptions may delete `home`: its own folder directly in `homesDir()`, not a link to one
 * elsewhere and never a CLI's own home. Every other home (where added Pi accounts are kept, say)
 * belongs to the user: removing its account only unregisters it.
 */
export async function isOwnHome(home: string): Promise<boolean> {
  const path = resolve(home);
  if (!inHomesDir(path) || holdsCliHome(path)) return false;
  const entry = await lstat(path).catch(() => null);
  return !entry?.isSymbolicLink();
}
