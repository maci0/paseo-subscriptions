import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preferences } from "../../shared/preferences";
import { required } from "../../shared/required.test-support";
import { writeAzureAccount } from "../providers/azure";
import { BEDROCK_FILE, isAzureHome } from "./account-files";
import {
  accountSettings,
  claudeClearTextProxy,
  claudeSessionsShared,
  codexSessionsShared,
  fresherMcpOAuth,
  mergeSettings,
  mergeShared,
  moveHome,
  normalizeBaseUrl,
  prepareClaudeHome,
  prepareCodexHome,
  prepareGrokHome,
  preparePiHome,
  prepareVertexClaudeHome,
  purgeHomeTrash,
  readAccountApi,
  readClaudeAccountEnv,
  readPiAccount,
  readPiAccountForAgents,
  removeHome,
  setShareMcpSignIns,
  shareClaudeSessions,
  writeAccountApi,
  writeAccountProxy,
  writeJsonUnsynced,
  writePiAccountApi,
  writePiAccountProxy,
} from "./homes";
import { proxyFromEnv } from "./proxy-env";

let root: string;
const saved = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CLAUDE_SECURESTORAGE_CONFIG_DIR: process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR,
  CODEX_HOME: process.env.CODEX_HOME,
  GROK_HOME: process.env.GROK_HOME,
  PASEO_HOME: process.env.PASEO_HOME,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
  CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  NO_PROXY: process.env.NO_PROXY,
  no_proxy: process.env.no_proxy,
};

/** What the generated `env` of an account with its own proxy adds when nothing inherited has a no-proxy list. */
const NO_PROXY_PINNED = {
  no_proxy: "localhost,127.0.0.1,::1,downloads.claude.ai",
  NO_PROXY: "localhost,127.0.0.1,::1,downloads.claude.ai",
};

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "zerosub-homes-")));
  // The generated settings of an account with a proxy depend on the daemon's no-proxy list.
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // Retry because a background test write may still be pending.
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

async function isLinkTo(path: string, target: string): Promise<boolean> {
  const entry = await lstat(path).catch(() => null);
  return Boolean(entry?.isSymbolicLink()) && (await readlink(path)) === target;
}

async function sync(home: string, main: string, config: Record<string, unknown>, bump = 0): Promise<void> {
  await writeFile(join(main, ".claude.json"), JSON.stringify(config));
  if (bump) {
    const at = new Date(Date.now() + bump);
    await utimes(join(main, ".claude.json"), at, at);
  }
  await prepareClaudeHome(home, true);
}

describe("prepareVertexClaudeHome", () => {
  it("shares transcripts with a private home and preserves local history", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-vertex");
    const local = join(root, "homes", "claude-local");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(join(main, "projects"), { recursive: true });
    await writeFile(join(main, "projects", "session.jsonl"), "shared transcript");
    for (const name of [".credentials.json", ".claude.json", "settings.json"]) {
      await writeFile(join(main, name), "{}");
    }
    await prepareVertexClaudeHome(home);
    await prepareVertexClaudeHome(home);
    expect(await readdir(home)).toEqual(["projects"]);
    if (process.platform !== "win32") expect((await stat(home)).mode & 0o777).toBe(0o700);
    expect(await readFile(join(home, "projects", "session.jsonl"), "utf8")).toBe("shared transcript");

    await mkdir(join(local, "projects"), { recursive: true });
    await writeFile(join(local, "projects", "session.jsonl"), "local transcript");
    await prepareVertexClaudeHome(local);
    expect(await readFile(join(local, "projects", "session.jsonl"), "utf8")).toBe("local transcript");
  });
});

describe("prepareClaudeHome", () => {
  it("keeps the last generated settings when a Bedrock account file is unreadable", async () => {
    const main = join(root, "main");
    const home = join(root, "bedrock");
    const settings = join(home, "settings.json");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main);
    await mkdir(home);
    await writeFile(join(main, "settings.json"), '{"env":{"ANTHROPIC_API_KEY":"main-key"}}');
    await writeFile(join(home, BEDROCK_FILE), '{"region":"eu-central-1","source":"host"}');
    await prepareClaudeHome(home, true);
    const generated = await readFile(settings, "utf8");
    expect(JSON.parse(generated).env).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_API_KEY: "" });

    await writeFile(join(home, BEDROCK_FILE), "not json");
    await prepareClaudeHome(home, true);

    expect(await readFile(settings, "utf8")).toBe(generated);
  });

  it("shares configuration and history but keeps credentials and identity per account", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-a");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(join(main, "skills"), { recursive: true });
    await mkdir(join(main, "backups"), { recursive: true });
    await writeFile(join(main, "settings.json"), "{}");
    await writeFile(join(main, ".credentials.json"), "{}");
    await writeFile(join(main, "settings.json.tmp.123.abc"), "");
    await sync(home, main, {
      oauthAccount: { emailAddress: "main@example.com" },
      userID: "device",
      cachedGrowthBookFeatures: {},
      mcpServers: { docs: { command: "docs-mcp" } },
      projects: { "/work": { allowedTools: ["Bash(ls)"] } },
      theme: "dark",
    });

    expect((await lstat(join(home, "settings.json"))).isSymbolicLink()).toBe(false);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toEqual({});
    expect(await isLinkTo(join(home, "skills"), join(main, "skills"))).toBe(true);
    // Created in main up front so history is shared from the first session.
    expect(await isLinkTo(join(home, "projects"), join(main, "projects"))).toBe(true);
    expect(await isLinkTo(join(home, "todos"), join(main, "todos"))).toBe(true);
    for (const name of [".credentials.json", "backups", "settings.json.tmp.123.abc"]) {
      expect(await lstat(join(home, name)).catch(() => null)).toBeNull();
    }

    const seeded = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    expect(seeded.oauthAccount).toBeUndefined();
    expect(seeded.userID).toBeUndefined();
    expect(seeded.cachedGrowthBookFeatures).toBeUndefined();
    expect(seeded.mcpServers).toEqual({ docs: { command: "docs-mcp" } });
    expect(seeded.theme).toBe("dark");
    expect(seeded.hasCompletedOnboarding).toBe(true);
  });

  it("reads main's settings through a dotfiles symlink without touching the link", async () => {
    const main = join(root, "main");
    const dotfiles = join(root, "dotfiles");
    const home = join(root, "homes", "claude-d");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await mkdir(dotfiles, { recursive: true });
    await writeFile(join(dotfiles, "settings.json"), '{"model":"opus"}');
    await symlink(join(dotfiles, "settings.json"), join(main, "settings.json"));
    await mkdir(join(dotfiles, "skills"));
    await symlink(join(dotfiles, "skills"), join(main, "skills"));
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toEqual({ model: "opus" });
    expect(await isLinkTo(join(main, "settings.json"), join(dotfiles, "settings.json"))).toBe(true);
    expect(await isLinkTo(join(home, "skills"), await realpath(join(dotfiles, "skills")))).toBe(true);
    expect(await readFile(join(dotfiles, "settings.json"), "utf8")).toBe('{"model":"opus"}');
  });

  it("layers the account's settings over main's and follows main's later changes", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-s");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(home, { recursive: true });
    await mkdir(main, { recursive: true });
    await writeFile(
      join(main, "settings.json"),
      JSON.stringify({
        env: { DISABLE_TELEMETRY: "1", HTTPS_PROXY: "http://main:1" },
        permissions: { allow: ["Bash(ls)"] },
        model: "opus",
      }),
    );
    await writeFile(
      join(home, "settings.account.json"),
      JSON.stringify({ env: { HTTPS_PROXY: "http://account:2" }, model: "sonnet" }),
    );
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toEqual({
      env: { DISABLE_TELEMETRY: "1", HTTPS_PROXY: "http://account:2", ...NO_PROXY_PINNED },
      permissions: { allow: ["Bash(ls)"] },
      model: "sonnet",
    });

    await writeFile(
      join(main, "settings.json"),
      JSON.stringify({ env: { HTTPS_PROXY: "http://main:1" }, hooks: { Stop: [] } }),
    );
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toEqual({
      env: { HTTPS_PROXY: "http://account:2", ...NO_PROXY_PINNED },
      hooks: { Stop: [] },
      model: "sonnet",
    });
  });

  it("replaces an earlier version's link to main's settings without writing through it", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-m");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(home, { recursive: true });
    await mkdir(main, { recursive: true });
    await writeFile(join(main, "settings.json"), '{"model":"opus"}');
    await symlink(join(main, "settings.json"), join(home, "settings.json"));
    await writeFile(join(home, "settings.account.json"), '{"env":{"HTTPS_PROXY":"http://account:2"}}');
    await prepareClaudeHome(home, true);
    expect((await lstat(join(home, "settings.json"))).isSymbolicLink()).toBe(false);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toEqual({
      model: "opus",
      env: { HTTPS_PROXY: "http://account:2", ...NO_PROXY_PINNED },
    });
    expect(await readFile(join(main, "settings.json"), "utf8")).toBe('{"model":"opus"}');
  });

  it("leaves a link to other settings alone in a home that isn't Paseo Subscriptions's own", async () => {
    const main = join(root, "main");
    const dotfiles = join(root, "dotfiles");
    const home = join(root, "elsewhere", "claude-work");
    process.env.CLAUDE_CONFIG_DIR = main;
    process.env.PASEO_HOME = root;
    await mkdir(home, { recursive: true });
    await mkdir(main, { recursive: true });
    await mkdir(dotfiles, { recursive: true });
    await writeFile(join(main, "settings.json"), '{"model":"opus"}');
    await writeFile(join(dotfiles, "work.json"), '{"model":"haiku"}');
    await symlink(join(dotfiles, "work.json"), join(home, "settings.json"));
    await prepareClaudeHome(home, true);
    expect(await isLinkTo(join(home, "settings.json"), join(dotfiles, "work.json"))).toBe(true);
    expect(await lstat(join(home, "settings.account.json")).catch(() => null)).toBeNull();
    // A proxy kept beside the link would never be used, so it isn't taken.
    await expect(writeAccountProxy(home, "http://127.0.0.1:7890")).rejects.toThrow(
      `links to ${join(dotfiles, "work.json")}`,
    );
    expect(await lstat(join(home, "settings.account.json")).catch(() => null)).toBeNull();
    expect(await isLinkTo(join(home, "settings.json"), join(dotfiles, "work.json"))).toBe(true);
    expect(await readFile(join(dotfiles, "work.json"), "utf8")).toBe('{"model":"haiku"}');
  });

  it("replaces any link in a home of Paseo Subscriptions's own", async () => {
    const main = join(root, "main");
    const dotfiles = join(root, "dotfiles");
    const home = join(root, "paseo-subscriptions", "data", "homes", "claude-own");
    process.env.CLAUDE_CONFIG_DIR = main;
    process.env.PASEO_HOME = root;
    await mkdir(home, { recursive: true });
    await mkdir(main, { recursive: true });
    await mkdir(dotfiles, { recursive: true });
    await writeFile(join(main, "settings.json"), '{"model":"opus"}');
    await writeFile(join(dotfiles, "work.json"), '{"model":"haiku"}');
    await symlink(join(dotfiles, "work.json"), join(home, "settings.json"));
    await prepareClaudeHome(home, true);
    expect((await lstat(join(home, "settings.json"))).isSymbolicLink()).toBe(false);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toEqual({ model: "opus" });
    expect(await readFile(join(dotfiles, "work.json"), "utf8")).toBe('{"model":"haiku"}');
  });

  it("leaves a hand-made settings.json alone until the account has its own overrides", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-h");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(home, { recursive: true });
    await mkdir(main, { recursive: true });
    await writeFile(join(main, "settings.json"), '{"model":"opus"}');
    await writeFile(join(home, "settings.json"), '{"env":{"HTTPS_PROXY":"http://by-hand:3"}}');
    await prepareClaudeHome(home, true);
    expect(await readFile(join(home, "settings.json"), "utf8")).toBe('{"env":{"HTTPS_PROXY":"http://by-hand:3"}}');
    expect(await lstat(join(home, "settings.account.json")).catch(() => null)).toBeNull();
  });

  it("keeps the previous settings when the account's overrides don't parse", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-i");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(home, { recursive: true });
    await mkdir(main, { recursive: true });
    await writeFile(join(main, "settings.json"), "{}");
    await writeFile(join(home, "settings.account.json"), '{"env":{"HTTPS_PROXY":"http://account:2"}}');
    await prepareClaudeHome(home, true);
    const before = await readFile(join(home, "settings.json"), "utf8");

    await writeFile(join(home, "settings.account.json"), '{"env":{"HTTPS_PROXY":');
    await writeFile(join(main, "settings.json"), '{"model":"opus"}');
    await expect(prepareClaudeHome(home, true)).rejects.toThrow();
    expect(await readFile(join(home, "settings.json"), "utf8")).toBe(before);
  });

  it("keeps MCP servers in step with main and leaves the account's own alone", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-b");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await sync(home, main, { mcpServers: { docs: { command: "docs-mcp" }, old: { command: "old-mcp" } } });

    // The account signs in and adds a server of its own; Claude Code writes its identity here.
    const signedIn = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    signedIn.oauthAccount = { emailAddress: "b@example.com" };
    signedIn.mcpServers = { ...signedIn.mcpServers, mine: { command: "mine-mcp" } };
    signedIn.projects = { "/work": { allowedTools: ["Bash(bun run test)"] } };
    await writeFile(join(home, ".claude.json"), JSON.stringify(signedIn));

    await sync(
      home,
      main,
      {
        mcpServers: { docs: { command: "docs-mcp-v2" }, linear: { url: "https://mcp.linear.app" } },
        projects: { "/work": { hasTrustDialogAccepted: true, allowedTools: ["Bash(ls)"] } },
      },
      5_000,
    );

    const synced = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    expect(synced.oauthAccount).toEqual({ emailAddress: "b@example.com" });
    expect(synced.mcpServers).toEqual({
      docs: { command: "docs-mcp-v2" },
      linear: { url: "https://mcp.linear.app" },
      mine: { command: "mine-mcp" },
    });
    expect(synced.projects["/work"]).toEqual({
      allowedTools: ["Bash(bun run test)", "Bash(ls)"],
      hasTrustDialogAccepted: true,
    });
    expect(await lstat(join(home, ".claude.json.lock")).catch(() => null)).toBeNull();
    // The write keeps a previous copy beside the file (0600, last 5), so a crash mid-write
    // or a bad sync can be undone from it.
    const copies = (await readdir(home)).filter((name) => name.startsWith(".claude.json.before-"));
    expect(copies).toHaveLength(1);
    expect(JSON.parse(await readFile(join(home, copies[0] as string), "utf8")).oauthAccount).toEqual({
      emailAddress: "b@example.com",
    });
  });

  it("drops the MCP servers main dropped, in a project too, and keeps the account's own there", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-projects");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    const keep = { command: "keep-mcp" };
    const gone = { command: "gone-mcp" };
    const mine = { command: "mine-mcp" };
    const servers = { mcpServers: { keep, gone } };
    await sync(home, main, { ...servers, projects: { "/some": servers, "/none": servers, "/whole": servers } });
    const own = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    for (const scope of [own, ...Object.values<{ mcpServers: unknown }>(own.projects)])
      scope.mcpServers = { keep, gone, mine };
    await writeFile(join(home, ".claude.json"), JSON.stringify(own));

    await sync(
      home,
      main,
      { mcpServers: { keep }, projects: { "/some": { mcpServers: { keep } }, "/none": { allowedTools: [] } } },
      5_000,
    );

    const synced = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    expect(synced.mcpServers).toEqual({ keep, mine });
    expect(synced.projects["/some"].mcpServers).toEqual({ keep, mine });
    expect(synced.projects["/none"].mcpServers).toEqual({ mine });
    expect(synced.projects["/whole"].mcpServers).toEqual({ mine });
  });

  it("writes an account's .claude.json through a symlink, leaving the link", async () => {
    const main = join(root, "main");
    const home = join(root, "elsewhere", "claude-linked");
    const real = join(root, "dotfiles", "claude.json");
    process.env.CLAUDE_CONFIG_DIR = main;
    for (const dir of [main, home, join(root, "dotfiles")]) await mkdir(dir, { recursive: true });
    await writeFile(real, JSON.stringify({ oauthAccount: { emailAddress: "l@example.com" } }));
    await symlink(real, join(home, ".claude.json"));
    await sync(home, main, { mcpServers: { docs: { command: "docs-mcp" } } });
    expect(await isLinkTo(join(home, ".claude.json"), real)).toBe(true);
    expect(JSON.parse(await readFile(real, "utf8"))).toMatchObject({
      oauthAccount: { emailAddress: "l@example.com" },
      mcpServers: { docs: { command: "docs-mcp" } },
    });
  });

  it("never replaces an account's .claude.json that doesn't read, and syncs it once it reads again", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-d");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await sync(home, main, { mcpServers: { docs: { command: "docs-mcp" } } });

    // Half written, say. The account's identity is in there, so it mustn't become just main's servers.
    const damaged = '{"oauthAccount":{"emailAddress":"d@example.com"},"mcpServers":';
    await writeFile(join(home, ".claude.json"), damaged);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const linear = { mcpServers: { linear: { url: "https://mcp.linear.app" } } };
    await sync(home, main, linear, 5_000);
    await sync(home, main, linear, 10_000);
    expect(await readFile(join(home, ".claude.json"), "utf8")).toBe(damaged);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();

    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "d@example.com" } }));
    await sync(home, main, linear, 15_000);
    const synced = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    expect(synced.oauthAccount).toEqual({ emailAddress: "d@example.com" });
    expect(synced.mcpServers).toEqual({ linear: { url: "https://mcp.linear.app" } });
  });

  it("keeps a copy of .claude.json before rewriting it, and restores a damaged one from it", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-r");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await sync(home, main, { mcpServers: { docs: { command: "docs-mcp" } } });

    const signedIn = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    signedIn.oauthAccount = { emailAddress: "r@example.com" };
    await writeFile(join(home, ".claude.json"), JSON.stringify(signedIn));
    await sync(home, main, { mcpServers: { docs: { command: "docs-mcp" } } }, 5_000);
    const copies = (await readdir(home)).filter((name) => name.startsWith(".claude.json.before-"));
    expect(copies).toHaveLength(1);
    expect((await stat(join(home, copies[0] as string))).mode & 0o777).toBe(0o600);

    // A torn write leaves the identity file unreadable: the next sync restores the kept copy
    // (identity intact) instead of leaving the damage in place forever.
    await writeFile(join(home, ".claude.json"), '{"oauthAccount":');
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await sync(
      home,
      main,
      { mcpServers: { docs: { command: "docs-mcp" }, linear: { url: "https://mcp.linear.app" } } },
      10_000,
    );
    warn.mockRestore();
    const restored = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    expect(restored.oauthAccount).toEqual({ emailAddress: "r@example.com" });
    expect(restored.mcpServers).toEqual({ docs: { command: "docs-mcp" }, linear: { url: "https://mcp.linear.app" } });
  });

  it("leaves .claude.json and its kept copies alone when main's change brings nothing new", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-s");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    const files = async () => (await readdir(home)).filter((name) => name.startsWith(".claude.json"));
    // The first sync makes the file, the second adds an empty `projects`.
    await sync(home, main, { mcpServers: { docs: { command: "docs-mcp" } } });
    await sync(home, main, { mcpServers: { docs: { command: "docs-mcp" } } }, 5_000);
    const before = { ino: (await stat(join(home, ".claude.json"))).ino, files: await files() };

    for (const [index, bump] of [10_000, 15_000, 20_000].entries())
      await sync(home, main, { mcpServers: { docs: { command: "docs-mcp" } }, numStartups: index }, bump);

    expect({ ino: (await stat(join(home, ".claude.json"))).ino, files: await files() }).toEqual(before);
  });

  it("leaves the user's own links alone in a home that isn't Paseo Subscriptions's own", async () => {
    const main = join(root, "main");
    const dotfiles = join(root, "dotfiles");
    const elsewhere = join(root, "elsewhere", "claude-work");
    const own = join(root, "paseo-subscriptions", "data", "homes", "claude-own");
    process.env.CLAUDE_CONFIG_DIR = main;
    process.env.PASEO_HOME = root;
    await mkdir(join(main, "skills"), { recursive: true });
    await mkdir(join(dotfiles, "skills"), { recursive: true });
    for (const home of [elsewhere, own]) {
      await mkdir(home, { recursive: true });
      await symlink(join(dotfiles, "skills"), join(home, "skills"));
      await symlink(join(dotfiles, "gone"), join(home, "notes"));
      await symlink(join(main, "agents"), join(home, "agents")); // shared once, and gone from main since
      await symlink(join(main, "..agents"), join(home, "more-agents"));
      await prepareClaudeHome(home, true);
      expect(await lstat(join(home, "agents")).catch(() => null)).toBeNull();
      expect(await lstat(join(home, "more-agents")).catch(() => null)).toBeNull();
    }
    expect(await isLinkTo(join(elsewhere, "skills"), join(dotfiles, "skills"))).toBe(true);
    expect(await isLinkTo(join(elsewhere, "notes"), join(dotfiles, "gone"))).toBe(true);
    expect(await isLinkTo(join(own, "skills"), join(main, "skills"))).toBe(true);
    expect(await lstat(join(own, "notes")).catch(() => null)).toBeNull();
  });

  describe("links to an entry of main's that is itself a link elsewhere (dotfiles)", () => {
    async function dotfiles(home: string) {
      const main = join(root, "main");
      process.env.CLAUDE_CONFIG_DIR = main;
      process.env.PASEO_HOME = root;
      await mkdir(main, { recursive: true });
      const files = [join(root, "old", "CLAUDE.md"), join(root, "new", "CLAUDE.md")] as const;
      for (const file of files) {
        await mkdir(join(file, ".."));
        await writeFile(file, file);
      }
      const point = async (to: string) => {
        await rm(join(main, "CLAUDE.md"), { force: true });
        await symlink(to, join(main, "CLAUDE.md"));
      };
      await point(files[0]);
      await prepareClaudeHome(home, true);
      expect(await isLinkTo(join(home, "CLAUDE.md"), files[0])).toBe(true);
      return { main, files, point, link: join(home, "CLAUDE.md") };
    }

    it("follow main's to a new target, and go with it, whoever's folder the home is in", async () => {
      for (const home of [
        join(root, "paseo-subscriptions", "data", "homes", "claude-own"),
        join(root, "elsewhere", "claude-work"),
      ]) {
        const { main, files, point, link } = await dotfiles(home);
        await point(files[1]);
        await prepareClaudeHome(home, true);
        expect(await isLinkTo(link, files[1])).toBe(true);
        await unlink(join(main, "CLAUDE.md"));
        await prepareClaudeHome(home, true);
        expect(await lstat(link).catch(() => null)).toBeNull();
        expect(await readFile(files[1], "utf8")).toBe(files[1]);
        for (const file of files) await rm(join(file, ".."), { recursive: true });
      }
    });

    it("still do after the home moved out of Paseo Subscriptions's own folder", async () => {
      const home = join(root, "paseo-subscriptions", "data", "homes", "claude-moved");
      const { files, point } = await dotfiles(home);
      const to = join(root, "elsewhere", "claude-moved");
      await moveHome(home, to, async () => undefined);
      await point(files[1]);
      await prepareClaudeHome(to, true);
      expect(await isLinkTo(join(to, "CLAUDE.md"), files[1])).toBe(true);
    });

    it("are recognized in a home from before links were recorded", async () => {
      const home = join(root, "elsewhere", "claude-work");
      const { files, point, link } = await dotfiles(home);
      await rm(join(home, ".zerosub-links.json"));
      await prepareClaudeHome(home, true);
      await point(files[1]);
      await prepareClaudeHome(home, true);
      expect(await isLinkTo(link, files[1])).toBe(true);
    });

    it("stay when the user put their own in place of the one made here", async () => {
      const home = join(root, "elsewhere", "claude-work");
      const { main, files, point, link } = await dotfiles(home);
      const theirs = join(root, "theirs.md");
      await writeFile(theirs, "theirs");
      await unlink(link);
      await symlink(theirs, link);
      await symlink(join(main, "gone"), join(home, "notes"));
      await point(files[1]);
      await prepareClaudeHome(home, true);
      await unlink(join(main, "CLAUDE.md"));
      await prepareClaudeHome(home, true);
      expect(await isLinkTo(link, theirs)).toBe(true);
      expect(await isLinkTo(join(home, "notes"), join(main, "gone"))).toBe(true);
    });

    it("are still replaced by the next sync when one stopped after recording that it would", async () => {
      const home = join(root, "elsewhere", "claude-work");
      const { files, point, link } = await dotfiles(home);
      const record = join(home, ".zerosub-links.json");
      await point(files[1]);
      await prepareClaudeHome(home, true);
      const recorded = await readFile(record, "utf8");
      await unlink(link);
      await symlink(files[0], link);
      await writeFile(record, recorded);
      await prepareClaudeHome(home, true);
      expect(await isLinkTo(link, files[1])).toBe(true);
    });

    it("are made again when one is deleted by hand, and the record of them is each home's own", async () => {
      const home = join(root, "elsewhere", "claude-work");
      const { main, files, link } = await dotfiles(home);
      await unlink(link);
      await writeFile(join(main, ".zerosub-links.json"), "{}");
      await prepareClaudeHome(home, true);
      expect(await isLinkTo(link, files[0])).toBe(true);
      const record = join(home, ".zerosub-links.json");
      expect((await lstat(record)).isFile()).toBe(true);
      expect((await stat(record)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await readFile(record, "utf8"))).toMatchObject({
        "CLAUDE.md": files[0],
        projects: join(main, "projects"),
      });
    });
  });

  it("leaves entries the CLI created inside the home alone", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-c");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(join(home, "plans"), { recursive: true });
    await writeFile(join(home, "plans", "mine.md"), "keep me");
    await mkdir(join(main, "plans"), { recursive: true });
    await prepareClaudeHome(home, true);
    expect((await lstat(join(home, "plans"))).isSymbolicLink()).toBe(false);
    expect(await readFile(join(home, "plans", "mine.md"), "utf8")).toBe("keep me");
  });

  describe("sessions", () => {
    const backups = async (home: string) => (await readdir(home)).filter((name) => name.startsWith("sessions.bak-"));
    function paths(name: string, parent = "homes") {
      const main = join(root, "main");
      process.env.CLAUDE_CONFIG_DIR = main;
      return { main, home: join(root, parent, name) };
    }

    it("are each account's own unless shared: a sync never links them", async () => {
      const { main, home } = paths("claude-d");
      await mkdir(join(main, "sessions"), { recursive: true });
      await prepareClaudeHome(home, true);
      expect(await lstat(join(home, "sessions")).catch(() => null)).toBeNull();
      expect(await claudeSessionsShared(home)).toBe(false);
      await mkdir(join(home, "sessions"), { recursive: true });
      await prepareClaudeHome(home, true);
      expect((await lstat(join(home, "sessions"))).isDirectory()).toBe(true);
    });

    it("stay shared through a sync, then go back to an empty private folder when unshared", async () => {
      const { main, home } = paths("claude-e");
      await shareClaudeSessions(home, true);
      await prepareClaudeHome(home, true);
      expect(await isLinkTo(join(home, "sessions"), join(main, "sessions"))).toBe(true);
      expect(await claudeSessionsShared(home)).toBe(true);
      await writeFile(join(home, "sessions", "1.json"), "{}");
      await shareClaudeSessions(home, false);
      expect((await lstat(join(home, "sessions"))).isDirectory()).toBe(true);
      expect(await readdir(join(home, "sessions"))).toEqual([]);
      expect(await readFile(join(main, "sessions", "1.json"), "utf8")).toBe("{}");
      expect(await claudeSessionsShared(home)).toBe(false);
      // Again changes nothing.
      await shareClaudeSessions(home, false);
      expect((await lstat(join(home, "sessions"))).isDirectory()).toBe(true);
    });

    it("are shared the same in a home that isn't Paseo Subscriptions's own", async () => {
      const { main, home } = paths("claude-f", "elsewhere");
      process.env.PASEO_HOME = join(root, "paseo");
      await mkdir(join(home, "sessions"), { recursive: true });
      await shareClaudeSessions(home, true);
      expect(await isLinkTo(join(home, "sessions"), join(main, "sessions"))).toBe(true);
      expect(await backups(home)).toEqual([]);
    });

    it("an account had are copied to main when shared, never over main's, and kept as a backup", async () => {
      const { main, home } = paths("claude-g");
      await mkdir(join(home, "sessions", "nested"), { recursive: true });
      await mkdir(join(main, "sessions"), { recursive: true });
      await writeFile(join(home, "sessions", "2.json"), "running");
      await writeFile(join(home, "sessions", "2.abc.key"), "secret", { mode: 0o600 });
      await writeFile(join(home, "sessions", "nested", "note"), "deep");
      await writeFile(join(home, "sessions", "3.json"), "account");
      await writeFile(join(main, "sessions", "3.json"), "main");
      await shareClaudeSessions(home, true);

      expect(await isLinkTo(join(home, "sessions"), join(main, "sessions"))).toBe(true);
      expect(await readFile(join(main, "sessions", "2.json"), "utf8")).toBe("running");
      expect(await readFile(join(main, "sessions", "nested", "note"), "utf8")).toBe("deep");
      expect((await stat(join(main, "sessions", "2.abc.key"))).mode & 0o777).toBe(0o600);
      expect(await readFile(join(main, "sessions", "3.json"), "utf8")).toBe("main");
      const [backup, ...others] = await backups(home);
      expect(others).toEqual([]);
      expect(await readFile(join(home, required(backup), "2.json"), "utf8")).toBe("running");
      expect(await readFile(join(home, required(backup), "3.json"), "utf8")).toBe("account");
      // Sharing again changes nothing.
      await shareClaudeSessions(home, true);
      expect(await backups(home)).toHaveLength(1);
    });

    it.skipIf(process.getuid?.() === 0)("stay exactly as they are when the copy fails", async () => {
      const { main, home } = paths("claude-g");
      await mkdir(join(home, "sessions"), { recursive: true });
      await mkdir(join(main, "sessions"), { recursive: true });
      await writeFile(join(home, "sessions", "5.json"), "running");
      await chmod(join(main, "sessions"), 0o500);
      try {
        await expect(shareClaudeSessions(home, true)).rejects.toThrow();
      } finally {
        await chmod(join(main, "sessions"), 0o700);
      }
      expect((await lstat(join(home, "sessions"))).isDirectory()).toBe(true);
      expect(await readFile(join(home, "sessions", "5.json"), "utf8")).toBe("running");
      expect(await backups(home)).toEqual([]);
    });

    it("that are a link of the user's elsewhere, or a file, are left alone", async () => {
      const { home } = paths("claude-i");
      const theirs = join(root, "theirs");
      await mkdir(theirs, { recursive: true });
      await mkdir(home, { recursive: true });
      await symlink(theirs, join(home, "sessions"));
      await expect(shareClaudeSessions(home, true)).rejects.toThrow(/link to another folder/);
      await expect(shareClaudeSessions(home, false)).rejects.toThrow(/link to another folder/);
      expect(await isLinkTo(join(home, "sessions"), theirs)).toBe(true);
      const other = paths("claude-j").home;
      await mkdir(other, { recursive: true });
      await writeFile(join(other, "sessions"), "not a folder");
      await expect(shareClaudeSessions(other, true)).rejects.toThrow(/isn't a folder/);
      expect(await readFile(join(other, "sessions"), "utf8")).toBe("not a folder");
    });

    it("are never written for an account removed meanwhile", async () => {
      const { home } = paths("claude-k");
      await expect(shareClaudeSessions(home, true, async () => false)).rejects.toThrow(/no longer exists/);
      expect(await lstat(home).catch(() => null)).toBeNull();
    });
  });
});

describe.skipIf(process.platform === "darwin")("MCP sign-ins shared between accounts", () => {
  const LINEAR = "plugin:linear:linear|638130d5ab3558f4";
  const NOTION = "plugin:Notion:notion|eac663db915250e7";
  const signedIn = (serverName: string, accessToken: string, expiresAt: number) => ({
    serverName,
    serverUrl: `https://${serverName}.example/mcp`,
    accessToken,
    refreshToken: `${accessToken}-refresh`,
    expiresAt,
    clientId: "client",
  });
  const signedOut = (serverName: string) => ({
    serverName,
    serverUrl: `https://${serverName}.example/mcp`,
    accessToken: "",
    discoveryState: {},
  });

  let main: string;
  let home: string;
  beforeEach(async () => {
    main = join(root, "main");
    home = join(root, "homes", "claude-m");
    process.env.CLAUDE_CONFIG_DIR = main;
    delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
    await mkdir(main, { recursive: true });
    await mkdir(home, { recursive: true });
    setShareMcpSignIns(true);
  });
  afterEach(() => setShareMcpSignIns(false));

  it("copies nothing while the preference is off, as it is by default", async () => {
    expect(preferences.schema.parse({}).shareMcpSignIns).toBe(false);
    setShareMcpSignIns(false);
    await store(main, {
      claudeAiOauth: {},
      mcpOAuth: { [LINEAR]: signedIn("plugin:linear:linear", "main-linear", 2_000) },
    });
    await store(home, { claudeAiOauth: {}, mcpOAuth: { [NOTION]: signedIn("plugin:Notion:notion", "notion", 3_000) } });
    await prepareClaudeHome(home, true);
    expect((await credentials(home)).mcpOAuth).toEqual({ [NOTION]: signedIn("plugin:Notion:notion", "notion", 3_000) });
    expect((await credentials(main)).mcpOAuth).toEqual({
      [LINEAR]: signedIn("plugin:linear:linear", "main-linear", 2_000),
    });
  });

  const credentials = async (dir: string) => JSON.parse(await readFile(join(dir, ".credentials.json"), "utf8"));
  const store = (dir: string, value: unknown) =>
    writeFile(join(dir, ".credentials.json"), JSON.stringify(value), { mode: 0o600 });

  it("gives an account main's sign-ins without touching its own Claude sign-in", async () => {
    await store(main, {
      claudeAiOauth: { accessToken: "main-claude" },
      mcpOAuth: { [LINEAR]: signedIn("plugin:linear:linear", "main-linear", 2_000) },
    });
    await store(home, {
      claudeAiOauth: { accessToken: "home-claude" },
      mcpOAuth: { [LINEAR]: signedOut("plugin:linear:linear") },
    });
    await writeFile(
      join(home, "mcp-needs-auth-cache.json"),
      JSON.stringify({ "plugin:linear:linear": { timestamp: Date.now() }, "plugin:figma:figma": { timestamp: 1 } }),
    );
    await prepareClaudeHome(home, true);

    const own = await credentials(home);
    expect(own.claudeAiOauth).toEqual({ accessToken: "home-claude" });
    expect(own.mcpOAuth[LINEAR]).toEqual(signedIn("plugin:linear:linear", "main-linear", 2_000));
    expect((await stat(join(home, ".credentials.json"))).mode & 0o777).toBe(0o600);
    // Only the server whose sign-in arrived stops being skipped as needing one.
    expect(JSON.parse(await readFile(join(home, "mcp-needs-auth-cache.json"), "utf8"))).toEqual({
      "plugin:figma:figma": { timestamp: 1 },
    });
    expect((await credentials(main)).claudeAiOauth).toEqual({ accessToken: "main-claude" });
  });

  it("never links main's kept credentials into an account, nor restores them as its own", async () => {
    const copy = ".credentials.json.before-2026-12-22T10-00-00-000Z-0a1b2c3d";
    await store(main, { claudeAiOauth: { accessToken: "main-claude" }, mcpOAuth: {} });
    await writeFile(join(main, copy), JSON.stringify({ claudeAiOauth: { accessToken: "main-claude" }, mcpOAuth: {} }));
    // As linked by an earlier version.
    await symlink(join(main, copy), join(home, copy));
    await writeFile(join(home, ".credentials.json"), "{ torn");
    await prepareClaudeHome(home, true);
    expect(await lstat(join(home, copy)).catch(() => null)).toBeNull();
    expect(await lstat(join(main, copy))).toBeTruthy();
    expect(await readFile(join(home, ".credentials.json"), "utf8")).toBe("{ torn");
  });

  it("leaves no copy of a credential store it wrote, nor writes one that doesn't read from an old copy", async () => {
    await store(main, { claudeAiOauth: {}, mcpOAuth: { [LINEAR]: signedIn("plugin:linear:linear", "main", 2_000) } });
    await store(home, { claudeAiOauth: {}, mcpOAuth: { [NOTION]: signedIn("plugin:Notion:notion", "own", 3_000) } });
    await prepareClaudeHome(home, true);
    for (const dir of [main, home]) {
      expect(Object.keys((await credentials(dir)).mcpOAuth)).toHaveLength(2);
      expect((await readdir(dir)).filter((name) => name.startsWith(".credentials.json."))).toEqual([]);
    }

    const copy = ".credentials.json.before-2026-12-22T10-00-00-000Z-0a1b2c3d";
    await writeFile(join(home, copy), JSON.stringify({ claudeAiOauth: { accessToken: "old" }, mcpOAuth: {} }));
    await writeFile(join(home, ".credentials.json"), "{ torn");
    await prepareClaudeHome(home, true);
    expect(await readFile(join(home, ".credentials.json"), "utf8")).toBe("{ torn");
  });

  it("brings an account's sign-in or refreshed token back to main, so every other account gets it", async () => {
    const other = join(root, "homes", "claude-o");
    await mkdir(other, { recursive: true });
    await store(main, { claudeAiOauth: {}, mcpOAuth: { [LINEAR]: signedIn("plugin:linear:linear", "old", 1_000) } });
    await store(home, {
      claudeAiOauth: {},
      mcpOAuth: {
        [LINEAR]: signedIn("plugin:linear:linear", "rotated", 5_000),
        [NOTION]: signedIn("plugin:Notion:notion", "notion", 3_000),
      },
    });
    await store(other, { claudeAiOauth: {}, mcpOAuth: { [LINEAR]: signedIn("plugin:linear:linear", "old", 1_000) } });
    await prepareClaudeHome(home, true);
    await prepareClaudeHome(other, true);

    for (const dir of [main, other]) {
      const { mcpOAuth } = await credentials(dir);
      expect(mcpOAuth[LINEAR].accessToken).toBe("rotated");
      expect(mcpOAuth[NOTION].accessToken).toBe("notion");
    }
  });

  it("leaves an account that isn't signed in without a credential store", async () => {
    await store(main, {
      claudeAiOauth: {},
      mcpOAuth: { [LINEAR]: signedIn("plugin:linear:linear", "main-linear", 2_000) },
    });
    await prepareClaudeHome(home, true);
    expect(await lstat(join(home, ".credentials.json")).catch(() => null)).toBeNull();
  });

  it("waits while Claude Code is writing an account's credential store", async () => {
    await store(main, {
      claudeAiOauth: {},
      mcpOAuth: { [LINEAR]: signedIn("plugin:linear:linear", "main-linear", 2_000) },
    });
    await store(home, { claudeAiOauth: {} });
    await mkdir(join(home, ".storage-write.lock"));
    await prepareClaudeHome(home, true);
    expect((await credentials(home)).mcpOAuth).toBeUndefined();

    await rmdir(join(home, ".storage-write.lock"));
    await prepareClaudeHome(home, true);
    expect((await credentials(home)).mcpOAuth[LINEAR].accessToken).toBe("main-linear");
  });

  it("reads main's sign-ins where CLAUDE_SECURESTORAGE_CONFIG_DIR puts them", async () => {
    const secure = join(root, "secure");
    await mkdir(secure, { recursive: true });
    process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = secure;
    await store(secure, {
      claudeAiOauth: {},
      mcpOAuth: { [LINEAR]: signedIn("plugin:linear:linear", "secure-linear", 2_000) },
    });
    await store(home, { claudeAiOauth: {} });
    await prepareClaudeHome(home, true);
    expect((await credentials(home)).mcpOAuth[LINEAR].accessToken).toBe("secure-linear");
  });

  it("decides which entry is fresher", () => {
    expect(fresherMcpOAuth(signedOut("s"), signedIn("s", "t", 1))).toBe(false);
    expect(fresherMcpOAuth(signedIn("s", "t", 1), signedOut("s"))).toBe(true);
    expect(fresherMcpOAuth(signedIn("s", "t", 1), undefined)).toBe(true);
    expect(fresherMcpOAuth(signedIn("s", "new", 2), signedIn("s", "old", 1))).toBe(true);
    expect(fresherMcpOAuth(signedIn("s", "same", 1), signedIn("s", "other", 1))).toBe(false);
    // Claude Code saves no expiresAt for a token response without expires_in: nothing then says which is newer.
    const noExpiry = (token: string) => {
      const { expiresAt: _, ...entry } = signedIn("s", token, 0);
      return entry;
    };
    expect(fresherMcpOAuth(signedIn("s", "older", 1), noExpiry("newer"))).toBe(false);
    expect(fresherMcpOAuth(noExpiry("newer"), signedIn("s", "older", 1))).toBe(false);
    expect(fresherMcpOAuth(noExpiry("a"), noExpiry("b"))).toBe(false);
    expect(fresherMcpOAuth(noExpiry("a"), signedOut("s"))).toBe(true);
  });

  it("keeps an account's newer sign-in that has no expiry over main's older one that has", async () => {
    const { expiresAt: _, ...newer } = signedIn("plugin:linear:linear", "newer", 0);
    await store(main, { claudeAiOauth: {}, mcpOAuth: { [LINEAR]: signedIn("plugin:linear:linear", "older", 1_000) } });
    await store(home, { claudeAiOauth: {}, mcpOAuth: { [LINEAR]: newer } });
    await prepareClaudeHome(home, true);
    expect((await credentials(home)).mcpOAuth[LINEAR]).toEqual(newer);
  });
});

describe("writeJsonUnsynced", () => {
  it("leaves no copy behind when the file can't be replaced", async () => {
    // A folder with something in it can't be replaced by a file: the rename fails.
    const target = join(root, "store");
    await mkdir(join(target, "inside"), { recursive: true });
    await expect(writeJsonUnsynced(target, { secret: "token" })).rejects.toThrow();
    expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("prepareCodexHome", () => {
  it("shares sessions and config but not credentials, caches or databases", async () => {
    const main = join(root, "codex");
    const home = join(root, "homes", "codex-a");
    process.env.CODEX_HOME = main;
    await mkdir(join(main, "skills"), { recursive: true });
    for (const name of [
      "auth.json",
      ".credentials.json",
      "config.toml",
      "models_cache.json",
      "state_5.sqlite",
      "state_5.sqlite-wal",
      "..codex-global-state.json.tmp-1",
    ]) {
      await writeFile(join(main, name), "");
    }
    await prepareCodexHome(home, true);

    expect(await isLinkTo(join(home, "config.toml"), join(main, "config.toml"))).toBe(true);
    expect(await isLinkTo(join(home, "sessions"), join(main, "sessions"))).toBe(true);
    expect(await codexSessionsShared(home, null)).toBe(true);
    expect(await isLinkTo(join(home, "archived_sessions"), join(main, "archived_sessions"))).toBe(true);
    for (const name of [
      "auth.json",
      ".credentials.json",
      "models_cache.json",
      "state_5.sqlite",
      "state_5.sqlite-wal",
      "..codex-global-state.json.tmp-1",
    ]) {
      expect(await lstat(join(home, name)).catch(() => null)).toBeNull();
    }
  });

  it("drops the link to the CLI login's MCP sign-ins that earlier versions made, not one made since", async () => {
    const main = join(root, "codex");
    const home = join(root, "homes", "codex-a");
    process.env.CODEX_HOME = main;
    await mkdir(main, { recursive: true });
    await mkdir(home, { recursive: true });
    await writeFile(join(main, ".credentials.json"), "{}");
    const link = join(home, ".credentials.json");
    await symlink(join(main, ".credentials.json"), link);
    await prepareCodexHome(home, true);
    expect(await lstat(link).catch(() => null)).toBeNull();
    await symlink(join(main, ".credentials.json"), link);
    await prepareCodexHome(home, true);
    expect(await isLinkTo(link, join(main, ".credentials.json"))).toBe(true);
    // One in the sync's own record is the sync's.
    await writeFile(join(home, ".zerosub-links.json"), JSON.stringify({ ".credentials.json": await readlink(link) }));
    await prepareCodexHome(home, true);
    expect(await lstat(link).catch(() => null)).toBeNull();
  });

  it("never links azure.json into any Codex home, and gives an Azure account's home a config.toml of its own", async () => {
    const main = join(root, "codex");
    process.env.CODEX_HOME = main;
    await mkdir(main, { recursive: true });
    await writeFile(join(main, "config.toml"), 'model = "gpt-5"\n');
    await writeFile(join(main, "azure.json"), '{"endpoint":"https://example.invalid/openai/v1","key":"not-this-one"}');
    const subscription = join(root, "homes", "codex-sub");
    await prepareCodexHome(subscription, true);
    expect(await lstat(join(subscription, "azure.json")).catch(() => null)).toBeNull();
    expect(isAzureHome(subscription)).toBe(false);
    expect(await isLinkTo(join(subscription, "config.toml"), join(main, "config.toml"))).toBe(true);

    const azure = join(root, "homes", "codex-azure");
    await writeAzureAccount(azure, {
      endpoint: "https://example-resource.openai.azure.com/openai/v1",
      key: "own-key-0123456789",
      prices: {},
    });
    await prepareCodexHome(azure, true);
    expect(JSON.parse(await readFile(join(azure, "azure.json"), "utf8"))).toMatchObject({ key: "own-key-0123456789" });
    expect((await lstat(join(azure, "config.toml"))).isSymbolicLink()).toBe(false);
    expect(await readFile(join(azure, "config.toml"), "utf8")).toContain('model_provider = "zerosub_azure"');
  });

  it("treats a plain sessions directory as private, including one a failed junction would leave", async () => {
    const main = join(root, "codex");
    const home = join(root, "homes", "codex-plain");
    process.env.CODEX_HOME = main;
    await mkdir(join(main, "sessions"), { recursive: true });
    await mkdir(join(home, "sessions"), { recursive: true });
    expect(await codexSessionsShared(home, null)).toBe(false);
    expect(await codexSessionsShared(join(root, "homes", "missing"), null)).toBe(false);
  });

  it("rejects a sessions link that points somewhere else", async () => {
    const main = join(root, "codex");
    const home = join(root, "homes", "codex-elsewhere");
    const elsewhere = join(root, "elsewhere");
    process.env.CODEX_HOME = main;
    await mkdir(join(main, "sessions"), { recursive: true });
    await mkdir(elsewhere, { recursive: true });
    await mkdir(home, { recursive: true });
    await symlink(elsewhere, join(home, "sessions"));
    expect(await codexSessionsShared(home, null)).toBe(false);
  });
});

describe("moveHome", () => {
  it("rejects a move to the same directory", async () => {
    const home = join(root, "home");
    await mkdir(home);
    await expect(moveHome(home, home, async () => undefined)).rejects.toThrow("already there");
  });

  it.skipIf(process.platform !== "linux")("copies and flushes a home moved to another disk", async ({ skip }) => {
    const elsewhere = await mkdtemp("/dev/shm/zerosub-homes-").catch(() => null);
    if (!elsewhere || (await stat(elsewhere)).dev === (await stat(root)).dev) return skip("no second filesystem");
    try {
      const from = join(root, "claude-a");
      const to = join(elsewhere, "claude-a");
      await mkdir(join(from, "sessions"), { recursive: true });
      await writeFile(join(from, "sessions", "1.json"), "{}");
      await symlink(join(root, "gone"), join(from, "projects"));
      await moveHome(from, to, async () => undefined);
      expect(await readFile(join(to, "sessions", "1.json"), "utf8")).toBe("{}");
      expect(await readlink(join(to, "projects"))).toBe(join(root, "gone"));
      expect(await lstat(from).catch(() => null)).toBeNull();
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("serializes concurrent moves in opposite directions", async () => {
    const from = join(root, "a");
    const to = join(root, "b");
    await mkdir(from);
    await writeFile(join(from, "data"), "keep");
    const commit = vi.fn(async () => undefined);

    await Promise.all([moveHome(from, to, commit), moveHome(to, from, commit)]);

    expect(commit).toHaveBeenCalledTimes(2);
    expect(await readFile(join(from, "data"), "utf8")).toBe("keep");
    await expect(lstat(to)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("removeHome", () => {
  it("deletes the home without touching what its links point at", async () => {
    process.env.PASEO_HOME = root;
    const main = join(root, "main");
    const home = join(root, "paseo-subscriptions", "data", "homes", "claude-x");
    await mkdir(join(main, "projects"), { recursive: true });
    await writeFile(join(main, "projects", "conversation.jsonl"), "keep");
    await mkdir(home, { recursive: true });
    await symlink(join(main, "projects"), join(home, "projects"));
    await writeFile(join(home, ".claude.json"), "{}");

    await removeHome(home);

    expect(await lstat(home).catch(() => null)).toBeNull();
    expect(await readFile(join(main, "projects", "conversation.jsonl"), "utf8")).toBe("keep");
    const trash = join(root, "paseo-subscriptions", "data", "trash");
    const trashed = await readdir(trash);
    expect(trashed).toHaveLength(1);
    expect(await readFile(join(trash, trashed[0] ?? "", ".claude.json"), "utf8")).toBe("{}");
    expect(await isLinkTo(join(trash, trashed[0] ?? "", "projects"), join(main, "projects"))).toBe(true);
  });

  it("leaves the home in place when it can't be moved to the trash", async () => {
    process.env.PASEO_HOME = root;
    const data = join(root, "paseo-subscriptions", "data");
    const home = join(data, "homes", "claude-x");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, ".claude.json"), "{}");
    // A file where the trash directory must be created: the move fails, and the deletion that
    // would have followed it must stop too, so the home survives for a later cleanup pass.
    await writeFile(join(data, "trash"), "occupied");

    await removeHome(home);

    expect(await readFile(join(home, ".claude.json"), "utf8")).toBe("{}");
  });

  it.skipIf(process.platform !== "linux")("trashes a home when homes/ is on another disk", async ({ skip }) => {
    const elsewhere = await mkdtemp("/dev/shm/zerosub-homes-").catch(() => null);
    if (!elsewhere) return skip("no second filesystem");
    try {
      if ((await stat(elsewhere)).dev === (await stat(root)).dev) return skip("no second filesystem");
      process.env.PASEO_HOME = root;
      process.env.CLAUDE_CONFIG_DIR = join(root, "main");
      const data = join(root, "paseo-subscriptions", "data");
      await mkdir(data, { recursive: true });
      await symlink(elsewhere, join(data, "homes"));
      const home = join(data, "homes", "claude-x");
      await mkdir(home);
      await writeFile(join(home, "settings.account.json"), "{}");
      expect(await removeHome(home)).toBe(true);
      expect(await readdir(elsewhere)).toEqual([]);
      const [trashed] = await readdir(join(data, "trash"));
      expect(await readFile(join(data, "trash", required(trashed), "settings.account.json"), "utf8")).toBe("{}");
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("purges only trashed homes older than the retention week", async () => {
    process.env.PASEO_HOME = root;
    const trash = join(root, "paseo-subscriptions", "data", "trash");
    const stamp = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().replace(/[:.]/g, "-");
    const old = join(trash, `claude-old--${stamp(8)}`);
    const recent = join(trash, `claude-new--${stamp(1)}`);
    for (const folder of [old, recent]) {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, ".claude.json"), "{}");
    }
    // Entries that don't match the trash naming are left alone, however old their name claims.
    const other = join(trash, "keep-me");
    await mkdir(other, { recursive: true });
    const linked = join(trash, `claude-link--${stamp(8)}`);
    await symlink(other, linked, "junction");
    await symlink(recent, join(other, "saved"), "junction");

    await purgeHomeTrash();

    expect(await lstat(old).catch(() => null)).toBeNull();
    expect((await lstat(recent)).isDirectory()).toBe(true);
    expect((await lstat(other)).isDirectory()).toBe(true);
    await expect(lstat(linked)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await isLinkTo(join(other, "saved"), recent)).toBe(true);
  });

  it("keeps a managed home and its links when the trash directory is itself a link", async () => {
    process.env.PASEO_HOME = root;
    const data = join(root, "paseo-subscriptions", "data");
    const home = join(data, "homes", "claude-x");
    const outside = join(root, "elsewhere");
    await mkdir(home, { recursive: true });
    await mkdir(outside);
    await symlink(outside, join(home, "saved"), "junction");
    await symlink(outside, join(data, "trash"), "junction");

    await expect(removeHome(home)).resolves.toBe(false);
    expect(await isLinkTo(join(home, "saved"), outside)).toBe(true);
    expect(await readdir(outside)).toEqual([]);
  });

  it("refuses anything outside zerosub's homes directory", async () => {
    process.env.PASEO_HOME = root;
    const outside = join(root, "elsewhere");
    await mkdir(outside, { recursive: true });
    await removeHome(outside);
    expect((await lstat(outside)).isDirectory()).toBe(true);
  });

  it("leaves the CLI login alone under a symlinked homes directory", async () => {
    process.env.PASEO_HOME = root;
    const outside = join(root, "elsewhere");
    const main = join(outside, "claude-main");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await writeFile(join(main, "settings.json"), "{}");
    await mkdir(join(root, "paseo-subscriptions", "data"), { recursive: true });
    await symlink(outside, join(root, "paseo-subscriptions", "data", "homes"), "junction");

    await removeHome(join(root, "paseo-subscriptions", "data", "homes", "claude-main"));

    expect(await readFile(join(main, "settings.json"), "utf8")).toBe("{}");
  });

  it("keeps a managed directory that contains the main Claude credential store", async () => {
    process.env.PASEO_HOME = root;
    const managed = join(root, "paseo-subscriptions", "data", "homes", "claude-x");
    const storage = join(managed, "secure-storage");
    const credentials = join(storage, ".credentials.json");
    process.env.CLAUDE_CONFIG_DIR = join(root, "main");
    process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = storage;
    await mkdir(storage, { recursive: true });
    await writeFile(credentials, "{}");

    await removeHome(managed);

    expect(await readFile(credentials, "utf8")).toBe("{}");
  });

  it("does not reuse the sync cache after a home is recreated", async () => {
    process.env.PASEO_HOME = root;
    const main = join(root, "main");
    const home = join(root, "paseo-subscriptions", "data", "homes", "claude-x");
    process.env.CLAUDE_CONFIG_DIR = main;
    await prepareClaudeHome(home);
    await removeHome(home);

    await prepareClaudeHome(home);

    expect(await isLinkTo(join(home, "projects"), join(main, "projects"))).toBe(true);
  });

  it("refuses a path that only starts with the homes directory", async () => {
    process.env.PASEO_HOME = root;
    const outside = join(root, "paseo-subscriptions", "data", "elsewhere");
    await mkdir(outside, { recursive: true });
    await mkdir(join(root, "paseo-subscriptions", "data", "homes", "claude-x"), { recursive: true });
    await removeHome(
      [join(root, "paseo-subscriptions", "data", "homes", "claude-x"), "..", "..", "elsewhere"].join(sep),
    );
    expect((await lstat(outside)).isDirectory()).toBe(true);
  });

  it("isn't undone by a sync that was waiting for the home, once its account has gone", async () => {
    process.env.PASEO_HOME = root;
    const main = join(root, "main");
    const home = join(root, "paseo-subscriptions", "data", "homes", "claude-y");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(join(main, "projects"), { recursive: true });
    await prepareClaudeHome(home, true);

    let registered = true;
    const removing = removeHome(home);
    const syncing = prepareClaudeHome(home, true, async () => registered);
    registered = false; // the account went before the sync got to the home
    await Promise.all([removing, syncing]);

    expect(await lstat(home).catch(() => null)).toBeNull();
  });

  it("leaves a Codex home alone once its account has gone", async () => {
    const main = join(root, "codex-main");
    const home = join(root, "paseo-subscriptions", "data", "homes", "codex-y");
    process.env.CODEX_HOME = main;
    await mkdir(main, { recursive: true });
    await prepareCodexHome(home, true, async () => false);
    expect(await lstat(home).catch(() => null)).toBeNull();
  });
});

describe("mergeShared", () => {
  it("merges objects, unions lists and adopts true", () => {
    expect(mergeShared({ a: 1, mine: 2 }, { a: 3, b: 4 })).toEqual({ a: 3, b: 4, mine: 2 });
    expect(mergeShared({ gone: 1, mine: 2 }, { a: 1 }, new Set(["gone", "a"]))).toEqual({ a: 1, mine: 2 });
    expect(mergeShared(["x"], ["x", "y"])).toEqual(["x", "y"]);
    expect(mergeShared(["x", "x"], ["x", "y", "y"])).toEqual(["x", "x", "y"]);
    expect(mergeShared(false, true)).toBe(true);
    expect(mergeShared(true, false)).toBe(true);
  });

  it("unions an NFD entry with its NFC twin, and objects by sorted keys in NFC", () => {
    expect(mergeShared(["caf\u00e9"], ["cafe\u0301"])).toEqual(["caf\u00e9"]);
    expect(mergeShared([{ a: 1, b: 2 }], [{ b: 2, a: 1 }])).toEqual([{ a: 1, b: 2 }]);
    expect(mergeShared([{ "cafe\u0301": 1 }], [{ "caf\u00e9": 1 }])).toEqual([{ "cafe\u0301": 1 }]);
  });
});

describe("account proxy", () => {
  it("sets all four proxy variables, keeps the account's other overrides, and clears cleanly", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-p");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(home, { recursive: true });
    await mkdir(main, { recursive: true });
    await writeFile(
      join(main, "settings.json"),
      JSON.stringify({ env: { https_proxy: "http://main:1", DISABLE_TELEMETRY: "1" } }),
    );
    await writeFile(join(home, "settings.account.json"), JSON.stringify({ model: "sonnet", env: { MY_VAR: "x" } }));

    await writeAccountProxy(home, "http://127.0.0.1:7890");
    const proxy = {
      https_proxy: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      http_proxy: "http://127.0.0.1:7890",
      HTTP_PROXY: "http://127.0.0.1:7890",
    };
    expect(JSON.parse(await readFile(join(home, "settings.account.json"), "utf8"))).toEqual({
      model: "sonnet",
      env: { MY_VAR: "x", ...proxy },
    });
    // Generated straight away, with the account's proxy winning over main's lower-case one.
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toEqual({
      env: { DISABLE_TELEMETRY: "1", MY_VAR: "x", ...proxy, ...NO_PROXY_PINNED },
      model: "sonnet",
    });
    expect(await proxyFromEnv(await readClaudeAccountEnv(home))).toBe("http://127.0.0.1:7890");

    await writeAccountProxy(home, null);
    expect(JSON.parse(await readFile(join(home, "settings.account.json"), "utf8"))).toEqual({
      model: "sonnet",
      env: { MY_VAR: "x" },
    });
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8")).env).toEqual({
      https_proxy: "http://main:1",
      DISABLE_TELEMETRY: "1",
      MY_VAR: "x",
    });
    expect(await proxyFromEnv(await readClaudeAccountEnv(home))).toBeNull();
  });

  it("sets up a brand-new home, before anything else exists in it", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-new");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await writeAccountProxy(home, "http://127.0.0.1:7890");
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8")).env.HTTPS_PROXY).toBe(
      "http://127.0.0.1:7890",
    );
  });

  it("writes nothing, nor makes the home again, for an account removed meanwhile", async () => {
    const home = join(root, "homes", "claude-gone");
    process.env.CLAUDE_CONFIG_DIR = join(root, "main");
    const gone = async () => false;
    await expect(writeAccountProxy(home, "http://127.0.0.1:7890", gone)).rejects.toThrow(
      "That account no longer exists.",
    );
    const api = {
      keyKind: "auth_token" as const,
      key: "secret-token",
      baseUrl: null,
      disableTelemetry: false,
      disableErrorReporting: false,
      disableNonessentialTraffic: false,
    };
    await expect(writeAccountApi(home, api, gone)).rejects.toThrow("That account no longer exists.");
    expect(await lstat(home).catch(() => null)).toBeNull();
  });

  it("adopts a hand-made settings.json as the account's overrides instead of dropping it", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-h2");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(home, { recursive: true });
    await mkdir(main, { recursive: true });
    await writeFile(join(main, "settings.json"), '{"model":"opus","hooks":{}}');
    await writeFile(join(home, "settings.json"), '{"model":"haiku","env":{"KEEP":"1"}}');
    await writeAccountProxy(home, "http://127.0.0.1:7890");
    const settings = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    expect(settings.model).toBe("haiku");
    expect(settings.hooks).toEqual({});
    expect(settings.env.KEEP).toBe("1");
    expect(settings.env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
  });

  it("preserves invalid overrides and reports their path without revealing the key", async () => {
    const home = join(root, "homes", "claude-bad");
    process.env.CLAUDE_CONFIG_DIR = join(root, "main");
    await mkdir(home, { recursive: true });
    const path = join(home, "settings.account.json");
    const malformed = '{"env":{"ANTHROPIC_API_KEY":sk-ant-api03-secret}}';
    await writeFile(path, malformed);
    await expect(writeAccountProxy(home, "http://127.0.0.1:7890")).rejects.toHaveProperty(
      "message",
      `${path} isn't valid JSON`,
    );
    expect(await readFile(path, "utf8")).toBe(malformed);
  });

  it("wins over one typed into settings.json, or taken out of it, since the last sync, which keeps its other edits", async () => {
    process.env.CLAUDE_CONFIG_DIR = join(root, "main");
    for (const typed of ["http://127.0.0.1:2222", null]) {
      const home = join(root, "homes", `claude-${typed ? "typed" : "cleared"}`);
      const target = join(home, "settings.json");
      await writeAccountProxy(home, "http://127.0.0.1:1111");
      const { env, ...rest } = JSON.parse(await readFile(target, "utf8"));
      for (const key of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"]) {
        if (typed) env[key] = typed;
        else delete env[key];
      }
      await writeFile(target, JSON.stringify({ ...rest, env, model: "haiku" }));

      await writeAccountProxy(home, "http://127.0.0.1:3333");

      const settings = JSON.parse(await readFile(target, "utf8"));
      expect(settings.model).toBe("haiku");
      expect(proxyFromEnv(settings.env)).toBe("http://127.0.0.1:3333");
      expect(proxyFromEnv(await readClaudeAccountEnv(home))).toBe("http://127.0.0.1:3333");
    }
  });

  it("isn't saved while main's settings don't parse, so the account never shows a proxy it doesn't use", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-main-bad");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await writeFile(join(main, "settings.json"), '{"model":"opus"}');
    await prepareClaudeHome(home, true);
    const before = await readFile(join(home, "settings.json"), "utf8");

    // A trailing comma is enough: the account's settings.json can't be made again until it's fixed.
    await writeFile(join(main, "settings.json"), '{"model":"opus",}');
    await expect(writeAccountProxy(home, "http://127.0.0.1:7890")).rejects.toThrow(
      `${join(main, "settings.json")} isn't valid JSON`,
    );
    expect(await proxyFromEnv(await readClaudeAccountEnv(home))).toBeNull();
    expect(JSON.parse(await readFile(join(home, "settings.account.json"), "utf8"))).toEqual({});
    expect(await readFile(join(home, "settings.json"), "utf8")).toBe(before);

    await writeFile(join(main, "settings.json"), '{"model":"opus"}');
    await writeAccountProxy(home, "http://127.0.0.1:7890");
    expect(await proxyFromEnv(await readClaudeAccountEnv(home))).toBe("http://127.0.0.1:7890");
  });

  it("preserves malformed account settings and refuses proxy changes until they are fixed", async () => {
    process.env.CLAUDE_CONFIG_DIR = join(root, "main");
    const home = join(root, "account");
    await prepareClaudeHome(home, true);
    const target = join(home, "settings.json");
    const malformed = '{"env":{"ANTHROPIC_API_KEY":unfinished';
    await writeFile(target, malformed);
    await expect(prepareClaudeHome(home, true)).rejects.toThrow(`${target} isn't valid JSON`);
    await expect(writeAccountProxy(home, "http://127.0.0.1:7890")).rejects.toThrow(`${target} isn't valid JSON`);
    expect(await readFile(target, "utf8")).toBe(malformed);
    expect(JSON.parse(await readFile(join(home, "settings.account.json"), "utf8"))).toEqual({});
  });
});

describe("mergeSettings", () => {
  it("lets the account win and merges objects one level deep", () => {
    expect(
      mergeSettings({ env: { A: "1", B: "2" }, model: "opus", list: ["x"] }, { env: { B: "3" }, list: ["y"] }),
    ).toEqual({
      env: { A: "1", B: "3" },
      model: "opus",
      list: ["y"],
    });
  });
});

describe("a home's settings.account.json marker", () => {
  it("is written at the first sync even without main settings, so main's later settings still reach the home", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-early");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.account.json"), "utf8"))).toEqual({});

    // Claude Code writes the generated file itself (for /model, say); main gets settings later.
    await writeFile(join(home, "settings.json"), '{"model":"haiku"}');
    await writeFile(join(main, "settings.json"), JSON.stringify({ env: { SHARED: "1" } }));
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toEqual({
      env: { SHARED: "1" },
      model: "haiku",
    });
  });

  it("is flushed to disk, as are settings.json and .claude.json: a sync can't go on from an empty one", async () => {
    process.env.CLAUDE_CONFIG_DIR = join(root, "main");
    const home = join(root, "homes", "claude-flushed");
    const probe = await open(join(root, "probe"), "w");
    const handle = Object.getPrototypeOf(probe);
    await probe.close();
    const flushed = new Set<number>();
    const sync = vi.spyOn(handle, "sync").mockImplementation(async function (this: typeof probe) {
      flushed.add((await this.stat()).ino);
    });
    try {
      await prepareClaudeHome(home, true);
    } finally {
      sync.mockRestore();
    }
    for (const name of ["settings.account.json", "settings.json", ".claude.json"])
      expect(flushed.has((await stat(join(home, name))).ino), name).toBe(true);
  });

  it("lets a settings.json a crash left empty be made again", async () => {
    process.env.CLAUDE_CONFIG_DIR = join(root, "main");
    const home = join(root, "homes", "claude-empty");
    await writeAccountProxy(home, "http://127.0.0.1:7890");
    await writeFile(join(home, "settings.json"), "");
    await prepareClaudeHome(home, true);
    expect(proxyFromEnv(JSON.parse(await readFile(join(home, "settings.json"), "utf8")).env)).toBe(
      "http://127.0.0.1:7890",
    );
  });

  it("keeps what Claude Code saves in an added account's settings.json as the account's own, and main's later changes still reach it", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-own");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await writeFile(
      join(main, "settings.json"),
      JSON.stringify({ model: "opus", enabledPlugins: { a: true }, theme: "dark" }),
    );
    await prepareClaudeHome(home, true);
    await writeAccountProxy(home, "http://127.0.0.1:7890");

    // /model and enabling a plugin there: Claude Code rewrites the whole file, everything else as it was.
    const generated = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({ ...generated, model: "haiku", enabledPlugins: { a: true, b: true } }),
    );
    await prepareClaudeHome(home, true);
    const own = JSON.parse(await readFile(join(home, "settings.account.json"), "utf8"));
    expect(own).toEqual({
      env: expect.objectContaining({ HTTPS_PROXY: "http://127.0.0.1:7890" }),
      model: "haiku",
      enabledPlugins: { b: true },
    });
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toMatchObject({
      model: "haiku",
      enabledPlugins: { a: true, b: true },
      theme: "dark",
    });

    // Main's own changes still come through underneath, and a sync with nothing new changes nothing.
    await writeFile(
      join(main, "settings.json"),
      JSON.stringify({ model: "sonnet", enabledPlugins: { a: false, c: true }, theme: "light" }),
    );
    await prepareClaudeHome(home, true);
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toMatchObject({
      model: "haiku",
      enabledPlugins: { a: false, b: true, c: true },
      theme: "light",
    });
    expect(JSON.parse(await readFile(join(home, "settings.account.json"), "utf8"))).toEqual(own);

    // A setting of the account's own that Claude Code takes out goes from its overrides too.
    const now = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    delete now.model;
    await writeFile(join(home, "settings.json"), JSON.stringify(now));
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.account.json"), "utf8")).model).toBeUndefined();
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8")).model).toBe("sonnet");
  });

  it("keeps a new proxy when the sync that wrote it stopped halfway", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-halfway");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await writeFile(join(main, "settings.json"), JSON.stringify({ theme: "dark" }));
    await writeAccountProxy(home, "http://127.0.0.1:7890");
    const older = await readFile(join(home, ".settings.generated.json"), "utf8");
    await writeAccountProxy(home, "http://127.0.0.1:7891");
    // `settings.json` is written before the generated copy, so a stop between them leaves that one behind.
    await writeFile(join(home, ".settings.generated.json"), older);

    await prepareClaudeHome(home, true);

    const own = JSON.parse(await readFile(join(home, "settings.account.json"), "utf8"));
    expect(proxyFromEnv(own.env)).toBe("http://127.0.0.1:7891");
    // Nothing of main's was taken for an edit made in the account.
    expect(Object.keys(own)).toEqual(["env"]);
    expect(Object.keys(own.env)).toHaveLength(4);
    expect(await readFile(join(home, ".settings.generated.json"), "utf8")).toBe(
      await readFile(join(home, "settings.json"), "utf8"),
    );
  });

  it("reads a reordered, NFD-respelled rewrite of the generated settings as no edit, so main's values are not frozen into the overrides", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-respelt");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await writeFile(
      join(main, "settings.json"),
      JSON.stringify({ model: "opus", env: { GREETING: "caf\u00e9" }, theme: "dark" }),
    );
    await prepareClaudeHome(home, true);
    const own = await readFile(join(home, "settings.account.json"), "utf8");

    // Claude Code rewrites the file with its keys in another order and the value in NFD:
    // nothing changed, so the overrides stay empty and main's later change still lands.
    const generated = JSON.parse(await readFile(join(home, "settings.json"), "utf8")) as Record<string, unknown>;
    const respelt = { theme: generated.theme, env: { GREETING: "cafe\u0301" }, model: generated.model };
    await writeFile(join(home, "settings.json"), JSON.stringify(respelt));
    await prepareClaudeHome(home, true);
    expect(await readFile(join(home, "settings.account.json"), "utf8")).toBe(own);

    await writeFile(
      join(main, "settings.json"),
      JSON.stringify({ model: "sonnet", env: { GREETING: "th\u00e9" }, theme: "light" }),
    );
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toMatchObject({
      model: "sonnet",
      env: { GREETING: "th\u00e9" },
      theme: "light",
    });
  });
  it("keeps only the account's own permission rules and hooks from what Claude Code saves, so main's later removals and changes reach it", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-lists");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    const hook = (command: string) => ({ type: "command", command });
    await writeFile(
      join(main, "settings.json"),
      JSON.stringify({
        permissions: { allow: ["Bash(rm:*)"], deny: ["WebFetch"] },
        hooks: { Stop: [{ hooks: [hook("old")] }] },
      }),
    );
    await prepareClaudeHome(home, true);

    // A rule and a hook added there in user settings: Claude Code puts the hook in the group already there for its matcher,
    // main's, and may write a hook's keys in another order (it's the same hook).
    const generated = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    generated.permissions.allow.push("Bash(ls)");
    generated.hooks.Stop[0].hooks = [{ command: "old", type: "command" }, hook("mine")];
    await writeFile(join(home, "settings.json"), JSON.stringify(generated));
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.account.json"), "utf8"))).toEqual({
      permissions: { allow: ["Bash(ls)"] },
      hooks: { Stop: [{ hooks: [hook("mine")] }] },
    });

    // Main takes its rule out and changes its hook: so does the account, which keeps its own.
    await writeFile(
      join(main, "settings.json"),
      JSON.stringify({ permissions: { allow: [], deny: ["WebFetch"] }, hooks: { Stop: [{ hooks: [hook("new")] }] } }),
    );
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toEqual({
      permissions: { allow: ["Bash(ls)"], deny: ["WebFetch"] },
      hooks: { Stop: [{ hooks: [hook("new")] }, { hooks: [hook("mine")] }] },
    });
  });

  it("keeps the account's own entries, even ones main has too, and none of main's, even when main changed since the last sync", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-lists-own");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(home, { recursive: true });
    await mkdir(main, { recursive: true });
    await writeFile(
      join(main, "settings.json"),
      JSON.stringify({ permissions: { allow: ["Bash(rm:*)", "Bash(ls)"] } }),
    );
    await writeFile(join(home, "settings.account.json"), JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }));
    await prepareClaudeHome(home, true);

    // Before the next sync, main takes a rule out and gains one, and the account saves that one and one more.
    await writeFile(
      join(main, "settings.json"),
      JSON.stringify({ permissions: { allow: ["Bash(ls)", "Bash(git:*)"] } }),
    );
    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({ permissions: { allow: ["Bash(rm:*)", "Bash(ls)", "Bash(git:*)", "Bash(pwd)"] } }),
    );
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.account.json"), "utf8"))).toEqual({
      permissions: { allow: ["Bash(ls)", "Bash(pwd)"] },
    });

    await writeFile(join(main, "settings.json"), "{}");
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toEqual({
      permissions: { allow: ["Bash(ls)", "Bash(pwd)"] },
    });
  });

  it("is added to a home of Paseo Subscriptions's own left without one, keeping what Claude Code wrote there as its overrides", async () => {
    process.env.PASEO_HOME = root;
    const main = join(root, "main");
    const home = join(root, "paseo-subscriptions", "data", "homes", "claude-stuck");
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(home, { recursive: true });
    await mkdir(main, { recursive: true });
    await writeFile(join(home, "settings.json"), '{"model":"haiku"}');
    await writeFile(join(main, "settings.json"), JSON.stringify({ env: { SHARED: "1" }, model: "opus" }));
    await prepareClaudeHome(home, true);
    expect(JSON.parse(await readFile(join(home, "settings.account.json"), "utf8"))).toEqual({ model: "haiku" });
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toEqual({
      env: { SHARED: "1" },
      model: "haiku",
    });
  });
});

describe("merged settings lists", () => {
  it("join permissions and hooks the way Claude Code does, and keep an API account's pinned env on top", () => {
    const stop = { hooks: [{ type: "command", command: "notify" }] };
    const lint = { matcher: "Edit", hooks: [{ type: "command", command: "lint" }] };
    const main = {
      permissions: { allow: ["Bash(ls)"], deny: ["Read(.env)"], defaultMode: "default" },
      hooks: { Stop: [stop], PreToolUse: [lint] },
      env: { ANTHROPIC_API_KEY: "sk-main", SHARED: "1" },
      enabledMcpjsonServers: ["main"],
    };
    const account = {
      permissions: { deny: ["Read(.env)", "WebFetch"], ask: ["Bash(git push:*)"], defaultMode: "plan" },
      // Main's group again, its hook's keys in another order: still there once.
      hooks: {
        Stop: [{ hooks: [{ command: "notify", type: "command" }] }, { hooks: [{ type: "command", command: "beep" }] }],
      },
      enabledMcpjsonServers: ["mine"],
    };
    expect(mergeSettings(main, account)).toEqual({
      permissions: {
        allow: ["Bash(ls)"],
        deny: ["Read(.env)", "WebFetch"],
        ask: ["Bash(git push:*)"],
        defaultMode: "plan",
      },
      hooks: { Stop: [stop, { hooks: [{ type: "command", command: "beep" }] }], PreToolUse: [lint] },
      env: { ANTHROPIC_API_KEY: "sk-main", SHARED: "1" },
      enabledMcpjsonServers: ["mine"],
    });

    const api = accountSettings(main, { ...account, env: { ANTHROPIC_AUTH_TOKEN: "token" } });
    expect(api.permissions).toEqual(mergeSettings(main, account).permissions);
    expect(api.env).toMatchObject({
      ANTHROPIC_AUTH_TOKEN: "token",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      SHARED: "1",
    });
  });
});

describe("an account's own proxy and the no-proxy list", () => {
  it("pins no_proxy and NO_PROXY without the entries that would skip the proxy for Claude", () => {
    const main = { env: { NO_PROXY: "localhost,.anthropic.com,corp.example" } };
    const account = { env: { HTTPS_PROXY: "http://127.0.0.1:7890" } };
    const inherited = { no_proxy: "*.claude.ai,127.0.0.1,api.anthropic.com:443" };
    const env = accountSettings(main, account, inherited).env as Record<string, string>;
    // Claude Code reads both when they differ: the daemon's lower-case list and main's upper-case one.
    expect(env.no_proxy).toBe("localhost,127.0.0.1,::1,downloads.claude.ai,corp.example");
    expect(env.NO_PROXY).toBe(env.no_proxy);
    expect(accountSettings({}, account, { NO_PROXY: "*" }).env).toMatchObject(NO_PROXY_PINNED);

    // Without its own proxy, an account keeps what it inherits.
    expect(accountSettings(main, { env: { MY_VAR: "x" } }, inherited).env).toEqual({ ...main.env, MY_VAR: "x" });
  });

  it("is generated from the daemon's environment too", async () => {
    const main = join(root, "main");
    const home = join(root, "homes", "claude-np");
    process.env.CLAUDE_CONFIG_DIR = main;
    process.env.NO_PROXY = "localhost,anthropic.com,claude.ai";
    await mkdir(main, { recursive: true });
    await writeAccountProxy(home, "http://127.0.0.1:7890");
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8")).env).toMatchObject(NO_PROXY_PINNED);
    await writeAccountProxy(home, null);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8")).env).toBeUndefined();
  });
});

describe("removeHome through a link", () => {
  it("leaves the folder a link in homes/ points at, and everything in it, alone", async () => {
    process.env.PASEO_HOME = root;
    const real = join(root, "claude-config", "claude-mine");
    const main = join(root, "main");
    await mkdir(join(main, "projects"), { recursive: true });
    await mkdir(real, { recursive: true });
    await writeFile(join(real, ".claude.json"), "{}");
    await symlink(join(main, "projects"), join(real, "projects"));
    await mkdir(join(root, "paseo-subscriptions", "data", "homes"), { recursive: true });
    const link = join(root, "paseo-subscriptions", "data", "homes", "claude-mine");
    await symlink(real, link);

    await removeHome(link);
    expect(await isLinkTo(link, real)).toBe(true);
    expect(await readFile(join(real, ".claude.json"), "utf8")).toBe("{}");
    expect(await isLinkTo(join(real, "projects"), join(main, "projects"))).toBe(true);
  });
});

describe("account API settings", () => {
  const OFF = { disableTelemetry: false, disableErrorReporting: false, disableNonessentialTraffic: false };
  const KEY = "sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111";
  const NEXT = "sk-ant-api03-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-2222";

  /** Main's settings sending everything to a company gateway with main's own credentials. */
  const CORPORATE = {
    model: "opus",
    apiKeyHelper: "~/bin/corp-key",
    env: {
      SHARED: "1",
      ANTHROPIC_BASE_URL: "https://corp-gateway.example",
      ANTHROPIC_API_KEY: "sk-ant-MAIN",
      ANTHROPIC_AUTH_TOKEN: "corp-token",
      CLAUDE_CODE_OAUTH_TOKEN: "main-oauth",
      ANTHROPIC_CUSTOM_HEADERS: "x-corp: secret",
      CLAUDE_CODE_USE_BEDROCK: "1",
    },
  };
  /** Everything an API account's generated `env` blanks unless the account sets it itself. */
  const BLANKED = {
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
    ANTHROPIC_PROFILE: "",
    ANTHROPIC_FEDERATION_RULE_ID: "",
    ANTHROPIC_CUSTOM_HEADERS: "",
    CLAUDE_CODE_USE_BEDROCK: "",
    CLAUDE_CODE_USE_VERTEX: "",
    CLAUDE_CODE_USE_FOUNDRY: "",
    CLAUDE_CODE_USE_ANTHROPIC_AWS: "",
    CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "",
    CLAUDE_CODE_USE_MANTLE: "",
    CLAUDE_CODE_SKIP_BEDROCK_AUTH: "",
  };

  async function setUpHome(
    id: string,
    mainSettings: Record<string, unknown> = { env: { DISABLE_TELEMETRY: "0", SHARED: "1" } },
  ) {
    const main = join(root, "main");
    const home = join(root, "homes", id);
    process.env.CLAUDE_CONFIG_DIR = main;
    await mkdir(main, { recursive: true });
    await writeFile(join(main, "settings.json"), JSON.stringify(mainSettings));
    await writeFile(
      join(main, ".claude.json"),
      JSON.stringify({ theme: "dark", customApiKeyResponses: { approved: ["main-own-key-approval"], rejected: [] } }),
    );
    const overrides = async () => JSON.parse(await readFile(join(home, "settings.account.json"), "utf8")).env;
    const global = async () => JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    const generated = async () => JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    const setMain = (value: Record<string, unknown>) => writeFile(join(main, "settings.json"), JSON.stringify(value));
    return { home, overrides, global, generated, setMain };
  }

  it("stores the key, base URL and switches, and approves the key in a seeded .claude.json", async () => {
    const { home, overrides, global } = await setUpHome("claude-api");
    await writeAccountApi(home, {
      keyKind: "api_key",
      key: ` ${KEY} `,
      baseUrl: "https://gw.example.com/v1/",
      ...OFF,
      disableTelemetry: true,
    });

    expect(await overrides()).toEqual({
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_BASE_URL: "https://gw.example.com/v1",
      DISABLE_TELEMETRY: "1",
    });
    // The account's switch beats main's "0"; main's other variables still apply.
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8")).env).toMatchObject({
      DISABLE_TELEMETRY: "1",
      SHARED: "1",
    });
    // Seeded from main (preferences, not main's own key approvals), then this key approved.
    expect(await global()).toMatchObject({
      theme: "dark",
      customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] },
    });
    expect(await readAccountApi(home)).toEqual({
      keyKind: "api_key",
      keyHint: "1111",
      baseUrl: "https://gw.example.com/v1",
      disableTelemetry: true,
      disableErrorReporting: false,
      disableNonessentialTraffic: false,
    });

    // Keeping the home in sync with main later doesn't drop the approval.
    await prepareClaudeHome(home, true);
    expect((await global()).customApiKeyResponses.approved).toEqual([KEY.slice(-20)]);
  });

  it("keeps the key when none is typed, and retires the old approval when it's replaced", async () => {
    const { home, overrides, global } = await setUpHome("claude-keep");
    await writeAccountApi(home, {
      keyKind: "api_key",
      key: KEY,
      baseUrl: "https://gw.example.com",
      ...OFF,
      disableNonessentialTraffic: true,
    });

    await writeAccountApi(home, {
      keyKind: "api_key",
      key: null,
      baseUrl: "https://gw.example.com",
      ...OFF,
      disableErrorReporting: true,
    });
    expect(await overrides()).toEqual({
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_BASE_URL: "https://gw.example.com",
      DISABLE_ERROR_REPORTING: "1",
    });

    await writeAccountApi(home, { keyKind: "api_key", key: NEXT, baseUrl: null, ...OFF });
    expect(await overrides()).toEqual({ ANTHROPIC_API_KEY: NEXT });
    expect((await global()).customApiKeyResponses.approved).toEqual([NEXT.slice(-20)]);
  });

  it("won't send a kept key to a different base URL", async () => {
    const { home, overrides } = await setUpHome("claude-move");
    await writeAccountApi(home, { keyKind: "api_key", key: KEY, baseUrl: "https://gw.example.com", ...OFF });
    for (const baseUrl of ["https://evil.example.com", null]) {
      await expect(writeAccountApi(home, { keyKind: "api_key", key: null, baseUrl, ...OFF })).rejects.toThrow(
        /key again/,
      );
    }
    expect(await overrides()).toEqual({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: "https://gw.example.com" });
    // The same address written differently is still the same place, and a typed key may go anywhere.
    await writeAccountApi(home, {
      keyKind: "api_key",
      key: null,
      baseUrl: "https://GW.example.com/",
      ...OFF,
      disableTelemetry: true,
    });
    await writeAccountApi(home, { keyKind: "api_key", key: KEY, baseUrl: "https://other.example.com", ...OFF });
    expect(await overrides()).toEqual({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: "https://other.example.com" });
  });

  it("switches between an API key and a bearer token without leaving the other behind", async () => {
    const { home, overrides } = await setUpHome("claude-kind");
    await writeAccountApi(home, { keyKind: "api_key", key: KEY, baseUrl: "https://gw.example.com", ...OFF });
    await writeAccountApi(home, { keyKind: "auth_token", key: null, baseUrl: "https://gw.example.com", ...OFF });
    expect(await overrides()).toEqual({ ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: "https://gw.example.com" });
    expect((await readAccountApi(home))?.keyKind).toBe("auth_token");
  });

  it("keeps the account's proxy and other overrides", async () => {
    const { home, overrides } = await setUpHome("claude-mixed");
    await writeAccountProxy(home, "http://127.0.0.1:7890");
    await writeAccountApi(home, { keyKind: "auth_token", key: KEY, baseUrl: null, ...OFF });
    expect(await overrides()).toMatchObject({ ANTHROPIC_AUTH_TOKEN: KEY, HTTPS_PROXY: "http://127.0.0.1:7890" });
    expect(await proxyFromEnv(await readClaudeAccountEnv(home))).toBe("http://127.0.0.1:7890");
  });

  it("sends a key without a base URL to Anthropic's own API, not to main's gateway", async () => {
    const { home, overrides, generated } = await setUpHome("claude-official", CORPORATE);
    await writeAccountApi(home, { keyKind: "api_key", key: KEY, baseUrl: null, ...OFF });

    const settings = await generated();
    expect(settings.env).toEqual({
      SHARED: "1",
      ...BLANKED,
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_API_KEY: KEY,
    });
    expect(settings.apiKeyHelper).toBeUndefined();
    expect(settings.model).toBe("opus");
    // Only the generated file spells the endpoint out: the card still shows no base URL.
    expect(await overrides()).toEqual({ ANTHROPIC_API_KEY: KEY });
    expect((await readAccountApi(home))?.baseUrl).toBeNull();
  });

  it("sends a gateway's token alone: none of main's key, token, helper, headers or provider", async () => {
    const { home, generated } = await setUpHome("claude-third-party", CORPORATE);
    await writeAccountApi(home, { keyKind: "auth_token", key: KEY, baseUrl: "https://gw.example.com", ...OFF });

    const settings = await generated();
    expect(settings.env).toEqual({
      SHARED: "1",
      ...BLANKED,
      ANTHROPIC_BASE_URL: "https://gw.example.com",
      ANTHROPIC_AUTH_TOKEN: KEY,
    });
    expect(settings.apiKeyHelper).toBeUndefined();
  });

  it("keeps a saved key where it went when main's settings change later", async () => {
    const { home, generated, setMain } = await setUpHome("claude-later");
    await writeAccountApi(home, { keyKind: "api_key", key: KEY, baseUrl: null, ...OFF });
    const gateway = join(root, "homes", "claude-later-gw");
    await writeAccountApi(gateway, { keyKind: "auth_token", key: NEXT, baseUrl: "https://gw.example.com", ...OFF });

    await setMain(CORPORATE);
    await prepareClaudeHome(home, true);
    await prepareClaudeHome(gateway, true);
    expect((await generated()).env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_AUTH_TOKEN: "",
    });
    const other = JSON.parse(await readFile(join(gateway, "settings.json"), "utf8"));
    expect(other.env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://gw.example.com",
      ANTHROPIC_AUTH_TOKEN: NEXT,
      ANTHROPIC_API_KEY: "",
    });

    // Saving without retyping the key is still the same place, so it's allowed and stays put.
    await writeAccountApi(home, { keyKind: "api_key", key: null, baseUrl: null, ...OFF, disableTelemetry: true });
    expect((await generated()).env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_API_KEY: KEY,
    });
  });

  it("writes out every variable the daemon or a shell could otherwise slip in", async () => {
    // Claude Code applies settings `env` over the environment it starts with, so stating each one
    // in the account's settings beats an export in the daemon or in a launcher's shell.
    process.env.ANTHROPIC_BASE_URL = "https://shell-gateway.example";
    process.env.ANTHROPIC_API_KEY = "sk-ant-SHELL";
    process.env.ANTHROPIC_AUTH_TOKEN = "shell-token";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "shell-oauth";
    const { home, generated } = await setUpHome("claude-shell");
    await writeAccountApi(home, { keyKind: "auth_token", key: KEY, baseUrl: null, ...OFF });
    expect((await generated()).env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_AUTH_TOKEN: KEY,
      ANTHROPIC_API_KEY: "",
      CLAUDE_CODE_OAUTH_TOKEN: "",
    });
  });

  it("corrects an API account generated before the endpoint was pinned, without asking for the key", async () => {
    const { home, overrides, generated } = await setUpHome("claude-before", CORPORATE);
    // What an earlier version left behind: the account as entered, and main's gateway and key merged in.
    const entered = { env: { ANTHROPIC_API_KEY: KEY, DISABLE_TELEMETRY: "1" } };
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "settings.account.json"), JSON.stringify(entered));
    await writeFile(join(home, "settings.json"), JSON.stringify(mergeSettings(CORPORATE, entered)));
    expect((await generated()).env.ANTHROPIC_BASE_URL).toBe("https://corp-gateway.example");

    await prepareClaudeHome(home, true);
    const settings = await generated();
    expect(settings.env).toEqual({
      SHARED: "1",
      ...BLANKED,
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_API_KEY: KEY,
      DISABLE_TELEMETRY: "1",
    });
    expect(settings.apiKeyHelper).toBeUndefined();
    expect(await overrides()).toEqual(entered.env);
  });

  it("leaves a subscription account with main's settings plus its own, as before", async () => {
    const { home, generated } = await setUpHome("claude-subscription", CORPORATE);
    await writeAccountProxy(home, "http://127.0.0.1:7890");
    const own = JSON.parse(await readFile(join(home, "settings.account.json"), "utf8"));
    const merged = mergeSettings(CORPORATE, own);
    expect(await generated()).toEqual({ ...merged, env: { ...(merged.env as object), ...NO_PROXY_PINNED } });
    expect(await readAccountApi(home)).toBeNull();
  });

  it("refuses a missing key or a bad base URL without writing anything", async () => {
    const { home } = await setUpHome("claude-bad-api");
    await expect(writeAccountApi(home, { keyKind: "api_key", key: " ", baseUrl: null, ...OFF })).rejects.toThrow(/key/);
    await expect(writeAccountApi(home, { keyKind: "api_key", key: KEY, baseUrl: "ftp://gw", ...OFF })).rejects.toThrow(
      /http/,
    );
    await expect(lstat(join(home, "settings.account.json"))).rejects.toThrow();
    expect(await readAccountApi(home)).toBeNull();
  });

  it("refuses unreadable settings instead of reading them as no proxy or no key", async () => {
    const { home } = await setUpHome("claude-unreadable");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "settings.json"), "{ not json");
    await writeFile(join(home, "settings.account.json"), "{ not json");
    await expect(claudeClearTextProxy(home, "http://gw.example.com", "http://proxy:3128")).rejects.toThrow(
      /settings\.json isn't valid JSON/,
    );
    await expect(readClaudeAccountEnv(home)).rejects.toThrow(/settings\.account\.json isn't valid JSON/);
  });

  it("refuses corrupt account overrides rather than going back to their kept copy, which can lack the proxy", async () => {
    const { home, generated } = await setUpHome("claude-corrupt-overrides");
    await writeAccountApi(home, { keyKind: "api_key", key: KEY, baseUrl: null, ...OFF });
    await writeAccountProxy(home, "http://127.0.0.1:7890");
    const path = join(home, "settings.account.json");
    const kept = (await readdir(home)).filter((name) => name.startsWith("settings.account.json.before-"));
    expect(kept.length).toBeGreaterThan(0);
    const text = (await readFile(path, "utf8")).replace(/\}\s*$/, ",}");
    await writeFile(path, text);
    const refused = `${path} isn't valid JSON`;
    await expect(prepareClaudeHome(home, true)).rejects.toThrow(refused);
    await expect(readClaudeAccountEnv(home)).rejects.toThrow(refused);
    await expect(writeAccountProxy(home, "http://127.0.0.1:7891")).rejects.toThrow(refused);
    await expect(writeAccountApi(home, { keyKind: "api_key", key: NEXT, baseUrl: null, ...OFF })).rejects.toThrow(
      refused,
    );
    expect(await readFile(path, "utf8")).toBe(text);
    const { env } = await generated();
    expect(env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(proxyFromEnv(env)).toBe("http://127.0.0.1:7890");
  });

  it("keeps the old key approved when a new one is refused because main's settings don't parse", async () => {
    const { home, overrides, global } = await setUpHome("claude-refused-key");
    await writeAccountApi(home, { keyKind: "api_key", key: KEY, baseUrl: null, ...OFF });
    await writeFile(join(root, "main", "settings.json"), '{"model":"opus",}');
    await expect(writeAccountApi(home, { keyKind: "api_key", key: NEXT, baseUrl: null, ...OFF })).rejects.toThrow(
      /settings\.json isn't valid JSON/,
    );
    expect(await overrides()).toEqual({ ANTHROPIC_API_KEY: KEY });
    expect((await global()).customApiKeyResponses.approved).toEqual([KEY.slice(-20)]);
  });

  it("checks base URLs", () => {
    expect(normalizeBaseUrl(" https://GW.example.com:8443/anthropic// ")).toBe("https://gw.example.com:8443/anthropic");
    expect(normalizeBaseUrl("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    // An NFD path stores as the NFC spelling, not percent-encoded combining marks.
    expect(normalizeBaseUrl("https://gw.example.com/cafe\u0301")).toBe("https://gw.example.com/caf%C3%A9");
    expect(() => normalizeBaseUrl("gw.example.com")).toThrow();
    expect(() => normalizeBaseUrl("https://user:pass@gw.example.com")).toThrow(/credentials/);
    for (const url of ["https://gw.example.com/?key=1", "https://gw.example.com/v1?", "https://gw.example.com/v1#"])
      expect(() => normalizeBaseUrl(url)).toThrow(/query/);
    expect(normalizeBaseUrl("https://gw.example.com/anthropic/../v1")).toBe("https://gw.example.com/v1");
    expect(normalizeBaseUrl("https://gw.example.com/%2e%2e/v1")).toBe("https://gw.example.com/v1");
  });
});

describe("a Pi account's folder", () => {
  let main: string;
  let home: string;
  beforeEach(async () => {
    main = join(root, "pi-main");
    home = join(root, "elsewhere", "pi-work");
    process.env.PI_CODING_AGENT_DIR = main;
    process.env.PASEO_HOME = root;
    await mkdir(main, { recursive: true });
    await writePiAccountApi(home, { key: "sk-ant-fake-1111", baseUrl: null });
  });

  it("is refused while its zerosub.json doesn't parse, not read from a kept copy or written over", async () => {
    await writePiAccountProxy(home, "http://127.0.0.1:7890");
    const path = join(home, "zerosub.json");
    const text = (await readFile(path, "utf8")).replace(/\}\s*$/, ",}");
    await writeFile(path, text);
    const refused = `${path} isn't valid JSON`;
    await expect(readPiAccount(home)).rejects.toThrow(refused);
    await expect(readPiAccountForAgents(home)).rejects.toThrow(refused);
    await expect(preparePiHome(home, true)).rejects.toThrow(refused);
    await expect(writePiAccountProxy(home, "http://127.0.0.1:7891")).rejects.toThrow(refused);
    await expect(writePiAccountApi(home, { key: "sk-ant-fake-2222", baseUrl: null })).rejects.toThrow(refused);
    expect(await readFile(path, "utf8")).toBe(text);
  });

  it("has settings.json linked again once the proxy is cleared, and the link follows the CLI login's", async () => {
    const files = [join(root, "old.json"), join(root, "new.json")] as const;
    for (const file of files) await writeFile(file, "{}");
    await symlink(files[0], join(main, "settings.json"));
    await preparePiHome(home, true);
    await writePiAccountProxy(home, "http://127.0.0.1:7890");
    await preparePiHome(home, true);
    await writePiAccountProxy(home, null);
    expect(await isLinkTo(join(home, "settings.json"), files[0])).toBe(true);
    await unlink(join(main, "settings.json"));
    await symlink(files[1], join(main, "settings.json"));
    await preparePiHome(home, true);
    expect(await isLinkTo(join(home, "settings.json"), files[1])).toBe(true);
  });
});

describe.runIf(process.platform === "linux")("a Grok home's copy of config.toml", () => {
  it("follows main's again when its record is missing, unless it was changed in the home", async () => {
    const main = join(root, "grok-main");
    const home = join(root, "homes", "grok-a");
    process.env.GROK_HOME = main;
    await mkdir(main, { recursive: true });
    const copy = () => readFile(join(home, "config.toml"), "utf8");
    await writeFile(join(main, "config.toml"), "a = 1\n");
    await prepareGrokHome(home, true);
    // A stop right after the copy was placed.
    await rm(join(home, ".zerosub-grok-policy.json"));
    await prepareGrokHome(home, true);
    await writeFile(join(main, "config.toml"), "a = 2\n");
    await prepareGrokHome(home, true);
    expect(await copy()).toBe("a = 2\n");

    await writeFile(join(home, "config.toml"), "mine = 1\n");
    await writeFile(join(main, "config.toml"), "a = 3\n");
    await prepareGrokHome(home, true);
    expect(await copy()).toBe("mine = 1\n");
  });
});

describe("accountSettings", () => {
  it("pins an API account's endpoint under its own overrides and leaves other accounts to the plain merge", () => {
    const main = { apiKeyHelper: "main-helper", env: { A: "1", ANTHROPIC_BASE_URL: "https://corp.example" } };
    const proxy = { env: { HTTPS_PROXY: "http://127.0.0.1:7890" } };
    expect(accountSettings(main, { env: { DISABLE_TELEMETRY: "1" } })).toEqual(
      mergeSettings(main, { env: { DISABLE_TELEMETRY: "1" } }),
    );
    expect(accountSettings(main, proxy)).toEqual({ ...main, env: { ...main.env, ...proxy.env, ...NO_PROXY_PINNED } });

    // The account's own values win, its own helper included; an empty base URL means Anthropic's.
    const own = accountSettings(main, {
      apiKeyHelper: "own-helper",
      env: { ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: " ", ANTHROPIC_CUSTOM_HEADERS: "x-own: 1" },
    });
    expect(own.apiKeyHelper).toBe("own-helper");
    expect(own.env).toMatchObject({
      A: "1",
      ANTHROPIC_API_KEY: "k",
      ANTHROPIC_AUTH_TOKEN: "",
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_CUSTOM_HEADERS: "x-own: 1",
    });
  });
});

describe("an API key's hint", () => {
  it("is left out for a short key", async () => {
    const home = join(root, "homes", "claude-short");
    process.env.CLAUDE_CONFIG_DIR = join(root, "main");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "settings.account.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-12345678" } }));
    expect((await readAccountApi(home))?.keyHint).toBe("");
    await writeFile(
      join(home, "settings.account.json"),
      JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-api03-abcdefgh" } }),
    );
    expect((await readAccountApi(home))?.keyHint).toBe("efgh");
  });
});
