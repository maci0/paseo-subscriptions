import { FAMILY_LABEL, type AccountView } from "../../shared/model";
import { egressText, isDisabled } from "../../shared/format";

export type CardActionKey =
  | "clear"
  | "next"
  | "default"
  | "priority"
  | "toggle"
  | "fast"
  | "usage"
  | "api"
  | "azure"
  | "bedrock"
  | "proxy"
  | "sessions"
  | "login"
  | "rename"
  | "remove";

/** Which buttons an account's card shows, in order. The card gives each its icon, label and handler. */
export function cardActions(
  account: Pick<
    AccountView,
    | "family"
    | "kind"
    | "auth"
    | "plan"
    | "status"
    | "disabled"
    | "isDefault"
    | "nextAgentUntil"
    | "apiEditable"
    | "proxyEditable"
    | "azure"
    | "bedrock"
  > &
    Partial<Pick<AccountView, "sessionsShared" | "ceilingHit">>,
): CardActionKey[] {
  const disabled = isDisabled(account);
  const signedOut = account.status === "signed_out";
  const canPick = !signedOut && !disabled && !account.ceilingHit;
  const keys: CardActionKey[] = [];
  if (account.status === "limited" && !account.ceilingHit) keys.push("clear");
  // A pick waiting here can always be canceled, whatever has become of the account since.
  if (account.nextAgentUntil || canPick) keys.push("next");
  if (!account.isDefault && canPick) keys.push("default");
  // Only accounts routing picks by itself have a place in the order: no Pi or API-key account.
  if (account.family !== "pi" && account.auth !== "api") keys.push("priority");
  // No Pi account stands in for another, so a disabled one would still be used (see the server's
  // `setAccountEnabled`). One disabled before can still be enabled.
  if (account.family !== "pi" || disabled) keys.push("toggle");
  // Only a ChatGPT subscription account runs Fast mode: API accounts are billed per use instead.
  if (account.family === "codex" && account.auth === "subscription" && account.plan !== "API key" && !account.azure)
    keys.push("fast");
  if (account.family === "claude" && account.auth !== "api") keys.push("usage");
  // An Azure OpenAI account's endpoint, key and prices have their own form, as do an AWS
  // Bedrock account's region, credentials, models and prices.
  if (account.azure) keys.push("azure");
  else if (account.bedrock) keys.push("bedrock");
  else if (account.auth === "api" || account.apiEditable) keys.push("api");
  if (account.proxyEditable) keys.push("proxy");
  // Only an added Claude account's can be shared, and an older server doesn't say.
  if (typeof account.sessionsShared === "boolean") keys.push("sessions");
  if (!signedOut && account.family !== "pi" && account.auth === "subscription") keys.push("login");
  keys.push("rename");
  if (account.kind !== "main") keys.push("remove");
  return keys;
}

/** A family's cards as the user ordered them: numbered accounts by number, then the rest as they were. */
export function inOrder<T extends Pick<AccountView, "priority">>(accounts: readonly T[]): T[] {
  return [...accounts].sort((a, b) => (a.priority ?? 10) - (b.priority ?? 10));
}

/** Prefer common actions beside the account name. */
const INLINE_FIRST: readonly CardActionKey[] = ["clear", "usage", "default", "next"];

/** Keep both rows in order. One extra action fits in the overflow button’s place. */
export function splitCardActions(
  keys: readonly CardActionKey[],
  limit = 3,
): { inline: readonly CardActionKey[]; more: readonly CardActionKey[] } {
  if (keys.length <= limit + 1) return { inline: keys, more: [] };
  const kept = new Set(INLINE_FIRST.filter((key) => keys.includes(key)).slice(0, limit));
  for (const key of keys) if (kept.size < limit) kept.add(key);
  return { inline: keys.filter((key) => kept.has(key)), more: keys.filter((key) => !kept.has(key)) };
}

/**
 * Whether the Remove dialog asks about signing the account out: its folder is outside the plugin's,
 * so it stays, signed in unless the user says otherwise. A Pi account's key is in that folder.
 */
export function offersSignOut(account: Pick<AccountView, "family" | "auth" | "externalHome">): boolean {
  return account.externalHome && account.family !== "pi" && account.auth !== "api";
}

/** Remove dialog copy and button tooltip. `signOut` selects text for removal with sign-out. */
export function removeText(
  account: Pick<AccountView, "family" | "auth" | "home" | "externalHome" | "launcher" | "azure" | "bedrock" | "vertex">,
  signOut = false,
): { body: string; tooltip: string } {
  // Removing moves this family's agents' conversations to the default account (see the server's `remove`).
  const moves = account.family === "claude" || account.family === "pi";
  const keyed = account.family === "pi" || account.auth === "api";
  const folder = `Its folder${account.home ? ` (${account.home})` : ""} is outside Paseo Subscriptions's own`;
  const signingOut = signOut && offersSignOut(account);
  const what = account.vertex
    ? "This removes the Vertex AI profile and its local folder. Your service account file stays in place."
    : signingOut
      ? `This removes the account from Paseo Subscriptions and signs it out on this machine once no agent runs on it. ${folder}, so its files${
          account.launcher ? ` and its terminal script ${account.launcher}` : ""
        } stay.`
      : account.externalHome
        ? `This only removes the account from Paseo Subscriptions. ${folder}, so its sign-in${
            account.launcher ? `, its files and its terminal script ${account.launcher}` : " and its files"
          } stay as they are, and you can add it back by hand.`
        : account.bedrock
          ? "This deletes the account's folder on this machine, with its AWS settings (and access key, if it has one) and its token counts."
          : account.azure
            ? "This deletes the account's saved key and endpoint on this machine, and its token counts."
            : keyed
              ? "This deletes the account's folder and saved key on this machine."
              : "This signs the account out on this machine and deletes its saved login.";
  const agents = moves
    ? "Agents using it move to the default account; their conversations are kept."
    : `New agents use the default account. Existing ${FAMILY_LABEL[account.family]} conversations on it can't move, so start new agents for them.`;
  const action = account.vertex
    ? "Remove this Vertex AI profile"
    : signingOut
      ? "Remove it from Paseo Subscriptions and sign it out"
      : account.externalHome
        ? "Remove it from Paseo Subscriptions only"
        : account.bedrock
          ? "Delete its AWS settings"
          : keyed
            ? "Delete its saved key"
            : "Sign it out and delete its saved login";
  return {
    body: `${what} ${agents}`,
    tooltip: `${action}; ${moves ? "its agents move to the default" : "new agents use the default"}`,
  };
}

/** The line under a ChatGPT API-key card's name: its key hint and OpenAI's API, where it always goes. */
export function openAiCardDetails(account: Pick<AccountView, "family" | "auth" | "azure" | "api">): string | null {
  if (account.family !== "codex" || account.auth !== "api" || account.azure || !account.api) return null;
  return `Key${account.api.keyHint ? ` …${account.api.keyHint}` : ""} · OpenAI API`;
}

/** The line under a Claude card's name: its key or token and where it goes, its proxy, the address Anthropic sees, its script. */
export function claudeCardDetails(
  account: Pick<AccountView, "family" | "api" | "proxy" | "egress" | "launcher">,
): string | null {
  if (account.family !== "claude") return null;
  const api = account.api;
  const parts = [
    api
      ? `${api.keyKind === "api_key" ? "Key" : "Token"}${api.keyHint ? ` …${api.keyHint}` : ""} · ${api.baseUrl ?? "Anthropic API"}`
      : null,
    account.proxy ? `Via ${account.proxy}` : null,
    egressText(account.egress),
    account.launcher ? `Terminal: ${account.launcher}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}
