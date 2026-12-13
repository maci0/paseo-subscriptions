import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ApiMonth, ApiPrice, AzureSummary, TokenCount } from "../../shared/model";
import { cleanPrices, tokenCount } from "../usage/api-usage";
import { keepPreviousCopy, KeyedMutex, readJson, writeJsonAtomic, writeTextAtomic } from "../storage/json-file";
import { mainCodexHome } from "../storage/paths";
import { providerEnv } from "./provider-env";
import { bypassesProxy, proxiedFetch, proxyFromEnv } from "../runtime/proxy";
import { truncateTail } from "../../shared/text";

/**
 * Azure OpenAI accounts: a ChatGPT (Codex) account that runs Codex on an Azure OpenAI resource with an
 * API key instead of a ChatGPT sign-in. Its home is a Codex home like any added account's, except:
 *
 * - `azure.json` (mode 600) holds the endpoint, the key and the user's price table. The key is never
 *   logged, written to the registry, or sent to the app (only its last four characters).
 * - `config.toml` isn't a link to `~/.codex/config.toml`: it's that file with `model_provider` set to
 *   the plugin's Azure provider, whose key Codex reads from `AZURE_KEY_ENV` (set for each session it opens).
 * - There's no `auth.json`: nothing signs in.
 */

/** The account's own settings file, in its home. */
export const AZURE_FILE = "azure.json";
/** The variable the generated provider reads its key from (`env_key`). */
export const AZURE_KEY_ENV = "ZEROSUB_AZURE_OPENAI_API_KEY";
/** The provider's id in the generated `config.toml`. */
const AZURE_PROVIDER_ID = "zerosub_azure";
/** Keys shorter than this get no hint: their last four characters would give away too much. */
const KEY_HINT_MIN_LENGTH = 12;

interface AzureAccount {
  endpoint: string;
  key: string;
  prices: Record<string, ApiPrice>;
}

/**
 * Whether `home` is an Azure OpenAI account's (it has `azure.json`), for the Codex adapter, which only
 * sees homes. The registry marks the account itself (`provider: "azure"`), and that's what routing and
 * the app go by. No other Codex home can have the file: it's never linked in from `~/.codex`.
 */
export function isAzureHome(home: string | null | undefined): home is string {
  return !!home && existsSync(join(home, AZURE_FILE));
}

/**
 * Checks the endpoint typed by the user: https only, no credentials, query or fragment, and no trailing
 * slash. A bare resource URL gets Azure's v1 API path (`/openai/v1`), and `/openai` gets `/v1`.
 */
export function normalizeAzureEndpoint(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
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

function azureKeyHint(key: string): string {
  return key.length >= KEY_HINT_MIN_LENGTH ? truncateTail(key, 4) : "";
}

/** A short hash of the key, to tell two accounts with the same key apart from the registry without storing it. */
export function azureIdentity(endpoint: string, key: string): string {
  return `azure|${endpoint}|${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

/**
 * The account's settings; throws when the file is missing or has no endpoint or key. The thrown
 * error keeps the underlying cause (`path` in the message is the settings file, never their content):
 * a missing file says so, any other read or parse failure names the file and chains the cause.
 */
export async function readAzureAccount(home: string): Promise<AzureAccount> {
  const path = join(home, AZURE_FILE);
  const raw = await readJson(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`${path} is missing`, { cause: error });
    throw new Error(`${path} couldn't be read`, { cause: error });
  });
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const endpoint = typeof value?.endpoint === "string" ? value.endpoint.trim() : "";
  const key = typeof value?.key === "string" ? value.key.trim() : "";
  if (!endpoint || !key) throw new Error(`${home} has no readable ${AZURE_FILE}`);
  return { endpoint, key, prices: cleanPrices(value?.prices) };
}

/** Writes the account's settings, readable only by the user (mode 600, in a folder only they can open). */
export async function writeAzureAccount(home: string, account: AzureAccount): Promise<void> {
  await keepPreviousCopy(join(home, AZURE_FILE)).catch(() => undefined);
  await writeJsonAtomic(
    join(home, AZURE_FILE),
    { endpoint: account.endpoint, key: account.key, prices: account.prices },
    { mode: 0o600 },
  );
}

/** What the app may see of the account: no key, only its hint. */
export function azureSummary(account: AzureAccount, usage: ApiMonth | null): AzureSummary {
  let host = account.endpoint;
  try {
    host = new URL(account.endpoint).host;
  } catch {}
  return { endpoint: account.endpoint, host, keyHint: azureKeyHint(account.key), prices: account.prices, usage };
}

// --------------------------------------------------------------------------- config.toml

const KEY_PART = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')`;
const TABLE_HEADER = new RegExp(String.raw`^\s*\[\[?\s*(${KEY_PART}(?:\s*\.\s*${KEY_PART})*)\s*\]\]?\s*(?:#.*)?$`);
const AZURE_PATH = String.raw`(?:model_providers|"model_providers"|'model_providers')\s*\.\s*(?:${AZURE_PROVIDER_ID}|"${AZURE_PROVIDER_ID}"|'${AZURE_PROVIDER_ID}')`;
const AZURE_TABLE = new RegExp(String.raw`^${AZURE_PATH}\s*(?:\.|$)`);
const AZURE_VALUE = new RegExp(
  String.raw`^\s*(?:(?:model_provider|"model_provider"|'model_provider')\s*=|${AZURE_PATH}\s*[.=])`,
);

/**
 * Walks a TOML line outside strings: how much `[`/`]` nesting it opens or closes, and whether it
 * leaves a multi-line string (`"""` or `'''`) open. Comments end the line.
 */
function scanLine(line: string, openString: string | null): { depth: number; openString: string | null } {
  let depth = 0;
  let index = 0;
  let quote = openString;
  while (index < line.length) {
    if (quote) {
      if (quote.length === 3) {
        const end = line.indexOf(quote, index);
        if (end < 0) return { depth, openString: quote };
        if (quote[0] === '"') {
          let start = end;
          while (start > index && line[start - 1] === "\\") start--;
          if ((end - start) % 2) {
            index = end + 1;
            continue;
          }
        }
        index = end + 3;
        while (line[index] === quote[0]) index++;
        quote = null;
        continue;
      }
      const char = line.charAt(index);
      if (quote === '"' && char === "\\") index += 2;
      else {
        if (char === quote) quote = null;
        index += 1;
      }
      continue;
    }
    if (line.startsWith('"""', index) || line.startsWith("'''", index)) {
      quote = line.slice(index, index + 3);
      index += 3;
      continue;
    }
    const char = line.charAt(index);
    if (char === "#") break;
    if (char === '"' || char === "'") quote = char;
    else if (char === "[") depth += 1;
    else if (char === "]") depth -= 1;
    index += 1;
  }
  // A single-line string can't stay open past its line.
  return { depth, openString: quote && quote.length === 3 ? quote : null };
}

/**
 * The Azure home's `config.toml`: the shared one with Codex's provider set to the plugin's
 * Azure provider. A top-level `model_provider` (and a top-level dotted key or table for the
 * `zerosub_azure` provider) is removed, `model_provider` goes first (before any table header, so it
 * stays top-level), and the provider's table goes last. Everything else (comments, profiles, other
 * providers) is unchanged. A `profile` with its own `model_provider` still wins, as in Codex.
 */
export function azureConfigToml(shared: string, endpoint: string): string {
  const out: string[] = [];
  let sawTable = false;
  let dropTable = false;
  let depth = 0;
  let openString: string | null = null;
  let dropValue = false;
  for (const line of shared.replace(/\r\n/g, "\n").split("\n")) {
    // Inside a value that spans lines (a multi-line string or array): it goes wherever its key went.
    if (openString || depth > 0) {
      const scanned = scanLine(line, openString);
      openString = scanned.openString;
      depth = Math.max(0, depth + scanned.depth);
      if (!dropValue && !dropTable) out.push(line);
      continue;
    }
    const header = TABLE_HEADER.exec(line);
    if (header?.[1]) {
      sawTable = true;
      dropTable = AZURE_TABLE.test(header[1]);
      if (!dropTable) out.push(line);
      continue;
    }
    const scanned = scanLine(line, null);
    openString = scanned.openString;
    depth = Math.max(0, scanned.depth);
    dropValue = !sawTable && AZURE_VALUE.test(line);
    if (!dropValue && !dropTable) out.push(line);
  }
  while (out.at(-1)?.trim() === "") out.pop();
  return [
    "# Made by Paseo Subscriptions for an Azure OpenAI account from ~/.codex/config.toml; it's remade when that changes,",
    `# so edit ~/.codex/config.toml instead. The API key isn't here: Codex reads it from ${AZURE_KEY_ENV}.`,
    `model_provider = ${JSON.stringify(AZURE_PROVIDER_ID)}`,
    "",
    ...(out.length > 0 ? [...out, ""] : []),
    `[model_providers.${AZURE_PROVIDER_ID}]`,
    'name = "Azure OpenAI"',
    `base_url = ${JSON.stringify(endpoint)}`,
    `env_key = ${JSON.stringify(AZURE_KEY_ENV)}`,
    'wire_api = "responses"',
    "",
  ].join("\n");
}

const configLocks = new KeyedMutex();

/**
 * Remakes the Azure home's `config.toml` from the shared one when what it would hold has changed (a
 * read of two small files and a compare, so it runs at every session open). A link to the shared file
 * left by an earlier sync is replaced by the file, never written through.
 */
export function syncAzureConfig(home: string): Promise<void> {
  return configLocks.run(home, async () => {
    const { endpoint } = await readAzureAccount(home);
    const shared = await readFile(join(mainCodexHome(), "config.toml"), "utf8").catch(() => "");
    const next = azureConfigToml(shared, endpoint);
    const target = join(home, "config.toml");
    const current = await lstat(target).catch(() => null);
    if (current?.isFile() && (await readFile(target, "utf8").catch(() => null)) === next) return;
    await writeTextAtomic(target, next, { createParent: false, durable: false });
  });
}

// --------------------------------------------------------------------------- checking a key

type AzureCheck = { ok: true } | { ok: false; fatal: boolean; message: string };

type Fetcher = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ status: number }>;

const defaultFetcher: Fetcher = (url, init) => {
  const env = { ...process.env, ...providerEnv("codex") };
  const proxy = proxyFromEnv(env);
  const direct = !proxy || bypassesProxy(env.no_proxy ?? env.NO_PROXY ?? null, url);
  return proxiedFetch(direct ? null : proxy, url, init);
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
  try {
    const response = await fetcher(`${endpoint}/models`, {
      headers: { "api-key": key, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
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

/** Reads the latest Codex token total and model, which may be on different lines. */
export async function readRollout(path: string): Promise<{ model: string | null; total: TokenCount } | null> {
  const file = await open(path, "r");
  try {
    let model: string | null = null;
    let total: TokenCount | null = null;
    for await (const line of rolloutLines(file)) {
      if ((!total && line.includes("token_count")) || (model === null && line.includes("turn_context"))) {
        let entry: { type?: unknown; payload?: Record<string, unknown> } | null;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        const payload = entry?.payload;
        if (!payload || typeof payload !== "object") continue;
        if (model === null && entry?.type === "turn_context" && typeof payload.model === "string")
          model = payload.model;
        if (!total && entry?.type === "event_msg" && payload.type === "token_count") {
          const info = payload.info as { total_token_usage?: Record<string, unknown> } | null | undefined;
          const usage = info?.total_token_usage;
          if (usage && typeof usage === "object" && !Array.isArray(usage)) {
            total = {
              input: tokenCount(usage.input_tokens),
              cachedInput: tokenCount(usage.cached_input_tokens),
              cacheWrite: 0,
              output: tokenCount(usage.output_tokens),
            };
          }
        }
        if (total && model !== null) return { model, total };
      }
    }
    return total ? { model, total } : null;
  } finally {
    await file.close();
  }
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
  if (known?.sessions === sessions && existsSync(known.path)) return known.path;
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
