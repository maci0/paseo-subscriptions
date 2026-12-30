import {
  type AccountView,
  ANTHROPIC_API,
  type ApiKeyKind,
  type ApiPrice,
  type ApiSummary,
  ApiSummarySchema,
  type BedrockModels,
  type BedrockSource,
  type Family,
  OPENAI_API_IDENTITY,
  type TrafficSwitches,
} from "../../shared/model";
import { normalizeAntigravityGatewayUrl } from "./antigravity";
import { type BedrockAccount, normalizeRegion } from "./bedrock";
import { normalizeBaseUrl } from "../storage/homes";
import { accountsOf, type StoredState } from "../storage/state";

/** A Bedrock account's settings without the ones that don't take part in signing in. */
export function bedrockCredentials({ models: _models, prices: _prices, ...credentials }: BedrockAccount) {
  return credentials;
}

/** What the add and edit forms send for a Bedrock account. */
export interface BedrockInput {
  region: string;
  source: BedrockSource;
  profile?: string;
  accessKeyId?: string;
  /** Empty keeps the stored one, for the same access key ID. */
  secretAccessKey?: string;
  /** Empty keeps the stored one along with a kept secret; a new secret drops it unless one is typed with it. */
  sessionToken?: string;
  models?: Partial<BedrockModels>;
}

/** A Bedrock account's settings from a form, checked; `current` supplies a kept secret (same key ID only) and the prices. */
export function bedrockFromInput(input: BedrockInput, current: BedrockAccount | null): BedrockAccount {
  const region = normalizeRegion(input.region);
  const trim = (value: string | undefined) => value?.trim() || null;
  const models: BedrockModels = { model: "", opus: "", sonnet: "", haiku: "" };
  for (const field of Object.keys(models) as Array<keyof BedrockModels>) {
    const model = input.models?.[field]?.trim() ?? "";
    if (model && !/^[\w.:/-]{3,200}$/.test(model))
      throw new Error(`“${model}” doesn't look like a Bedrock model or inference-profile ID`);
    models[field] = model;
  }
  const account: BedrockAccount = {
    region,
    source: input.source,
    profile: null,
    accessKeyId: null,
    secretAccessKey: null,
    sessionToken: null,
    models,
    prices: current?.prices ?? {},
  };
  if (input.source === "profile") {
    const profile = trim(input.profile);
    if (!profile || !/^[\w.+@=,-]{1,128}$/.test(profile))
      throw new Error("Enter the name of an AWS profile in the host's ~/.aws config");
    account.profile = profile;
  } else if (input.source === "keys") {
    const keyId = trim(input.accessKeyId);
    if (!keyId || !/^[A-Z0-9]{16,128}$/.test(keyId)) throw new Error("Enter the access key ID (like AKIA… or ASIA…)");
    const typed = trim(input.secretAccessKey);
    const kept = current?.source === "keys" && current.accessKeyId === keyId;
    const secret = typed ?? (kept ? current.secretAccessKey : null);
    if (!secret)
      throw new Error(kept ? "Enter the secret access key" : "Enter the secret access key for this access key ID");
    account.accessKeyId = keyId;
    account.secretAccessKey = secret;
    // A session token belongs to its secret: kept only with a kept secret.
    account.sessionToken = trim(input.sessionToken) ?? (typed ? null : (current?.sessionToken ?? null));
  }
  return account;
}

/** An adapter's API summary as the app shows it, the key kind and switches filled in. */
export function apiView(api: ApiSummary | null | undefined): AccountView["api"] {
  return api ? ApiSummarySchema.parse(api) : null;
}

/** An API account's fields as the app sends them. */
export type ApiAccountInput = Partial<TrafficSwitches> & { keyKind?: ApiKeyKind; baseUrl?: string };

/** The traffic switches in `input`, each off unless it's on. */
export function trafficSwitches(input: Partial<TrafficSwitches>): TrafficSwitches {
  return {
    disableTelemetry: input.disableTelemetry === true,
    disableErrorReporting: input.disableErrorReporting === true,
    disableNonessentialTraffic: input.disableNonessentialTraffic === true,
  };
}

/**
 * What tells an API key's account from another: where the key goes, and a short hash of the key.
 * A Claude or Pi key with a blank base URL, or Anthropic's, goes to `anthropic`; a ChatGPT one
 * always goes to OpenAI's API (`OPENAI_API_IDENTITY`).
 */
export function apiIdentity(family: Family, baseUrl: string | null, digest: string): string {
  if (family === "codex") return `${OPENAI_API_IDENTITY}|${digest}`;
  return `api|${baseUrl === null || baseUrl === ANTHROPIC_API ? "anthropic" : baseUrl}|${digest}`;
}

/** Whether `identity`, as an account was saved with, is `wanted`: one saved with Anthropic's API typed out is the same as one without. */
export function sameApiIdentity(identity: string | null, wanted: string): boolean {
  return identity !== null && identity.replace(`api|${ANTHROPIC_API}|`, "api|anthropic|") === wanted;
}

/** An API account's base URL as typed: required (and https:// unless loopback) for an Antigravity gateway. */
export function apiBaseUrl(family: Family, input: string | undefined): string | null {
  if (family === "antigravity") return normalizeAntigravityGatewayUrl(input);
  return input?.trim() ? normalizeBaseUrl(input) : null;
}

/** Refuses an API account whose key and endpoint (or AWS credentials and region) another one has. */
export function refuseTwin(
  state: StoredState,
  family: Family,
  identity: string,
  message: (label: string) => string,
  except?: string,
): void {
  const twin = accountsOf(state, family).find(
    (entry) => entry.id !== except && sameApiIdentity(entry.identity, identity),
  );
  if (twin) throw new Error(message(twin.label));
}

/** A price table as the user typed it, without surrounding spaces in model names or rows with none. */
export function trimPrices(prices: Record<string, ApiPrice>): Record<string, ApiPrice> {
  return Object.fromEntries(
    Object.entries(prices).flatMap(([model, price]) => (model.trim() ? [[model.trim(), price] as const] : [])),
  );
}
