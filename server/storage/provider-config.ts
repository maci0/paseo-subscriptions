import { FAMILIES, type Family } from "../../shared/model";
import { describeError } from "./redact";

/**
 * Per-family built-in provider `env` from Paseo config (`agents.providers.<family>.env`), applied
 * to plugin API/CLI calls so they match agent launches (e.g. proxy). Empty until first read or for
 * unrouted providers; unreadable config keeps the last read.
 */
const envs = new Map<Family, Record<string, string>>();
let readFromDaemon = false;
/** Entries already reported unusable: the config is read again every 30 seconds. */
const reported = new Set<string>();

export function providerEnv(family: Family): Record<string, string> {
  return envs.get(family) ?? {};
}

/** Remembers the built-in providers' `env` from the config's `providers`, given the families Paseo Subscriptions routes. */
export function rememberProviderEnvs(
  routed: Readonly<Record<string, Family>>,
  providers: Record<string, unknown> | undefined,
  fromFile = false,
): void {
  // Startup can probe binaries before the plugin has a daemon SDK context.
  if (fromFile && readFromDaemon) return;
  if (!fromFile) readFromDaemon = true;
  for (const family of FAMILIES) {
    const entry = providers?.[family];
    const env =
      entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as { env?: unknown }).env : undefined;
    const strings: Record<string, string> = {};
    if (routed[family] === family && env && typeof env === "object" && !Array.isArray(env)) {
      for (const [key, value] of Object.entries(env)) {
        if (family === "claude" && key === "CLAUDE_CONFIG_DIR") continue;
        if (typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          strings[key] = value;
          continue;
        }
        const problem =
          typeof value === "string"
            ? `agents.providers.${family}.env entry with an invalid name`
            : `non-string agents.providers.${family}.env.${key}`;
        if (reported.has(problem)) continue;
        reported.add(problem);
        // The name only: the value may be a secret.
        console.warn(describeError(`[Paseo Subscriptions] ignoring ${problem} in config.json`));
      }
    }
    envs.set(family, strings);
  }
}
