import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { portals } from "../../shared/portals";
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
    expect(await findBrowser({ HEXU_ACCOUNTS_BROWSER: override })).toBe(override);
    expect(await findBrowser({ HEXU_ACCOUNTS_BROWSER: join(root, "missing"), PATH: root })).toBeUndefined();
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

it("chooses fixed billing portals by actual provider and ignores lookalike gateways", () => {
  const base = { family: "claude", auth: "api", azure: null, bedrock: null, api: null } as const;
  const forEndpoint = (baseUrl: string) =>
    portals({ ...base, api: { baseUrl } as NonNullable<Parameters<typeof portals>[0]["api"]> });
  for (const [host, platform] of [
    ["api.deepseek.com", "platform.deepseek.com"],
    ["api.openai.com", "platform.openai.com"],
    ["api.anthropic.com", "platform.claude.com"],
  ] as const) {
    const links = forEndpoint(`https://${host}/v1`);
    expect(links.length).toBeGreaterThan(1);
    for (const [, url] of links) expect(new URL(accountBrowserUrl("claude", url)).hostname).toBe(platform);
    expect(forEndpoint(`https://${host}.example.com/`)).toEqual([]);
  }
  expect(() => accountBrowserUrl("claude", "https://platform.deepseek.com/unknown")).toThrow();
  expect(portals({ ...base, auth: "subscription" }).some(([label]) => label === "Manage plan and invoices")).toBe(true);
});
