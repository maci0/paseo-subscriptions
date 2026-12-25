import { holdsApiKey } from "../../shared/format";
import type { Family } from "../../shared/model";
import { fold, nfc } from "../../shared/text";
import type { Identity } from "../providers/adapter";
import { accountsOf, type StoredAccount, type StoredState } from "../storage/state";
import { withinTtl } from "../usage/readings";

type AccountIdentity = Pick<Identity, "identity" | "email">;

/** A Codex key read without its workspace, because `account/rateLimits/read` failed (see codex.ts). */
export function withoutWorkspace(identity: string | null | undefined): boolean {
  return identity?.startsWith("chatgpt-email|") === true;
}

/** Identity keys are `prefix|member-email` (or workspace keys below): both parts are case-folded NFC. */
function sameKey(left: string, right: string): boolean {
  return fold(left) === fold(right);
}

/** Compare old workspace-only Codex keys using their saved email, without rewriting the registry. */
export function sameAccountIdentity(
  family: Family,
  left: AccountIdentity,
  right: AccountIdentity,
  unknownMemberIsDuplicate = false,
): boolean {
  if (!left.identity || !right.identity) return false;
  if (family !== "codex") return sameKey(left.identity, right.identity);
  const workspace = /^chatgpt\|([^|]+)(?:\|(.+))?$/;
  const a = workspace.exec(left.identity);
  const b = workspace.exec(right.identity);
  const ambiguous = withoutWorkspace(left.identity) || withoutWorkspace(right.identity);
  if (!ambiguous) {
    if (!a || !b) return sameKey(left.identity, right.identity);
    if (fold(a[1] ?? "") !== fold(b[1] ?? "")) return false;
  }
  const memberA = fold((a?.[2] ?? left.email)?.trim());
  const memberB = fold((b?.[2] ?? right.email)?.trim());
  // Such a key can't say which workspace it is, only whose: the same email is the same person.
  if (ambiguous) return !!memberA && memberA === memberB;
  // Unknown members block duplicate additions but cannot authenticate as a known managed member.
  if (!memberA || !memberB) return unknownMemberIsDuplicate || (!memberA && !memberB);
  return memberA === memberB;
}

/**
 * Whether `read` is the key of the member `stored` names, now with an organization (Claude) or team
 * (Grok): a key saved before its CLI reported one says "personal", so it can't tell the two logins apart.
 */
function namesOrganization(stored: string, read: string): boolean {
  const member = (key: string) => fold(key.slice(key.lastIndexOf("|") + 1));
  return /^(?:grok\|)?personal\|[^|]+$/i.test(stored) && member(stored) === member(read);
}

/** Whether `read` is known to be of another account than `stored`, and not just the first to name its organization. */
export function isOtherIdentity(family: Family, stored: AccountIdentity, read: AccountIdentity): boolean {
  if (!stored.identity || !read.identity) return false;
  return !sameAccountIdentity(family, stored, read) && !namesOrganization(stored.identity, read.identity);
}

/** The account email in NFC (display casing kept), or null. Stored emails arrive NFC from adapters; this covers older registry rows. */
export function accountEmail(account: AccountIdentity): string | null {
  const email = account.email?.trim();
  return email ? nfc(email) : null;
}

/** Whether two saved emails name the same person (NFC + case folding). */
export function sameEmail(left: string | null | undefined, right: string | null | undefined): boolean {
  const folded = fold(left);
  return folded !== "" && folded === fold(right);
}

/** The other accounts signed into the same subscription (and so sharing its quota). */
export function sameSubscription(state: StoredState, account: StoredAccount): StoredAccount[] {
  if (holdsApiKey(account)) return [];
  return accountsOf(state, account.family).filter(
    (other) => other.id !== account.id && !holdsApiKey(other) && sameAccountIdentity(account.family, other, account),
  );
}

/**
 * How long a persisted reset claim's dedup id is reused after its reply was lost, matching the
 * adapters' own claim-retention window: past it the provider no longer dedups the old id, so a
 * retry must tell the user to refresh first instead of spending under a stale id.
 */
const PENDING_RESET_CLAIM_MS = 10 * 60_000;

/**
 * The reset request of the account's subscription that got no answer yet, whichever of its slots sent it:
 * they spend the same resets. `expired`: past the provider's deduplication, so it can't be sent again.
 */
export function openClaim(
  state: StoredState,
  account: StoredAccount,
  now: number,
): { claimId: string; expired: boolean } | undefined {
  for (const { pendingReset } of [account, ...sameSubscription(state, account)])
    if (pendingReset?.claimId)
      return {
        claimId: pendingReset.claimId,
        expired: !withinTtl(Date.parse(pendingReset.at), now, PENDING_RESET_CLAIM_MS),
      };
  return undefined;
}
