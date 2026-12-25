import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { redactPersonalData } from "../../shared/text";
import { describeError, maskProxyInText, redactSecrets } from "../storage/redact";

export interface RunResult {
  /** Null when the command didn't end by itself: it couldn't start, timed out, printed too much or was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const MAX_OUTPUT_BYTES = 1024 * 1024;
/** Output grace period after child exit before releasing pipes held by descendants. */
const EXIT_DRAIN_MS = 1_000;

/**
 * Kills a spawned child and, where it leads its own process group (`detached: true` at spawn, so
 * `child.pid` is the group leader), everything it started. A direct kill alone leaves grandchildren
 * running past their owner. Falls back to the child alone where a group kill is unavailable.
 */
function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // No such group (already gone, or never led one): the child alone is all that is left.
    }
  }
  child.kill(signal);
}

/** SIGTERM, then SIGKILL after `graceMs` unless `stillRunning` has gone false by then. */
export function cancelChild(
  child: ChildProcess,
  stillRunning: () => boolean,
  graceMs = 3_000,
): ReturnType<typeof setTimeout> {
  killGroup(child, "SIGTERM");
  const timer = setTimeout(() => {
    if (stillRunning()) killGroup(child, "SIGKILL");
  }, graceMs);
  timer.unref();
  return timer;
}

export const LOGIN_CHILD_TIMEOUT_MS = 15 * 60_000;

export function armLoginTimeout(onTimeout: () => void): ReturnType<typeof setTimeout> {
  const timer = setTimeout(onTimeout, LOGIN_CHILD_TIMEOUT_MS);
  timer.unref();
  return timer;
}

/** Runs a command to completion with a timeout. Never throws for a non-zero exit. */
export function run(
  command: string,
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    input?: string;
    cwd?: string;
    /** Keep stdin open for a line protocol. Return the next input, undefined to wait, or null for EOF. */
    reply?: (line: string) => string | null | undefined;
  } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let outputBytes = 0;
    let outputExceeded = false;
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    let failed = false;
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], {
        env: options.env ?? process.env,
        cwd: options.cwd,
        // Own process group, so a timeout kills the whole tree, not the child alone.
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ code: null, stdout, stderr: describeError(error), timedOut });
      return;
    }
    const terminate = () => {
      if (killTimer || child.exitCode !== null || child.signalCode !== null) return;
      clearTimeout(timer);
      killGroup(child, "SIGTERM");
      killTimer = setTimeout(() => killGroup(child, "SIGKILL"), 2_000);
      killTimer.unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs ?? 30_000);
    let lineStart = 0;
    const collect = (chunk: Buffer, stream: "stdout" | "stderr") => {
      if (outputExceeded) return;
      const remaining = MAX_OUTPUT_BYTES - outputBytes;
      const text = decoders[stream].write(chunk.subarray(0, remaining));
      if (stream === "stdout") stdout += text;
      else stderr += text;
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        outputExceeded = true;
        terminate();
      } else if (stream === "stdout" && options.reply && !killTimer && text.includes("\n")) {
        try {
          while (child.stdin?.writable) {
            const end = stdout.indexOf("\n", lineStart);
            if (end < 0) break;
            const reply = options.reply(stdout.slice(lineStart, end));
            lineStart = end + 1;
            if (reply === null) {
              child.stdin.end();
              break;
            }
            if (reply !== undefined) child.stdin.write(reply);
          }
        } catch {
          terminate();
        }
      }
    };
    // A child exiting early makes our stdin write EPIPE; unhandled, that kills the plugin.
    child.stdin?.on("error", () => undefined);
    child.stdout?.on("data", (chunk: Buffer) => collect(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => collect(chunk, "stderr"));
    child.on("error", (error) => {
      failed = true;
      stderr += error.message;
    });
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(drainTimer);
      // A descendant holding the pipes past the drain window must not keep this promise
      // pending until it exits: destroying the pipes releases the wait once the child's
      // own exit (or "close") has settled the result.
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (!outputExceeded) {
        stdout += decoders.stdout.end();
        stderr += decoders.stderr.end();
      }
      // CLI stderr can name the account (an email, a home path); every caller may show it in a log,
      // a row or an error, so personal data comes out here, where all of it passes through.
      // Lines stay lines (callers read the last one); only the personal data goes. Proxies first, as in `describeError`.
      const redacted = stderr ? redactSecrets(redactPersonalData(maskProxyInText(stderr))) : stderr;
      if (outputExceeded) stderr = `Command output exceeded the 1 MiB limit.${redacted ? `\n${redacted}` : ""}`;
      else stderr = redacted;
      // A command that couldn't start closes with a negative errno, which is no exit code.
      resolve({ code: failed || outputExceeded || timedOut ? null : code, stdout, stderr, timedOut });
    };
    // "close" waits for every process holding the pipes, so a helper the command left running would
    // keep the caller waiting until it ends too.
    child.on("exit", (code) => {
      clearTimeout(timer);
      // The parent can exit on SIGTERM while a descendant in its group ignores it.
      if (killTimer) killGroup(child, "SIGKILL");
      clearTimeout(killTimer);
      drainTimer = setTimeout(() => finish(code), EXIT_DRAIN_MS);
    });
    child.on("close", finish);
    if (options.reply) child.stdin?.write(options.input ?? "");
    else child.stdin?.end(options.input);
  });
}

type Availability = { ok: boolean; detail: string | null };

/** The first line of the text, trimmed; empty when there is none. */
export function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

export function availability(
  command: string,
  args: readonly string[],
  fallback: string,
  env: NodeJS.ProcessEnv,
): Promise<Availability> {
  return run(command, args, { env, timeoutMs: 30_000 }).then((result) =>
    result.code === 0
      ? { ok: true, detail: null }
      : { ok: false, detail: firstLine(result.stderr || result.stdout) || fallback },
  );
}

/** Strips ANSI escape sequences (colors, cursor movement, OSC hyperlinks) from terminal output. */
export function stripAnsi(text: string): string {
  // biome-ignore-start lint/suspicious/noControlCharactersInRegex: Match terminal escape and bell characters.
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    .replace(/\r/g, "\n");
  // biome-ignore-end lint/suspicious/noControlCharactersInRegex: End terminal escape patterns.
}

/**
 * The first URL in `text` that parses as an https URL on `hosts` (an exact host, or a subdomain of
 * one when `subdomains` is set) with no embedded credentials, or null. Provider CLI output is
 * untrusted input, and a sign-in link can carry a credential-exchange flow, so the host is checked
 * on the parsed URL: a look-alike host or a user-info trick never matches.
 */
export function urlFromOutput(
  text: string,
  hosts: readonly string[],
  subdomains = false,
  pathIncludes?: string,
): string | null {
  for (const match of text.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    const url = allowedUrl(match[0], hosts, subdomains);
    if (url && (!pathIncludes || new URL(url).pathname.includes(pathIncludes))) return url;
  }
  return null;
}

/** `value` as an https URL on `hosts` with no embedded credentials, or null. */
export function allowedUrl(value: unknown, hosts: readonly string[], subdomains = false): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  const allowed = hosts.some((wanted) => {
    const domain = wanted.toLowerCase();
    return host === domain || (subdomains && host.endsWith(`.${domain}`));
  });
  return allowed ? url.href : null;
}
