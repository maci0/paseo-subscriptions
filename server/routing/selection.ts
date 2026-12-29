import { capsAccount, holdsApiKey, usesApiKey, windowScope } from "../../shared/format";
import {
  type Family,
  FIVE_HOUR_MINUTES,
  PACE_GATE_PERCENT,
  type PaceView,
  type Usage,
  type UsageWindow,
  WEEK_MINUTES,
  WEEK_NEARLY_USED_PERCENT,
} from "../../shared/model";
import type { Preferences } from "../../shared/preferences";
import {
  antigravityModelScope,
  canStandIn,
  excludesModel,
  isLastResort,
  isLimited,
  isLimitedFor,
  isPaidStandIn,
  isUsable,
  keepsPastLimit,
  modelQuotaLimit,
  quotaCeilingHit,
} from "../storage/eligibility";

import {
  accountsOf,
  type Binding,
  defaultAccount,
  findAccount,
  mainAccount,
  type NextAgentPick,
  type StoredAccount,
  type StoredState,
} from "../storage/state";
import { fiveHourWindow, weeklyWindow } from "../usage/windows";
import { openClaim } from "./account-identity";

/** Weekly resets only steer a new agent when every account it could use was read this recently. */
const FRESH_READING_MS = 30 * 60_000;
/** How soon a weekly reset has to be for its account to be preferred. */
const NEAR_RESET_MS = 24 * 60 * 60_000;
/** The most a near-reset account may have used of any window, so it still has room to spare. */
const NEAR_RESET_MAX_USED_PERCENT = 80;

const FIVE_HOUR_MS = FIVE_HOUR_MINUTES * 60_000;
const WEEK_MS = WEEK_MINUTES * 60_000;
/** Tunable: how far ahead the 5-hour use is projected. Rests on a low-confidence window size. */
const PACE_HORIZON_MS = 3_600_000;
/** Tunable minimum burn-rate interval to avoid overprojecting initial bursts. */
const MIN_FIVE_HOUR_ELAPSED_MS = 1_800_000;
/** Tunable: the least share of the week that counts as elapsed, so a fresh week doesn't inflate the pace. */
const MIN_WEEK_SHARE = 1 / 7;
const UNKNOWN_SCORE = 50;
/** Tunable: 5-hour percent charged for each agent placed on an account since its reading. */
const PENDING_FIVE_HOUR_PERCENT = 10;
/** Tunable: weekly percent charged for each agent placed on an account since its reading. */
const PENDING_WEEKLY_PERCENT = 2;
/** How long a placement counts as pending, until a usage reading can show it. */
export const PENDING_MS = 600_000;
/**
 * Minimum weekly percentage remaining for unused quota to steer new Claude agents, as in ChatGPT's
 * near-reset rule.
 */
const WEEKLY_ROOM_MIN_LEFT_PERCENT = 100 - NEAR_RESET_MAX_USED_PERCENT;

/**
 * Lower wins. Unknown usage ranks midrange, behind known low usage. A full model window ("Weekly ·
 * Opus") leaves other models unaffected. Treat windows reset since the reading as empty.
 */
export function headroomScore(usage: Usage | null | undefined, now = Date.now()): number {
  if (!usage) return UNKNOWN_SCORE;
  let peak: number | undefined;
  for (const window of usage.windows) {
    if (!capsAccount(window)) continue;
    const score = window.resetsAt && Date.parse(window.resetsAt) <= now ? 0 : window.usedPercent;
    if (peak === undefined || score > peak) peak = score;
  }
  return peak ?? UNKNOWN_SCORE;
}

/**
 * Has 5-hour usage reached `PACE_GATE_PERCENT` without resetting? Unknown counts as below
 * threshold.
 */
export function fiveHourGated(usage: Usage | null | undefined, now: number): boolean {
  const short = usage ? fiveHourWindow(usage) : undefined;
  if (!short || !Number.isFinite(short.usedPercent)) return false;
  if (short.resetsAt && Date.parse(short.resetsAt) <= now) return false;
  return short.usedPercent >= PACE_GATE_PERCENT;
}

interface Routing {
  routingStrategy?: Preferences["routingStrategy"];
  weightTurn?: number;
}

function resetRank(usage: Usage | null | undefined, now: number, group?: string): [number, number] {
  if (usage && !usage.error) {
    if (group) {
      let week = Infinity;
      let short = Infinity;
      for (const window of usage.windows) {
        const reset = Date.parse(window.resetsAt ?? "");
        if (!(reset > now) || windowScope(window) !== group) continue;
        if (window.id.endsWith("-weekly")) week = Math.min(week, reset);
        if (window.id.endsWith("-5-hour")) short = Math.min(short, reset);
      }
      if (week < Infinity) return [0, week];
      if (short < Infinity) return [1, short];
    }
    const week = Date.parse(weeklyWindow(usage)?.resetsAt ?? "");
    if (week > now) return [0, week];
    const short = Date.parse(fiveHourWindow(usage)?.resetsAt ?? "");
    if (short > now) return [1, short];
  }
  return [2, 0];
}

/** Recent placements may not appear in the latest usage reading. */
export interface Pacing extends Routing {
  pendingOf(accountId: string): number;
}

interface PaceScore {
  /** Projected 5-hour use an hour ahead, plus pending agents. */
  fiveHour: number;
  /** Weekly use against the share of the week that has passed, plus pending agents. */
  weekly: number;
  score: number;
  gated: boolean;
  /** The week has used WEEK_NEARLY_USED_PERCENT or more and hasn't reset. */
  weekHeld: boolean;
}

/** Lower is better. Combines the 5-hour projection and the weekly pace; see `docs/routing.md`. */
export function paceScore(usage: Usage | null | undefined, pending: number, now: number): PaceScore {
  const fiveCharge = PENDING_FIVE_HOUR_PERCENT * pending;
  const weekCharge = PENDING_WEEKLY_PERCENT * pending;
  const short = usage ? fiveHourWindow(usage) : undefined;
  const long = usage ? weeklyWindow(usage) : undefined;
  if (!usage || (!short && !long)) {
    const fiveHour = UNKNOWN_SCORE + fiveCharge;
    return { fiveHour, weekly: 0, score: fiveHour, gated: fiveHour >= PACE_GATE_PERCENT, weekHeld: false };
  }
  const parsed = Date.parse(usage.fetchedAt);
  const fetched = Number.isFinite(parsed) ? Math.min(parsed, now) : now;
  const shortReset = short?.resetsAt ? Date.parse(short.resetsAt) : Number.NaN;
  const longReset = long?.resetsAt ? Date.parse(long.resetsAt) : Number.NaN;
  const liveShort = short && Number.isFinite(short.usedPercent) && !(shortReset <= now) ? short.usedPercent : undefined;
  const liveLong = long && Number.isFinite(long.usedPercent) && !(longReset <= now) ? long.usedPercent : undefined;

  // A reading with a week but no 5-hour window is from a plan without that limit.
  let fiveHour = short ? fiveCharge : 0;
  if (liveShort !== undefined) {
    if (!Number.isFinite(shortReset)) fiveHour = liveShort + fiveCharge;
    else {
      const elapsed = Math.max(MIN_FIVE_HOUR_ELAPSED_MS, fetched - (shortReset - FIVE_HOUR_MS));
      const ahead = Math.min(now + PACE_HORIZON_MS, shortReset) - fetched;
      fiveHour = liveShort + (liveShort / elapsed) * ahead + fiveCharge;
    }
  }
  let weekly = 0;
  if (liveLong !== undefined) {
    if (!Number.isFinite(longReset)) weekly = liveLong + weekCharge;
    else {
      const share = 1 - (longReset - fetched) / WEEK_MS;
      weekly = (liveLong + weekCharge) / Math.min(1, Math.max(MIN_WEEK_SHARE, share));
    }
  }
  return {
    fiveHour,
    weekly,
    score: Math.max(fiveHour, weekly),
    gated: (liveShort ?? 0) >= PACE_GATE_PERCENT || fiveHour >= PACE_GATE_PERCENT,
    weekHeld: (liveLong ?? 0) >= WEEK_NEARLY_USED_PERCENT,
  };
}

/**
 * Account-wide weekly percentage remaining after recent placements per hour to reset. Higher scores
 * indicate more quota at risk. Exclude model windows. Use at least five hours, the fastest possible
 * weekly depletion, to avoid inflating imminent resets.
 *
 * Score 0 below `WEEKLY_ROOM_MIN_LEFT_PERCENT` remaining. Accept any future weekly reset, including
 * Claude Code's cache (often the only idle reading). Return `null` for missing or past resets.
 */
export function weeklyRoomScore(usage: Usage | null | undefined, pending: number, now: number): number | null {
  const week = usage ? weeklyWindow(usage) : undefined;
  if (!week || !Number.isFinite(week.usedPercent) || !week.resetsAt) return null;
  const reset = Date.parse(week.resetsAt);
  if (!Number.isFinite(reset) || reset <= now) return null;
  const left = 100 - week.usedPercent - PENDING_WEEKLY_PERCENT * pending;
  if (left < WEEKLY_ROOM_MIN_LEFT_PERCENT) return 0;
  return left / (Math.max(FIVE_HOUR_MS, reset - now) / 3_600_000);
}

/** `paceScore` broken into the parts an account card draws. */
export function paceView(usage: Usage | null | undefined, pending: number, now: number): PaceView {
  const pace = paceScore(usage, pending, now);
  const short = usage ? fiveHourWindow(usage) : undefined;
  const long = usage ? weeklyWindow(usage) : undefined;
  const expired = (window: UsageWindow) => !!window.resetsAt && Date.parse(window.resetsAt) <= now;
  const used = (window: UsageWindow | undefined) =>
    window && Number.isFinite(window.usedPercent) ? (expired(window) ? 0 : window.usedPercent) : null;
  const parsed = usage ? Date.parse(usage.fetchedAt) : Number.NaN;
  const fetched = Number.isFinite(parsed) ? Math.min(parsed, now) : now;
  const weekReset = long?.resetsAt ? Date.parse(long.resetsAt) : Number.NaN;
  const weekElapsed =
    long && Number.isFinite(long.usedPercent) && !expired(long) && Number.isFinite(weekReset)
      ? Math.min(100, Math.max(0, (1 - (weekReset - fetched) / WEEK_MS) * 100))
      : null;
  return {
    fiveHourUsed: used(short),
    fiveHourProjected: pace.fiveHour,
    pendingFiveHour: short || !long ? PENDING_FIVE_HOUR_PERCENT * pending : 0,
    weeklyUsed: used(long),
    pendingWeekly: PENDING_WEEKLY_PERCENT * pending,
    weekElapsed,
    pending,
    gated: pace.gated,
  };
}

/** `StoredAccount.priority` of an account without one: after every numbered account. */
const UNRANKED = 10;

/**
 * Prefers usable accounts below the 5-hour gate, then lowest peak (ties: default, then CLI login).
 * Full account-limiting windows always rank last, even after a 5-hour reset or with ChatGPT credits.
 * With `pacing`, weekly use ≥ `WEEK_NEARLY_USED_PERCENT` ranks with accounts past the gate.
 *
 * Among accounts without full windows, `StoredAccount.priority` (lowest first, unnumbered last)
 * precedes gate and room. Only with `paidFallback` (`paidApiFallback`) selects a usable paid API
 * account (`isPaidStandIn`) when no subscription can substitute.
 */
export function mostAvailable(
  state: StoredState,
  family: Family,
  usageOf: (accountId: string) => Usage | null | undefined,
  now: number,
  exclude?: ReadonlySet<string>,
  paidFallback = false,
  pacing?: Pacing,
  model?: string | null,
): StoredAccount | undefined {
  return availablePicks(state, family, usageOf, now, exclude, paidFallback, pacing, model).headroom;
}

function compareRanks(a: number[], b: number[]): number {
  for (const [index, rank] of a.entries()) {
    const other = b[index];
    if (other === undefined) return 1;
    const difference = rank - other;
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function weightedPick(accounts: StoredAccount[], weightTurn: number): StoredAccount | undefined {
  const rotation = accounts.map((account) => ({ account, weight: account.weight ?? 1, score: 0 }));
  const first = rotation[0];
  if (!first) return undefined;
  const total = rotation.reduce((sum, entry) => sum + entry.weight, 0);
  let winner = first;
  // Smooth weighted round robin repeats after each full cycle, so previews only replay its remainder.
  // A negative or non-finite turn (an undone placement previews ahead of the counter) would loop
  // never or `NaN` times and always return the first account; fold it into the cycle instead.
  const turn = Number.isFinite(weightTurn) ? weightTurn : 0;
  const target = ((turn % total) + total) % total;
  for (let step = 0; step <= target; step++) {
    winner = first;
    for (const entry of rotation) {
      entry.score += entry.weight;
      if (entry.score > winner.score) winner = entry;
    }
    winner.score -= total;
  }
  return winner.account;
}

/**
 * `headroom`: the pick of `mostAvailable`. With `weeklyRoom`, for new Claude agents (see
 * `chooseAccount`), `weekly` ranks accounts outside the gate by descending `weeklyRoomScore`,
 * breaking ties normally. It's absent when any candidate lacks a weekly reading, because that
 * account may have the most at risk.
 */
function availablePicks(
  state: StoredState,
  family: Family,
  usageOf: RouteInput["usageOf"],
  now: number,
  exclude: ReadonlySet<string> | undefined,
  paidFallback = false,
  pacing?: Pacing,
  model?: string | null,
  weeklyRoom = false,
): { headroom?: StoredAccount; weekly?: StoredAccount } {
  const eligible = (account: StoredAccount) => account.family === family && !exclude?.has(account.id);
  let candidates = state.accounts.filter(
    (account) => eligible(account) && canStandIn(account, now, model, usageOf(account.id)),
  );
  if (!candidates.length && paidFallback) {
    candidates = state.accounts.filter(
      (account) =>
        eligible(account) && isPaidStandIn(account, paidFallback) && isUsable(account, now, model, usageOf(account.id)),
    );
  }
  const first = candidates[0];
  if (!first || candidates.length < 2) return { headroom: first };

  const weightTurn = pacing?.routingStrategy === "weighted" && !usesApiKey(first) ? pacing.weightTurn : undefined;
  const fillFirst = pacing?.routingStrategy === "fill_first";
  const preferred = defaultAccount(state, family)?.id;
  const ranked = candidates.map((account) => {
    const usage = usageOf(account.id);
    const group = family === "antigravity" ? antigravityModelScope(model, usage) : undefined;
    let groupScore: number | undefined;
    if (group && usage) {
      for (const entry of usage.windows) {
        if (windowScope(entry) !== group) continue;
        const score = entry.resetsAt && Date.parse(entry.resetsAt) <= now ? 0 : entry.usedPercent;
        groupScore = Math.max(groupScore ?? -Infinity, score);
      }
    }
    const score = groupScore ?? headroomScore(usage, now);
    const tier = [score >= 100 ? 1 : 0, usesApiKey(account) ? UNRANKED : (account.priority ?? UNRANKED)];
    if (weightTurn !== undefined) return { account, tier, room: null, tail: [] };
    if (fillFirst) {
      // Concentrate new agents on one account (priority -> default -> CLI login -> oldest) until full/capped.
      return {
        account,
        tier,
        room: null,
        tail: [account.id === preferred ? 0 : 1, account.kind === "main" ? 0 : 1, Date.parse(account.createdAt) || 0],
      };
    }
    const pending = pacing?.pendingOf(account.id) ?? 0;
    const pace = pacing && groupScore === undefined ? paceScore(usage, pending, now) : undefined;
    if (pacing?.routingStrategy === "soonest") tier.push(...resetRank(usage, now, group));
    // Only accounts without a full window rank by the gate: full ones go by the room left, gate or not.
    tier.push(score >= 100 ? 0 : (pace ? pace.gated || pace.weekHeld : fiveHourGated(usage, now)) ? 1 : 0);
    const tail = [
      groupScore === undefined ? (pace?.score ?? score) : score + pending * PENDING_FIVE_HOUR_PERCENT,
      account.id === preferred ? 0 : 1,
      account.kind === "main" ? 0 : 1,
      Date.parse(account.createdAt) || 0,
    ];
    const room = weeklyRoom ? weeklyRoomScore(usage, pending, now) : null;
    return { account, tier, room, tail };
  });
  const byRoom = weeklyRoom && ranked.every((entry) => entry.room !== null);
  let headroom = ranked[0];
  if (!headroom) return {};
  let weekly = headroom;
  for (const candidate of ranked.slice(1)) {
    if ((compareRanks(candidate.tier, headroom.tier) || compareRanks(candidate.tail, headroom.tail)) < 0)
      headroom = candidate;
    if (
      byRoom &&
      weekly.room !== null &&
      candidate.room !== null &&
      (compareRanks(candidate.tier, weekly.tier) ||
        weekly.room - candidate.room ||
        compareRanks(candidate.tail, weekly.tail)) < 0
    )
      weekly = candidate;
  }
  if (weightTurn !== undefined) {
    const rotation = ranked
      .filter((candidate) => compareRanks(candidate.tier, headroom.tier) === 0)
      .map((candidate) => candidate.account);
    return { headroom: weightedPick(rotation, weightTurn) };
  }
  return { headroom: headroom.account, weekly: byRoom ? weekly.account : undefined };
}

/**
 * With `autoRedeem`, prefer a subscription at a 5-hour or weekly limit whose latest reading shows a
 * usable banked reset over paid fallback. The new agent's first turn hits the limit and spends the
 * reset as with paid fallback off. Exclude signed-out, disabled, budget-limited and API accounts, and
 * one whose last reset request may have gone through: another isn't sent until the user refreshes.
 * Prefer user order (`priority`), default, CLI login, then most resets remaining.
 */
export function withBankedReset(
  state: StoredState,
  family: Family,
  usageOf: (accountId: string) => Usage | null | undefined,
  now: number,
  model?: string | null,
): StoredAccount | undefined {
  if (family === "pi") return undefined;
  const preferred = defaultAccount(state, family)?.id;
  let best: StoredAccount | undefined;
  let bestLeft = 0;
  for (const account of state.accounts) {
    if (
      account.family !== family ||
      usesApiKey(account) ||
      isLastResort(account) ||
      !account.signedIn ||
      account.disabled ||
      account.limitKind !== "window" ||
      !isLimited(account, now) ||
      excludesModel(account, model)
    )
      continue;
    const usage = usageOf(account.id);
    const resets = usage?.resets;
    if (
      !resets?.usableNow ||
      !(resets.available > 0) ||
      (resets.available === 1 && resets.expiresAt && Date.parse(resets.expiresAt) <= now) ||
      quotaCeilingHit(account, usage, now) ||
      modelQuotaLimit(account, now, model, usage) ||
      openClaim(state, account, now)?.expired
    )
      continue;
    if (best) {
      const order =
        (account.priority ?? UNRANKED) - (best.priority ?? UNRANKED) ||
        Number(best.id === preferred) - Number(account.id === preferred) ||
        Number(best.kind === "main") - Number(account.kind === "main") ||
        bestLeft - resets.available;
      if (order >= 0) continue;
    }
    best = account;
    bestLeft = resets.available;
  }
  return best;
}

/**
 * Prefer a weekly reset within a day only when every usable account has fresh, complete usage. Of
 * those, user order (`priority`) first, then the soonest reset.
 */
function soonestWeeklyReset(
  state: StoredState,
  usageOf: RouteInput["usageOf"],
  now: number,
  model?: string | null,
): StoredAccount | undefined {
  const valid = (window: UsageWindow | undefined, reset: number) =>
    !!window &&
    Number.isFinite(window.usedPercent) &&
    window.usedPercent >= 0 &&
    window.usedPercent <= 100 &&
    reset > now;
  let soonest: StoredAccount | undefined;
  let earliest = Infinity;
  let rank = UNRANKED + 1;
  for (const account of state.accounts) {
    if (account.family !== "codex" || usesApiKey(account)) continue;
    const usage = usageOf(account.id);
    if (!isUsable(account, now, model, usage)) continue;
    if (!usage || usage.error || usage.cached) return undefined;
    const age = now - Date.parse(usage.fetchedAt);
    if (!Number.isFinite(age) || age < 0 || age > FRESH_READING_MS) return undefined;
    const short = usage.windows.find((window) => window.minutes === FIVE_HOUR_MINUTES);
    const weekly = usage.windows.find((window) => window.minutes === WEEK_MINUTES);
    const reset = Date.parse(weekly?.resetsAt ?? "");
    // A plan without a 5-hour window has no 5-hour limit, so its reading is complete without one.
    if ((short && !valid(short, Date.parse(short.resetsAt ?? ""))) || !valid(weekly, reset)) return undefined;
    const order = account.priority ?? UNRANKED;
    if (
      (order < rank || (order === rank && reset < earliest)) &&
      reset - now <= NEAR_RESET_MS &&
      usage.windows.every((window) => window.usedPercent <= NEAR_RESET_MAX_USED_PERCENT)
    ) {
      soonest = account;
      earliest = reset;
      rank = order;
    }
  }
  return soonest;
}

export interface RouteInput extends Routing {
  agentId: string;
  family: Family;
  reason: "create" | "resume" | "refresh" | "import";
  now: number;
  autoSwitch: boolean;
  balanceNewAgents: boolean;
  /**
   * Can existing conversations change accounts? Otherwise (Codex), threads stay on their starting
   * account and only new agents can rebalance or reroute.
   */
  portable: boolean;
  usageOf(accountId: string): Usage | null | undefined;
  /**
   * Current session account. If routing skips the assigned account, keep this substitute while
   * eligible to avoid moves whenever rankings change.
   */
  current?: string;
  /** A paid API account may stand in once every subscription account is out (`paidApiFallback`). */
  paidFallback?: boolean;
  /**
   * The `paidApiFallback` preference determines Claude key eligibility (see `isPaidStandIn`).
   * Defaults to `paidFallback`. Failover may first exclude paid accounts to prioritize subscriptions
   * and banked resets.
   */
  paidApi?: boolean;
  /**
   * Spend banked resets at provider exhaustion (`autoRedeem`). Prefer limited subscriptions with
   * usable resets over paid substitutes for new agents (see `withBankedReset`).
   */
  autoRedeem?: boolean;
  /**
   * Pre-creation composer choice in creation metadata (`ACCOUNT_METADATA_KEY`). Only new agents
   * without an account use it.
   */
  requested?: string;
  /**
   * Only new user agents can consume the one-time "next new agent" pick. Exclude Paseo helpers (see
   * `takesNextPick` in service.ts).
   */
  allowNextPick?: boolean;
  /** Agents recently placed on an account; only read while `balanceNewAgents` is on. */
  pendingOf?(accountId: string): number;
  /** Known agent model, subject to its own window limits. Without it only account-wide limits apply. */
  model?: string | null;
}

export interface RouteDecision {
  account: StoredAccount;
  /** A binding to persist so the agent stays where it was routed. */
  bind: Binding | null;
  /** Why the preferred account was skipped, if it was. */
  skipped: { account: StoredAccount; why: "limited" | "signed_out" | "disabled" } | null;
  /** Clear the inspected "next new agent" pick even if its account couldn't take the agent. */
  nextPick?: NextAgentPick;
}

/**
 * Prefer the binding, then for new agents the creation choice or one-time pick, then the roomiest
 * account for balanced new agents, then the default (CLI login for previously unrouted Codex
 * threads).
 *
 * With automatic switching, replace exhausted choices with the roomiest usable account for new agents
 * and movable conversations. Always replace signed-out and disabled choices, preserving bindings for
 * return on reactivation. Keep usable current substitutes (see `RouteInput.current`).
 */
export function chooseAccount(
  state: StoredState,
  input: RouteInput,
  fallbacks?: Map<string, StoredAccount | null>,
): RouteDecision | null {
  const fresh = input.reason === "create";
  const pacing: Pacing | undefined = input.balanceNewAgents
    ? { routingStrategy: input.routingStrategy, pendingOf: (id) => input.pendingOf?.(id) ?? 0 }
    : undefined;

  // Whether an account is a paid stand-in, by the preference, not this one choice's `paidFallback`.
  const paidApi = input.paidApi ?? input.paidFallback ?? false;
  const standIn = (candidate: StoredAccount) => isPaidStandIn(candidate, paidApi);

  const binding = state.bindings[input.agentId];
  const bound = findAccount(state, binding?.accountId);
  let account = bound && bound.family === input.family ? bound : undefined;
  let bind: Omit<Binding, "at"> | null = null;
  // Auto-bound paid stand-ins (e.g. Bedrock) hold only until a subscription has room (or a banked
  // reset with `autoRedeem`); user picks stay. Bindings marked as a stand-in's, and those to a login
  // that switched to an API key since, release the same way with fallback off.
  if (
    account &&
    binding?.source === "auto" &&
    input.portable &&
    (standIn(account) || binding.standIn === true || holdsApiKey(account)) &&
    (state.accounts.some(
      (other) => other.family === input.family && canStandIn(other, input.now, input.model, input.usageOf(other.id)),
    ) ||
      (input.autoRedeem && withBankedReset(state, input.family, input.usageOf, input.now, input.model)))
  ) {
    account = undefined;
  }

  // The account named for this agent outranks the pick, which waits for an agent that names
  // none. One that can't take the agent is passed over, and the agent routes as usual.
  // A quota maximum refuses explicit placement even with automatic switching off, as do
  // Antigravity model quotas.
  const takes = (candidate: StoredAccount | undefined): candidate is StoredAccount => {
    if (candidate?.family !== input.family || !candidate.signedIn || candidate.disabled) return false;
    const usage = input.usageOf(candidate.id);
    if (input.autoSwitch) return !isLimitedFor(candidate, input.now, input.model, usage);
    return (
      !quotaCeilingHit(candidate, usage, input.now) &&
      (candidate.family !== "antigravity" || !modelQuotaLimit(candidate, input.now, input.model, usage))
    );
  };
  const requested = !account && fresh ? findAccount(state, input.requested) : undefined;
  if (takes(requested)) {
    account = requested;
    bind = { accountId: requested.id, source: "user" };
  }

  // A pick whose account can't take the agent (at its limit, signed out, disabled, removed) is spent
  // all the same, and the agent routes as usual: kept, it would send every new agent to whichever
  // account stands in for its own until it expires.
  const nextPick =
    !account && fresh && input.allowNextPick ? (state.nextAgent?.[input.family] ?? undefined) : undefined;
  if (nextPick && Date.parse(nextPick.until) > input.now) {
    const picked = findAccount(state, nextPick.accountId);
    if (takes(picked)) {
      account = picked;
      bind = { accountId: picked.id, source: "user" };
    }
  }
  // An explicitly chosen Antigravity gateway default goes before balancing: a gateway-only model
  // may be missing on the Google sign-ins.
  const chosenDefault = findAccount(state, state.defaults[input.family]);
  const gatewayDefault =
    input.family === "antigravity" && chosenDefault?.family === "antigravity" && chosenDefault.auth === "api";
  if (
    !account &&
    fresh &&
    ((input.balanceNewAgents && accountsOf(state, input.family).length > 1 && !gatewayDefault) ||
      (input.paidFallback && !defaultAccount(state, input.family)))
  ) {
    const usageBased = !input.routingStrategy || input.routingStrategy === "usage";
    if (pacing && input.routingStrategy === "weighted") pacing.weightTurn = input.weightTurn ?? 0;
    const picks = availablePicks(
      state,
      input.family,
      input.usageOf,
      input.now,
      undefined,
      input.paidFallback,
      pacing,
      input.model,
      usageBased && input.family === "claude",
    );
    const ranked = picks.weekly ?? picks.headroom;
    const near =
      usageBased && input.family === "codex"
        ? soonestWeeklyReset(state, input.usageOf, input.now, input.model)
        : undefined;
    // User order comes first: a near reset only chooses among accounts with the same number.
    const nearReset = near && (near.priority ?? UNRANKED) <= (ranked?.priority ?? UNRANKED) ? near : undefined;
    account = nearReset ?? ranked;
    // A banked reset is free, so it goes before a paid stand-in, as it does when a turn hits a limit.
    if (account && standIn(account) && input.autoRedeem) {
      account = withBankedReset(state, input.family, input.usageOf, input.now, input.model) ?? account;
    }
    // An agent that can move isn't bound to a paid stand-in (Bedrock): it's only there until a
    // subscription account has room. A thread that can't move (Azure's) is, as it lives there.
    if (account && !(input.portable && standIn(account))) {
      const selectionReason = nearReset
        ? "weekly_reset"
        : account.id === picks.weekly?.id && account.id !== picks.headroom?.id
          ? "weekly_room"
          : "headroom";
      bind = { accountId: account.id, source: "balance", selectionReason };
    }
  }
  if (!account) {
    // An existing Codex thread Paseo Subscriptions never routed (imported from the user's own CLI, or started
    // while Paseo Subscriptions was off) ran on the CLI login, so it belongs to that login: on any other account
    // its encrypted reasoning can't be read. Only a brand-new agent follows the default.
    const unrouted =
      !input.portable && !fresh && !state.sessions[input.agentId] ? mainAccount(state, input.family) : undefined;
    account = unrouted ?? defaultAccount(state, input.family);
    // A thread that can't move is pinned to the account it first opened on.
    if (account && !input.portable) bind = { accountId: account.id, source: "thread" };
  }
  if (!account) return null;

  let skipped: RouteDecision["skipped"] = null;
  const why = !account.signedIn
    ? "signed_out"
    : account.disabled
      ? "disabled"
      : isLimitedFor(account, input.now, input.model, input.usageOf(account.id))
        ? "limited"
        : null;
  const mayMove = fresh || input.portable;
  // Pinned with `allowLimited`: the agent runs on this account past its limit on purpose.
  const keepLimited =
    why === "limited" &&
    account === bound &&
    keepsPastLimit(account, binding, input.now, input.usageOf(account.id), input.model);
  if (why && mayMove && !keepLimited && (input.autoSwitch || why !== "limited")) {
    const staying = findAccount(state, input.current);
    const accountId = account.id;
    // A paid stand-in is only kept while no subscription account could take over from it.
    const keeps = (stand: StoredAccount) =>
      !standIn(stand) ||
      !state.accounts.some(
        (other) =>
          other.family === input.family &&
          other.id !== accountId &&
          canStandIn(other, input.now, input.model, input.usageOf(other.id)),
      );
    const stays = (stand: StoredAccount) => {
      const usage = input.usageOf(stand.id);
      return (
        canStandIn(stand, input.now, input.model, usage) ||
        (paidApi && standIn(stand) && isUsable(stand, input.now, input.model, usage))
      );
    };
    let alternative: StoredAccount | undefined;
    if (staying && staying.family === input.family && staying.id !== account.id && stays(staying) && keeps(staying)) {
      alternative = staying;
    } else {
      // One view shares a fixed state, time and pacing. The skipped account already fails isUsable.
      const key = fallbacks && `${input.family}:${!!input.paidFallback}:${input.model ?? ""}`;
      const cached = key ? fallbacks?.get(key) : undefined;
      if (cached !== undefined) alternative = cached ?? undefined;
      else {
        alternative = mostAvailable(
          state,
          input.family,
          input.usageOf,
          input.now,
          undefined,
          input.paidFallback,
          pacing,
          input.model,
        );
        if (key) fallbacks?.set(key, alternative ?? null);
      }
    }
    // Before a paid stand-in, a limited subscription with a usable banked reset: the account itself
    // (it stays, and its first turn spends the reset) or another one.
    if (alternative && standIn(alternative) && input.autoRedeem) {
      const banked = withBankedReset(state, input.family, input.usageOf, input.now, input.model);
      if (banked) alternative = banked.id === account.id ? undefined : banked;
    }
    if (alternative) {
      skipped = { account, why };
      account = alternative;
      // A thread that can't move lives where it starts. Otherwise a disabled account keeps its
      // agents' bindings, so they return when it's enabled again; a limit re-pins them, except onto
      // a paid stand-in (Bedrock), which they leave again once a subscription account has room.
      bind = !input.portable
        ? { accountId: alternative.id, source: "thread" }
        : why === "disabled" || standIn(alternative)
          ? null
          : { accountId: alternative.id, source: "auto" };
    }
  }
  if (mayMove && account.disabled) return null;
  return { account, bind: bind && { ...bind, at: new Date(input.now).toISOString() }, skipped, nextPick };
}

/** Recheck a fresh Codex route against catalogs read under candidate logins. */
export function chooseCodexAccount(
  state: StoredState,
  input: RouteInput,
  catalogs: ReadonlyMap<string, ReadonlySet<string>>,
): RouteDecision | null {
  const route = chooseAccount(state, input);
  const model = input.model;
  if (!route || !model || catalogs.get(route.account.id)?.has(model) !== false) return route;
  // Deliberate account picks report the mismatch instead of silently moving the conversation.
  if (route.bind?.source === "user" || state.bindings[input.agentId]?.accountId === route.account.id) {
    throw new CodexModelUnavailable(model, route.account.label);
  }
  const accounts = state.accounts.filter((account) => catalogs.get(account.id)?.has(model));
  const alternate = chooseAccount({ ...state, accounts }, input);
  if (alternate && canStandIn(alternate.account, input.now, model, input.usageOf(alternate.account.id))) {
    return alternate;
  }
  throw new CodexModelUnavailable(model, route.account.label);
}

export class CodexModelUnavailable extends Error {
  constructor(model: string, account: string) {
    super(
      `Codex model “${model}” is unavailable on “${account}”. Choose a model that account offers, or select an eligible account that offers “${model}”.`,
    );
  }
}
