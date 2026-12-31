import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  browserProfileExists,
  browserProfilePath,
  ensureBrowserProfileDir,
  removeBrowserProfileDir,
  runWithBrowserProfile,
  sanitizeBrowserProfileId,
  sanitizeBrowserProfileText,
} from "./browser-profiles";
import { browserProfilesDir, homesDir } from "./paths";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "subs-browser-profiles-"));
  vi.stubEnv("PASEO_HOME", root);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("sanitizeBrowserProfileId & path-traversal rejection", () => {
  it("keeps standard lowercase account IDs unchanged", () => {
    expect(sanitizeBrowserProfileId("claude-main")).toBe("claude-main");
    expect(sanitizeBrowserProfileId("claude-a1b2c3d4e5f6")).toBe("claude-a1b2c3d4e5f6");
    expect(sanitizeBrowserProfileId("codex_01")).toBe("codex_01");
  });

  it("produces distinct collision-free directories for case or punctuation variants", () => {
    const a = browserProfilePath("Claude-Work");
    const b = browserProfilePath("claude-work");
    const c = browserProfilePath("claude.work");
    expect(new Set([a, b, c]).size).toBe(3);
    for (const dir of [a, b, c]) expect(dir.startsWith(`${browserProfilesDir()}/`)).toBe(true);
  });

  it.each([
    "",
    "   ",
    " claude-1",
    "claude-1 ",
    ".",
    "..",
    "../etc/passwd",
    "claude/../other",
    "claude/sub",
    "claude\\sub",
    ".hidden",
    "foo..bar",
    "claude\u0000id",
    "claude\nid",
    "a".repeat(129),
  ])("rejects unsafe account ID %j", (badId) => {
    expect(() => sanitizeBrowserProfileId(badId)).toThrow(/Invalid account ID/);
    expect(() => browserProfilePath(badId)).toThrow(/Invalid account ID/);
  });
});

describe("isolated 0700 browser profile directory lifecycle", () => {
  it("creates browser-profiles root and per-account dirs with strict 0700 permissions", async () => {
    const dirA = await ensureBrowserProfileDir("claude-aaaa1111bbbb");
    const dirB = await ensureBrowserProfileDir("claude-cccc2222dddd");
    expect(dirA).not.toBe(dirB);
    expect(await browserProfileExists(dirA)).toBe(true);
    expect(await browserProfileExists(dirB)).toBe(true);
    if (process.platform !== "win32") {
      expect((await stat(browserProfilesDir())).mode & 0o777).toBe(0o700);
      expect((await stat(dirA)).mode & 0o777).toBe(0o700);
      expect((await stat(dirB)).mode & 0o777).toBe(0o700);
    }
  });

  it("refuses symlinked profile directories on creation, lookup, and removal", async () => {
    const outside = join(root, "outside-target");
    await mkdir(outside, { recursive: true, mode: 0o700 });
    await writeFile(join(outside, "keep.txt"), "safe");
    await mkdir(browserProfilesDir(), { recursive: true, mode: 0o700 });
    const linkPath = browserProfilePath("claude-symlink");
    await symlink(outside, linkPath);

    await expect(ensureBrowserProfileDir("claude-symlink")).rejects.toThrow(/local directory/);
    expect(await browserProfileExists(linkPath)).toBe(false);
    expect(await removeBrowserProfileDir(linkPath)).toBe(false);
    // Target outside browser-profiles is untouched.
    expect((await stat(join(outside, "keep.txt"))).isFile()).toBe(true);
  });

  it("removes only own directories directly inside browser-profiles and refuses external paths", async () => {
    const dir = await ensureBrowserProfileDir("claude-delete123456");
    await writeFile(join(dir, "Cookies"), "dummy-cookie-db");
    expect(await removeBrowserProfileDir(dir)).toBe(true);
    expect(await browserProfileExists(dir)).toBe(false);
    // Deleting again is idempotent.
    expect(await removeBrowserProfileDir(dir)).toBe(true);

    // Paths outside browser-profiles are refused.
    const otherHome = join(homesDir(), "claude-delete123456");
    await mkdir(otherHome, { recursive: true, mode: 0o700 });
    expect(await removeBrowserProfileDir(otherHome)).toBe(false);
    expect(await removeBrowserProfileDir(join(browserProfilesDir(), "..", "homes"))).toBe(false);
    expect((await stat(otherHome)).isDirectory()).toBe(true);
  });
});

describe("runWithBrowserProfile gated lookup contract", () => {
  it("refuses when experimental flag is disabled, provider mismatches, or profile is missing/tampered", async () => {
    const profileDir = await ensureBrowserProfileDir("claude-lookup111111");
    const account = {
      id: "claude-lookup111111",
      family: "claude" as const,
      browserProfile: {
        enabled: true,
        profileDir,
        createdAt: "2026-12-01T00:00:00.000Z",
        lastUsedAt: null,
      },
    };
    const lookup = vi.fn(async () => ({ plan: "max" }));

    expect(await runWithBrowserProfile(account, { enabled: false }, lookup)).toEqual({
      ok: false,
      error: "Isolated in-app browser profiles are disabled.",
    });
    expect(await runWithBrowserProfile(account, { enabled: true, expectedFamily: "codex" }, lookup)).toEqual({
      ok: false,
      error: "Account provider does not match the requested lookup.",
    });
    expect(await runWithBrowserProfile({ id: account.id, family: "claude" }, { enabled: true }, lookup)).toMatchObject({
      ok: false,
    });

    // Tampered path pointing at another account's profile directory is rejected.
    const otherDir = await ensureBrowserProfileDir("claude-other2222222");
    expect(
      await runWithBrowserProfile(
        { ...account, browserProfile: { ...account.browserProfile, profileDir: otherDir } },
        { enabled: true },
        lookup,
      ),
    ).toEqual({
      ok: false,
      error: "The account's isolated browser profile is missing or invalid.",
    });
    expect(lookup).not.toHaveBeenCalled();

    // Valid gated lookup succeeds.
    expect(await runWithBrowserProfile(account, { enabled: true, expectedFamily: "claude" }, lookup)).toEqual({
      ok: true,
      data: { plan: "max" },
    });
    expect(lookup).toHaveBeenCalledWith({
      accountId: "claude-lookup111111",
      family: "claude",
      profileDir,
    });
  });

  it("redacts raw cookies, session keys, tokens, emails, and paths from lookup errors", async () => {
    const profileDir = await ensureBrowserProfileDir("claude-secret111111");
    const account = {
      id: "claude-secret111111",
      family: "claude" as const,
      browserProfile: {
        enabled: true,
        profileDir,
        createdAt: "2026-12-01T00:00:00.000Z",
        lastUsedAt: null,
      },
    };
    const result = await runWithBrowserProfile(account, { enabled: true }, async () => {
      throw new Error(
        "HTTP 401 Cookie: sessionKey=sk-ant-sid01-SUPERSECRETCOOKIEVALUE; __Secure-next-auth.session-token=tok999 for ada@example.com at /Users/ada/profile",
      );
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).not.toContain("SUPERSECRETCOOKIEVALUE");
      expect(result.error).not.toContain("tok999");
      expect(result.error).not.toContain("ada@example.com");
      expect(result.error).not.toContain("/Users/ada");
    }
    expect(sanitizeBrowserProfileText("Set-Cookie: cf_clearance=secret123; HttpOnly")).not.toContain("secret123");
  });
});
