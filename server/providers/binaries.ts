import { constants } from "node:fs";
import { access, chmod } from "node:fs/promises";
import { basename, join } from "node:path";
import { FAMILIES, type Family } from "../../shared/model";
import { readJson, writeTextAtomic } from "../storage/json-file";
import { dataDir, paseoHome } from "../storage/paths";
import { rememberProviderEnvs } from "../storage/provider-config";
import { describeError } from "../storage/redact";
import { withinTtl } from "../usage/readings";
import { acpCommand, familiesFromConfig, probeUnifiedBinaries } from "./families";

interface Command {
  command: string;
  /** Arguments that precede ours when the provider is configured with a wrapper command. */
  prefix: string[];
}

interface Providers {
  /** `agents.providers` in Paseo's config. */
  entries: Record<string, unknown> | undefined;
  /** The built-in providers' own commands. */
  commands: Partial<Record<Family, Command>>;
}

const CACHE_MS = 60_000;
/**
 * `config.json`'s providers, read at most once a minute (they are asked for at every usage and identity
 * check) and shared by concurrent callers. A failed read isn't kept.
 */
let cache: { at: number; home: string; promise: Promise<Providers> } | null = null;
/** The last commands read, for while `config.json` can't be. */
let lastRead: { home: string; commands: Providers["commands"] } | null = null;
let piShadowWarned: string | null = null;

function readProviders(): Promise<Providers> {
  const home = paseoHome();
  if (cache?.home === home && withinTtl(cache.at, Date.now(), CACHE_MS)) return cache.promise;
  const promise = (async () => {
    const config = (await readJson(join(home, "config.json"))) as
      | { agents?: { providers?: Record<string, unknown> } }
      | undefined;
    const entries = config?.agents?.providers;
    await probeUnifiedBinaries(entries);
    rememberProviderEnvs(familiesFromConfig(entries), entries, true);
    const commands = commandsFrom(entries);
    lastRead = { home, commands };
    return { entries, commands };
  })();
  cache = { at: Date.now(), home, promise };
  promise.catch(() => {
    if (cache?.promise === promise) cache = null;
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

function commandsFrom(entries: Record<string, unknown> | undefined): Providers["commands"] {
  const commands: Providers["commands"] = {};
  for (const id of FAMILIES) {
    const command = providerEntry(entries, id)?.command;
    if (!Array.isArray(command) || command.length === 0) continue;
    const [binary, ...prefix] = command as unknown[];
    if (typeof binary === "string" && binary.trim() && prefix.every((part) => typeof part === "string"))
      commands[id] = { command: binary, prefix };
    else
      console.warn(
        `[Paseo Subscriptions] ignoring invalid agents.providers.${id}.command in config.json; falling back to PATH`,
      );
  }
  return commands;
}

/** The CLI Paseo launches for a provider: `agents.providers.<id>.command` when set, else the name on PATH. */
export async function providerCommand(provider: Family): Promise<Command> {
  const commands = await readProviders().then(
    (providers) => providers.commands,
    (error: NodeJS.ErrnoException) => {
      // The reason only: config.json holds provider env, which can be secret.
      console.warn(
        `[Paseo Subscriptions] could not read config.json for provider commands (${error.code ?? "invalid JSON"})`,
      );
      return lastRead?.home === paseoHome() ? lastRead.commands : {};
    },
  );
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
 * The binary of the Paseo provider running Grok Build (see `ACP_COMMANDS` in families.ts; Cursor's
 * unified `cursor-agent` included), preferring id `grok` (Paseo's catalog name); null when none runs Grok or the config can't be read.
 */
export function grokBinary(): Promise<string | null> {
  return acpBinary("grok");
}

/** True when a Paseo provider routes to Muse Code (`muse` enabled or extended). */
export async function museRouted(): Promise<boolean> {
  const config = (await readJson(join(paseoHome(), "config.json")).catch(() => undefined)) as
    | { agents?: { providers?: Record<string, unknown> } }
    | undefined;
  return Object.values(familiesFromConfig(config?.agents?.providers)).includes("muse");
}

/**
 * The Antigravity binary (`agy`) Paseo launches: the routed built-in `antigravity` provider's command
 * when set, else a custom ACP Antigravity provider's binary, else `"agy"` on PATH.
 */
export async function antigravityBinary(): Promise<string> {
  try {
    const { entries: providers } = await readProviders();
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
    const { entries: providers } = await readProviders();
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
