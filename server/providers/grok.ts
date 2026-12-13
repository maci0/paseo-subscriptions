import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LoginMethod } from "../../shared/model";
import { isRecord } from "../../shared/record";
import { fold, redactPersonalData, truncate, truncateTail } from "../../shared/text";
import {
  armLoginTimeout,
  availability,
  cancelChild,
  firstLine,
  run,
  stripAnsi,
  urlFromOutput,
} from "../runtime/run-command";
import { describeError } from "../runtime/redact";
import { prepareGrokHome } from "../storage/homes";
import { parseJson } from "../storage/json-file";
import { mainGrokAuthPath } from "../storage/paths";
import {
  type EnvPatch,
  type FamilyAdapter,
  type Identity,
  type LoginHandle,
  ProgressEmitter,
  type RedeemReply,
  spawnEnv,
  str,
  type UsageRead,
} from "./adapter";
import { browserCaptureScript, grokBinary } from "./binaries";
import { parseProviderTime } from "../usage/readings";

/**
 * Logins Grok would use instead of the home's `auth.json`, or fall back to once its sign-in lapses.
 * Blanked for added accounts' agents when the daemon's environment sets them, so their work never
 * moves to another login or onto an API key's bill.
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
] as const;

/** The login file of a home (`home === null`: the CLI login, which may name another with `GROK_AUTH_PATH`). */
function grokAuthPath(home: string | null): string {
  if (home) return join(home, "auth.json");
  return mainGrokAuthPath();
}

/**
 * Who a Grok `auth.json` is signed in as. One entry per sign-in scope, keyed
 * `https://auth.x.ai::<client id>` for Grok's own sign-in (preferred), with `email`, `user_id` and
 * `team_id` beside the login. Reads only those and whether a login (`key` or `refresh_token`) exists,
 * never its value. Null when no entry holds a login.
 */
export function parseGrokAuth(value: unknown): Identity | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, Record<string, unknown>] =>
      Boolean(entry[1]) && typeof entry[1] === "object" && !Array.isArray(entry[1]),
  );
  const grokScope = (key: string) => key.startsWith("https://auth.x.ai::");
  const hasGrokScope = entries.some(([key]) => grokScope(key));
  const login = entries.find(
    ([key, entry]) => (!hasGrokScope || grokScope(key)) && (str(entry.key) || str(entry.refresh_token)),
  )?.[1];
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
    return line ? truncate(redactPersonalData(line), 200) : `\`grok usage\` failed (exit ${result.code ?? "signal"}).`;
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
    return patch;
  }

  async available(): Promise<{ ok: boolean; detail: string | null }> {
    const command = await grokBinary();
    if (!command) return { ok: false, detail: "no Paseo provider runs `grok agent stdio`" };
    return availability(command, ["--version"], `${command} not found`);
  }

  prepareHome(home: string): Promise<void> {
    return prepareGrokHome(home);
  }

  async identity(home: string | null): Promise<Identity> {
    let text = "";
    try {
      text = await readFile(grokAuthPath(home), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // `parseJson` drops a UTF-8 BOM a Windows editor may have added; invalid JSON still throws.
    const identity = text.trim() ? parseGrokAuth(parseJson(text, grokAuthPath(home))) : null;
    return identity ?? { signedIn: false, email: null, plan: null, organization: null, identity: null };
  }

  async usage(home: string | null): Promise<UsageRead> {
    const fetchedAt = new Date().toISOString();
    const command = (await grokBinary()) ?? "grok";
    const result = await run(command, ["usage", "--json"], {
      env: spawnEnv(await this.env(home), "grok"),
      timeoutMs: 30_000,
    });
    const reading: UsageRead = { fetchedAt, windows: [], error: null, cached: false, resets: null };
    if (result.code === 0 && !result.timedOut) {
      let value: unknown;
      try {
        value = JSON.parse(result.stdout);
      } catch {
        /* Some versions print an explanation instead. */
      }
      if (isRecord(value)) {
        const { status, period, usedPercent, resetsAt } = value as Record<string, unknown>;
        const resetMs = typeof resetsAt === "string" ? parseProviderTime(resetsAt) : Number.NaN;
        if (
          status === "ok" &&
          period === "weekly" &&
          typeof usedPercent === "number" &&
          usedPercent >= 0 &&
          usedPercent <= 100 &&
          typeof resetsAt === "string" &&
          Number.isFinite(resetMs)
        ) {
          // Store the instant normalized to UTC ISO, never the provider's raw string: a zone-less
          // string re-parsed downstream would shift with each reader's zone.
          reading.windows.push({
            id: "seven_day",
            label: "Weekly",
            usedPercent,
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

  async login(home: string | null, method: LoginMethod): Promise<LoginHandle> {
    const command = (await grokBinary()) ?? "grok";
    const env = spawnEnv(await this.env(home), "grok");
    // The link is read from what `grok login` prints; no browser opens on the daemon's machine.
    const shim = await browserCaptureScript();
    if (shim) env.BROWSER = shim;
    return new GrokLogin(command, ["login", method === "code" ? "--device-auth" : "--oauth"], env);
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
  const device = urlFromOutput(output, GROK_LOGIN_HOSTS, true, "/oauth2/device");
  if (device) {
    try {
      const url = new URL(device);
      const printed = output.slice(output.indexOf(device) + device.length).match(DEVICE_CODE)?.[1];
      const fromUrl = url.searchParams.get("user_code");
      // The whole parameter must be the code: a longer value (concatenated terminal text) is not one.
      const code = printed ?? (fromUrl && DEVICE_CODE_ANCHORED.test(fromUrl) ? fromUrl : null);
      return { url: device, userCode: code };
    } catch {
      /* Malformed terminal output cannot supply a sign-in link. */
    }
  }
  const browser =
    urlFromOutput(output, GROK_LOGIN_HOSTS, true, "/oauth2/authorize") ??
    urlFromOutput(output, ["cursor.com"], false, "/api/auth/login");
  return browser ? { url: browser, userCode: null } : null;
}

/** Hosts whose sign-in links `grok login` may print (parsed, so a look-alike host never matches). */
const GROK_LOGIN_HOSTS = ["x.ai"] as const;

/** `grok login`, which exits 0 once signed in. */
export class GrokLogin extends ProgressEmitter implements LoginHandle {
  readonly finished: Promise<{ ok: boolean; message: string | null }>;
  private readonly child;
  private output = "";
  private canceled = false;
  private exited = false;
  private killTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(command: string, args: string[], env: NodeJS.ProcessEnv) {
    super();
    this.child = spawn(command, args, {
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.finished = new Promise((resolve) => {
      let settled = false;
      const settle = (result: { ok: boolean; message: string | null }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        resolve(result);
      };
      const timeoutTimer = armLoginTimeout(() => {
        this.canceled = true;
        cancelChild(this.child, () => !this.exited);
        settle({ ok: false, message: "Grok sign-in timed out. Start again." });
      });
      this.child.on("error", (error) => {
        clearTimeout(this.killTimer);
        settle({ ok: false, message: `Could not start Grok: ${describeError(error, homedir())}` });
      });
      this.child.on("close", (code) => {
        this.exited = true;
        clearTimeout(this.killTimer);
        if (this.canceled) return settle({ ok: false, message: "Sign-in was canceled." });
        if (code === 0) return settle({ ok: true, message: null });
        const lines = this.output
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        const cause = lines.find((line) => /sandbox profile resolve failed:/i.test(line));
        settle({
          ok: false,
          message: describeError(
            cause ??
              lines.reverse().find((line) => /error|fail|denied|expired/i.test(line)) ??
              "Sign-in did not finish.",
            homedir(),
          ),
        });
      });
    });
    const read = (chunk: string) => {
      this.output = truncateTail(this.output + stripAnsi(chunk), 16_384);
      const link = readGrokLogin(this.output);
      if (link && (link.url !== this.progress.url || link.userCode !== this.progress.userCode))
        this.update({ step: "waiting", ...link });
    };
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", read);
    this.child.stderr.on("data", read);
  }

  async submitCode(): Promise<void> {
    throw new Error("Grok sign-in doesn't use a pasted code. Finish on the sign-in page.");
  }

  cancel(): void {
    if (this.exited || this.canceled) return;
    this.canceled = true;
    this.killTimer = cancelChild(this.child, () => !this.exited);
  }
}
