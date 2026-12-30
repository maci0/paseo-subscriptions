import { chmod, readFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LoginMethod } from "../../shared/model";
import { isRecord } from "../../shared/record";
import { fold, truncate, usedPercent } from "../../shared/text";
import { allowedUrl, availability, firstLine, run, stripAnsi, urlFromOutput } from "../runtime/run-command";
import { prepareGrokHome } from "../storage/homes";
import { parseJson } from "../storage/json-file";
import { mainGrokAuthPath } from "../storage/paths";
import { proxyFor } from "../storage/proxy-env";
import { describeError } from "../storage/redact";
import { parseProviderTime } from "../usage/readings";
import {
  CliLogin,
  type EnvPatch,
  type FamilyAdapter,
  type Identity,
  type LoginHandle,
  type RedeemReply,
  spawnEnv,
  str,
  type UsageRead,
} from "./adapter";
import { grokBilling, grokLogin } from "./billing";
import { browserCaptureScript, grokBinary } from "./binaries";
import { runStagedLogin } from "./staged-login";

/**
 * Logins Grok would use instead of the home's `auth.json`, or fall back to once its sign-in lapses.
 * Always blanked for added accounts' agents, so their work never moves to another login or onto an
 * API key's bill.
 */
const OVERRIDING_AUTH = [
  "GROK_AUTH",
  "XAI_API_KEY",
  "GROK_CODE_XAI_API_KEY",
  "GROK_AUTH_PROVIDER_COMMAND",
  "GROK_AUTH_PROVIDER_ACCESS_TOKEN",
  "GROK_OIDC_ISSUER",
  "GROK_OIDC_CLIENT_ID",
  "GROK_OIDC_AUDIENCE",
  "GROK_OIDC_SCOPES",
  "GROK_DEPLOYMENT_KEY",
  "GROK_CLI_CHAT_PROXY_BASE_URL",
  // Cursor's, which the same binary may read when run as `cursor-agent`.
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "CURSOR_CONFIG_DIR",
] as const;

/**
 * Cursor's endpoint, which would get the account's login, and its store, which `memory` keeps from
 * saving one. Blanked only where they're set: whether Grok reads a blank endpoint as none isn't known.
 */
const OVERRIDING_CURSOR = ["CURSOR_API_ENDPOINT", "AGENT_CLI_CREDENTIAL_STORE"] as const;

/** The login file of a home (`home === null`: the CLI login, which may name another with `GROK_AUTH_PATH`). */
function grokAuthPath(home: string | null): string {
  if (home) return join(home, "auth.json");
  return mainGrokAuthPath();
}

/** Identity of the selected sign-in scope, without its credentials. */
export function parseGrokAuth(value: unknown): Identity | null {
  const login = grokLogin(value)?.entry;
  if (!login) return null;
  const email = str(login.email);
  const who = str(login.user_id) ?? (email ? fold(email) : null);
  // Fold the id parts like the email: the stored spelling must not depend on printed case.
  const team = fold(str(login.team_id) ?? "personal");
  const member = who ? fold(who) : null;
  return {
    signedIn: true,
    email,
    plan: null,
    organization: null,
    identity: member ? `grok|${team}|${member}` : null,
  };
}

/** Why `grok usage --json` gave no reading, in a few words. */
export function grokUsageProblem(result: {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}): string {
  if (result.timedOut) return "`grok usage` didn't answer in time.";
  const said = stripAnsi(`${result.stderr}\n${result.stdout}`);
  if (/can't show your plan's usage here/i.test(said))
    return "Grok can't show plan usage on this machine yet. Run /usage inside Grok instead.";
  if (/managed by your team/i.test(said)) return "Usage limits are managed by your team.";
  if (result.code !== 0) {
    const line = said
      .split("\n")
      .map((entry) => entry.replace(/^Error:\s*/i, "").trim())
      .find(Boolean);
    return line ? truncate(describeError(line), 200) : `\`grok usage\` failed (exit ${result.code ?? "signal"}).`;
  }
  return "Grok did not report a recognized usage window. Run /usage inside Grok to check your plan.";
}

export class GrokAdapter implements FamilyAdapter {
  readonly family = "grok" as const;
  /**
   * History may carry reasoning only its account can read (Grok's `encrypted_content_mismatch`
   * error), and resuming on another account is unverified, so Grok agents stay on their account,
   * like Codex threads, and don't hand off (see `HAND_OFF`).
   */
  readonly portable = false;
  readonly usageSpacingMs = 60_000;

  async env(home: string | null): Promise<EnvPatch> {
    if (!home) return { GROK_HOME: null, GROK_AUTH_PATH: null };
    // `GROK_AUTH_PATH` too, so one set in the daemon's environment can't point every account at one file.
    const patch: EnvPatch = { GROK_HOME: home, GROK_AUTH_PATH: join(home, "auth.json") };
    // Always blanked: the key can come from the provider's `env` in Paseo's config as well as the daemon's.
    for (const key of OVERRIDING_AUTH) patch[key] = "";
    const inherited = spawnEnv({}, this.family);
    for (const key of OVERRIDING_CURSOR) if (inherited[key]) patch[key] = "";
    return patch;
  }

  async available(): Promise<{ ok: boolean; detail: string | null }> {
    const command = await grokBinary();
    if (!command) return { ok: false, detail: "no Paseo provider runs `grok agent stdio`" };
    return availability(command, ["--version"], `${command} not found`, spawnEnv({}, this.family));
  }

  prepareHome(home: string, wanted?: () => Promise<boolean>): Promise<void> {
    return prepareGrokHome(home, false, wanted);
  }

  async identity(home: string | null, options: { livePlan?: boolean } = {}): Promise<Identity> {
    let text = "";
    try {
      text = await readFile(grokAuthPath(home), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // `parseJson` drops a UTF-8 BOM a Windows editor may have added; invalid JSON still throws.
    const auth = text.trim() ? parseJson(text, grokAuthPath(home)) : null;
    const identity = auth ? parseGrokAuth(auth) : null;
    if (!identity) return { signedIn: false, email: null, plan: null, organization: null, identity: null };
    if (!options.livePlan) return identity;
    // The token stays in this call: billing goes only to its pinned host, through the proxy Grok would use.
    const env = spawnEnv(await this.env(home), "grok");
    const live = await grokBilling((url) => proxyFor(env, url), auth).catch(() => null);
    return {
      ...identity,
      plan: live?.plan ?? null,
      ...(live?.plan !== undefined && { planSource: "live" }),
      billing: live?.billing ?? null,
    };
  }

  async usage(home: string | null): Promise<UsageRead> {
    const fetchedAt = new Date().toISOString();
    const command = (await grokBinary()) ?? "grok";
    const result = await run(command, ["usage", "--json"], {
      env: spawnEnv(await this.env(home), "grok"),
      timeoutMs: 30_000,
    });
    const reading: UsageRead = { fetchedAt, windows: [], error: null, cached: false, resets: null };
    if (result.code === 0) {
      let value: unknown;
      try {
        value = JSON.parse(result.stdout);
      } catch {
        /* Some versions print an explanation instead. */
      }
      if (isRecord(value)) {
        const { status, period, resetsAt } = value as Record<string, unknown>;
        const used = usedPercent((value as Record<string, unknown>).usedPercent);
        const resetMs = typeof resetsAt === "string" ? parseProviderTime(resetsAt) : Number.NaN;
        if (
          status === "ok" &&
          period === "weekly" &&
          used !== null &&
          typeof resetsAt === "string" &&
          Number.isFinite(resetMs)
        ) {
          // Store the instant normalized to UTC ISO, never the provider's raw string: a zone-less
          // string re-parsed downstream would shift with each reader's zone.
          reading.windows.push({
            id: "seven_day",
            label: "Weekly",
            usedPercent: used,
            resetsAt: new Date(resetMs).toISOString(),
          });
          return reading;
        }
      }
    }
    return { ...reading, error: grokUsageProblem(result) };
  }

  async redeemReset(): Promise<RedeemReply> {
    return { outcome: "none", message: "Grok has no banked resets.", left: null };
  }

  async login(home: string | null, method: LoginMethod, expectedIdentity?: string | null): Promise<LoginHandle> {
    const startIn = async (dir: string | null): Promise<LoginHandle> => {
      const command = (await grokBinary()) ?? "grok";
      const env = spawnEnv(await this.env(dir), "grok");
      // The link is read from what `grok login` prints; no browser opens on the daemon's machine.
      const shim = await browserCaptureScript();
      if (shim) env.BROWSER = shim;
      return new GrokLogin(command, ["login", method === "code" ? "--device-auth" : "--oauth"], env);
    };
    if (!home || !expectedIdentity) return startIn(home);

    return runStagedLogin({
      family: "grok",
      home,
      expectedIdentity,
      start: (staged) => startIn(staged),
      readIdentity: (staged) => this.identity(staged),
      commit: async (staged, isCanceled) => {
        const source = join(staged, "auth.json");
        await chmod(source, 0o600);
        if (isCanceled()) return;
        await rename(source, join(home, "auth.json"));
      },
    });
  }

  async logout(home: string): Promise<void> {
    const command = (await grokBinary()) ?? "grok";
    const result = await run(command, ["logout"], { env: spawnEnv(await this.env(home), "grok"), timeoutMs: 30_000 });
    if (result.code !== 0) throw new Error(firstLine(result.stderr || result.stdout) || "grok logout failed");
  }

  /** Failover is for a follow-up: how Grok's limit and sign-out notices reach Paseo isn't known yet. */
  detectLimit(): null {
    return null;
  }

  detectSignOut(): null {
    return null;
  }
}

/** Grok's device code, as `grok login --device-auth` prints it: `ABCD-1234`. */
const DEVICE_CODE = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/;
/** The whole parameter must be that code; compiled once, since `readGrokLogin` runs per output chunk. */
const DEVICE_CODE_ANCHORED = new RegExp(`^${DEVICE_CODE.source}$`);

/**
 * The link and code `grok login` printed so far: `--device-auth` prints the device page and a code to
 * confirm there (any device), `--oauth` the sign-in link (its callback is on the daemon's machine).
 */
export function readGrokLogin(output: string): { url: string; userCode: string | null } | null {
  for (const match of output.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    const device = allowedUrl(match[0], GROK_LOGIN_HOSTS, true);
    if (!device) continue;
    const url = new URL(device);
    if (!url.pathname.includes("/oauth2/device")) continue;
    const printed = output.slice(match.index + match[0].length).match(DEVICE_CODE)?.[1];
    const fromUrl = url.searchParams.get("user_code");
    // The whole parameter must be the code: a longer value (concatenated terminal text) is not one.
    const code = printed ?? (fromUrl && DEVICE_CODE_ANCHORED.test(fromUrl) ? fromUrl : null);
    return { url: device, userCode: code };
  }
  const browser =
    urlFromOutput(output, GROK_LOGIN_HOSTS, true, "/oauth2/authorize") ??
    urlFromOutput(output, ["cursor.com"], false, "/api/auth/login");
  return browser ? { url: browser, userCode: null } : null;
}

/** Hosts whose sign-in links `grok login` may print (parsed, so a look-alike host never matches). */
const GROK_LOGIN_HOSTS = ["x.ai"] as const;

/** `grok login`, which exits 0 once signed in. */
export class GrokLogin extends CliLogin {
  constructor(command: string, args: string[], env: NodeJS.ProcessEnv) {
    super(command, args, env, {
      timeoutMessage: "Grok sign-in timed out. Start again.",
      startMessage: (error) => `Could not start Grok: ${describeError(error, homedir())}`,
      failure: (lines) =>
        describeError(
          lines.find((line) => /sandbox profile resolve failed:/i.test(line)) ??
            lines.reverse().find((line) => /error|fail|denied|expired/i.test(line)) ??
            "Sign-in did not finish.",
          homedir(),
        ),
      readLink: (output, progress) => {
        const link = readGrokLogin(output);
        return link && (link.url !== progress.url || link.userCode !== progress.userCode)
          ? { step: "waiting", ...link }
          : null;
      },
      submitMessage: "Grok sign-in doesn't use a pasted code. Finish on the sign-in page.",
    });
  }
}
