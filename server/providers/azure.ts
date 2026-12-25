import { createHash } from "node:crypto";
import { access, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { ApiMonth, ApiPrice, AzureSummary, TokenCount } from "../../shared/model";
import { keyHint } from "../../shared/text";
import { proxiedFetch } from "../runtime/proxy";
import { AZURE_FILE } from "../storage/account-files";
import { withHome } from "../storage/homes";
import { keepPreviousCopyLogged, readJsonOrKeptCopy, writeJsonAtomic } from "../storage/json-file";
import { mainCodexHome } from "../storage/paths";
import { providerEnv } from "../storage/provider-config";
import { proxyFor } from "../storage/proxy-env";
import { cleanPrices, tokenCount } from "../usage/api-usage";

/**
 * Azure OpenAI accounts (Codex on Azure OpenAI with an API key, no `auth.json`):
 * - `azure.json` (`0600`): endpoint, key (never logged/stored in registry; app gets last 4), prices.
 * - `config.toml`: generated from `~/.codex/config.toml` with `model_provider` pointing to the
 *   plugin's Azure provider and an endpoint-specific key env var.
 */

interface AzureAccount {
  endpoint: string;
  key: string;
  prices: Record<string, ApiPrice>;
}

/**
 * Checks the endpoint typed by the user: https only, no credentials, query or fragment, and no trailing
 * slash. A bare resource URL gets Azure's v1 API path (`/openai/v1`), and `/openai` gets `/v1`.
 */
export function normalizeAzureEndpoint(input: string): string {
  let url: URL;
  try {
    // NFC first: `URL` percent-encodes the spelling as typed, so an NFD path would store `/cafe%CC%81`.
    url = new URL(input.trim().normalize("NFC"));
  } catch {
    throw new Error("Enter the endpoint as a URL, like https://<resource>.openai.azure.com/openai/v1");
  }
  if (url.protocol !== "https:") throw new Error("The endpoint must start with https://");
  if (url.username || url.password) throw new Error("Put the key in the key field, not in the endpoint URL");
  if (url.search || url.hash)
    throw new Error("The endpoint can't have a query or fragment (Azure's v1 API needs no api-version)");
  let path = url.pathname.replace(/\/+$/, "");
  if (path === "") path = "/openai/v1";
  else if (/\/openai$/i.test(path)) path = `${path}/v1`;
  return `https://${url.host}${path}`;
}

function validAzureKey(key: string): boolean {
  return key.length > 0 && !/[^\u0020-\u007e\u0080-\u00ff]/.test(key);
}

/** Holds a short hash of the key, so the registry shows two accounts with the same key without storing it. */
export function azureIdentity(endpoint: string, key: string): string {
  // NFC on both parts: `endpoint` from a hand-edited `azure.json` may be NFD where the saved
  // identity (from `normalizeAzureEndpoint`) is NFC, and the key is hashed over its bytes.
  return `azure|${endpoint.normalize("NFC")}|${createHash("sha256").update(key.normalize("NFC")).digest("hex").slice(0, 16)}`;
}

/**
 * The account's settings; throws when the file is missing or has no endpoint or key. The thrown
 * error keeps the underlying cause (`path` in the message is the settings file, never their content):
 * a missing file says so, any other read or parse failure names the file and chains the cause.
 */
export async function readAzureAccount(home: string): Promise<AzureAccount> {
  const path = join(home, AZURE_FILE);
  const raw = await readJsonOrKeptCopy(path);
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const endpoint = typeof value?.endpoint === "string" ? value.endpoint.trim() : "";
  const key = typeof value?.key === "string" ? value.key.trim() : "";
  if (!endpoint || !validAzureKey(key)) throw new Error(`${home} has no readable ${AZURE_FILE}`);
  try {
    normalizeAzureEndpoint(endpoint);
  } catch {
    throw new Error(`${home} has no readable ${AZURE_FILE}`);
  }
  return { endpoint, key, prices: cleanPrices(value?.prices) };
}

/**
 * Writes the account's settings, readable only by the user (mode 600, in a folder only they can open).
 * Under the home's lock, like every other home write: a concurrent sync or edit of this home can't
 * interleave with the keep-copy and the write.
 */
export function writeAzureAccount(home: string, account: AzureAccount): Promise<void> {
  return withHome(home, async () => {
    await keepPreviousCopyLogged(join(home, AZURE_FILE));
    await writeJsonAtomic(
      join(home, AZURE_FILE),
      { endpoint: account.endpoint, key: account.key, prices: account.prices },
      { mode: 0o600 },
    );
  });
}

/** What the app may see of the account: no key, only its hint. */
export function azureSummary(account: AzureAccount, usage: ApiMonth | null): AzureSummary {
  let host = account.endpoint;
  try {
    host = new URL(account.endpoint).host;
  } catch {
    // Keep the endpoint as written.
  }
  return { endpoint: account.endpoint, host, keyHint: keyHint(account.key), prices: account.prices, usage };
}

// --------------------------------------------------------------------------- checking a key

type AzureCheck = { ok: true } | { ok: false; fatal: boolean; message: string };

type Fetcher = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ status: number; body?: { cancel(): Promise<unknown> } | null }>;

const defaultFetcher: Fetcher = (url, init) => {
  return proxiedFetch(proxyFor({ ...process.env, ...providerEnv("codex") }, url), url, init);
};

/**
 * Asks the endpoint for its models with the key (`GET {endpoint}/models`, `api-key` header). A refused
 * key (401/403) is `fatal`; anything else that goes wrong (the network, a timeout, another status) is
 * only a warning, so an account can be saved while Azure can't be reached from here. Error text never
 * includes the key.
 */
export async function checkAzureKey(
  endpoint: string,
  key: string,
  fetcher: Fetcher = defaultFetcher,
  timeoutMs = 15_000,
): Promise<AzureCheck> {
  if (!validAzureKey(key)) {
    return { ok: false, fatal: true, message: "The API key contains invalid characters." };
  }
  try {
    const response = await fetcher(`${endpoint}/models`, {
      headers: { "api-key": key, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 200 && response.status < 300) return { ok: true };
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        fatal: true,
        message: `Azure refused the key (HTTP ${response.status}). Check the key and that it belongs to this resource.`,
      };
    }
    return {
      ok: false,
      fatal: false,
      message:
        response.status === 404
          ? "The endpoint answered 404 for its model list: check that it ends in /openai/v1."
          : `The endpoint answered HTTP ${response.status} for its model list.`,
    };
  } catch (error) {
    const reason =
      error instanceof Error
        ? error.name === "TimeoutError"
          ? "it didn't answer in time"
          : error.message
        : String(error);
    return {
      ok: false,
      fatal: false,
      message: `Couldn't reach the endpoint to check the key (${reason.replaceAll(key, "…")}).`,
    };
  }
}

/** What a Codex thread has used, as its session file says. */
export interface RolloutReading {
  model: string | null;
  total: TokenCount;
  /** What a forked thread's total started from, its parent's, or null for others. */
  inherited: TokenCount | null;
}

/**
 * Reads the latest Codex token total and model, which may be on different lines. A fork's own turns are
 * those begun since it was made; without those times in the file, only its last turn is taken for its own.
 */
export async function readRollout(path: string): Promise<RolloutReading | null> {
  const file = await open(path, "r");
  try {
    const forkedAt = await forkTime(file);
    const forked = forkedAt !== null;
    let model: string | null = null;
    let turn: unknown;
    let total: TokenCount | null = null;
    // Of the stretch being read, between two contexts: its last count, and what its first one started from.
    let last: TokenCount | null = null;
    let start: TokenCount | null = null;
    let inherited: TokenCount | null = null;
    // Past the start of one of the fork's own turns: the last count before it, and where the file's first one started.
    let since = false;
    let before: TokenCount | null = null;
    let earliest: TokenCount | null = null;
    for await (const line of rolloutLines(file)) {
      if (!/token_count|turn_context|task_started/.test(line)) continue;
      let entry: { type?: unknown; payload?: Record<string, unknown> } | null;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const payload = entry?.payload;
      if (!payload || typeof payload !== "object") continue;
      if (entry?.type === "event_msg" && payload.type === "task_started") {
        if (forkedAt === null || typeof payload.started_at !== "number") continue;
        if (payload.started_at >= Math.floor(forkedAt / 1_000)) {
          since = true;
          before = null;
        } else if (before) break;
      } else if (entry?.type === "turn_context" && typeof payload.model === "string") {
        // Codex writes a turn's context again after compacting in the middle of it.
        if (model !== null && (payload.turn_id === undefined || payload.turn_id !== turn)) {
          if (!since) break;
          continue;
        }
        model ??= payload.model;
        turn = payload.turn_id;
        inherited = start ?? inherited;
        last = start = null;
      } else if (entry?.type === "event_msg" && payload.type === "token_count") {
        const info = payload.info as { total_token_usage?: unknown; last_token_usage?: unknown } | null | undefined;
        const count = tokenUsage(info?.total_token_usage);
        if (count) {
          total ??= count;
          last ??= count;
          if (since) before ??= count;
          earliest = start = lessUsage(count, tokenUsage(info?.last_token_usage));
        }
      }
      if (!forked && total && model !== null) break;
    }
    if (!total) return null;
    if (since) return { model, total, inherited: before ?? earliest };
    return { model, total, inherited: forked ? (model === null ? start : (last ?? inherited)) : null };
  } finally {
    await file.close();
  }
}

/** Codex's `TokenUsage`: `input_tokens` includes the cached and cache-write ones. */
function tokenUsage(value: unknown): TokenCount | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const usage = value as Record<string, unknown>;
  const input = tokenCount(usage.input_tokens);
  const cachedInput = tokenCount(usage.cached_input_tokens);
  return {
    input,
    cachedInput,
    cacheWrite: Math.min(tokenCount(usage.cache_write_input_tokens), Math.max(0, input - cachedInput)),
    output: tokenCount(usage.output_tokens),
  };
}

function lessUsage(total: TokenCount, last: TokenCount | null): TokenCount {
  return {
    input: Math.max(0, total.input - (last?.input ?? 0)),
    cachedInput: Math.max(0, total.cachedInput - (last?.cachedInput ?? 0)),
    cacheWrite: Math.max(0, total.cacheWrite - (last?.cacheWrite ?? 0)),
    output: Math.max(0, total.output - (last?.output ?? 0)),
  };
}

/**
 * When the thread was forked, from the file's first line, its `session_meta`: null for no fork, NaN
 * without a time. The IDs and the time come before its long fields.
 */
async function forkTime(file: Awaited<ReturnType<typeof open>>): Promise<number | null> {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(4_096), 0, 4_096, 0);
  const [head = ""] = buffer.toString("utf8", 0, bytesRead).split("\n", 1);
  if (!/"type"\s*:\s*"session_meta"/.test(head) || !/"forked_from_id"\s*:\s*"/.test(head)) return null;
  const payload = head.slice(head.search(/"payload"\s*:/));
  return Date.parse(/"timestamp"\s*:\s*"([^"]+)"/.exec(payload)?.[1] ?? "");
}

/** Join bytes before decoding lines that cross a chunk boundary. */
async function* rolloutLines(file: Awaited<ReturnType<typeof open>>): AsyncGenerator<string> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fragments: Buffer[] = [];
  for (let end = (await file.stat()).size; end > 0; ) {
    const start = Math.max(0, end - buffer.length);
    const size = end - start;
    for (let filled = 0; filled < size; ) {
      const { bytesRead } = await file.read(buffer, filled, size - filled, start + filled);
      if (!bytesRead) return;
      filled += bytesRead;
    }
    for (let right = size; ; ) {
      const left = right > 0 ? buffer.lastIndexOf(10, right - 1) : -1;
      const part = buffer.subarray(left + 1, right);
      if (left < 0 && start > 0) {
        if (part.length) fragments.push(Buffer.from(part));
        // A line longer than the kept tail can never parse as the JSON we look for: drop
        // older fragments so an unterminated line does not grow this list without bound.
        while (fragments.reduce((bytes, part) => bytes + part.length, 0) > 1_048_576) fragments.shift();
        break;
      }
      yield (fragments.length ? Buffer.concat([part, ...fragments.reverse()]) : part).toString("utf8");
      fragments.length = 0;
      if (left < 0) break;
      right = left;
    }
    end = start;
  }
}

const rolloutPaths = new Map<string, { sessions: string; path: string }>();
const ROLLOUT_CACHE_SIZE = 256;
const ROLLOUT_DAYS_SEARCHED = 120;

/** Where Codex keeps a thread's rollout: `sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`, newest days first. */
export async function findRollout(
  threadId: string,
  sessions = join(mainCodexHome(), "sessions"),
): Promise<string | null> {
  const known = rolloutPaths.get(threadId);
  if (known?.sessions === sessions) {
    try {
      await access(known.path);
      return known.path;
    } catch {
      rolloutPaths.delete(threadId);
    }
  }
  if (!/^[\w-]{8,}$/.test(threadId)) return null;
  const sorted = async (dir: string) =>
    (await readdir(dir).catch(() => [] as string[]))
      .filter((name) => /^\d+$/.test(name))
      .sort()
      .reverse();
  let days = 0;
  for (const year of await sorted(sessions)) {
    for (const month of await sorted(join(sessions, year))) {
      for (const day of await sorted(join(sessions, year, month))) {
        if (days++ >= ROLLOUT_DAYS_SEARCHED) return null;
        const dir = join(sessions, year, month, day);
        // Sorted: with several rollouts for one thread in a day folder, the pick must not follow directory order.
        const name = (await readdir(dir).catch(() => [] as string[]))
          .sort()
          .find((entry) => entry.startsWith("rollout-") && entry.endsWith(`-${threadId}.jsonl`));
        if (name) {
          const path = join(dir, name);
          rolloutPaths.delete(threadId);
          if (rolloutPaths.size >= ROLLOUT_CACHE_SIZE) {
            const oldest = rolloutPaths.keys().next();
            if (!oldest.done) rolloutPaths.delete(oldest.value);
          }
          rolloutPaths.set(threadId, { sessions, path });
          return path;
        }
      }
    }
  }
  return null;
}
