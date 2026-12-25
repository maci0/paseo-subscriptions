import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type ApiMonth,
  type ApiPrice,
  type BedrockModels,
  BedrockModelsSchema,
  type BedrockSource,
  BedrockSourceSchema,
  type BedrockSummary,
  type TokenCount,
} from "../../shared/model";
import { keyHint, truncate } from "../../shared/text";
import { type RunResult, run } from "../runtime/run-command";
import {
  AWS_BEARER_ENV,
  AWS_KEY_ENV,
  BEDROCK_FILE,
  MODEL_ENV,
  OTHER_PROVIDER_ENV,
  SMALL_MODEL_ENV,
} from "../storage/account-files";
import { withHome } from "../storage/homes";
import { keepPreviousCopyLogged, readJsonOrKeptCopy, writeJsonAtomic } from "../storage/json-file";
import { mainClaudeDir } from "../storage/paths";
import { providerEnv } from "../storage/provider-config";
import { describeError } from "../storage/redact";
import { cleanPrices, tokenCount } from "../usage/api-usage";
import { parseProviderTime } from "../usage/readings";
import type { EnvPatch } from "./adapter";

/**
 * AWS Bedrock accounts (Claude Code on Amazon Bedrock). Managed Claude home without sign-in:
 * - `bedrock.json` (`0600`, never linked from `~/.claude`; its secrets are never logged or sent to
 *   the app, which gets the access key ID's last 4) stores region, credential source, model overrides, price table, and optional access key.
 * - Sessions set `CLAUDE_CODE_USE_BEDROCK=1` plus source AWS env (`bedrockEnv`); generated
 *   `settings.json` matches (`bedrockSettings`).
 */

export interface BedrockAccount {
  region: string;
  source: BedrockSource;
  profile: string | null;
  accessKeyId: string | null;
  secretAccessKey: string | null;
  sessionToken: string | null;
  models: BedrockModels;
  prices: Record<string, ApiPrice>;
}

/** Also the European Sovereign Cloud's, `eusc-de-east-1`. */
const REGION = /^[a-z]{2,4}(?:-[a-z]+)+-\d{1,2}$/;

/** A stored profile name the service's form accepts. It goes to `aws` as `--profile=<name>`, never as a flag of its own. */
const PROFILE = /^[\w.+@=,-]{1,128}$/;

/** An AWS region code, like `us-east-1` or `eu-central-1`. */
export function normalizeRegion(input: string): string {
  const region = input.trim().toLowerCase();
  if (!REGION.test(region)) throw new Error("Enter the AWS region as a code, like eu-central-1");
  return region;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

const NO_MODELS: BedrockModels = { model: "", opus: "", sonnet: "", haiku: "" };

function validStaticKeys({ accessKeyId, secretAccessKey, sessionToken }: BedrockAccount): boolean {
  return (
    !!accessKeyId &&
    !!secretAccessKey &&
    ![accessKeyId, secretAccessKey, sessionToken].some((value) => value?.includes("\0") || /[\r\n]/.test(value ?? ""))
  );
}

/**
 * The account's settings; throws when the file is missing or unusable. Like `readAzureAccount`, a
 * read or parse failure chains its cause and names the file (never its contents: it holds a secret).
 */
export async function readBedrockAccount(home: string): Promise<BedrockAccount> {
  const path = join(home, BEDROCK_FILE);
  const raw = await readJsonOrKeptCopy(path);
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const region = text(value?.region);
  const source = BedrockSourceSchema.safeParse(value?.source);
  if (!region || !REGION.test(region) || !source.success) throw new Error(`${home} has no readable ${BEDROCK_FILE}`);
  const account: BedrockAccount = {
    region,
    source: source.data,
    profile: text(value?.profile),
    accessKeyId: text(value?.accessKeyId),
    secretAccessKey: text(value?.secretAccessKey),
    sessionToken: text(value?.sessionToken),
    models: BedrockModelsSchema.safeParse(value?.models ?? {}).data ?? { ...NO_MODELS },
    prices: cleanPrices(value?.prices),
  };
  if (account.source === "profile" && (!account.profile || !PROFILE.test(account.profile)))
    throw new Error(`${home}'s ${BEDROCK_FILE} names no usable profile`);
  if (account.source === "keys" && !validStaticKeys(account))
    throw new Error(`${home}'s ${BEDROCK_FILE} has no usable access key`);
  return account;
}

/**
 * Writes the account's settings, readable only by the user. Only the fields its source uses are kept.
 * Under the home's lock, like every other home write: a concurrent sync or edit of this home can't
 * interleave with the keep-copy and the write.
 */
export function writeBedrockAccount(home: string, account: BedrockAccount): Promise<void> {
  return withHome(home, async () => {
    const value: Record<string, unknown> = {
      region: account.region,
      source: account.source,
      models: account.models,
      prices: account.prices,
    };
    if (account.source === "profile") value.profile = account.profile;
    if (account.source === "keys") {
      value.accessKeyId = account.accessKeyId;
      value.secretAccessKey = account.secretAccessKey;
      if (account.sessionToken) value.sessionToken = account.sessionToken;
    }
    await keepPreviousCopyLogged(join(home, BEDROCK_FILE));
    await writeJsonAtomic(join(home, BEDROCK_FILE), value, { mode: 0o600 });
  });
}

/** What the app may see of the account: never the secret or session token, only the access key ID's last four characters. */
export function bedrockSummary(account: BedrockAccount, usage: ApiMonth | null): BedrockSummary {
  return {
    region: account.region,
    source: account.source,
    profile: account.source === "profile" ? account.profile : null,
    keyHint: account.source === "keys" && account.accessKeyId ? keyHint(account.accessKeyId) || null : null,
    sessionToken: account.source === "keys" && Boolean(account.sessionToken),
    models: account.models,
    prices: account.prices,
    usage,
  };
}

/** Tells two Bedrock accounts apart without storing a secret: region and source (a key by a short hash of its ID). */
export function bedrockIdentity(
  account: Pick<BedrockAccount, "region" | "source" | "profile" | "accessKeyId">,
): string {
  // NFC: a profile name or key ID read from `bedrock.json` in NFD must hash/compare as its NFC twin.
  const who =
    account.source === "profile"
      ? `profile:${account.profile?.normalize("NFC") ?? ""}`
      : account.source === "keys"
        ? `key:${createHash("sha256")
            .update((account.accessKeyId ?? "").normalize("NFC"))
            .digest("hex")
            .slice(0, 16)}`
        : "host";
  return `bedrock|${account.region.normalize("NFC")}|${who}`;
}

/**
 * A session's environment: Claude Code on Bedrock in the account's region, with its source's AWS
 * credentials. `ANTHROPIC_BEDROCK_BASE_URL` stays as the daemon sets it, as it may name a private
 * endpoint. Variables another source would read first are blanked: environment keys outrank a profile, and a Bedrock API key outranks both. The host source
 * leaves the daemon's AWS variables as they are (its default chain). A model without an override is
 * blanked so Claude Code's Bedrock defaults apply, not a first-party ID the daemon sets for subscriptions.
 */
export function bedrockEnv(account: BedrockAccount): EnvPatch {
  const patch: EnvPatch = {
    CLAUDE_CODE_USE_BEDROCK: "1",
    AWS_REGION: account.region,
    AWS_DEFAULT_REGION: account.region,
  };
  for (const key of [...OTHER_PROVIDER_ENV, ...SMALL_MODEL_ENV]) patch[key] = "";
  if (account.source === "profile") {
    patch.AWS_PROFILE = patch.AWS_DEFAULT_PROFILE = account.profile ?? "";
    for (const key of AWS_KEY_ENV) patch[key] = "";
    patch[AWS_BEARER_ENV] = "";
  } else if (account.source === "keys") {
    patch.AWS_ACCESS_KEY_ID = account.accessKeyId ?? "";
    patch.AWS_SECRET_ACCESS_KEY = account.secretAccessKey ?? "";
    patch.AWS_SESSION_TOKEN = account.sessionToken ?? "";
    patch.AWS_PROFILE = patch.AWS_DEFAULT_PROFILE = "";
    patch[AWS_BEARER_ENV] = "";
  }
  for (const [field, name] of Object.entries(MODEL_ENV) as Array<[keyof BedrockModels, string]>)
    patch[name] = account.models[field].trim();
  return patch;
}

// --------------------------------------------------------------------------- checking credentials

export type BedrockCheck = { ok: true; detail: string | null } | { ok: false; fatal: boolean; message: string };

/** The AWS CLI's (and AWS's) words for credentials that are missing, wrong or refused. */
const AWS_AUTH_FAILURE =
  /Unable to locate credentials|InvalidClientTokenId|SignatureDoesNotMatch|ExpiredToken|UnrecognizedClientException|InvalidSignatureException|AuthFailure|security token included in the request is (?:invalid|expired)|The config profile \(.+\) could not be found|Partial credentials found|Error loading SSO Token|SSO session .* (?:expired|invalid)|Token has expired|AccessDenied/i;
const AWS_NETWORK_FAILURE =
  /Could not connect|EndpointConnectionError|Connect timeout|Read timeout|timed out|Name or service not known|getaddrinfo|ENOTFOUND|ECONNREFUSED|ProxyConnectionError/i;

type AwsRunner = (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<RunResult>;

const awsCli: AwsRunner = (args, env) => run("aws", args, { env, timeoutMs: 20_000 });

/** The environment the `aws` CLI checks the account with: the daemon's (and Paseo's for Claude), with the account's AWS variables. */
export function checkEnv(
  account: BedrockAccount,
  base: NodeJS.ProcessEnv = { ...process.env, ...providerEnv("claude") },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, AWS_PAGER: "" };
  for (const [key, value] of Object.entries(bedrockEnv(account))) {
    if (!key.startsWith("AWS_")) continue;
    if (value === null || value === "") delete env[key];
    else env[key] = value;
  }
  if (account.source === "keys") {
    delete env.AWS_SECURITY_TOKEN;
    delete env.AWS_CREDENTIAL_EXPIRATION;
  }
  return env;
}

/** The last lines of the CLI's answer, without the secret, session token or Bedrock API key. */
function scrub(message: string, account: BedrockAccount, bearer?: string): string {
  let out = message.trim().split("\n").filter(Boolean).slice(-2).join(" ");
  for (const secret of [account.accessKeyId, account.secretAccessKey, account.sessionToken, bearer])
    if (secret) out = out.replaceAll(secret, "…");
  return truncate(describeError(out, homedir()), 400);
}

/**
 * Checks the account's credentials with the `aws` CLI, if the host has it: `sts get-caller-identity`
 * (who they are), then `bedrock list-inference-profiles` in the region (that Bedrock answers them).
 * Missing, wrong or expired credentials are `fatal`. Anything else (no CLI, the network, a role that
 * may call Claude models but not list profiles) is only a warning: the first turn tells for sure.
 * The host's Bedrock API key, which its sessions use before AWS credentials, means nothing to STS, so
 * only Bedrock is asked, and a refusal is a warning: an older CLI doesn't send the key.
 */
export async function checkBedrock(account: BedrockAccount, runner: AwsRunner = awsCli): Promise<BedrockCheck> {
  if (account.source === "keys" && !validStaticKeys(account))
    return {
      ok: false,
      fatal: true,
      message: "Enter a valid access key and optional session token without line breaks.",
    };
  const env = checkEnv(account);
  const profile = account.source === "profile" && account.profile ? [`--profile=${account.profile}`] : [];
  // Set only for the host source: `checkEnv` drops it for the others.
  const bearer = env[AWS_BEARER_ENV]?.trim();
  let arn: string | null = null;
  if (!bearer) {
    const caller = await checkCaller(account, runner, env, profile);
    if (!caller.ok) return caller;
    arn = caller.detail;
  }
  const profiles = await runner(
    [
      "bedrock",
      "list-inference-profiles",
      "--max-results",
      "1",
      "--region",
      account.region,
      "--output",
      "json",
      ...profile,
    ],
    env,
  );
  if (missingCli(profiles)) return NO_AWS_CLI;
  if (profiles.code !== 0) {
    const detail = scrub(profiles.stderr || profiles.stdout, account, bearer);
    const why =
      profiles.timedOut || AWS_NETWORK_FAILURE.test(detail)
        ? "Bedrock couldn't be reached"
        : "Bedrock didn't list inference profiles for them";
    return {
      ok: false,
      fatal: false,
      message: bearer
        ? `Couldn't check the host's Bedrock API key; the first agent turn will tell: ${detail || "no answer"}`
        : `The credentials work, but ${why}: ${detail || "no answer"}`,
    };
  }
  return { ok: true, detail: arn };
}

const NO_AWS_CLI: BedrockCheck = {
  ok: false,
  fatal: false,
  message: "The aws command isn't installed here, so the credentials weren't checked; the first agent turn will tell.",
};

function missingCli(result: RunResult): boolean {
  return result.code === null && /ENOENT|not found/i.test(result.stderr);
}

/** Whose AWS credentials these are (`detail` is the caller's ARN), or why STS didn't say. */
async function checkCaller(
  account: BedrockAccount,
  runner: AwsRunner,
  env: NodeJS.ProcessEnv,
  profile: readonly string[],
): Promise<BedrockCheck> {
  const who = await runner(
    ["sts", "get-caller-identity", "--output", "json", "--region", account.region, ...profile],
    env,
  );
  if (missingCli(who)) return NO_AWS_CLI;
  if (who.timedOut)
    return { ok: false, fatal: false, message: "AWS didn't answer in time, so the credentials weren't checked." };
  if (who.code !== 0) {
    const detail = scrub(who.stderr || who.stdout, account);
    if (AWS_NETWORK_FAILURE.test(detail))
      return {
        ok: false,
        fatal: false,
        message: `AWS couldn't be reached, so the credentials weren't checked: ${detail}`,
      };
    if (AWS_AUTH_FAILURE.test(detail))
      return { ok: false, fatal: true, message: `AWS refused the credentials: ${detail}` };
    return { ok: false, fatal: false, message: `Couldn't check the credentials: ${detail}` };
  }
  try {
    return { ok: true, detail: text((JSON.parse(who.stdout) as { Arn?: unknown }).Arn) };
  } catch {
    // The check above already passed on exit code alone; a body that doesn't parse only loses the
    // ARN, so the profile check below still decides. Log it: otherwise a changed `aws` output shape
    // would silently drop the ARN from every result.
    console.warn("[Paseo Subscriptions] could not read the caller ARN from the AWS credentials check");
    return { ok: true, detail: null };
  }
}

// --------------------------------------------------------------------------- the host's region

/** Where a region the host names came from. */
export type RegionSource = "environment" | "config" | "instance";

interface RegionLookup {
  /** The daemon's environment, for AWS_REGION, AWS_DEFAULT_REGION, AWS_PROFILE and AWS_CONFIG_FILE. */
  env?: NodeJS.ProcessEnv;
  /** Asks the EC2 instance metadata service, giving up after `timeoutMs`. */
  instance?: (timeoutMs: number) => Promise<string | null>;
  /** How long the whole lookup may take. */
  timeoutMs?: number;
}

/** How long the Bedrock form waits for the host's region before leaving the field for the user. */
const REGION_LOOKUP_MS = 1_500;

/** The region in the AWS config file for the profile the daemon would use. */
async function configRegion(env: NodeJS.ProcessEnv): Promise<string | null> {
  const path = env.AWS_CONFIG_FILE?.trim() || join(homedir(), ".aws", "config");
  const config = await readFile(path, "utf8").catch(() => "");
  const profile = env.AWS_PROFILE?.trim() || env.AWS_DEFAULT_PROFILE?.trim() || "default";
  const escaped = profile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const header =
    profile === "default"
      ? /^\s*\[\s*(?:default|profile\s+default)\s*\]/
      : new RegExp(`^\\s*\\[\\s*profile\\s+${escaped}\\s*\\]`);
  let inSection = false;
  for (const line of config.split("\n")) {
    if (/^\s*\[/.test(line)) inSection = header.test(line);
    else if (inSection) {
      const found = /^\s*region\s*=\s*([a-z0-9-]+)/i.exec(line)?.[1]?.toLowerCase();
      if (found && REGION.test(found)) return found;
    }
  }
  return null;
}

/** Largest IMDS reply kept: a token or a region code is a few dozen bytes, never a stream. */
const IMDS_MAX_BYTES = 4096;

/** The EC2 instance's region, from its metadata service (IMDSv2), when the host is one. */
function instanceRegion(timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  const call = (method: string, path: string, headers: Record<string, string>) =>
    new Promise<string | null>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (value: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const req = request({ host: "169.254.169.254", path, method, headers, timeout: timeoutMs }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > IMDS_MAX_BYTES) {
            res.destroy();
            req.destroy();
            done(null);
          }
        });
        res.on("end", () => done(res.statusCode === 200 ? body : null));
        res.on("error", () => done(null));
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => done(null));
      req.end();
      // The per-request socket timeout does not bound the whole lookup: two sequential calls
      // could each wait `timeoutMs`. Abandoning at the deadline must also destroy the socket,
      // or it outlives the caller that gave up waiting for it.
      const remaining = Math.max(0, deadline - Date.now());
      timer = setTimeout(() => {
        req.destroy();
        done(null);
      }, remaining);
      timer.unref?.();
    });
  return (async () => {
    const token = await call("PUT", "/latest/api/token", { "X-aws-ec2-metadata-token-ttl-seconds": "60" });
    if (!token) return null;
    const region = (
      await call("GET", "/latest/meta-data/placement/region", { "X-aws-ec2-metadata-token": token })
    )?.trim();
    return region && REGION.test(region) ? region : null;
  })();
}

/**
 * The region the host's own AWS setup names, to fill in the Bedrock form: the daemon's environment,
 * then the AWS config file, then (on EC2) its metadata service. Asked only when that form opens, never
 * at startup, and abandoned after `timeoutMs`: off EC2 the metadata service never answers, so the
 * user fills the field.
 */
export async function detectHostRegion(
  lookup: RegionLookup = {},
): Promise<{ region: string | null; source: RegionSource | null }> {
  const env = lookup.env ?? process.env;
  const timeoutMs = lookup.timeoutMs ?? REGION_LOOKUP_MS;
  const named = env.AWS_REGION?.trim().toLowerCase() || env.AWS_DEFAULT_REGION?.trim().toLowerCase();
  if (named && REGION.test(named)) return { region: named, source: "environment" };
  const configured = await configRegion(env).catch(() => null);
  if (configured) return { region: configured, source: "config" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    timer.unref?.();
  });
  const instance = await Promise.race([
    (lookup.instance ?? instanceRegion)(Math.max(100, timeoutMs / 2)).catch(() => null),
    late,
  ]).finally(() => clearTimeout(timer));
  return instance ? { region: instance, source: "instance" } : { region: null, source: null };
}

/** What the service uses to look at the host's AWS setup; tests put stand-ins in its place. */
export interface BedrockHost {
  detectRegion(): Promise<{ region: string | null; source: RegionSource | null }>;
  check(account: BedrockAccount): Promise<BedrockCheck>;
}

export const HOST_AWS: BedrockHost = {
  detectRegion: () => detectHostRegion(),
  check: (account) => checkBedrock(account),
};

// --------------------------------------------------------------------------- tokens

/**
 * The assistant messages in a Claude Code session file written at or after `since` (ms), with their
 * usage, one entry per message (Claude Code can write a message's usage on several lines; the last
 * wins). `input` counts every input token: Anthropic's `input_tokens` plus cache reads and writes.
 */
export async function readClaudeSession(
  path: string,
  since: number,
): Promise<Array<{ id: string; model: string; count: TokenCount }>> {
  const messages = new Map<string, { id: string; model: string; count: TokenCount }>();
  const record = (line: string) => {
    if (!line.includes('"usage"')) return;
    let entry: {
      type?: unknown;
      timestamp?: unknown;
      message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown> };
    } | null;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (entry?.type !== "assistant") return;
    const usage = entry.message?.usage;
    if (!usage || typeof usage !== "object" || Array.isArray(usage)) return;
    const at = typeof entry.timestamp === "string" ? parseProviderTime(entry.timestamp) : Number.NaN;
    if (!Number.isFinite(at) || at < since) return;
    const id = typeof entry.message?.id === "string" ? entry.message.id : null;
    const model = typeof entry.message?.model === "string" ? entry.message.model : "unknown";
    if (!id || model === "<synthetic>") return;
    const cachedInput = tokenCount(usage.cache_read_input_tokens);
    const cacheWrite = tokenCount(usage.cache_creation_input_tokens);
    messages.set(id, {
      id,
      model,
      count: {
        input: tokenCount(usage.input_tokens) + cachedInput + cacheWrite,
        cachedInput,
        cacheWrite,
        output: tokenCount(usage.output_tokens),
      },
    });
  };
  let pending = "";
  for await (const chunk of createReadStream(path, { encoding: "utf8" }) as AsyncIterable<string>) {
    const lines = chunk.split("\n");
    if (lines.length === 1) {
      // A line with no newline so far: keep only its tail. A usable assistant line is far
      // smaller than this; without the bound a newline-free file grows `pending` without limit.
      pending = (pending + chunk).slice(-1_048_576);
      continue;
    }
    lines[0] = pending + lines[0];
    pending = lines.pop() ?? "";
    for (const line of lines) record(line);
  }
  if (pending) record(pending);
  return [...messages.values()];
}

/**
 * `readClaudeSession` for a session and its subagents, whose messages Claude Code keeps in
 * `<session id>/subagents/` beside the session's own file.
 */
export async function readClaudeSessionAndSubagents(
  path: string,
  since: number,
): Promise<Array<{ id: string; model: string; count: TokenCount }>> {
  const folder = join(path.replace(/\.jsonl$/, ""), "subagents");
  const names = await readdir(folder, { recursive: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [] as string[];
  });
  const messages = new Map((await readClaudeSession(path, since)).map((message) => [message.id, message]));
  for (const name of names.filter((entry) => entry.endsWith(".jsonl")).sort()) {
    const file = join(folder, name);
    // One not written since holds nothing new.
    if ((await stat(file)).mtimeMs < since) continue;
    for (const message of await readClaudeSession(file, since)) messages.set(message.id, message);
  }
  return [...messages.values()];
}

/** Where Claude Code keeps a session: `projects/<project>/<session id>.jsonl`, shared by every Claude home. */
export async function findClaudeSession(
  sessionId: string,
  projects = join(mainClaudeDir(), "projects"),
): Promise<string | null> {
  if (!/^[\w-]{8,}$/.test(sessionId) || sessionId.includes("..")) return null;
  // Sorted: the same session id under two projects must resolve the same way on every host.
  // Probe every candidate at once (async, so the event loop is not blocked per project), then
  // take the first hit in sorted order: the same pick a sequential scan finds.
  const paths = (await readdir(projects).catch(() => [] as string[]))
    .sort()
    .map((project) => join(projects, project, `${sessionId}.jsonl`));
  const found = await Promise.all(
    paths.map((path) =>
      access(path).then(
        () => true,
        () => false,
      ),
    ),
  );
  const index = found.indexOf(true);
  return index >= 0 ? (paths[index] ?? null) : null;
}
