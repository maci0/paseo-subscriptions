import { constants } from "node:fs";
import { access, chmod } from "node:fs/promises";
import { basename, join } from "node:path";
import { FAMILIES, type Family } from "../../shared/model";
import { describeError } from "../storage/redact";
import { readJson, writeTextAtomic } from "../storage/json-file";
import { dataDir, paseoHome } from "../storage/paths";
import { rememberProviderEnvs } from "../storage/provider-config";
import { withinTtl } from "../usage/readings";
import { acpCommand, familiesFromConfig } from "./families";

interface Command {
  command: string;
  /** Arguments that precede ours when the provider is configured with a wrapper command. */
  prefix: string[];
}

const CACHE_MS = 60_000;
let cache: { at: number; home: string; value: Record<string, Command> } | null = null;
let cacheReading: Promise<Record<string, Command>> | null = null;
let cacheReadingHome: string | null = null;
/** Bumped per read flight: a superseded (slow, stale) flight must not overwrite a fresher cache. */
let cacheGeneration = 0;
let piShadowWarned: string | null = null;

/**
 * `config.json`'s provider table, read at most once per `CACHE_MS` and shared by
 * `providerCommand`, `antigravityBinary` and `acpBinary`: they are called per usage/identity
 * check, so an uncached read here would reopen and reparse the daemon's config on every check.
 * A failed read caches nothing, so the next call retries (and `providerCommand` warns).
 */
let providersCache: { at: number; home: string; promise: Promise<Record<string, unknown> | undefined> } | null = null;

function readProviders(): Promise<Record<string, unknown> | undefined> {
  const home = paseoHome();
  if (providersCache && providersCache.home === home && withinTtl(providersCache.at, Date.now(), CACHE_MS)) {
    return providersCache.promise;
  }
  const promise = (async () => {
    const config = (await readJson(join(home, "config.json"))) as
      | { agents?: { providers?: Record<string, unknown> } }
      | undefined;
    const providers = config?.agents?.providers;
    rememberProviderEnvs(familiesFromConfig(providers), providers, true);
    return providers;
  })();
  providersCache = { at: Date.now(), home, promise };
  // A failed read must not pin the fallback for the whole window.
  promise.catch(() => {
    if (providersCache?.promise === promise) providersCache = null;
  });
  return promise;
}

function providerEntry(
  providers: Record<string, unknown> | undefined,
  id: string,
): Record<string, unknown> | undefined {
  const entry = providers?.[id];
  return entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : undefined;
}

async function readProviderCommands(home: string, generation: number): Promise<Record<string, Command>> {
  const value: Record<string, Command> = {};
  try {
    const providers = await readProviders();
    for (const id of FAMILIES) {
      const command = providerEntry(providers, id)?.command;
      if (
        Array.isArray(command) &&
        typeof command[0] === "string" &&
        command[0].trim() &&
        command.every((part) => typeof part === "string")
      ) {
        value[id] = { command: command[0], prefix: command.slice(1) as string[] };
      } else if (Array.isArray(command) && command.length > 0) {
        console.warn(
          `[Paseo Subscriptions] ignoring invalid agents.providers.${id}.command in config.json; falling back to PATH`,
        );
      }
    }
    // Only the current flight caches: a superseded stale flight must not overwrite a fresher one.
    if (generation === cacheGeneration) cache = { at: Date.now(), home, value };
    return value;
  } catch (error) {
    // config.json holds provider env (possibly secrets); never log its parse/read error verbatim.
    console.warn(
      "[Paseo Subscriptions] could not read config.json for provider commands; falling back to PATH",
      describeError(
        (error as NodeJS.ErrnoException)?.code ? new Error((error as NodeJS.ErrnoException).code ?? "read error") : "",
      ),
    );
    // A failed read caches nothing (as `readProviders` does), so the next call retries instead of
    // pinning the PATH fallback for the whole window while a concurrent read succeeded. An expired
    // entry for this same home may still be served; another home's is not.
    return cache?.home === home ? cache.value : value;
  }
}

/** The CLI Paseo launches for a provider: `agents.providers.<id>.command` when set, else the name on PATH. */
export async function providerCommand(provider: Family): Promise<Command> {
  const home = paseoHome();
  let commands: Record<string, Command>;
  if (cache?.home === home && withinTtl(cache.at, Date.now(), CACHE_MS)) {
    commands = cache.value;
  } else {
    // Single flight per home: concurrent cold-cache callers for the same home share one read, so a
    // slow stale read cannot overwrite a fresher cache (or a PATH fallback over a configured
    // command); a flight for a different home supersedes it (see the generation check in
    // `readProviderCommands`).
    if (!cacheReading || cacheReadingHome !== home) {
      const generation = ++cacheGeneration;
      cacheReadingHome = home;
      cacheReading = readProviderCommands(home, generation).finally(() => {
        if (generation === cacheGeneration) {
          cacheReading = null;
          cacheReadingHome = null;
        }
      });
    }
    commands = await cacheReading;
  }
  // Paseo's Pi provider also takes its binary from PI_COMMAND (or the older PI_ACP_PI_COMMAND).
  // Precedence: PI_COMMAND > PI_ACP_PI_COMMAND > "pi". Warn once when both are set and
  // differ, so the shadowed legacy value is visible instead of silently ignored.
  let fallback: string;
  if (provider === "pi") {
    const primary = process.env.PI_COMMAND?.trim() || "";
    const legacy = process.env.PI_ACP_PI_COMMAND?.trim() || "";
    if (primary && legacy && primary !== legacy) {
      const key = `${primary}\0${legacy}`;
      if (piShadowWarned !== key) {
        piShadowWarned = key;
        console.warn(
          "[Paseo Subscriptions] both PI_COMMAND and PI_ACP_PI_COMMAND are set; PI_COMMAND wins and PI_ACP_PI_COMMAND is ignored",
        );
      }
    }
    fallback = primary || legacy || "pi";
  } else {
    fallback = provider === "antigravity" ? "agy" : provider;
  }
  return commands[provider] ?? { command: fallback, prefix: [] };
}

/**
 * The binary of the Paseo provider running Grok Build (see `ACP_COMMANDS` in families.ts), preferring
 * id `grok` (Paseo's catalog name); null when none runs Grok or the config can't be read.
 */
export function grokBinary(): Promise<string | null> {
  return acpBinary("grok");
}

/** The same for Cursor's agent (`cursor-agent acp`), preferring the provider with the id `cursor`. */
export function cursorBinary(): Promise<string | null> {
  return acpBinary("cursor");
}

/**
 * The Antigravity binary (`agy`) Paseo launches: the routed built-in `antigravity` provider's command
 * when set, else a custom ACP Antigravity provider's binary, else `"agy"` on PATH.
 */
export async function antigravityBinary(): Promise<string> {
  try {
    const providers = await readProviders();
    const routed = familiesFromConfig(providers);
    if (routed.antigravity === "antigravity") {
      const command = providerEntry(providers, "antigravity")?.command;
      if (
        Array.isArray(command) &&
        typeof command[0] === "string" &&
        command[0] &&
        command.every((part) => typeof part === "string")
      ) {
        return command[0];
      }
    }
    const [binary] = acpBinariesFrom(providers, routed, "antigravity");
    if (binary) return binary;
  } catch {
    // Unreadable config: fall back to PATH lookup.
  }
  return "agy";
}

function acpBinariesFrom(
  providers: Record<string, unknown> | undefined,
  routed: Readonly<Record<string, Family>>,
  family: Family,
): string[] {
  const binaries: string[] = [];
  for (const id of [family, ...Object.keys(routed).filter((id) => id !== family)]) {
    if (routed[id] !== family) continue;
    const binary = acpCommand(family, providerEntry(providers, id));
    if (binary) binaries.push(binary);
  }
  return binaries;
}

/** The binary of a custom ACP provider of `family`, preferring the one whose id is the family's. */
async function acpBinary(family: Family): Promise<string | null> {
  try {
    const providers = await readProviders();
    const binaries = acpBinariesFrom(providers, familiesFromConfig(providers), family);
    if (binaries.length < 2) return binaries[0] ?? null;
    for (const binary of binaries) {
      if (
        basename(binary) === binary ||
        (await access(binary, constants.X_OK).then(
          () => true,
          () => false,
        ))
      )
        return binary;
    }
    return binaries[0] ?? null;
  } catch {
    // Unreadable config: no provider to go by.
  }
  return null;
}

let browserShim: Promise<string | null> | null = null;

/**
 * A `$BROWSER` stand-in that records the URL instead of opening a window on the daemon machine, so
 * the sign-in link can be opened on any device.
 */
export function browserCaptureScript(): Promise<string | null> {
  if (process.platform === "win32") return Promise.resolve(null);
  browserShim ??= (async () => {
    const path = join(dataDir(), "bin", "capture-url");
    try {
      await writeTextAtomic(
        path,
        '#!/bin/sh\n[ -n "$ZEROSUB_BROWSER_OUT" ] && printf \'%s\\n\' "$1" >> "$ZEROSUB_BROWSER_OUT"\nexit 0\n',
        { mode: 0o700, durable: false },
      );
      await chmod(path, 0o700);
      return path;
    } catch (error) {
      browserShim = null;
      console.warn("[Paseo Subscriptions] could not create the browser shim", describeError(error));
      return null;
    }
  })();
  return browserShim;
}
