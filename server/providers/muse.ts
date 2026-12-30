import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { LoginMethod, UsageWindow } from "../../shared/model";
import { fold } from "../../shared/text";
import { run, stripAnsi, urlFromOutput } from "../runtime/run-command";
import { prepareMuseHome } from "../storage/homes";
import { mainConfigHome } from "../storage/paths";
import { providerEnv } from "../storage/provider-config";
import { describeError } from "../storage/redact";
import {
  type EnvPatch,
  type FamilyAdapter,
  type Identity,
  type LimitHit,
  type LoginHandle,
  ProgressEmitter,
  type RedeemReply,
  spawnEnv,
  type TurnEvent,
  type UsageRead,
} from "./adapter";
import { browserCaptureScript, museRouted, providerCommand } from "./binaries";
import { runStagedLogin } from "./staged-login";

/**
 * Muse Code (`muse` CLI, built-in `muse` provider): stores login in `$XDG_CONFIG_HOME/muse/auth.json`;
 * sessions/memory/caches stay in `$XDG_DATA_HOME/muse`. Added homes set `XDG_CONFIG_HOME` mirroring `~/.config`.
 */

export const MUSE_OVERRIDING_AUTH = ["META_API_KEY"] as const;

const UNSUPPORTED = "Muse accounts are Linux only for now: elsewhere where muse keeps its login hasn't been checked.";
const MIN_MINOR = 3;
const SIGNED_OUT =
  /not logged in|run `?muse login`?|no meta credentials|saved meta credentials are invalid|credentials (?:are )?(?:invalid|expired|revoked)/i;
const MUSE_LIMIT =
  /usage limit (?:was |is |has been )?reached|\bno subscription allowance\b|subscription'?s usage limit is reached/i;
const MUSE_SIGNED_OUT = /run `?muse login`?|no meta credentials were found|saved meta credentials are invalid/i;

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Shortens "Muse Code Max Usage" to "Max". */
export function musePlan(tier: string | null): string | null {
  if (!tier) return null;
  return (
    tier
      .replace(/^Muse Code\s+/i, "")
      .replace(/\s+Usage$/i, "")
      .trim() || tier
  );
}

export interface MuseAllowance {
  tier: string | null;
  windows: UsageWindow[];
  missing: string | null;
}

function windowOf(value: unknown, id: string, label: string): UsageWindow | null {
  const record = asRecord(value);
  const used = record?.usedPercent;
  if (typeof used !== "number" || !Number.isFinite(used)) return null;
  const resets = record?.resetsAtMs;
  return {
    id,
    label,
    usedPercent: Math.max(0, used),
    resetsAt:
      typeof resets === "number" && Number.isFinite(resets) && resets > 0 ? new Date(resets).toISOString() : null,
  };
}

/** Parses `muse usage --json` (`five_hour` block + `seven_day` week). */
export function parseMuseUsage(output: string): MuseAllowance {
  const start = output.indexOf("{");
  const body = asRecord(JSON.parse(start >= 0 ? output.slice(start) : output));
  if (!body) throw new Error("muse usage gave no JSON object.");
  const allowance = asRecord(body.allowance);
  if (!allowance) {
    return {
      tier: null,
      windows: [],
      missing:
        [str(body.reason), str(body.hint)].filter(Boolean).join(" ") || "Muse reported no subscription allowance.",
    };
  }
  const windows = [
    windowOf(allowance.window, "five_hour", "5-hour"),
    windowOf(allowance.weekly, "seven_day", "Weekly"),
  ].filter((window): window is UsageWindow => window !== null);
  return { tier: str(allowance.tier), windows, missing: null };
}

/** Reads display fields (`user_email`, `user_full_name`) from `auth.json` without reading tokens. */
export function parseMuseAuth(raw: string): { email: string | null; name: string | null } {
  try {
    const meta = asRecord(asRecord(asRecord(JSON.parse(raw))?.providers)?.meta);
    return { email: str(meta?.user_email), name: str(meta?.user_full_name) };
  } catch {
    return { email: null, name: null };
  }
}

/** Extracts device URL and code from `muse login` output. */
export function readMuseLogin(output: string): { url: string; userCode: string | null } | null {
  const url = urlFromOutput(output, ["meta.com"], true, "/oauth/device") ?? urlFromOutput(output, ["meta.com"], true);
  if (!url) return null;
  let code: string | null = null;
  try {
    code = new URL(url).searchParams.get("code");
  } catch {
    // Fall back to printed code below.
  }
  code ??= output.slice(output.indexOf(url) + url.length).match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/)?.[1] ?? null;
  return { url, userCode: code };
}

export function detectMuseLimit(event: TurnEvent): LimitHit | null {
  if (event.outcome.kind !== "failed") return null;
  const texts = [event.outcome.error.message];
  for (let index = event.timeline.length - 1; index >= 0 && texts.length < 6; index -= 1) {
    const item = event.timeline[index];
    if (item?.type === "error") texts.push(item.message);
  }
  for (const text of texts) {
    const line = stripAnsi(text ?? "")
      .split("\n")
      .find((part) => MUSE_LIMIT.test(part));
    if (line) return { kind: "window", resetsAt: null, message: line.trim().slice(0, 400) };
  }
  return null;
}

export function detectMuseSignOut(event: TurnEvent): string | null {
  if (event.outcome.kind !== "failed") return null;
  if (event.outcome.error.code === "authRequired" || MUSE_SIGNED_OUT.test(event.outcome.error.message)) {
    return event.outcome.error.message.split("\n")[0]?.trim() || "Muse needs `muse login`.";
  }
  return null;
}

async function museCommand(): Promise<{ command: string; prefix: string[] }> {
  return providerCommand("muse");
}

export class MuseAdapter implements FamilyAdapter {
  readonly family = "muse" as const;
  readonly portable = false;
  readonly usageSpacingMs = 60_000;

  constructor(private readonly platform: NodeJS.Platform = process.platform) {}

  async env(home: string | null): Promise<EnvPatch> {
    if (this.platform !== "linux") return {};
    if (!home) return { XDG_CONFIG_HOME: null };
    const patch: EnvPatch = { XDG_CONFIG_HOME: home };
    const configured = providerEnv("muse");
    for (const key of MUSE_OVERRIDING_AUTH) if (process.env[key] || configured[key]) patch[key] = "";
    return patch;
  }

  private async commandEnv(home: string | null): Promise<NodeJS.ProcessEnv> {
    return { ...spawnEnv(await this.env(home), this.family), MUSE_LOGIN: "0" };
  }

  async available(): Promise<{ ok: boolean; detail: string | null }> {
    if (this.platform !== "linux") return { ok: false, detail: UNSUPPORTED };
    if (!(await museRouted())) return { ok: false, detail: "no Paseo provider runs `muse`" };
    const { command, prefix } = await museCommand();
    const result = await run(command, [...prefix, "--version"], {
      env: await this.commandEnv(null),
      timeoutMs: 30_000,
    });
    if (result.code !== 0)
      return { ok: false, detail: (result.stderr || result.stdout).trim().split("\n")[0] || `${command} not found` };
    const version = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(result.stdout);
    if (!version) return { ok: false, detail: "muse returned an unrecognized version." };
    if (Number(version[1]) < 1 || (Number(version[1]) === 1 && Number(version[2]) < MIN_MINOR)) {
      return { ok: false, detail: `Update Muse Code: found ${version[0]}, need 1.${MIN_MINOR}.0 or later.` };
    }
    return { ok: true, detail: null };
  }

  prepareHome(home: string, wanted?: () => Promise<boolean>): Promise<void> {
    if (this.platform !== "linux") return Promise.reject(new Error(UNSUPPORTED));
    return prepareMuseHome(home, false, wanted);
  }

  private async readUsage(home: string | null): Promise<{ allowance: MuseAllowance } | { signedOut: string }> {
    if (home && this.platform !== "linux") throw new Error(UNSUPPORTED);
    const { command, prefix } = await museCommand();
    const result = await run(command, [...prefix, "usage", "--json"], {
      env: await this.commandEnv(home),
      timeoutMs: 30_000,
    });
    if (result.timedOut) throw new Error("`muse usage` didn't answer in time.");
    const output = stripAnsi(`${result.stdout}\n${result.stderr}`).trim();
    if (result.code !== 0) {
      const line =
        output.split("\n").find((part) => part.trim()) ?? `muse usage failed (exit ${result.code ?? "signal"})`;
      if (SIGNED_OUT.test(output)) return { signedOut: describeError(line.trim()) };
      throw new Error(describeError(line.trim()));
    }
    return { allowance: parseMuseUsage(result.stdout) };
  }

  async identity(home: string | null): Promise<Identity> {
    const reading = await this.readUsage(home);
    if ("signedOut" in reading) return { signedIn: false, email: null, plan: null, organization: null, identity: null };
    const configHome = home ?? mainConfigHome();
    const raw = await readFile(join(configHome, "muse", "auth.json"), "utf8").catch(() => "");
    const { email } = parseMuseAuth(raw);
    return {
      signedIn: true,
      email,
      plan: musePlan(reading.allowance.tier),
      organization: null,
      identity: email ? `muse|${fold(email)}` : null,
    };
  }

  async usage(home: string | null): Promise<UsageRead> {
    const fetchedAt = new Date().toISOString();
    let reading: Awaited<ReturnType<MuseAdapter["readUsage"]>>;
    try {
      reading = await this.readUsage(home);
    } catch (error) {
      return {
        fetchedAt,
        windows: [],
        cached: false,
        resets: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if ("signedOut" in reading)
      return { fetchedAt, windows: [], cached: false, resets: null, error: reading.signedOut };
    const { windows, missing } = reading.allowance;
    return {
      fetchedAt,
      windows,
      cached: false,
      resets: null,
      error: windows.length ? null : (missing ?? "Muse reported no usage."),
    };
  }

  async redeemReset(): Promise<RedeemReply> {
    return { outcome: "none", message: "Muse has no banked resets.", left: null };
  }

  async login(home: string | null, _method?: LoginMethod, expectedIdentity?: string | null): Promise<LoginHandle> {
    if (home && this.platform !== "linux") throw new Error(UNSUPPORTED);
    const startIn = async (dir: string | null): Promise<LoginHandle> => {
      const { command, prefix } = await museCommand();
      const env = await this.commandEnv(dir);
      const shim = await browserCaptureScript();
      env.BROWSER = shim ?? "true";
      return new MuseLogin(command, [...prefix, "login"], env);
    };
    if (!home || !expectedIdentity) return startIn(home);

    return runStagedLogin({
      family: "muse",
      home,
      expectedIdentity,
      start: (staged) => startIn(staged),
      readIdentity: (staged) => this.identity(staged),
      commit: async (staged, isCanceled) => {
        const source = join(staged, "muse", "auth.json");
        await mkdir(join(home, "muse"), { recursive: true, mode: 0o700 });
        await chmod(source, 0o600);
        if (isCanceled()) return;
        await rename(source, join(home, "muse", "auth.json"));
      },
    });
  }

  async logout(home: string): Promise<void> {
    if (this.platform !== "linux") throw new Error(UNSUPPORTED);
    const { command, prefix } = await museCommand();
    const result = await run(command, [...prefix, "logout"], {
      env: await this.commandEnv(home),
      timeoutMs: 30_000,
    });
    if (result.code !== 0)
      throw new Error(describeError((result.stderr || result.stdout).trim().split("\n")[0] || "muse logout failed"));
  }

  detectLimit = detectMuseLimit;
  detectSignOut = detectMuseSignOut;
}

export class MuseLogin extends ProgressEmitter implements LoginHandle {
  readonly finished: Promise<{ ok: boolean; message: string | null }>;
  private readonly child;
  private output = "";
  private canceled = false;
  private exited = false;
  private killTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(command: string, args: string[], env: NodeJS.ProcessEnv) {
    super();
    this.child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    this.finished = new Promise((settle) => {
      this.child.on("error", (error) => {
        this.exited = true;
        clearTimeout(this.killTimer);
        settle({ ok: false, message: `Could not start muse: ${describeError(error)}` });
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
        settle({
          ok: false,
          message: describeError(
            lines.reverse().find((line) => /error|fail|denied|expired|timed out/i.test(line)) ??
              "Sign-in did not finish.",
          ),
        });
      });
    });
    const read = (chunk: string) => {
      this.output = (this.output + stripAnsi(chunk)).slice(-16_384);
      const link = readMuseLogin(this.output);
      if (link && (link.url !== this.progress.url || link.userCode !== this.progress.userCode))
        this.update({ step: "waiting", ...link });
    };
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", read);
    this.child.stderr.on("data", read);
  }

  async submitCode(): Promise<void> {
    throw new Error("Muse sign-in doesn't use a pasted code. Confirm the code on the sign-in page.");
  }

  cancel(): void {
    if (this.exited || this.canceled) return;
    this.canceled = true;
    this.child.kill("SIGTERM");
    this.killTimer = setTimeout(() => {
      if (!this.exited) this.child.kill("SIGKILL");
    }, 3_000);
    this.killTimer.unref();
  }
}
