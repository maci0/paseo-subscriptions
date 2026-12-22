import { windowScope } from "../../shared/format";
import {
  isAzureAccount,
  isBedrockAccount,
  OPENAI_API_IDENTITY,
  onAnthropicApi,
  type Usage,
  type UsageWindow,
} from "../../shared/model";
import { fold } from "../../shared/text";
import type { Binding, StoredAccount } from "./state";

/**
 * Account eligibility predicates, shared by routing (selection) and providers
 * (codex-fast). Kept free of provider and selection imports so neither layer
 * depends on the other for these checks.
 */
export function isLimited(account: StoredAccount, now: number): boolean {
  if (!account.limitedUntil) return false;
  const until = Date.parse(account.limitedUntil);
  return Number.isFinite(until) && until > now;
}

const TOKEN_PATTERN = /[a-z0-9]+/g;

/** Bounded memo: `isLimitedFor`/`scopeCoversModel` re-tokenize the same few ids and scopes on every routing pass. */
const tokenCache = new Map<string, string[]>();
const TOKEN_CACHE_MAX = 512;

function tokens(text: string): string[] {
  // Fold first (NFC + lowercase): an NFD model id or scope must tokenize as the NFC one
  // (`cafe\u0301` is one token `cafe` raw, `caf` in NFC), or a fallback/exclusion misses.
  const key = fold(text);
  const cached = tokenCache.get(key);
  if (cached) return cached;
  const found = key.match(TOKEN_PATTERN) ?? [];
  if (tokenCache.size < TOKEN_CACHE_MAX) tokenCache.set(key, found);
  return found;
}

/**
 * Every scope word ("fable") must appear as a word in the model ID ("claude-fable-5-2"). Model
 * limits never exclude unknown or default models.
 */
export function scopeCoversModel(scope: string, model: string | null | undefined): boolean {
  const have = modelWords(model);
  return have !== undefined && matchesScope(scope, have);
}

export function modelWords(model: string | null | undefined): ReadonlySet<string> | undefined {
  return model && fold(model) !== "default" ? new Set(tokens(model)) : undefined;
}

export function matchesScope(scope: string, have: ReadonlySet<string>): boolean {
  if (scope.includes("/")) return scope.split("/").some((part) => matchesScope(part, have));
  const wanted = tokens(scope);
  return wanted.length > 0 && wanted.every((token) => have.has(token));
}

export function antigravityModelScope(model: string | null | undefined, usage?: Usage | null): string | undefined {
  const words = modelWords(model);
  if (!words) return undefined;
  const window = usage?.windows.find((entry) => entry.id.startsWith("agy-") && matchesScope(windowScope(entry), words));
  if (window) return windowScope(window);
  if (words.has("gemini")) return "gemini";
  if (words.has("claude") || words.has("gpt")) return "claude/gpt";
  return undefined;
}

/** A user ceiling on any usage window caps the whole account. */
export function quotaCeilingHit(
  account: StoredAccount,
  usage: Usage | null | undefined,
  now: number,
): UsageWindow | undefined {
  const ceilings = account.quotaCeilings;
  if (!ceilings || !usage) return undefined;
  let hit: UsageWindow | undefined;
  let latest = -Infinity;
  for (const window of usage.windows) {
    const ceiling = ceilings[window.id];
    if (typeof ceiling !== "number" || window.usedPercent < ceiling) continue;
    if (!window.resetsAt) return window;
    const reset = Date.parse(window.resetsAt);
    // A reset already past still caps until a fresh reading shows room (docs/usage.md); it only
    // ranks below any future reset. Unparseable resets rank below past ones.
    const rank = Number.isFinite(reset) ? reset : now - 1;
    if (rank >= latest) {
      hit = window;
      latest = rank;
    }
  }
  return hit;
}

export function excludesModel(account: StoredAccount, model?: string | null): boolean {
  if (!account.excludedModels?.length || !model) return false;
  const id = fold(model);
  if (id === "default") return false;
  const words = tokens(id);
  // Rules are stored lowercased, but a registry written any other way must not silently disable them.
  return account.excludedModels.some((rule) => {
    const folded = fold(rule);
    return folded === id || words.includes(folded);
  });
}

function laterReset(current: string | null | undefined, next: string | null): string | null {
  if (current === null || next === null) return null;
  return !current || Date.parse(next) > Date.parse(current) ? next : current;
}

/** A null reset means the provider reported exhaustion without giving a reset time. */
export function modelQuotaLimit(
  account: StoredAccount,
  now: number,
  model?: string | null,
  usage?: Usage | null,
): { until: string | null; scope?: string } | undefined {
  const agy = account.family === "antigravity";
  if (!agy && (!model || !Object.keys(account.modelLimits).length)) return undefined;
  const group = agy ? antigravityModelScope(model, usage) : undefined;
  const groups = new Map<string, string | null | undefined>();
  for (const window of (agy ? usage?.windows : undefined) ?? []) {
    if (!window.id.startsWith("agy-")) continue;
    const scope = windowScope(window);
    const held = groups.get(scope);
    const reset = Date.parse(window.resetsAt ?? "");
    groups.set(
      scope,
      window.usedPercent >= 100 && !(reset <= now)
        ? laterReset(held, Number.isFinite(reset) ? window.resetsAt : null)
        : held,
    );
  }
  let match: { until: string | null; scope: string } | undefined;
  const words = modelWords(model);
  for (const [scope, limit] of Object.entries(account.modelLimits)) {
    if (!(Date.parse(limit.until) > now)) continue;
    // Older turn limits may have saved a model ID instead of the shared quota group.
    const limitGroup = agy && limit.source === "turn" ? antigravityModelScope(scope, usage) : scope;
    if (limitGroup && groups.has(limitGroup)) groups.set(limitGroup, laterReset(groups.get(limitGroup), limit.until));
    if ((group && group === limitGroup) || (words && matchesScope(scope, words))) {
      match = { scope: group ?? scope, until: laterReset(match?.until, limit.until) };
    }
  }
  const groupReset = group ? groups.get(group) : undefined;
  if (group && groupReset !== undefined) return { scope: group, until: laterReset(match?.until, groupReset) };
  if (match || group || !groups.size) return match;
  // An unknown model can still use a login with a reported group that has room.
  let first: string | null = null;
  for (const until of groups.values()) {
    if (until === undefined) return undefined;
    if (until && (!first || Date.parse(until) < Date.parse(first))) first = until;
  }
  return { until: first };
}

export function isLimitedFor(
  account: StoredAccount,
  now: number,
  model?: string | null,
  usage?: Usage | null,
): boolean {
  return (
    excludesModel(account, model) ||
    isLimited(account, now) ||
    !!quotaCeilingHit(account, usage, now) ||
    !!modelQuotaLimit(account, now, model, usage)
  );
}

/**
 * A pin to `account` with `allowLimited` (see `Binding`) survives provider limits only while signed
 * in, enabled, below every user quota maximum, and able to run this agent's model: the user's own
 * quota maximums, model limits and model exclusions are not provider limits `allowLimited` lifts.
 */
export function keepsPastLimit(
  account: StoredAccount,
  binding: Binding | undefined,
  now: number,
  usage?: Usage | null,
  model?: string | null,
): boolean {
  return (
    binding?.allowLimited === true &&
    binding.accountId === account.id &&
    account.signedIn &&
    !account.disabled &&
    !quotaCeilingHit(account, usage, now) &&
    !excludesModel(account, model) &&
    !modelQuotaLimit(account, now, model, usage)
  );
}

export function isUsable(account: StoredAccount, now: number, model?: string | null, usage?: Usage | null): boolean {
  return account.signedIn && !account.disabled && !isLimitedFor(account, now, model, usage);
}

/**
 * Automatic routing requires a usable account without per-use billing. Exclude all Pi accounts to
 * avoid unapproved charges. Added accounts use API keys and the CLI login may too.
 */
export function canStandIn(account: StoredAccount, now: number, model?: string | null, usage?: Usage | null): boolean {
  return account.family !== "pi" && account.auth !== "api" && isUsable(account, now, model, usage);
}

/**
 * Azure OpenAI (ChatGPT) and AWS Bedrock (Claude) are marked as paid substitutes at creation.
 * Per-use billing requires `paidApiFallback` for automatic routing and no available family
 * subscription (see `mostAvailable`). Manual and default selection remain available.
 */
export function isLastResort(account: StoredAccount): boolean {
  return isAzureAccount(account) || isBedrockAccount(account);
}

/**
 * When no family subscription can substitute, `paidApiFallback` allows automatic routing to paid
 * accounts. Marked substitutes (`isLastResort`) qualify regardless of the `paidApi` preference, as
 * on main. Only when enabled do direct Claude keys or tokens (`keyOnAnthropicApi`) and ChatGPT keys
 * (`keyOnOpenAiApi`) also qualify.
 *
 * These accounts bill per use, yield when a subscription has room and always allow manual or default
 * selection. With fallback off, Claude keys require user choice. Other endpoints (gateways, third
 * parties) always require it to avoid sending conversations unasked. Pi never substitutes (see
 * `canStandIn`). Only marked accounts have dedicated settings forms, error and token counts (see
 * `isLastResort`).
 */
export function isPaidStandIn(account: StoredAccount, paidApi: boolean): boolean {
  if (isLastResort(account)) return true;
  if (!paidApi || account.auth !== "api") return false;
  return account.family === "claude"
    ? keyOnAnthropicApi(account)
    : account.family === "codex" && keyOnOpenAiApi(account);
}

/**
 * ChatGPT keys target OpenAI only if their identity at creation records `api|openai|<hash>`. Missing
 * identity counts as elsewhere.
 */
function keyOnOpenAiApi(account: StoredAccount): boolean {
  return account.identity?.startsWith(`${OPENAI_API_IDENTITY}|`) === true;
}

/**
 * Claude key identities use `api|<where>|<hash>`. Direct Anthropic keys use `anthropic` or, in older
 * versions, Anthropic's URL. Others use the base URL. Changing destinations requires reentering the
 * key and saves a new identity. Missing identity counts as elsewhere.
 */
function keyOnAnthropicApi(account: StoredAccount): boolean {
  const [kind, where] = account.identity?.split("|") ?? [];
  return kind === "api" && where !== undefined && (where === "anthropic" || onAnthropicApi(where));
}
