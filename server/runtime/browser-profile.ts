import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { Family } from "../../shared/model";
import { isApiPortal } from "../../shared/portals";
import { writeTextAtomic } from "../storage/json-file";
import { reachesCliHome } from "../storage/paths";

const sites: Record<Family, readonly string[]> = {
  claude: ["claude.ai", "console.anthropic.com", "platform.claude.com"],
  codex: ["chatgpt.com", "auth.openai.com", "platform.openai.com"],
  antigravity: ["antigravity.google", "accounts.google.com", "one.google.com"],
  grok: ["grok.com", "accounts.x.ai", "console.x.ai"],
  pi: ["pi.dev", "claude.ai", "chatgpt.com"],
  muse: ["www.meta.com", "meta.com"],
};

export function accountBrowserUrl(family: Family, input?: string): string {
  if (input && isApiPortal(input)) return input;
  const url = new URL(input ?? `https://${sites[family][0]}/`);
  if (url.protocol !== "https:" || url.username || url.password || url.port || !sites[family].includes(url.hostname)) {
    throw new Error("Choose an HTTPS address on a supported provider site.");
  }
  return url.href;
}

export async function ensurePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw new Error("Expected a private directory.");
  if (process.platform !== "win32") await chmod(path, 0o700);
}

export async function accountProfile(home: string): Promise<string> {
  if (await reachesCliHome(home)) throw new Error("Choose an isolated account home.");
  await mkdir(home, { recursive: true, mode: 0o700 });
  if (!(await lstat(home)).isDirectory()) throw new Error("Expected an isolated account home.");
  const dir = join(home, "browser-profile");
  await ensurePrivateDirectory(dir);
  return dir;
}

const chromium = ["google-chrome", "chromium", "chromium-browser", "brave-browser", "microsoft-edge"];
const mac = [
  "Google Chrome.app/Contents/MacOS/Google Chrome",
  "Chromium.app/Contents/MacOS/Chromium",
  "Brave Browser.app/Contents/MacOS/Brave Browser",
  "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "Firefox.app/Contents/MacOS/firefox",
];
const windows = [
  "Google/Chrome/Application/chrome.exe",
  "Chromium/Application/chrome.exe",
  "BraveSoftware/Brave-Browser/Application/brave.exe",
  "Microsoft/Edge/Application/msedge.exe",
  "Mozilla Firefox/firefox.exe",
];

export async function findBrowser(env = process.env, platform = process.platform): Promise<string | undefined> {
  const names = env.HEXU_ACCOUNTS_BROWSER ? [env.HEXU_ACCOUNTS_BROWSER] : [...chromium, "firefox"];
  const candidates = names.flatMap((name) =>
    /[/\\]/.test(name)
      ? [name]
      : (env.PATH ?? "")
          .split(delimiter)
          .filter(Boolean)
          .map((dir) => join(dir, name)),
  );
  if (!env.HEXU_ACCOUNTS_BROWSER && platform === "darwin")
    candidates.push(...mac.map((name) => join("/Applications", name)));
  if (!env.HEXU_ACCOUNTS_BROWSER && platform === "win32")
    // biome-ignore lint/security/noSecrets: Standard Windows environment variable name.
    for (const root of [env.LOCALAPPDATA, env.ProgramFiles, env["ProgramFiles(x86)"]])
      if (root) candidates.push(...windows.map((name) => join(root, name)));
  for (const path of candidates) {
    if (
      await access(path, constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return path;
  }
  return undefined;
}

export function browserArgs(profile: string, url: string, firefox: boolean, proxy?: string | null): string[] {
  return firefox
    ? ["--profile", join(profile, "firefox"), "--no-remote", "--new-instance", url]
    : [
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--new-window",
        ...(proxy ? [`--proxy-server=${proxy}`] : []),
        url,
      ];
}

export async function launchBrowser(profile: string, url: string, proxy?: string | null) {
  const reply = { url, opened: false };
  const executable = await findBrowser();
  if (!executable) return { ...reply, diagnostic: "browser_unavailable" as const };
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
    return { ...reply, diagnostic: "display_unavailable" as const };
  const firefox = /firefox/i.test(executable);
  const endpoint = proxy ? new URL(proxy) : null;
  if (endpoint) {
    endpoint.username = "";
    endpoint.password = "";
  }
  if (firefox) {
    const firefoxDir = join(profile, "firefox");
    await ensurePrivateDirectory(firefoxDir);
    if (endpoint && !["http:", "socks4:", "socks5:", "socks5h:"].includes(endpoint.protocol))
      return { ...reply, diagnostic: "proxy_unsupported" as const };
    const prefs: Record<string, string | number | boolean> = { "network.proxy.type": endpoint ? 1 : 0 };
    if (endpoint) {
      const socks = endpoint.protocol.startsWith("socks");
      const host = endpoint.hostname;
      const port = Number(endpoint.port || (socks ? 1080 : 80));
      if (socks) {
        prefs["network.proxy.socks"] = host;
        prefs["network.proxy.socks_port"] = port;
        prefs["network.proxy.socks_version"] = endpoint.protocol === "socks4:" ? 4 : 5;
        prefs["network.proxy.socks_remote_dns"] = endpoint.protocol === "socks5h:";
      } else {
        prefs["network.proxy.http"] = host;
        prefs["network.proxy.http_port"] = port;
        prefs["network.proxy.ssl"] = host;
        prefs["network.proxy.ssl_port"] = port;
      }
    }
    const preferences = Object.entries(prefs)
      .map(
        ([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});
`,
      )
      .join("");
    await writeTextAtomic(join(firefoxDir, "user.js"), preferences);
  }
  return new Promise<{ url: string; opened: boolean; diagnostic: "launched" | "launch_failed" }>((resolve) => {
    const child = spawn(
      executable,
      browserArgs(profile, url, firefox, endpoint && `${endpoint.protocol}//${endpoint.host}`),
      {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      },
    );
    child.once("error", () => resolve({ ...reply, diagnostic: "launch_failed" }));
    child.once("spawn", () => {
      child.unref();
      resolve({ url, opened: true, diagnostic: "launched" });
    });
  });
}
