import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type BedrockModels, BedrockModelsSchema, type BedrockSource, BedrockSourceSchema } from "../../shared/model";
import { KeyedMutex, readJsonOrKeptCopy, readText, writeTextAtomic } from "./json-file";
import { mainCodexHome } from "./paths";

/**
 * The per-account settings files a home's layout depends on, and the file each home's kind
 * generates, named here so storage (which prepares homes and decides what stays private) need
 * not import them from the providers that read and write them: direction runs
 * providers -> storage, never back. The providers own the settings' contents and meaning;
 * this file owns only their names, their presence, and the generated file.
 */

/** An Azure OpenAI account's settings file, in its home. */
export const AZURE_FILE = "azure.json";
/** An AWS Bedrock account's settings file, in its home. */
export const BEDROCK_FILE = "bedrock.json";
/** An Antigravity gateway account's base URL, key and proxy, in its home. */
export const ANTIGRAVITY_GATEWAY_FILE = "gateway.json";

/**
 * Whether `home` is an Azure OpenAI account's (it has `azure.json`), for code that only sees
 * homes. The registry marks the account itself (`provider: "azure"`), and that's what routing
 * and the app go by. No other Codex home can have the file: it's never linked in from `~/.codex`.
 */
export function isAzureHome(home: string | null | undefined): home is string {
  return !!home && existsSync(join(home, AZURE_FILE));
}

/**
 * Whether `home` is an AWS Bedrock account's (it has `bedrock.json`), for code that only sees
 * homes. The registry marks the account itself (`provider: "bedrock"`), and that's what routing
 * and the app go by. No other Claude home can have the file: it's never linked in.
 */
export function isBedrockHome(home: string | null | undefined): home is string {
  return !!home && existsSync(join(home, BEDROCK_FILE));
}

// --------------------------------------------------------------------------- Azure config.toml

/** A concurrent endpoint edit must not let Codex use the previous endpoint's key. */
export function azureKeyEnv(endpoint: string): string {
  return `ZEROSUB_AZURE_OPENAI_API_KEY_${createHash("sha256").update(endpoint).digest("hex")}`;
}
/** The provider's id in the generated `config.toml`. */
const AZURE_PROVIDER_ID = "zerosub_azure";
/** The generated header, dropped on a re-run so rewriting generated output is a fixed point. */
const AZURE_HEADER_LINES = [
  "# Made by Paseo Subscriptions for an Azure OpenAI account from ~/.codex/config.toml; it's remade when that changes,",
  "# so edit ~/.codex/config.toml instead. Codex reads the API key from the env_key below.",
];
const LEGACY_AZURE_HEADER =
  "# so edit ~/.codex/config.toml instead. The API key isn't here: Codex reads it from ZEROSUB_AZURE_OPENAI_API_KEY.";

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
  let currentTable = "";
  let dropTable = false;
  let depth = 0;
  let openString: string | null = null;
  let dropValue = false;
  // TOML allows a byte order mark only at the start of a file, where the header goes.
  for (const line of shared
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .split("\n")) {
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
      currentTable = header[1];
      dropTable = AZURE_TABLE.test(currentTable);
      if (!dropTable) out.push(line);
      continue;
    }
    const scanned = scanLine(line, null);
    openString = scanned.openString;
    depth = Math.max(0, scanned.depth);
    // Not only at the top level: under `[model_providers]`, `zerosub_azure = …` (inline table or
    // dotted) defines the same table the generated one appends, so leaving it makes Codex reject
    // the file as a duplicate. Any other table's values stay.
    dropValue =
      (!sawTable && AZURE_VALUE.test(line)) ||
      (sawTable && MODEL_PROVIDERS_TABLE.test(currentTable) && AZURE_KEY_LINE.test(line));
    if (!dropValue && !dropTable) out.push(line);
  }
  while (out.at(-1)?.trim() === "") out.pop();
  // A previous generation's own header (and the blank line after its `model_provider`) is not
  // content: keeping it would accrete a copy on every rewrite of generated output.
  while (out.length > 0 && (AZURE_HEADER_LINES.includes(out[0] as string) || out[0] === LEGACY_AZURE_HEADER))
    out.shift();
  while (out.length > 0 && (out[0] as string).trim() === "") out.shift();
  return [
    ...AZURE_HEADER_LINES,
    `model_provider = ${JSON.stringify(AZURE_PROVIDER_ID)}`,
    "",
    ...(out.length > 0 ? [...out, ""] : []),
    `[model_providers.${AZURE_PROVIDER_ID}]`,
    'name = "Azure OpenAI"',
    `base_url = ${JSON.stringify(endpoint)}`,
    `env_key = ${JSON.stringify(azureKeyEnv(endpoint))}`,
    'wire_api = "responses"',
    "",
  ].join("\n");
}

const KEY_PART = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')`;
const TABLE_HEADER = new RegExp(String.raw`^\s*\[\[?\s*(${KEY_PART}(?:\s*\.\s*${KEY_PART})*)\s*\]\]?\s*(?:#.*)?$`);
const AZURE_PATH_TOML = String.raw`(?:model_providers|"model_providers"|'model_providers')\s*\.\s*(?:${AZURE_PROVIDER_ID}|"${AZURE_PROVIDER_ID}"|'${AZURE_PROVIDER_ID}')`;
const AZURE_TABLE = new RegExp(String.raw`^${AZURE_PATH_TOML}\s*(?:\.|$)`);
const AZURE_VALUE = new RegExp(
  String.raw`^\s*(?:(?:model_provider|"model_provider"|'model_provider')\s*=|${AZURE_PATH_TOML}\s*[.=])`,
);
const MODEL_PROVIDERS_TABLE = /^(?:model_providers|"model_providers"|'model_providers')$/;
const AZURE_KEY_LINE = new RegExp(
  String.raw`^\s*(?:${AZURE_PROVIDER_ID}|"${AZURE_PROVIDER_ID}"|'${AZURE_PROVIDER_ID}')\s*(?:[.=]|$)`,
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

const configLocks = new KeyedMutex();

/** Reads just the endpoint from an Azure home's settings file, without importing the provider's reader. */
async function readAzureEndpoint(home: string): Promise<string> {
  const path = join(home, AZURE_FILE);
  const raw = await readJsonOrKeptCopy(path);
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const endpoint = typeof value?.endpoint === "string" ? value.endpoint.trim() : "";
  if (!endpoint) throw new Error(`${home} has no readable ${AZURE_FILE}`);
  return endpoint;
}

/**
 * Remakes the Azure home's `config.toml` from the shared one when what it would hold has changed (a
 * read of two small files and a compare, so it runs at every session open). A link to the shared file
 * left by an earlier sync is replaced by the file, never written through.
 */
export function syncAzureConfig(home: string): Promise<void> {
  return configLocks.run(home, async () => {
    const endpoint = await readAzureEndpoint(home);
    const shared = (await readText(join(mainCodexHome(), "config.toml"))) ?? "";
    const next = azureConfigToml(shared, endpoint);
    const target = join(home, "config.toml");
    const current = await lstat(target).catch(() => null);
    if (current?.isFile() && (await readFile(target, "utf8").catch(() => null)) === next) return;
    await writeTextAtomic(target, next, { createParent: false, durable: false });
  });
}

// --------------------------------------------------------------------------- Bedrock settings.json

/** Claude Code's model variables, by the override they come from. */
export const MODEL_ENV: Readonly<Record<keyof BedrockModels, string>> = {
  model: "ANTHROPIC_MODEL",
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
};

/** The Haiku model's old variable and its own region, which would come before the account's. */
export const SMALL_MODEL_ENV = ["ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION"] as const;

/** AWS credentials from the environment, which the default chain reads before a profile. */
export const AWS_KEY_ENV = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"] as const;
/** A Bedrock API key, which Claude Code uses before any AWS credentials. */
export const AWS_BEARER_ENV = "AWS_BEARER_TOKEN_BEDROCK";
/**
 * What Claude Code uses instead of the sign-in in its config directory: a key or token, a named
 * profile or workload identity, or the switch to another provider, which outranks them all. No added
 * account inherits one from the daemon or a shell; a Bedrock or Vertex account sets its own switch.
 */
export const CLAUDE_OVERRIDING_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_MANTLE",
] as const;
/**
 * What would send a Bedrock account's sessions to another Claude provider, sign them in with a key
 * or token instead, or skip AWS auth: blanked for every session, and in its settings.
 */
export const OTHER_PROVIDER_ENV = [
  ...CLAUDE_OVERRIDING_ENV.filter((name) => name !== "CLAUDE_CODE_USE_BEDROCK"),
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
] as const;

/** The bits of a Bedrock account that shape its generated `settings.json`, read without importing the provider's reader. */
interface BedrockSettingsInput {
  region: string;
  source: BedrockSource;
  profile: string | null;
  models: BedrockModels;
}

type Json = Record<string, unknown>;

/**
 * `settings.json` content for a Bedrock home from its account file, or null when the account
 * can't be read (the caller then keeps the last generated settings, as for overrides that don't parse).
 */
export async function bedrockSettingsForHome(home: string, generatedSettings: Json): Promise<Json | null> {
  const path = join(home, BEDROCK_FILE);
  const raw = await readJsonOrKeptCopy(path).catch(() => null);
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!value) return null;
  const region = typeof value.region === "string" ? value.region.trim() : "";
  const source = BedrockSourceSchema.safeParse(value.source);
  if (!region || !source.success) return null;
  // A profile name the form would refuse is unusable, as `readBedrockAccount` reads it: keeping the last generated settings.
  if (
    source.data === "profile" &&
    !(typeof value.profile === "string" && /^[\w.+@=,-]{1,128}$/.test(value.profile.trim()))
  )
    return null;
  const input: BedrockSettingsInput = {
    region,
    source: source.data,
    profile: typeof value.profile === "string" ? value.profile.trim() || null : null,
    models: BedrockModelsSchema.safeParse(value.models ?? {}).data ?? { model: "", opus: "", sonnet: "", haiku: "" },
  };
  return bedrockSettings(generatedSettings, input);
}

/**
 * The account's generated `settings.json` (main's plus the account's overrides, as for any added
 * account: see `accountSettings` in homes.ts), made to agree with its sessions' environment. Claude
 * Code applies settings `env` over its launch environment, so main's `env` could turn Bedrock off,
 * pick another provider, or swap in other AWS credentials or model IDs: those are blanked or set here,
 * as #65 does for API-key accounts. Also removed: `apiKeyHelper` (would sign in with a key) and, unless
 * the account uses the host's AWS setup, `awsAuthRefresh` and `awsCredentialExport` (fetch their own
 * credentials). The account's own proxy and no-proxy list stay. No secrets here: an access key
 * reaches a session only through its environment.
 */
export function bedrockSettings(generated: Json, account: BedrockSettingsInput): Json {
  const settings: Json = { ...generated };
  delete settings.apiKeyHelper;
  if (account.source !== "host") {
    delete settings.awsAuthRefresh;
    delete settings.awsCredentialExport;
  }
  const env: Json =
    settings.env && typeof settings.env === "object" && !Array.isArray(settings.env)
      ? { ...(settings.env as Json) }
      : {};
  for (const key of OTHER_PROVIDER_ENV) env[key] = "";
  env.CLAUDE_CODE_USE_BEDROCK = "1";
  env.AWS_REGION = account.region;
  delete env.AWS_DEFAULT_REGION;
  for (const key of SMALL_MODEL_ENV) delete env[key];
  if (account.source === "profile") {
    env.AWS_PROFILE = env.AWS_DEFAULT_PROFILE = account.profile ?? "";
    for (const key of AWS_KEY_ENV) env[key] = "";
    env[AWS_BEARER_ENV] = "";
  } else if (account.source === "keys") {
    // Left out, never blanked: a blank here would beat the key the session is started with.
    for (const key of AWS_KEY_ENV) delete env[key];
    env.AWS_PROFILE = env.AWS_DEFAULT_PROFILE = "";
    env[AWS_BEARER_ENV] = "";
  }
  for (const [field, name] of Object.entries(MODEL_ENV) as Array<[keyof BedrockModels, string]>) {
    const model = account.models[field].trim();
    if (model) env[name] = model;
    else delete env[name];
  }
  settings.env = env;
  return settings;
}
