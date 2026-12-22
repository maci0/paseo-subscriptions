import type { ResetOffer } from "../../shared/model";
import { isRecord } from "../../shared/record";
import { parseProviderTime } from "../usage/readings";
import type { RedeemReply } from "./adapter";

/**
 * Claude's banked "limit reset" (Claude Code's hidden `/limit-reset`, program `cedar_ember`).
 * Status arrives as a `cedar_ember` block in `/api/oauth/usage?cedar_ember=1`; redeeming posts the
 * next grant to `/api/organizations/{org}/reset_rate_limits`. Field names follow Claude Code 2.1.x.
 */
export const CLAUDE_RESET_PROGRAM = "cedar_ember";
const GRANT_ID = /^[a-z0-9_-]{1,40}$/;

const LIMIT_LABELS: Record<string, string> = {
  five_hour: "5-hour",
  seven_day: "weekly",
  seven_day_opus: "Opus weekly",
  seven_day_sonnet: "Sonnet weekly",
  seven_day_overage_included: "Fable weekly",
};

const UNAVAILABLE = "Limit resets aren't available right now.";
const INELIGIBLE: Record<string, string> = {
  config_off: "Limit resets aren't switched on for this account.",
  tier: "This plan doesn't include limit resets.",
  seat: "This seat type doesn't include limit resets.",
  mobile: "Resets bought on mobile can only be used there.",
  surface: "This reset can't be used from Claude Code.",
  cli_version: "Update Claude Code to use this reset.",
  no_grant: "No banked resets on this account.",
  tenure: "This account isn't eligible for resets yet.",
  other_experiment: "This account is in a different limit experiment.",
  unavailable: UNAVAILABLE,
};

function limitTypes(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function labels(types: readonly string[]): string[] {
  return [
    ...new Set(types.map((type) => (Object.hasOwn(LIMIT_LABELS, type) ? LIMIT_LABELS[type] : undefined) ?? "weekly")),
  ];
}

function ineligibleMessage(reason: unknown): string | undefined {
  return typeof reason === "string" && Object.hasOwn(INELIGIBLE, reason) ? INELIGIBLE[reason] : undefined;
}

function joinLabels(types: readonly string[]): string {
  const names = labels(types);
  if (names.length <= 1) return names[0] ?? "usage";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** The value as an ISO timestamp, or null when it is not a parseable date string. */
export function isoTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const at = parseProviderTime(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/**
 * A cooldown instant named for the reader. The message is built on the daemon and shown on the
 * client's device, so the bare time must name its zone: a daemon in another zone's wall time reads
 * as the client's own until the user compares clocks. UTC (`Z`) names no zone to guess.
 */
function cooldownText(iso: string): string {
  const when = new Date(iso);
  const utc = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(when);
  return `until ${utc} UTC`;
}

interface Grant {
  id: string;
  label: string;
  resetsLeft: number;
  endsAt: string | null;
  clears: string[];
  paused: boolean;
  usableNow: boolean;
  useRequiresLimit: boolean;
  blocking: string[];
}

function parseGrant(value: unknown): Grant | null {
  if (!isRecord(value) || typeof value.id !== "string" || !GRANT_ID.test(value.id)) return null;
  const left = value.resets_left;
  if (typeof left !== "number" || !Number.isInteger(left) || left < 0) return null;
  return {
    id: value.id,
    label: typeof value.label === "string" ? value.label : "",
    resetsLeft: left,
    endsAt: isoTime(value.ends_at),
    clears: limitTypes(value.clears),
    paused: value.paused === true,
    usableNow: value.usable_now === true,
    useRequiresLimit: value.use_requires_limit !== false,
    blocking: limitTypes(value.blocking),
  };
}

interface ClaudeResetStatus {
  offer: ResetOffer | null;
  /** The grant the server will accept next; claims for any other grant are refused. */
  nextGrantId: string | null;
  /** Claude sees the account at a usage limit right now. */
  atLimit: boolean;
  checkInClaude?: boolean;
  fableResets?: number;
}

function isFableOnly(grant: Grant): boolean {
  return grant.clears.includes("seven_day_overage_included") && !grant.clears.includes("seven_day");
}

/** Reads the `cedar_ember` block. `offer` is null when nothing is banked. */
export function parseClaudeResets(block: unknown, now: number = Date.now()): ClaudeResetStatus {
  if (!isRecord(block)) return { offer: null, nextGrantId: null, atLimit: false };
  const atLimit = block.at_limit === true;
  const grants = (Array.isArray(block.grants) ? block.grants : [])
    .map(parseGrant)
    .filter(
      (grant): grant is Grant =>
        grant !== null && grant.resetsLeft > 0 && (!grant.endsAt || Date.parse(grant.endsAt) > now),
    );
  const available = grants.reduce((sum, grant) => sum + grant.resetsLeft, 0);
  let fableResets: number | undefined;
  if (block.eligible === true && Array.isArray(block.grants)) {
    fableResets = grants.filter(isFableOnly).reduce((sum, grant) => sum + grant.resetsLeft, 0);
  } else if (block.eligible === false && block.ineligible_reason === "no_grant" && available === 0) {
    fableResets = 0;
  }
  const webOnly = block.eligible === false && block.ineligible_reason === "surface";
  if (available === 0) return { offer: null, nextGrantId: null, atLimit, checkInClaude: webOnly, fableResets };

  const selected = grants.find((grant) => grant.id === block.next_grant_id);
  const nextId = selected?.id ?? null;
  const next = selected ?? grants[0];
  const eligible = block.eligible === true;
  const cooldown = isoTime(block.cooldown_until);

  // A Fable reset restores only the Fable share of weekly usage. Leave it to Claude’s supported surface.
  const fable = !!next && isFableOnly(next);
  let blockedReason: string | null = null;
  if (fable) {
    blockedReason = "Use this Fable reset in Claude under Settings → Usage.";
  } else if (!eligible) {
    blockedReason = ineligibleMessage(block.ineligible_reason) ?? UNAVAILABLE;
  } else if (cooldown && Date.parse(cooldown) > now) {
    blockedReason = `Resets are cooling down ${cooldownText(cooldown)}.`;
  } else if (!next || !nextId) {
    blockedReason = "Not usable right now.";
  } else if (next.paused) {
    blockedReason = "This reset is paused for now.";
  } else if (next.blocking.length > 0) {
    blockedReason = `This reset doesn't refill your ${joinLabels(next.blocking)} limit, so it can't be used until that resets.`;
  } else if (next.useRequiresLimit && !atLimit) {
    blockedReason = "Can be used once this account hits a limit.";
  } else if (!next.usableNow) {
    blockedReason = "Not usable right now; try again in a minute.";
  }

  return {
    nextGrantId: nextId,
    checkInClaude: webOnly || fable,
    fableResets,
    atLimit,
    offer: {
      available,
      usableNow: blockedReason === null,
      blockedReason,
      expiresAt: next?.endsAt ?? null,
      refills: next ? labels(next.clears) : [],
      label: next?.label.trim() || null,
    },
  };
}

/** A one-line, secret-free summary of the `cedar_ember` block, for the plugin log. */
export function describeResetBlock(block: unknown): string {
  if (block === undefined || block === null) return "not offered to this account (no reset program in the usage reply)";
  if (!isRecord(block)) return "unreadable reset status";
  const grants: unknown[] = Array.isArray(block.grants) ? block.grants : [];
  const left = grants.reduce<number>((sum, grant) => sum + (parseGrant(grant)?.resetsLeft ?? 0), 0);
  const eligibility =
    block.eligible === true ? "eligible" : `not eligible (${String(block.ineligible_reason ?? "unknown")})`;
  const props = isRecord(block.event_props) ? block.event_props : {};
  const seenAs = [props.surface, props.tier].filter((value) => typeof value === "string").join("/");
  return `${eligibility}, ${grants.length} grant(s), ${left} reset(s) left${block.at_limit === true ? ", at a limit" : ""}${
    seenAs ? ` [seen as ${seenAs}]` : ""
  }`;
}

/** Turns the claim endpoint's reply into an outcome and a sentence for the user. */
export function readClaimReply(body: unknown): RedeemReply {
  if (!isRecord(body) || typeof body.result !== "string") {
    return {
      outcome: "error",
      message: "Claude sent an unreadable reply. Check the account's usage before trying again.",
      left: null,
    };
  }
  const left =
    typeof body.resets_left === "number" && Number.isSafeInteger(body.resets_left) && body.resets_left >= 0
      ? body.resets_left
      : null;
  const leftText = left === null ? "" : ` · ${left} left`;
  switch (body.result) {
    case "reset": {
      const cleared = limitTypes(body.cleared);
      return {
        outcome: "reset",
        message: `Limits reset${cleared.length ? ` (${joinLabels(cleared)})` : ""}${leftText}.`,
        left,
      };
    }
    case "already_used":
      return { outcome: "already_used", message: `That reset was already used${leftText}.`, left };
    case "not_limited":
      return {
        outcome: "not_limited",
        message:
          "This account isn't at a usage limit right now, so the reset was kept. Use it once the account hits a limit.",
        left,
      };
    case "cooldown": {
      const until = isoTime(body.cooldown_until);
      return {
        outcome: "cooldown",
        message: `Resets are cooling down${until ? ` ${cooldownText(until)}` : ""}. The reset was kept.`,
        left,
      };
    }
    case "ineligible": {
      return {
        outcome: "unavailable",
        message: ineligibleMessage(body.reason) ?? "This account can't use a reset right now. The reset was kept.",
        left,
      };
    }
    default:
      return { outcome: "unavailable", message: "Limit resets aren't available right now. The reset was kept.", left };
  }
}
