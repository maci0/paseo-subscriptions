import type { Family } from "../../shared/model";
import { fold, nfc } from "../../shared/text";
import type { Identity } from "../providers/adapter";

type AccountIdentity = Pick<Identity, "identity" | "email">;

/** A Codex key read without its workspace, because `account/rateLimits/read` failed (see codex.ts). */
export function withoutWorkspace(identity: string | null | undefined): boolean {
  return identity?.startsWith("chatgpt-email|") === true;
}

/** Identity keys are `prefix|member-email` (or workspace keys below): both parts are case-folded NFC. */
function sameKey(left: string, right: string): boolean {
  const a = fold(left);
  const b = fold(right);
  return a === b;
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

/** The account email in NFC (display casing kept), or null. Stored emails arrive NFC from adapters; this covers older registry rows. */
export function accountEmail(account: AccountIdentity): string | null {
  const email = account.email?.trim();
  return email ? nfc(email) : null;
}

/** Whether two saved emails name the same person (NFC + case folding). */
export function sameEmail(left: string | null | undefined, right: string | null | undefined): boolean {
  return fold(left) !== "" && fold(left) === fold(right);
}
