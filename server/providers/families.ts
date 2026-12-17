import { basename } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { FAMILIES, type Family } from "../../shared/model";
import { asRecord } from "../../shared/record";
import { rememberProviderEnvs } from "../storage/provider-config";
import { describeError } from "../storage/redact";
import { withinTtl } from "../usage/readings";

type PaseoApi = PluginHandlerContext["paseo"];

/** agy's model gateway settings; set per session for a gateway account, blanked for every other account. */
export const ANTIGRAVITY_GATEWAY_ENV = [
  "AGY_LLM_GATEWAY_URL",
  "AGY_LLM_GATEWAY_API_KEY",
  "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
  "AGY_LLM_GATEWAY_MODELS",
  "AGY_LLM_GATEWAY_HEADERS",
] as const;

export const ANTIGRAVITY_AUTH_ENV = [
  "GEMINI_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AGY_ADC_AUTH",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  ...ANTIGRAVITY_GATEWAY_ENV,
] as const;

/**
 * Environment keys that mean a provider entry brings its own credentials or endpoint. Such entries
 * (API keys, Bedrock/Vertex, a proxy, a hand-made config dir) are left exactly as configured.
 */
const OWN_AUTH_KEYS: Record<Family, readonly string[]> = {
  claude: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
  ],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME", "OPENAI_BASE_URL"],
  // Pi keeps every sign-in in its agent directory, and a key stored there outranks one in the
  // environment, so only a directory of the entry's own means it isn't Pi's usual login.
  pi: ["PI_CODING_AGENT_DIR"],
  // Grok's own home, auth file, environment login, API keys, an external auth command, customer SSO,
  // or another chat endpoint: any of them means the entry isn't signed in with `~/.grok`'s login.
  grok: [
    "GROK_HOME",
    "GROK_AUTH",
    "GROK_AUTH_PATH",
    "XAI_API_KEY",
    "GROK_CODE_XAI_API_KEY",
    "GROK_DEPLOYMENT_KEY",
    "GROK_AUTH_PROVIDER_COMMAND",
    "GROK_AUTH_PROVIDER_ACCESS_TOKEN",
    "GROK_OIDC_ISSUER",
    "GROK_OIDC_CLIENT_ID",
    "GROK_OIDC_AUDIENCE",
    "GROK_OIDC_SCOPES",
    "GROK_CLI_CHAT_PROXY_BASE_URL",
  ],
  // An API key or session token (cursor-agent saves either as its login), another endpoint, or a
  // login or settings folder of the entry's own: any of them means it isn't the usual Cursor login.
  antigravity: ANTIGRAVITY_AUTH_ENV,
  cursor: ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN", "CURSOR_API_ENDPOINT", "XDG_CONFIG_HOME", "CURSOR_CONFIG_DIR"],
};

/**
 * Families Paseo has a provider of its own for. Grok and Cursor only run as custom ACP providers (see
 * `ACP_COMMANDS`).
 */
const BUILT_IN: readonly Family[] = ["claude", "codex", "pi", "antigravity"];

/**
 * Agents Paseo runs as custom ACP providers (and custom ACP profiles for built-in providers such as
 * Antigravity), by the binary a provider entry runs (its base name) and the arguments that make it
 * the agent:
 * - Grok Build: `grok` or `grok-<version>`, with `agent` then `stdio` (options between), as in Paseo's
 *   catalog entry `["grok", "agent", "stdio"]`. Not one that joins a shared leader (`--leader`): the
 *   leader's sessions run on whichever login started it.
 * - Cursor: `cursor-agent` (never the generic `agent` alias; Linux only, so no `.exe` or `.cmd`), with
 *   `acp`, as in Paseo's catalog entry `["cursor-agent", "acp"]`. Not one given its own API key or
 *   endpoint (`--api-key`, `-e`/`--endpoint`).
 * - Antigravity: `agy` or `agy-<version>`, with `acp`, as in `["agy", "acp", ...]`. Not one given its
 *   own directories or endpoint (`--gemini-dir`, `--gemini_dir`, `--app-data-dir`, `--app_data_dir`,
 *   `--cli_dir_name`, `--cloud_code_endpoint`, `--use_stubby_auth`).
 */
const ACP_COMMANDS: Partial<Record<Family, { binary: RegExp; args(args: readonly string[]): boolean }>> = {
  grok: {
    binary: /^grok(?:-\d[\w.]*)?(?:\.exe)?$/i,
    args: (args) => {
      const agent = args.indexOf("agent");
      return agent >= 0 && args.indexOf("stdio", agent + 1) >= 0 && !args.includes("--leader");
    },
  },
  cursor: {
    binary: /^cursor-agent$/,
    args: (args) => args.includes("acp") && !args.some((arg) => /^(?:--api-key|-e|--endpoint)(?:=|$)/.test(arg)),
  },
  antigravity: {
    binary: /^agy(?:-\d[\w.]*)?(?:\.exe)?$/i,
    args: (args) =>
      args.includes("acp") &&
      !args.some((arg) =>
        /^--(?:gemini[-_]dir|app[-_]data[-_]dir|cli_dir_name|cloud_code_endpoint|use_stubby_auth)(?:=|$)/.test(arg),
      ),
  },
};

function matchesAcpCommand(family: Family, command: unknown): string | null {
  const spec = ACP_COMMANDS[family];
  if (!spec || !Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === "string"))
    return null;
  const [binary, ...args] = command as string[];
  if (!binary || !spec.binary.test(basename(binary)) || !spec.args(args)) return null;
  return binary;
}

function hasOwnAntigravityCommand(entry: Record<string, unknown> | undefined): boolean {
  const command = entry?.command;
  if (command === undefined) return false;
  return matchesAcpCommand("antigravity", command) === null;
}

const isFamily = (id: unknown): id is Family => typeof id === "string" && (FAMILIES as readonly string[]).includes(id);

function bringsOwnAuth(family: Family, env: Record<string, unknown> | undefined): boolean {
  if (!env) return false;
  return (
    (family === "cursor" && env.AGENT_CLI_CREDENTIAL_STORE === "memory") ||
    ["HOME", "USERPROFILE", ...OWN_AUTH_KEYS[family]].some((key) => typeof env[key] === "string" && env[key] !== "")
  );
}

/** The families matched by command (see `ACP_COMMANDS`), in the order they're tried. */
const ACP_FAMILIES = Object.keys(ACP_COMMANDS) as Family[];

/**
 * The binary a provider entry runs when it's `family`'s agent over ACP (see `ACP_COMMANDS`):
 * `extends: "acp"`, not disabled, with that agent's binary and arguments. Null otherwise.
 */
export function acpCommand(family: Family, entry: Record<string, unknown> | undefined): string | null {
  if (entry?.extends !== "acp" || entry.enabled === false) return null;
  return matchesAcpCommand(family, entry.command);
}

/**
 * Whether a provider entry starts its CLI inside a sandbox, through the `sandbox-run` wrapper that
 * the Workspace Sandbox plugin writes into its `<provider>-sandbox` profiles. Account homes are host
 * folders the sandbox doesn't have, so pointing such a session at one signs it out.
 */
function runsInSandbox(command: unknown): boolean {
  if (!Array.isArray(command)) return false;
  const binary: unknown = command[0];
  return typeof binary === "string" && basename(binary) === "sandbox-run";
}

/**
 * Maps Paseo provider IDs to the family they run on: the built-in `claude`, `codex`, `pi` and
 * `antigravity` providers, plus custom profiles extending them and custom ACP providers running Grok
 * Build, Cursor's agent or Antigravity (see `ACP_COMMANDS`), when those bring no credentials of their own.
 */
export function familiesFromConfig(providers: Record<string, unknown> | undefined): Record<string, Family> {
  const result: Record<string, Family> = Object.create(null);
  const entries = providers ?? {};
  for (const family of BUILT_IN) {
    const entry = asRecord(entries[family]);
    if (entry?.enabled === false || runsInSandbox(entry?.command) || bringsOwnAuth(family, asRecord(entry?.env)))
      continue;
    if (family === "antigravity" && hasOwnAntigravityCommand(entry)) continue;
    result[family] = family;
  }
  const configured = Object.entries(entries);
  for (const [id, value] of configured) {
    if (isFamily(id)) continue;
    const entry = asRecord(value);
    const base = entry?.extends;
    if (!isFamily(base)) continue;
    const baseEntry = asRecord(entries[base]);
    const env = { ...asRecord(baseEntry?.env), ...asRecord(entry?.env) };
    if (entry?.enabled === false || bringsOwnAuth(base, env) || runsInSandbox(entry?.command ?? baseEntry?.command))
      continue;
    if (base === "antigravity" && (!(base in result) || hasOwnAntigravityCommand(entry))) continue;
    result[id] = base;
  }
  for (const family of ACP_FAMILIES) {
    for (const [id, value] of configured) {
      if (id in result || (isFamily(id) && id !== family)) continue;
      const entry = asRecord(value);
      if (acpCommand(family, entry) && !bringsOwnAuth(family, asRecord(entry?.env))) result[id] = family;
    }
  }
  return result;
}

const CACHE_MS = 30_000;

/** Reads provider profiles from the daemon config, cached briefly because session opens are hot. */
export class FamilyResolver {
  private cache: { at: number; value: Record<string, Family> } | null = null;
  private reading: Promise<Record<string, Family>> | null = null;

  async resolve(paseo: PaseoApi): Promise<Record<string, Family>> {
    if (this.cache && withinTtl(this.cache.at, Date.now(), CACHE_MS)) return this.cache.value;
    this.reading ??= this.read(paseo).finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async read(paseo: PaseoApi): Promise<Record<string, Family>> {
    let value: Record<string, Family>;
    try {
      const { config } = await paseo.config.get();
      const providers = asRecord(config.providers);
      value = familiesFromConfig(providers);
      rememberProviderEnvs(value, providers);
    } catch (error) {
      const fallback = this.cache ? "using the previous routing map" : "using built-in providers only";
      console.warn(`[Paseo Subscriptions] could not read provider config, ${fallback}`, describeError(error));
      value = this.cache?.value ?? familiesFromConfig(undefined);
    }
    this.cache = { at: Date.now(), value };
    return value;
  }
}
