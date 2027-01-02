import { isDeepStrictEqual } from "node:util";
import { holdsApiKey } from "../../shared/format";
import { FAMILY_LABEL, type Family } from "../../shared/model";
import { fold, truncate } from "../../shared/text";
import type { Identity } from "../providers/adapter";
import { isLimited } from "../storage/eligibility";
import { accountsOf, defaultAccount, findAccount, type StoredAccount, type StoredState } from "../storage/state";
import type { ApiUsageFile } from "../usage/api-usage";
import {
  accountEmail,
  isOtherIdentity,
  sameAccountIdentity,
  sameSubscription,
  withoutWorkspace,
} from "./account-identity";
import { liftLimit, liftLimits } from "./account-limits";
import { dropNextPick } from "./session-bindings";

/** The other entry of the account's subscription, when that's in use instead: it shows and reminds of its renewal and resets. */
export function stoodInBy(state: StoredState, account: StoredAccount): StoredAccount | undefined {
  const pausedFor = findAccount(state, account.pausedFor);
  // A login on an API key can wait for an account of another subscription (see `resumeKeyLogins`).
  if (pausedFor?.signedIn && !isOtherIdentity(account.family, account, pausedFor)) return pausedFor;
  // A login on an API key keeps the identity of the subscription it had before.
  if (holdsApiKey(account))
    return accountsOf(state, account.family).find(
      (other) =>
        other.signedIn && !other.disabled && !holdsApiKey(other) && sameAccountIdentity(account.family, other, account),
    );
  if (!account.disabled) return undefined;
  return sameSubscription(state, account).find((other) => other.signedIn && !other.disabled);
}

/** The entry whose plan an account in use shows: its own or, without one, the entry of its subscription it's used in place of. */
export function planOwner(state: StoredState, { plans }: ApiUsageFile, account: StoredAccount): StoredAccount {
  if (plans?.[account.id] || account.auth !== "subscription") return account;
  const other = accountsOf(state, account.family).find(
    (entry) => plans?.[entry.id]?.plan.kind === "renewal" && stoodInBy(state, entry)?.id === account.id,
  );
  return other ?? account;
}

/** The entry of the account's subscription that gets its renewal date once the account no longer has it. */
export function planHeir(state: StoredState, account: StoredAccount): string | undefined {
  const others = sameSubscription(state, account);
  // One out of use keeps the date for when it's back in use.
  return (stoodInBy(state, account) ?? others.find((entry) => entry.signedIn && !entry.disabled) ?? others[0])?.id;
}

/** Pair Codex logins only when both the workspace and its member are known. */
function canPairSubscription(
  family: Family,
  account: StoredAccount,
  login: Pick<Identity, "identity" | "email">,
): boolean {
  if (family === "pi" || account.auth !== "subscription") return false;
  if (
    family === "codex" &&
    (!account.email || !login.email || withoutWorkspace(account.identity) || withoutWorkspace(login.identity))
  )
    return false;
  return sameAccountIdentity(family, account, login);
}

/** Allow one subscription login beside the CLI login while still rejecting managed duplicates. */
export function managedLoginDuplicate(
  state: StoredState,
  family: Family,
  identity: Identity,
  except?: string | null,
): StoredAccount | undefined {
  return accountsOf(state, family).find(
    (other) =>
      other.id !== except &&
      (other.kind !== "main" || !canPairSubscription(family, other, identity)) &&
      sameAccountIdentity(family, other, identity, true),
  );
}

export function subscriptionLoginPeer(state: StoredState, account: StoredAccount): StoredAccount | undefined {
  if (account.auth !== "subscription") return undefined;
  return sameSubscription(state, account).find(
    (other) => other.kind !== account.kind && canPairSubscription(account.family, other, account),
  );
}

/** What the user keeps off a subscription holds whichever of its logins is in use. */
function copyMaximums(account: StoredAccount, from: StoredAccount): void {
  account.quotaCeilings ??= from.quotaCeilings && { ...from.quotaCeilings };
  account.excludedModels ??= from.excludedModels && [...from.excludedModels];
}

/** The two logins share a subscription. Transfer routing and known limits without changing either sign-in. */
export function preferSubscriptionLogin(
  state: StoredState,
  account: StoredAccount,
  peer: StoredAccount,
  portable: boolean,
): void {
  // Only when it takes over: on a later check of the pair, what the user removed since would come back.
  if (!peer.disabled || account.pausedFor === peer.id) copyMaximums(account, peer);
  delete account.pausedFor;
  if (!peer.disabled) peer.pausedFor = account.id;
  peer.disabled = true;
  const { family } = account;
  if (defaultAccount(state, family)?.id === peer.id) state.defaults[family] = account.id;
  const next = state.nextAgent[family];
  if (next?.accountId === peer.id) next.accountId = account.id;
  if (portable) {
    for (const binding of Object.values(state.bindings)) {
      if (binding.accountId === peer.id) binding.accountId = account.id;
    }
  } else {
    // Older sessions may have a home on record without a binding.
    for (const [agentId, session] of Object.entries(state.sessions)) {
      if (session.family === family && !state.bindings[agentId]) {
        state.bindings[agentId] = { accountId: session.accountId, source: "thread", at: session.openedAt };
      }
    }
  }
  const now = Date.now();
  if (isLimited(peer, now) && !isLimited(account, now)) {
    const { limitedUntil, limitKind, limitedAt, limitSource } = peer;
    Object.assign(account, { limitedUntil, limitKind, limitedAt, limitSource });
  }
  for (const [scope, limit] of Object.entries(peer.modelLimits)) {
    if (
      Date.parse(limit.until) > now &&
      !(Date.parse(account.modelLimits[scope]?.until ?? "") >= Date.parse(limit.until))
    ) {
      account.modelLimits[scope] = limit;
    }
  }
}

/** Whether a signed-in identity is known to be someone else's than the account's. */
export function isOtherLogin(account: StoredAccount, identity: Identity): boolean {
  return identity.signedIn && isOtherIdentity(account.family, account, identity);
}

/**
 * Applies what a check of a login read. A CLI login that now shares an added account's subscription is
 * paused for it, as is one whose partner is back from an API key; two that already shared one stay as
 * the user has them, except ChatGPT's.
 */
export function applyCheckedIdentity(
  account: StoredAccount,
  identity: Identity,
  state: StoredState,
  changedPlans: string[],
  portable: boolean,
): boolean {
  const alone = holdsApiKey(account) || (account.kind === "main" && !subscriptionLoginPeer(state, account));
  const handedOver = applyIdentity(account, identity, state, changedPlans);
  if (alone || handedOver || account.family === "codex") enforceSubscriptionLoginPair(state, account, portable);
  replaceSignedOut(state, account, portable);
  return handedOver;
}

/**
 * When `account`, or the entry it's paused for, is signed out, puts the signed-in one paused for that in
 * its place. Not a hidden CLI login, nor one on an API key by now (see `resumeKeyLogins`).
 */
export function replaceSignedOut(state: StoredState, account: StoredAccount, portable: boolean): void {
  const out = account.signedIn ? findAccount(state, account.pausedFor) : account;
  if (out && !out.signedIn && !out.disabled) {
    const partner = accountsOf(state, out.family).find(
      (other) => other.pausedFor === out.id && other.signedIn && !holdsApiKey(other),
    );
    if (partner && (partner.kind !== "main" || !state.pausedCliLogins)) {
      partner.disabled = false;
      preferSubscriptionLogin(state, partner, out, portable);
    }
  }
  resumeKeyLogins(state, account.family);
}

/**
 * A paused login that's on an API key by now may be billed, so it stays paused while another subscription
 * account is in use, whichever that is, and is enabled once none is left. Not a hidden CLI login, unless
 * the account it was paused for is gone.
 */
export function resumeKeyLogins(state: StoredState, family: Family): void {
  for (const login of accountsOf(state, family)) {
    if (!login.pausedFor || !holdsApiKey(login)) continue;
    const pausedFor = findAccount(state, login.pausedFor);
    if (pausedFor?.signedIn && !pausedFor.disabled) continue;
    const other = otherInUse(state, login);
    if (other) login.pausedFor = other.id;
    else if (!pausedFor || (login.signedIn && (login.kind !== "main" || !state.pausedCliLogins))) {
      delete login.pausedFor;
      login.disabled = false;
    }
  }
}

/** Another subscription account of the provider that's in use, at its limit or not. */
function otherInUse(state: StoredState, account: StoredAccount): StoredAccount | undefined {
  return accountsOf(state, account.family).find(
    (other) => other.id !== account.id && other.auth === "subscription" && other.signedIn && !other.disabled,
  );
}

/** Ends the pauses between the account and the partners `ends` picks: those that don't share its subscription. */
function endPauses(state: StoredState, account: StoredAccount, ends: (partner: StoredAccount) => boolean): void {
  for (const partner of accountsOf(state, account.family)) {
    const paused = partner.pausedFor === account.id ? partner : account.pausedFor === partner.id ? account : undefined;
    if (!paused || holdsApiKey(paused) || !ends(partner)) continue;
    delete paused.pausedFor;
    paused.disabled = false;
  }
}

/** Brings back the partners paused for an account that's no longer used for their subscription. */
export function resumePartners(state: StoredState, account: StoredAccount): void {
  for (const partner of accountsOf(state, account.family)) {
    if (partner.pausedFor === account.id && !holdsApiKey(partner)) copyMaximums(partner, account);
  }
  endPauses(state, account, (partner) => partner.pausedFor === account.id);
}

/** Says when the CLI login's account was replaced by a different one, which drops what the slot knew of the old one's limit. */
export function applyIdentity(
  account: StoredAccount,
  identity: Identity,
  state: StoredState,
  changedPlans: string[] = [],
): boolean {
  const handedOver = account.kind === "main" && isOtherLogin(account, identity);
  const hadKey = holdsApiKey(account);
  const previous = account.plan;
  const previousKnown = account.planVerified || !!previous;
  if (handedOver) {
    resumePartners(state, account);
    // Maximums and skipped models it shares with the other entry of its subscription stay with that one.
    for (const partner of sameSubscription(state, account)) {
      if (isDeepStrictEqual(account.quotaCeilings, partner.quotaCeilings)) delete account.quotaCeilings;
      if (isDeepStrictEqual(account.excludedModels, partner.excludedModels)) delete account.excludedModels;
    }
    account.email = null;
    account.plan = null;
    delete account.planVerified;
    account.organization = null;
  }
  applyIdentityFields(account, identity, state);
  if (!handedOver) {
    const onKey = holdsApiKey(account);
    // A subscription's limits aren't those of a key it's replaced with, nor the other way round.
    if (onKey !== hadKey) liftLimits(account);
    if (onKey) {
      const back = accountsOf(state, account.family).find(
        (partner) => partner.pausedFor === account.id && !holdsApiKey(partner),
      );
      resumePartners(state, account);
      // The default was the subscription's: new agents shouldn't be billed on the key unasked. With no
      // other account signed in, the login still works.
      if (back && otherInUse(state, account) && defaultAccount(state, account.family)?.id === account.id)
        state.defaults[account.family] = back.id;
    }
    // Two that named no organization when they were paired can turn out to belong to different ones.
    endPauses(
      state,
      account,
      (partner) =>
        isOtherIdentity(account.family, account, partner) && isOtherIdentity(account.family, partner, account),
    );
    if (previousKnown && fold(previous) !== fold(account.plan)) {
      // A read without an identity (an API key) says nothing about the subscription on record, nor
      // does a login that comes back from a key know its plan better than the others.
      const twins =
        identity.identity && !hadKey
          ? sameSubscription(state, account).filter(
              (peer) => fold(peer.plan) !== fold(account.plan) && canPairSubscription(account.family, account, peer),
            )
          : [];
      for (const slot of [account, ...twins]) {
        slot.plan = account.plan;
        slot.planVerified = account.planVerified;
        changedPlans.push(slot.id);
        if (slot.limitSource === "reading" && slot.limitKind === "window") {
          liftLimit(slot);
        }
        for (const [scope, limit] of Object.entries(slot.modelLimits)) {
          if (limit.source === "reading") delete slot.modelLimits[scope];
        }
      }
    }
    return false;
  }
  delete account.codexFastUntil;
  delete account.codexFastZone;
  // A reset the previous login spent says nothing about the new one's credits.
  account.lastResetAt = undefined;
  delete account.pendingReset;
  liftLimits(account);
  // Neither a CLI login paused for sharing a subscription nor an account paused for it shares this one.
  endPauses(state, account, () => true);
  const now = Date.now();
  const twins = sameSubscription(state, account);
  const limited = twins.find((other) => isLimited(other, now));
  if (limited) {
    const { limitedUntil, limitKind, limitedAt, limitSource } = limited;
    Object.assign(account, { limitedUntil, limitKind, limitedAt, limitSource });
  }
  // The new subscription's model limits are the ones its other slots know of.
  for (const twin of twins) {
    for (const [scope, limit] of Object.entries(twin.modelLimits)) {
      if (Date.parse(limit.until) > now) account.modelLimits[scope] = limit;
    }
  }
  return true;
}

export function enforceSubscriptionLoginPair(state: StoredState, account: StoredAccount, portable: boolean): void {
  if (!account.signedIn || !account.identity || account.disabled) return;
  const peer = subscriptionLoginPeer(state, account);
  if (peer && account.kind === "managed") preferSubscriptionLogin(state, account, peer, portable);
  else if (peer?.signedIn && !peer.disabled) preferSubscriptionLogin(state, peer, account, portable);
}

function applyIdentityFields(account: StoredAccount, identity: Identity, state: StoredState): void {
  account.signedIn = identity.signedIn;
  if (identity.signedIn) delete account.mergedFromCursor;
  if (!identity.signedIn) {
    dropNextPick(state, account);
    return;
  }
  if (identity.identityUnavailable) return;
  // A key read without its workspace says less than the one stored for the same person, which stays.
  const vaguer =
    withoutWorkspace(identity.identity) &&
    !withoutWorkspace(account.identity) &&
    sameAccountIdentity(account.family, account, identity);
  account.email = account.family === "antigravity" ? accountEmail(identity) : (accountEmail(identity) ?? account.email);
  if (
    identity.planSource === "live" ||
    // Every read of a login on an API key names that as its plan: this one is off the key.
    (identity.plan === null && holdsApiKey(account)) ||
    (identity.plan !== null && (!account.planVerified || identity.planSource !== "fallback"))
  ) {
    account.plan = identity.plan;
    account.planVerified = identity.planSource === "live" || undefined;
  }
  if (account.family === "antigravity" && !identity.identity) {
    account.plan = identity.plan;
    delete account.planVerified;
  }
  account.organization = identity.organization ?? account.organization;
  if (!vaguer)
    account.identity = account.family === "antigravity" ? identity.identity : (identity.identity ?? account.identity);
  // An identity without an email (Pi's) has nothing better to call an account that has a name.
  if ((account.autoLabel && (identity.email || !account.label)) || !account.label) {
    account.label = suggestLabel(account, state);
    account.autoLabel = true;
  }
}

/** "work" for work@acme.com, or the full address when another account would read the same. */
function suggestLabel(account: StoredAccount, state: StoredState): string {
  const others = accountsOf(state, account.family).filter((entry) => entry.id !== account.id);
  if (account.email) {
    const local = account.email.split("@")[0] ?? account.email;
    const clash = others.some(
      (entry) => fold(entry.label) === fold(local) || fold(entry.email?.split("@")[0]) === fold(local),
    );
    return truncate(clash ? account.email : local, 40);
  }
  const base = FAMILY_LABEL[account.family];
  let index = others.length + 1;
  while (others.some((entry) => fold(entry.label) === fold(`${base} ${index}`))) index += 1;
  return `${base} ${index}`;
}
