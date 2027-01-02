import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sideBySide } from "../../shared/mode";

export function paseoHome(): string {
  const configured = process.env.PASEO_HOME?.trim();
  return configured ? resolve(configured) : join(homedir(), ".paseo");
}

export function paseoBin(): string | null {
  if (sideBySide) return null;
  return process.env.ZEROSUB_LAUNCHER_DIR?.trim() ? null : join(paseoHome(), "accounts", "bin");
}

/** Registry and per-account credential homes. */
export function dataDir(): string {
  return join(paseoHome(), sideBySide ? "accounts-preview" : "accounts", "data");
}

export function statePath(): string {
  return join(dataDir(), "state.json");
}

export function homesDir(): string {
  return join(dataDir(), "homes");
}

/** Per-account isolated in-app browser profiles (experimental). */
export function browserProfilesDir(): string {
  return join(dataDir(), "browser-profiles");
}

/** Per-provider-config-dir Claude homes (`claudeMainHome`), outside `homesDir()`. */
export function mainsDir(): string {
  return join(dataDir(), "mains");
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
 * The settings folder of `cursor-agent` before it became Grok Build's binary, resolved as it did:
 * `CURSOR_CONFIG_DIR`, else `$XDG_CONFIG_HOME/cursor`, else `~/.cursor`. Kept off limits like `mainConfigHome`.
 */
export function mainCursorConfigDir(): string {
  const configured = process.env.CURSOR_CONFIG_DIR?.trim();
  if (configured) return resolve(configured);
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return xdg ? join(resolve(xdg), "cursor") : join(homedir(), ".cursor");
}

/**
 * The daemon's XDG config folder: `$XDG_CONFIG_HOME`, else `~/.config`. Kept off limits for cleanup
 * and account folders, as Cursor accounts' homes once mirrored it.
 */
export function mainConfigHome(): string {
  return resolve(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"));
}

/** Muse Code config dir (`$XDG_CONFIG_HOME/muse`). */
export function mainMuseConfigDir(): string {
  return join(mainConfigHome(), "muse");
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
  if (sideBySide) return join(dataDir(), "launchers", "claude");
  const configured = process.env.ZEROSUB_LAUNCHER_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".claude-config");
}

/**
 * Where each added Pi account's script goes (`pi-<account>.sh`), and where added Pi accounts' homes
 * are kept unless the user picks another folder: `~/.pi-config`, or `ZEROSUB_PI_DIR`.
 */
export function piLauncherDir(): string {
  if (sideBySide) return join(dataDir(), "launchers", "pi");
  const configured = process.env.ZEROSUB_PI_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".pi-config");
}

/** A path as shown to the user: under `~` when inside the home folder. */
export function shownPath(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

/** Whether `home` is a folder directly in `homesDir()`, where Accounts makes homes.
 * Compared in NFC like `within`/`samePath`: a homes folder under an NFD-spelled home (macOS) must match. */
export function inHomesDir(home: string): boolean {
  return samePath(dirname(resolve(home)), homesDir());
}

/** Whether `dir` is a direct child of `browserProfilesDir()`. */
export function inBrowserProfilesDir(dir: string): boolean {
  return samePath(dirname(resolve(dir)), browserProfilesDir());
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

/** Main CLI storage paths that added-account cleanup must leave in place. */
function cliPaths(): string[] {
  const sqlite = codexSqliteHomeFromEnv();
  return [
    mainClaudeDir(),
    mainClaudeStorageDir(),
    mainCodexHome(),
    mainPiDir(),
    mainGrokHome(),
    mainGrokAuthPath(),
    mainCursorConfigDir(),
    mainConfigHome(),
    mainMuseConfigDir(),
    ...(sqlite ? [sqlite] : []),
  ];
}

/**
 * Whether `home` equals or contains a main CLI storage path, including paths reached through links.
 */
export async function reachesCliHome(home: string): Promise<boolean> {
  const real = (path: string) => realpath(path).catch(() => resolve(path));
  const path = await real(home);
  const protectedPaths = cliPaths();
  if (protectedPaths.some((main) => within(main, home) || within(main, path))) return true;
  return (await Promise.all(protectedPaths.map(real))).some((main) => within(main, path));
}

/**
 * Whether Accounts may delete `home`: its own folder directly in `homesDir()`, not a link to one
 * elsewhere and never a CLI's own home. Every other home (where added Pi accounts are kept, say)
 * belongs to the user: removing its account only unregisters it.
 */
export async function isOwnHome(home: string): Promise<boolean> {
  const path = resolve(home);
  if (!inHomesDir(path) || cliPaths().some((main) => within(main, path))) return false;
  const entry = await lstat(path).catch(() => null);
  return !entry?.isSymbolicLink();
}

/** Whether `home` is a plugin-managed folder two levels under `mainsDir()`, not a symlink or CLI home. */
export async function isOwnMainHome(home: string): Promise<boolean> {
  const path = resolve(home);
  if (dirname(dirname(path)) !== mainsDir() || cliPaths().some((main) => within(main, path))) return false;
  const entry = await lstat(path).catch(() => null);
  return !entry?.isSymbolicLink();
}

/** Whether `dir` is a plugin-managed browser profile directly in `browserProfilesDir()`, not a symlink or CLI home. */
export async function isOwnBrowserProfile(dir: string): Promise<boolean> {
  const path = resolve(dir);
  if (path !== dir || !inBrowserProfilesDir(path) || cliPaths().some((main) => within(main, path))) return false;
  if (await reachesCliHome(path)) return false;
  const entry = await lstat(path).catch(() => null);
  return !entry?.isSymbolicLink();
}
