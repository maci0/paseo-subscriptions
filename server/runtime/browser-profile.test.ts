import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountBrowserUrl, accountProfile, browserArgs, findBrowser } from "./browser-profile";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "subscriptions-browser-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("isolated account browser", () => {
  it("creates distinct persistent private directories", async () => {
    const home = join(root, "account");
    const profile = await accountProfile(home);
    expect(profile).toBe(join(home, "browser-profile"));
    await chmod(profile, 0o755);
    expect(await accountProfile(home)).toBe(profile);
    expect(await accountProfile(join(root, "other"))).not.toBe(profile);
    if (process.platform !== "win32") expect((await stat(profile)).mode & 0o777).toBe(0o700);
  });

  it("builds Chromium arguments with a single proxy argument and isolates Firefox", () => {
    const url = "https://claude.ai/";
    const proxy = "http://127.0.0.1:8080";
    expect(browserArgs(root, url, false, proxy)).toEqual([
      `--user-data-dir=${root}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--new-window",
      `--proxy-server=${proxy}`,
      url,
    ]);
    expect(browserArgs(root, url, true)).toEqual([
      "--profile",
      join(root, "firefox"),
      "--no-remote",
      "--new-instance",
      url,
    ]);
  });

  it("resolves an explicit override before PATH discovery", async () => {
    const override = join(root, "browser");
    await writeFile(override, "", { mode: 0o700 });
    expect(await findBrowser({ HEXU_SUBSCRIPTIONS_BROWSER: override })).toBe(override);
    expect(await findBrowser({ HEXU_SUBSCRIPTIONS_BROWSER: join(root, "missing"), PATH: root })).toBeUndefined();
  });

  it.each([
    "http://claude.ai/",
    "https://claude.ai.example.test/",
    "https://user@claude.ai/",
    "https://claude.ai:123/",
    "https://chatgpt.com/",
    "file:///tmp/file",
  ])("rejects %s when opening a Claude account", (url) => {
    expect(() => accountBrowserUrl("claude", url)).toThrow();
  });
});
