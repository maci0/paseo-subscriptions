import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Billing } from "../../shared/model";
import {
  CliLogin,
  spawnEnv,
  type EnvPatch,
  type FamilyAdapter,
  type Identity,
  type LoginHandle,
  type RedeemReply,
  type UsageRead,
} from "./adapter";
import { cursorBinary } from "./binaries";
import { prepareCursorHome } from "../storage/homes";
import { availability, firstLine, run, stripAnsi, urlFromOutput } from "../runtime/run-command";
import { describeError } from "../storage/redact";
import { fold, nfc, sameText } from "../../shared/text";
import { readJson } from "../storage/json-file";
import { billingProxy, GROK_SUBSCRIPTIONS_URL, grokBilling } from "./billing";
import { parseGrokAuth } from "./grok";

/**
 * Cursor uses and saves environment logins over the account's file login. Blank daemon overrides
 * for added accounts to prevent that. Cursor treats empty values as unset. Include
 * `CURSOR_CONFIG_DIR` to keep accounts from sharing one `cli-config.json`.
 */
const OVERRIDING_AUTH = ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN", "CURSOR_CONFIG_DIR"] as const;

/**
 * Why Cursor accounts are Linux only: elsewhere `cursor-agent` keeps its login where only moving a
 * folder every tool reads too would separate it (`HOME` on macOS, `APPDATA` on Windows).
 */
export const CURSOR_UNSUPPORTED: Partial<Record<NodeJS.Platform, string>> = {
  darwin:
    "Cursor accounts are Linux only for now: on macOS cursor-agent keeps its login in the Keychain or under ~/.cursor, which only moving HOME for every tool would separate.",
  win32:
    "Cursor accounts are Linux only for now: on Windows cursor-agent keeps its login under %APPDATA%, which only moving APPDATA for every tool would separate.",
};

const OTHER_PLATFORM = "Cursor accounts are Linux only for now.";

function str(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" ? nfc(value.trim()) || null : null;
}

/**
 * Who `cursor-agent status --format json` says is signed in: `isAuthenticated`, and `userInfo`
 * (`email`, `userId`, `teamId`, `teamName`) when present. Without `userInfo` it's signed in as an
 * unknown user. Reads nothing else. Throws on other output, so a failed check never counts as signed out.
 */
export function parseCursorStatus(output: string): Identity {
  const start = output.indexOf("{");
  let value: unknown;
  try {
    value = JSON.parse(start >= 0 ? output.slice(start) : output) as unknown;
  } catch {
    // The JSON parser's message quotes the output (which may hold credentials); say only that it was unreadable.
    throw new Error("cursor-agent status gave no sign-in status.");
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof (value as { isAuthenticated?: unknown }).isAuthenticated !== "boolean"
  ) {
    throw new Error("cursor-agent status gave no sign-in status.");
  }
  const status = value as { isAuthenticated: boolean; userInfo?: unknown };
  if (!status.isAuthenticated) return { signedIn: false, email: null, plan: null, organization: null, identity: null };
  const info =
    status.userInfo && typeof status.userInfo === "object" && !Array.isArray(status.userInfo)
      ? (status.userInfo as Record<string, unknown>)
      : {};
  const email = str(info.email);
  const who = str(info.userId) ?? (email ? fold(email) : null);
  const team = str(info.teamId);
  // Fold the id parts like the email fallback: stored spelling must not depend on printed case.
  const member = who ? fold(who) : null;
  return {
    signedIn: true,
    email,
    plan: null,
    organization: str(info.teamName),
    identity: member ? `cursor|${fold(team && team !== "0" ? team : "personal")}|${member}` : null,
  };
}

/** Hosts whose sign-in links `cursor-agent login` may print (parsed, so a look-alike host never matches). */
const CURSOR_LOGIN_HOSTS = ["cursor.com", "cursor.sh"] as const;

/** The sign-in link `cursor-agent login` prints (`https://cursor.com/loginDeepControl?…`), once it has. */
export function readCursorLogin(output: string): { url: string; userCode: null } | null {
  const url =
    urlFromOutput(output, CURSOR_LOGIN_HOSTS, true, "/loginDeepControl") ??
    urlFromOutput(output, CURSOR_LOGIN_HOSTS, true);
  return url ? { url, userCode: null } : null;
}

export class CursorAdapter implements FamilyAdapter {
  readonly family = "cursor" as const;
  /**
   * Resuming on another account is unverified, so Cursor agents stay on their account, like Grok's,
   * and don't hand off (see `HAND_OFF`).
   */
  readonly portable = false;
  readonly usageSpacingMs = 60_000;

  constructor(private readonly platform: NodeJS.Platform = process.platform) {}

  /**
   * The CLI login runs as the daemon has it. An added account's home is its `XDG_CONFIG_HOME` (see
   * `prepareCursorHome`), and `OVERRIDING_AUTH` set by the daemon is blanked (`cursor-agent` takes
   * empty as unset) so it can't point every account at one `cli-config.json`.
   */
  async env(home: string | null): Promise<EnvPatch> {
    if (this.platform !== "linux") return {};
    if (!home) return { XDG_CONFIG_HOME: null };
    const patch: EnvPatch = { XDG_CONFIG_HOME: home, AGENT_CLI_CREDENTIAL_STORE: "file" };
    // Always blanked: the key can come from the provider's `env` in Paseo's config as well as the daemon's.
    for (const key of OVERRIDING_AUTH) patch[key] = "";
    return patch;
  }

  /** Linux only (see `CURSOR_UNSUPPORTED`); there, once a Paseo provider runs `cursor-agent acp`. */
  async available(): Promise<{ ok: boolean; detail: string | null }> {
    if (this.platform !== "linux") return { ok: false, detail: CURSOR_UNSUPPORTED[this.platform] ?? OTHER_PLATFORM };
    const command = await cursorBinary();
    if (!command) return { ok: false, detail: "no Paseo provider runs `cursor-agent acp`" };
    return availability(command, ["--version"], `${command} not found`, spawnEnv({}, this.family));
  }

  prepareHome(home: string): Promise<void> {
    if (this.platform !== "linux")
      return Promise.reject(new Error(CURSOR_UNSUPPORTED[this.platform] ?? OTHER_PLATFORM));
    return prepareCursorHome(home);
  }

  /**
   * Runs `cursor-agent status --format json` with the account's folders; never reads its login file.
   * Off Linux only for the CLI login: `env` leaves an added account on the CLI login's folders there.
   */
  async identity(home: string | null, options: { livePlan?: boolean } = {}): Promise<Identity> {
    if (home && this.platform !== "linux") throw new Error(CURSOR_UNSUPPORTED[this.platform] ?? OTHER_PLATFORM);
    const command = (await cursorBinary()) ?? "cursor-agent";
    const result = await run(command, ["status", "--format", "json"], {
      env: spawnEnv(await this.env(home), "cursor"),
      timeoutMs: 30_000,
    });
    if (result.timedOut) throw new Error("`cursor-agent status` didn't answer in time.");
    if (result.code !== 0) {
      throw new Error(
        firstLine(stripAnsi(result.stderr || result.stdout)) ||
          `cursor-agent status failed (exit ${result.code ?? "signal"})`,
      );
    }
    const identity = parseCursorStatus(stripAnsi(result.stdout));
    if (!options.livePlan || home !== null || !identity.signedIn || !identity.email) return identity;
    return { ...identity, billing: await this.unifiedGrokBilling(command, identity.email).catch(() => null) };
  }

  /**
   * Where `cursor-agent` is the unified Grok Build binary (`--version` prints `grok …`), the CLI
   * login is Grok's: billing comes from grok.com with the token in the Grok login file that binary
   * reads (`GROK_AUTH_PATH`, else `$GROK_HOME/auth.json`, else `~/.grok/auth.json`), and only when that
   * file is signed in as the same email. Added accounts are skipped: that binary doesn't read
   * their home's login.
   */
  private async unifiedGrokBilling(command: string, email: string): Promise<Billing | null> {
    const env = spawnEnv(await this.env(null), "cursor");
    const version = await run(command, ["--version"], { env, timeoutMs: 10_000 });
    if (version.code !== 0 || !/^grok\s/i.test(stripAnsi(version.stdout).trim())) return null;
    const grokHome = env.GROK_HOME?.trim() ? resolve(env.GROK_HOME.trim()) : join(homedir(), ".grok");
    const path = env.GROK_AUTH_PATH?.trim() ? resolve(env.GROK_AUTH_PATH.trim()) : join(grokHome, "auth.json");
    const auth = await readJson(path);
    if (!sameText(parseGrokAuth(auth)?.email, email)) return null;
    return grokBilling(billingProxy(env, GROK_SUBSCRIPTIONS_URL), auth);
  }

  /**
   * `cursor-agent` has no command that shows plan usage, and Paseo Subscriptions doesn't call Cursor's dashboard
   * API with the account's login, so usage stays unavailable.
   */
  async usage(): Promise<UsageRead> {
    return {
      fetchedAt: new Date().toISOString(),
      windows: [],
      error: "cursor-agent has no command that shows plan usage yet. Check it in Cursor's dashboard.",
      cached: false,
      resets: null,
    };
  }

  async redeemReset(): Promise<RedeemReply> {
    return { outcome: "none", message: "Cursor has no banked resets.", left: null };
  }

  async login(home: string | null): Promise<LoginHandle> {
    if (home && this.platform !== "linux") throw new Error(CURSOR_UNSUPPORTED[this.platform] ?? OTHER_PLATFORM);
    const command = (await cursorBinary()) ?? "cursor-agent";
    // The link is read from what `cursor-agent login` prints; no browser opens on the daemon's machine.
    const env = { ...spawnEnv(await this.env(home), "cursor"), NO_OPEN_BROWSER: "1" };
    return new CursorLogin(command, ["login"], env);
  }

  /**
   * Linux only, like an added account's sign-in: elsewhere `env` leaves the account on the CLI
   * login's folders, so this would sign the CLI login out.
   */
  async logout(home: string): Promise<void> {
    if (this.platform !== "linux") throw new Error(CURSOR_UNSUPPORTED[this.platform] ?? OTHER_PLATFORM);
    const command = (await cursorBinary()) ?? "cursor-agent";
    const result = await run(command, ["logout"], { env: spawnEnv(await this.env(home), "cursor"), timeoutMs: 30_000 });
    if (result.code !== 0) throw new Error(firstLine(result.stderr || result.stdout) || "cursor-agent logout failed");
  }

  /** Failover is for a follow-up: how Cursor's limit and sign-out notices reach Paseo isn't known yet. */
  detectLimit(): null {
    return null;
  }

  detectSignOut(): null {
    return null;
  }
}

/**
 * `cursor-agent login`: it prints a sign-in link, which works in a browser on any device (the CLI asks
 * Cursor whether it was used), and exits 0 once signed in.
 */
export class CursorLogin extends CliLogin {
  constructor(command: string, args: string[], env: NodeJS.ProcessEnv) {
    super(command, args, env, {
      timeoutMessage: "Cursor sign-in timed out. Start again.",
      startMessage: (error) => `Could not start cursor-agent: ${describeError(error, homedir())}`,
      failure: (lines) =>
        describeError(
          lines.reverse().find((line) => /error|fail|denied|expired|timed out/i.test(line)) ??
            "Sign-in did not finish.",
          homedir(),
        ),
      readLink: (output, progress) => {
        const link = readCursorLogin(output);
        return link && link.url !== progress.url ? { step: "waiting", ...link } : null;
      },
      submitMessage: "Cursor sign-in doesn't use a pasted code. Finish on the sign-in page.",
    });
  }
}
