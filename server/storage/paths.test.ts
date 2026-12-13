import { homedir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  codexSqliteHomeFromEnv,
  dataDir,
  homesDir,
  inHomesDir,
  isOwnHome,
  mainClaudeStorageDir,
  mainCursorConfigDir,
  mainGrokAuthPath,
  mainPiDir,
  paseoBin,
  paseoHome,
  shownPath,
  within,
} from "./paths";

/*
 * Path guards that decide what may be deleted or signed out. A `within` that accepts
 * `../`-prefixed or sibling-prefix paths (`homes-evil` for `homes`) would let cleanup
 * delete a CLI's own home; these pin the boundary, including NFC/NFD spellings (macOS
 * filesystems may store names NFD). Env-driven dirs are pinned to exact expected values,
 * not just shape, so a swapped fallback (e.g. Pi dir defaulting to ~/.claude) fails here.
 */

const saved = { ...process.env };
const KEYS = [
  "PASEO_HOME",
  "ZEROSUB_LAUNCHER_DIR",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CODEX_HOME",
  "GROK_HOME",
  "CURSOR_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "PI_CODING_AGENT_DIR",
  "GROK_AUTH_PATH",
  "CODEX_SQLITE_HOME",
] as const;

beforeEach(() => {
  for (const key of KEYS) delete process.env[key];
});
afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("within", () => {
  it("accepts the folder itself and descendants, rejects parents and siblings", () => {
    const folder = join(homedir(), "homes");
    expect(within(folder, folder)).toBe(true);
    expect(within(join(folder, "claude-a"), folder)).toBe(true);
    expect(within(join(folder, "claude-a", "sub"), folder)).toBe(true);
    // Sibling sharing a string prefix is not inside.
    expect(within(`${folder}-evil`, folder)).toBe(false);
    expect(within(join(folder, "..", "other"), folder)).toBe(false);
    expect(within(homedir(), folder)).toBe(false);
  });

  it("compares in NFC, so an NFD spelling of the same folder still counts as inside", () => {
    const nfc = join(homedir(), "caf\u00e9-homes");
    const nfdChild = join(homedir(), "cafe\u0301-homes", "child");
    expect(within(nfdChild, nfc)).toBe(true);
    expect(within(nfc, nfdChild)).toBe(false);
  });

  it("does not treat a relative-looking result as inside a different tree", () => {
    expect(within("/tmp/a", "/var/tmp/a")).toBe(false);
    expect(within("/var/tmp/a/b", "/var/tmp/a")).toBe(true);
  });
});

describe("env-driven directories", () => {
  it("paseoHome defaults to ~/.paseo and honours PASEO_HOME (trimmed, resolved)", () => {
    expect(paseoHome()).toBe(join(homedir(), ".paseo"));
    process.env.PASEO_HOME = "  /srv/paseo  ";
    expect(paseoHome()).toBe("/srv/paseo");
    expect(dataDir()).toBe(join("/srv/paseo", "paseo-subscriptions", "data"));
    expect(homesDir()).toBe(join("/srv/paseo", "paseo-subscriptions", "data", "homes"));
  });

  it("paseoBin is null only when ZEROSUB_LAUNCHER_DIR is set", () => {
    process.env.PASEO_HOME = "/srv/paseo";
    expect(paseoBin()).toBe(join("/srv/paseo", "paseo-subscriptions", "bin"));
    process.env.ZEROSUB_LAUNCHER_DIR = "/srv/launchers";
    expect(paseoBin()).toBeNull();
    process.env.ZEROSUB_LAUNCHER_DIR = "   ";
    expect(paseoBin()).toBe(join("/srv/paseo", "paseo-subscriptions", "bin"));
  });

  it("mainPiDir expands a leading ~ and defaults to ~/.pi/agent", () => {
    expect(mainPiDir()).toBe(join(homedir(), ".pi", "agent"));
    process.env.PI_CODING_AGENT_DIR = "~";
    expect(mainPiDir()).toBe(homedir());
    process.env.PI_CODING_AGENT_DIR = "~/pi-test";
    expect(mainPiDir()).toBe(join(homedir(), "pi-test"));
    process.env.PI_CODING_AGENT_DIR = "/abs/pi";
    expect(mainPiDir()).toBe("/abs/pi");
    // A name merely starting with ~ is not expanded.
    process.env.PI_CODING_AGENT_DIR = "~other/pi";
    expect(mainPiDir()).not.toBe(join(homedir(), "other", "pi"));
  });

  it("mainCursorConfigDir prefers CURSOR_CONFIG_DIR, then XDG, then ~/.cursor", () => {
    expect(mainCursorConfigDir()).toBe(join(homedir(), ".cursor"));
    process.env.XDG_CONFIG_HOME = "/srv/xdg";
    expect(mainCursorConfigDir()).toBe(join("/srv/xdg", "cursor"));
    process.env.CURSOR_CONFIG_DIR = "/srv/cursor";
    expect(mainCursorConfigDir()).toBe("/srv/cursor");
  });

  it("mainGrokAuthPath follows GROK_AUTH_PATH (trimmed, resolved), else $GROK_HOME/auth.json", () => {
    process.env.GROK_HOME = "/srv/grok";
    expect(mainGrokAuthPath()).toBe(join("/srv/grok", "auth.json"));
    process.env.GROK_AUTH_PATH = "  /srv/auth.json  ";
    expect(mainGrokAuthPath()).toBe("/srv/auth.json");
    process.env.GROK_AUTH_PATH = "   ";
    expect(mainGrokAuthPath()).toBe(join("/srv/grok", "auth.json"));
  });

  it("codexSqliteHomeFromEnv is null when unset or blank, trimmed and resolved when set", () => {
    expect(codexSqliteHomeFromEnv()).toBeNull();
    process.env.CODEX_SQLITE_HOME = "   ";
    expect(codexSqliteHomeFromEnv()).toBeNull();
    process.env.CODEX_SQLITE_HOME = "  /srv/sqlite  ";
    expect(codexSqliteHomeFromEnv()).toBe("/srv/sqlite");
  });
  it("mainClaudeStorageDir: empty secure-storage dir means ~/.claude, unset means the config dir", () => {
    process.env.CLAUDE_CONFIG_DIR = "/srv/claude-config";
    expect(mainClaudeStorageDir()).toBe("/srv/claude-config");
    process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = "";
    expect(mainClaudeStorageDir()).toBe(join(homedir(), ".claude"));
    process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = "/srv/secure";
    expect(mainClaudeStorageDir()).toBe("/srv/secure");
  });
});

describe("shownPath and homesDir membership", () => {
  it("shownPath collapses the home prefix only at a separator boundary", () => {
    const home = homedir();
    expect(shownPath(home)).toBe("~");
    expect(shownPath(join(home, ".paseo", "x"))).toBe(`~${sep}.paseo${sep}x`);
    // A sibling whose name merely starts with the home path is not under ~.
    expect(shownPath(`${home}-evil/x`)).toBe(`${home}-evil/x`);
    expect(shownPath("/etc/passwd")).toBe("/etc/passwd");
  });

  it("inHomesDir is true only for a direct child of homesDir()", () => {
    process.env.PASEO_HOME = "/srv/paseo";
    const homes = homesDir();
    expect(inHomesDir(join(homes, "claude-a"))).toBe(true);
    expect(inHomesDir(homes)).toBe(false);
    expect(inHomesDir(join(homes, "claude-a", "sub"))).toBe(false);
    expect(inHomesDir("/srv/paseo/other/claude-a")).toBe(false);
    // An NFD-spelled homes folder (macOS) still counts: NFC comparison like `within`.
    process.env.PASEO_HOME = "/srv/caf\u00e9-paseo";
    expect(inHomesDir(join("/srv/cafe\u0301-paseo/paseo-subscriptions/data/homes", "claude-a"))).toBe(true);
    expect(inHomesDir(join("/srv/cafe\u0301-paseo/paseo-subscriptions/data", "claude-a"))).toBe(false);
  });

  it("isOwnHome is false outside homesDir() (a user's folder is never deleted as an account's)", async () => {
    process.env.PASEO_HOME = "/srv/paseo";
    expect(await isOwnHome("/srv/user-claude-home")).toBe(false);
    expect(await isOwnHome(join(homesDir(), "..", "data-evil"))).toBe(false);
  });
});
