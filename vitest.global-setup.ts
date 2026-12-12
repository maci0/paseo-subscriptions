import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Overrides for default config, sign-in or added-account folders. */
const CONFIG_DIRS = [
  "PASEO_HOME",
  "CLAUDE_CONFIG_DIR",
  "ZEROSUB_LAUNCHER_DIR",
  "ZEROSUB_PI_DIR",
  "PI_CODING_AGENT_DIR",
  "CODEX_HOME",
  "GROK_HOME",
  "CURSOR_CONFIG_DIR",
  "XDG_CONFIG_HOME",
];

/**
 * Gives the whole run its own folders, inherited by test workers. Tests point them at their own
 * folders while running; a write after its test ended (a Service nobody stopped, say), or a test
 * that sets none, lands here, never in the real ~/.paseo, ~/.claude, or added-account folders
 * (~/.claude-config, ~/.pi-config), however vitest is started.
 */
export default async function setup(): Promise<() => Promise<void>> {
  const home = await mkdtemp(join(tmpdir(), "zerosub-test-home-"));
  for (const name of CONFIG_DIRS) process.env[name] = join(home, name.toLowerCase());
  // Set when run from a Claude Code session; points at that session's real sign-in.
  delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  return () => rm(home, { recursive: true, force: true, maxRetries: 5 });
}
