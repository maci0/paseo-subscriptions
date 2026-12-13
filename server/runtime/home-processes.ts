import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { proxiedFetch } from "./proxy";
import { truncateTail } from "../../shared/text";

/**
 * Match exact paths in `homes` against process startup `variables` (for example `PI_CODING_AGENT_DIR`).
 * Linux uses NUL separators. macOS `ps -E` uses spaces, so a command can also match and delay a move.
 */
export function homesInEnvironment(line: string, homes: readonly string[], variables: readonly string[]): string[] {
  const separator = line.includes("\0") ? /\0/ : /\s/;
  const has = (needle: string) => {
    for (let at = line.indexOf(needle); at >= 0; at = line.indexOf(needle, at + 1)) {
      const end = at + needle.length;
      if (
        (at === 0 || separator.test(line.charAt(at - 1))) &&
        (end === line.length || separator.test(line.charAt(end)))
      )
        return true;
    }
    return false;
  };
  return homes.filter((home) => variables.some((variable) => has(`${variable}=${home}`)));
}

/**
 * Stream readable environments to `visit` because their combined size can reach megabytes.
 * Linux reads `/proc`. macOS `ps -E` lists commands and shows environments only for our processes,
 * which are all this check needs.
 */

/** How long listing process environments may take before the scan is given up for lost. */
const PS_TIMEOUT_MS = 15_000;

export async function eachProcessEnvironment(visit: (line: string) => void): Promise<void> {
  if (process.platform === "linux") {
    const pids = (await readdir("/proc")).filter((pid) => /^\d+$/.test(pid));
    // Read in parallel (bounded): one syscall wait per process made this a sum of latencies.
    const CONCURRENCY = 32;
    for (let at = 0; at < pids.length; at += CONCURRENCY) {
      const batch = pids.slice(at, at + CONCURRENCY);
      const environs = await Promise.all(
        batch.map((pid) => readFile(join("/proc", pid, "environ"), "utf8").catch(() => null)),
      );
      for (const environ of environs) if (environ) visit(environ);
    }
    return;
  }
  if (process.platform !== "darwin")
    throw new Error(`Paseo Subscriptions can't tell which processes use a home on ${process.platform}`);
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/bin/ps", ["-xEww", "-o", "command="], { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      // A wedged `ps` that ignores SIGKILL would keep this scan (and the upkeep tick waiting on
      // it) alive forever, so the readline is dropped too: the promise settles from this timer
      // alone, not only from the child's close.
      child.stdout?.destroy();
      child.kill("SIGKILL");
      reject(new Error("couldn't list running processes (timed out)"));
    }, PS_TIMEOUT_MS);
    let stderr = "";
    const stderrDecoder = new StringDecoder("utf8");
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = truncateTail(stderr + stderrDecoder.write(chunk), 2_000);
    });
    createInterface({ input: child.stdout }).on("line", visit);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `couldn't list running processes (${signal === "SIGKILL" ? "timed out" : stderr.trim() || `exit ${code}`})`,
          ),
        );
    });
  });
}
/** `ip=` and `loc=` from a `/cdn-cgi/trace` answer (one `key=value` a line). */
export function parseTrace(text: string): { ip: string; country: string | null } | null {
  let ip: string | undefined;
  let country: string | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("ip=")) ip = line.slice(3).trim();
    else if (line.startsWith("loc=")) country = line.slice(4).trim() || null;
  }
  return ip ? { ip, country } : null;
}

/** Host of `url` (lowercase, no port), or null when unparseable. */
export function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Anthropic's edge (Cloudflare) answers this with the address it sees the request come from. */
const ANTHROPIC_TRACE_URL = "https://api.anthropic.com/cdn-cgi/trace";

/** Ask Anthropic's host, through `proxy`, what address requests come from. */
export async function anthropicEgress(proxy: string | null): Promise<{ ip: string; country: string | null }> {
  const response = await proxiedFetch(proxy, ANTHROPIC_TRACE_URL, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status}`);
  }
  const seen = parseTrace(await response.text());
  if (!seen) throw new Error("The answer didn't say");
  return seen;
}
