import { fold } from "../../shared/text";
import { firstLine } from "../runtime/run-command";
import { DAY_MS, localClock, localMinute } from "../usage/local-time";
import type { AgentTimelineItem, LimitHit, LimitKind, TurnEvent } from "./adapter";
import { isTurnPrompt } from "./turn-prompt";

/**
 * Claude Code hard-limit notices (2.1.x templates `You've hit your ${limit}${suffix}` plus legacy
 * `Claude AI usage limit reached|<epoch>`). Most require a trailing CLI separator (" · …", ".") or EOL so
 * unrelated prose rarely matches. Excludes warnings ("You've used 80%…") and capacity 429s
 * ("…not your usage limit"). Claude Code 2.1.312 renamed "session limit" to "5-hour limit" (older
 * builds still emit "session limit"). Plain "usage limit" indicates usage-based billing or unknown
 * API window (neither appears in usage readings).
 */
const END = String.raw`(?=\s*(?:·|\.|$))`;
const APOSTROPHE = "['’]";
/** The families Claude Code's own check for this notice names, with a version. */
const MODEL = String.raw`(?:Fable|Haiku|Mythos|Opus|Sonnet)(?: [^·\n]{1,40}?)?`;
const CLAUDE_LIMITS: ReadonlyArray<{ pattern: RegExp; kind: LimitKind }> = [
  {
    pattern: new RegExp(
      `^You${APOSTROPHE}ve hit your (?:5-hour |session |weekly |Opus |Sonnet |Fable )?limit${END}`,
      "i",
    ),
    kind: "window",
  },
  {
    pattern: new RegExp(`^You${APOSTROPHE}ve reached your (?:Fable|Opus|Sonnet|Haiku)(?: [\\w.]{1,10})? limit${END}`),
    kind: "window",
  },
  { pattern: /^Claude AI usage limit reached\|\d{9,}\s*$/, kind: "window" },
  // Fable's own allowance is used up, and going on would bill usage credits: other models still have room.
  { pattern: /^Fable(?: [\w.]{1,10})? limit reached\s*·/, kind: "window" },
  {
    pattern: new RegExp(
      `^(?:${MODEL} requires usage credits(?=\\s*(?:·|$|\\. Switch models))|${MODEL} now uses usage credits\\s*·|Claude stopped here because ${MODEL} now requires usage credits${END})`,
    ),
    kind: "window",
  },
  {
    pattern: new RegExp(
      `^You${APOSTROPHE}ve hit your (?:usage limit|usage credit limit|team${APOSTROPHE}s shared budget|(?:monthly|individual) spend limit|individual usage limit|(?:org|channel)${APOSTROPHE}s monthly (?:usage|spend) limit)${END}`,
      "i",
    ),
    kind: "budget",
  },
  { pattern: new RegExp(`^You${APOSTROPHE}re out of (?:usage credits|extra usage)${END}`, "i"), kind: "budget" },
  { pattern: /^Your org is out of usage\s*·/i, kind: "budget" },
  { pattern: /^Usage credits ran out before the response was finished\b/, kind: "budget" },
  {
    pattern: new RegExp(
      `^Request rejected \\(429\\)\\s*·\\s*This request would exceed your account${APOSTROPHE}s monthly spend limit${END}`,
      "i",
    ),
    kind: "budget",
  },
  {
    pattern: new RegExp(`^Your seat type doesn${APOSTROPHE}t include (?:usage credits|extra usage|usage)\\b`, "i"),
    kind: "budget",
  },
  { pattern: /^Your usage allocation has been disabled by your admin/i, kind: "budget" },
  { pattern: new RegExp(`^Your group${APOSTROPHE}s usage limit is set to \\$0`, "i"), kind: "budget" },
  // A Claude apps gateway's own caps.
  { pattern: /^spend limit reached(?=\s*(?:·|$|\(\w+; resets ))/, kind: "budget" },
  { pattern: new RegExp(`^This request exceeds your group${APOSTROPHE}s budget${END}`, "i"), kind: "budget" },
  // An Anthropic API key without prepaid credit.
  { pattern: new RegExp(`^Credit balance (?:is )?too low${END}`, "i"), kind: "budget" },
];

/** Codex's messages for plan limits (typographic apostrophe) and workspace budgets, plus the raw error type. */
const CODEX_LIMITS: ReadonlyArray<{ pattern: RegExp; kind: LimitKind }> = [
  { pattern: new RegExp(`^You${APOSTROPHE}ve hit your usage limit\\b`, "i"), kind: "window" },
  { pattern: /^The usage limit has been reached\b/i, kind: "window" },
  { pattern: /"type"\s*:\s*"usage_limit_reached"/, kind: "window" },
  { pattern: /^Your workspace is out of credits\b/i, kind: "budget" },
  { pattern: /^You hit your spend cap\b/i, kind: "budget" },
];

const CLAUDE_SIGNED_OUT =
  /^(?:Not logged in\s*·|Invalid API key\s*·|Your organization has disabled API key authentication\s*·|Your ANTHROPIC_API_KEY belongs to a disabled organization\s*·|Login (?:expired|reached its time limit)\s*·|OAuth token (?:has expired|has been revoked|revoked\s*·)|Please run \/login\s*·\s*API Error: 401|Your account does not have access to Claude\. Please login again|Failed to authenticate(?:\. API Error: 401|: (?:OAuth session expired|OAuth token revoked|this login reached its time limit|your claude\.ai login expired)))/i;
const CODEX_SIGNED_OUT =
  /refresh token was already used|please log out and sign in again|access token could not be refreshed|refresh_token_reused|refresh_token_expired/i;

/**
 * Anthropic refusing the key a Pi account sends (`401 {"type":"error","error":{"type":"authentication_error",
 * "message":"invalid x-api-key"}}`). Providers with an Anthropic-compatible API word theirs alike: the
 * caller checks whose model the agent runs.
 */
const PI_SIGNED_OUT = /"type"\s*:\s*"authentication_error"|invalid x-api-key/i;

const SYSTEM_ERROR = /^\[System Error\]\s*/;
const MAX_NOTICE = 400;

function clean(text: string): string {
  return text
    .replace(SYSTEM_ERROR, "")
    .replace(/^API Error:\s*/i, "")
    .trim();
}

/** An error's start, which says what it is: details or the CLI's own output can follow. */
function cut(text: string): string {
  return clean(text).slice(0, MAX_NOTICE);
}

/**
 * A turn's rows in a page of the agent's timeline (oldest first), to read as that turn. Paseo
 * tags each row of a live turn with the turn's id, but providers count turns per session, so an
 * earlier turn can carry the same id. Reading back from the turn's last row, another turn's prompt
 * is where this one began. Rows of other turns, and rows without an id, are left out.
 */
export function turnRows(
  entries: ReadonlyArray<{ item: AgentTimelineItem; turnId?: string }>,
  turnId: string,
): AgentTimelineItem[] {
  const rows: AgentTimelineItem[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry) continue;
    if (entry.turnId === turnId) rows.push(entry.item);
    else if (rows.length > 0 && entry.turnId && isTurnPrompt(entry.item)) break;
  }
  return rows.reverse();
}

/**
 * Where a CLI-generated notice can appear in a finished turn: the failure message, error items,
 * Paseo's `[System Error]` rows, and, for Claude, which reports limits as a synthetic reply, the
 * final assistant messages. Ordinary replies earlier in the turn are never inspected. A turn that
 * failed before it started has only its failure: Paseo never recorded its message, so the timeline
 * still ends with the previous turn.
 */
function notices(event: TurnEvent, includeFinalReplies: boolean): string[] {
  const found: string[] = [];
  if (event.outcome.kind === "failed") found.push(cut(event.outcome.error.message));
  const timeline = event.turnId === null ? [] : event.timeline;
  let replies = 0;
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const item = timeline[index];
    if (!item) continue;
    if (isTurnPrompt(item)) break;
    if (item.type === "error") found.push(item.message);
    else if (item.type === "notification" && item.level !== "info") found.push(item.message);
    else if (item.type === "assistant_message") {
      if (SYSTEM_ERROR.test(item.text)) found.push(cut(item.text));
      else if (includeFinalReplies && replies < 2) found.push(item.text);
      replies += 1;
    }
  }
  return found.map(clean).filter((text) => text.length > 0 && text.length <= MAX_NOTICE);
}

/** The model a Claude limit notice names ("hit your Fable limit", "Fable 5.2 now uses usage credits"), lowercase. */
const CLAUDE_SCOPE = new RegExp(
  `^(?:You${APOSTROPHE}ve (?:hit|reached) your |Claude stopped here because )?(Opus|Sonnet|Fable|Haiku|Mythos)\\b`,
  "i",
);

/** A spend limit or used-up credits in the way of one model only: another needs no credits. */
const CLAUDE_CREDITS_SCOPE = /\bkeep using (Fable|Haiku|Mythos|Opus|Sonnet)\b[^·\n]* or \/model to switch models\b/i;

/** Personal spend limit hit past a full plan window; clears once readings show window room. */
const PLAN_WINDOW_FULL = /·\s*your (?:5-hour|session|weekly) limit resets\b/i;

export function detectClaudeLimit(event: TurnEvent, now: Date = new Date()): LimitHit | null {
  for (const text of notices(event, true)) {
    const line = firstLine(text);
    const match = CLAUDE_LIMITS.find(({ pattern }) => pattern.test(line));
    if (match) {
      const model = line.match(match.kind === "window" ? CLAUDE_SCOPE : CLAUDE_CREDITS_SCOPE)?.[1];
      const kind = model || PLAN_WINDOW_FULL.test(line) ? "window" : match.kind;
      return { message: line, kind, resetsAt: parseClaudeReset(line, now), scope: model ? fold(model) : null };
    }
  }
  return null;
}

/** The model a Codex limit names, when its own window ran out and other models still have room. */
const CODEX_SCOPE = new RegExp(
  `^You${APOSTROPHE}ve hit your usage limit for (.{1,80}?)\\. Switch to another model\\b`,
  "i",
);

export function detectCodexLimit(event: TurnEvent, now: Date = new Date()): LimitHit | null {
  for (const text of notices(event, false)) {
    const match = CODEX_LIMITS.find(({ pattern }) => pattern.test(text));
    if (!match) continue;
    const scope = CODEX_SCOPE.exec(text)?.[1];
    const resetsAt = parseCodexReset(text, now);
    return { message: firstLine(text), kind: match.kind, resetsAt, scope: scope ? fold(scope) : null };
  }
  return null;
}

export function detectAntigravitySignOut(event: TurnEvent): string | null {
  // A possible ACP refusal only triggers an identity check. The CLI must confirm sign-out.
  return (
    notices(event, false).find((text) =>
      /(?:^|:\s*)Authentication required\.?$|oauth2:\s*["']invalid_grant["']/i.test(firstLine(text)),
    ) ??
    notices(event, true).find((text) =>
      /^(?:⚠️?\s*)?Authentication expired\. Please log back in\.?$/i.test(firstLine(text)),
    ) ??
    null
  );
}

/**
 * agy's own words for a used-up quota or prepaid balance. Its ACP server completes the turn such an error
 * stops, with the error as its last reply ("⚠ <error>").
 */
const ANTIGRAVITY_LIMIT =
  /^(⚠️?\s*)?(?:(?:RESOURCE_EXHAUSTED \(code 429\)|error):\s*)?(?:(?:individual|third-party) quota reached|5-hour (?:third-party )?usage limit reached|you have exhausted your quota on this model|your ai credits balance is too low to continue|(your organization is out of prepaid ai credits|your organization['’]s prepaid balance is insufficient))\b(?:.*\bresets in ((?:\d+[hms])+))?/i;

export function detectAntigravityLimit(event: TurnEvent, now = new Date()): LimitHit | null {
  for (const text of notices(event, true)) {
    const line = firstLine(text);
    const [found, warning, prepaid, duration] = ANTIGRAVITY_LIMIT.exec(line) ?? [];
    // Without either, a completed turn's reply can be about a quota.
    if (!found || !(warning || duration || event.outcome.kind === "failed")) continue;
    const seconds = [...(duration ?? "").matchAll(/(\d+)([hms])/gi)].reduce(
      (sum, [, count, unit]) =>
        sum + Number(count) * (unit?.toLowerCase() === "h" ? 3600 : unit?.toLowerCase() === "m" ? 60 : 1),
      0,
    );
    const reset = new Date(now.getTime() + seconds * 1000);
    return {
      message: line,
      kind: prepaid ? "budget" : "window",
      resetsAt: seconds > 0 && Number.isFinite(reset.getTime()) ? reset.toISOString() : null,
    };
  }
  const message = notices(event, false).find((text) =>
    /(?:^|:\s*)The quota has been exceeded\.?$/i.test(firstLine(text)),
  );
  return message ? { message: firstLine(message), kind: "window", resetsAt: null } : null;
}

/** A turn that failed because the account's login is no longer valid. */
export function detectClaudeSignOut(event: TurnEvent): string | null {
  for (const text of notices(event, true)) {
    const line = firstLine(text);
    if (CLAUDE_SIGNED_OUT.test(line)) return line;
  }
  return null;
}

/** A Pi turn that failed because Anthropic refused the account's key. */
export function detectPiSignOut(event: TurnEvent): string | null {
  for (const text of notices(event, false)) if (PI_SIGNED_OUT.test(text)) return firstLine(text);
  return null;
}

export function detectCodexSignOut(event: TurnEvent): string | null {
  for (const text of notices(event, false)) if (CODEX_SIGNED_OUT.test(text)) return firstLine(text);
  return null;
}

/**
 * OpenAI refusing the API key Codex sent ("Incorrect API key provided", `invalid_api_key`). Only wording
 * about the key: nothing checks it again, and a bare 401 can be another service's (an MCP server's).
 */
const OPENAI_KEY_REFUSED = /\bincorrect api key provided\b|\binvalid_api_key\b/i;

/** A failed turn on an OpenAI API key that OpenAI refused. */
export function detectOpenAiKeyRefusal(event: TurnEvent): string | null {
  if (event.outcome.kind !== "failed") return null;
  for (const text of notices(event, false)) if (OPENAI_KEY_REFUSED.test(text)) return firstLine(text);
  return null;
}

/**
 * The agent's last turn, from its timeline alone, for the detectors. The timeline doesn't say how a turn
 * ended, but Paseo ends a failed one with its error (`[System Error]`).
 */
export function lastTurn(timeline: readonly AgentTimelineItem[]): TurnEvent {
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const item = timeline[index];
    if (!item || isTurnPrompt(item)) break;
    if (item.type === "assistant_message" && SYSTEM_ERROR.test(item.text))
      return { outcome: { kind: "failed", error: { message: item.text } }, timeline };
  }
  return { outcome: { kind: "completed" }, timeline };
}

// --------------------------------------------------------------------------- Azure OpenAI (API key)

/** How long an Azure account is set aside after a rate limit (HTTP 429) without a "retry after". */
export const AZURE_RATE_LIMIT_MS = 60_000;
/** How long after an exhausted quota or spend limit (`insufficient_quota`), which doesn't lift in seconds. */
export const AZURE_QUOTA_MS = 30 * 60_000;
const AZURE_RATE_LIMIT_MAX_MS = 10 * 60_000;

/** Codex's words for an exhausted API quota (`CodexErr::QuotaExceeded`) and the raw error code. */
const AZURE_QUOTA = /insufficient_quota|quota exceeded|exceeded your current quota|reached (?:its|your) spend limit/i;
/** A rate limit, as Codex reports a 429 after its retries ("exceeded retry limit, last status: 429 …") or Azure words it. */
const AZURE_RATE_LIMIT =
  /\b429\b|too many requests|rate[ _-]?limit(?:ed|_exceeded)?\b|exceeded (?:the )?(?:token )?rate limit/i;
/** Azure refusing the key (or the endpoint refusing it): 401/403, or Azure's own wording. */
const AZURE_REFUSED =
  /\b401\b|\b403\b|unauthorized|forbidden|invalid subscription key|access denied due to invalid|invalid api key|incorrect api key/i;

/** "Please retry after 20 seconds" / "retry-after: 20", as Azure's 429 bodies say it. */
function azureRetryAfterMs(text: string): number | null {
  const match = text.match(/retry[ -]after:?\s*(\d{1,5})\s*(?:s\b|sec|second)?/i);
  if (!match?.[1]) return null;
  return Math.min(AZURE_RATE_LIMIT_MAX_MS, Math.max(10_000, Number(match[1]) * 1_000));
}

/**
 * A turn on an Azure OpenAI account or an OpenAI API key that failed on the API's quota or rate limit.
 * Neither has 5-hour or weekly windows, so either is a short cooldown (`window` for a rate limit, `budget` for an
 * exhausted quota), after which the account is available again: failover moves on, or stops,
 * without coming straight back to it.
 *
 * Only a failed turn is read: these patterns are broad (a status code), and a completed turn's
 * warnings can carry another service's, like an MCP server's "HTTP 429" at startup.
 */
export function detectAzureLimit(event: TurnEvent, now: Date = new Date()): LimitHit | null {
  if (event.outcome.kind !== "failed") return null;
  for (const text of notices(event, false)) {
    if (AZURE_QUOTA.test(text)) {
      return {
        kind: "budget",
        message: firstLine(text),
        resetsAt: new Date(now.getTime() + AZURE_QUOTA_MS).toISOString(),
      };
    }
    if (AZURE_RATE_LIMIT.test(text)) {
      const wait = azureRetryAfterMs(text) ?? AZURE_RATE_LIMIT_MS;
      return { kind: "window", message: firstLine(text), resetsAt: new Date(now.getTime() + wait).toISOString() };
    }
  }
  return null;
}

/**
 * A failed turn on an Azure OpenAI account that looks like its key (or endpoint) was refused. Only a
 * hint, as for `detectAzureLimit`: a 401 or 403 in the turn can still be another service's, so the
 * service asks Azure about the key before taking the account for signed out (see `confirmSignedOut`).
 */
export function detectAzureSignOut(event: TurnEvent): string | null {
  if (event.outcome.kind !== "failed") return null;
  for (const text of notices(event, false))
    if (AZURE_REFUSED.test(text) && !AZURE_RATE_LIMIT.test(text)) return firstLine(text);
  return null;
}

// --------------------------------------------------------------------------- AWS Bedrock (Claude on AWS)

/** How long a Bedrock account is set aside after throttling (`ThrottlingException`, 429, "Too many tokens"). */
export const BEDROCK_THROTTLE_MS = 60_000;
/** How long after an exceeded service quota, which usually lifts within minutes. */
export const BEDROCK_QUOTA_MS = 5 * 60_000;

const BEDROCK_QUOTA = /ServiceQuotaExceeded|service quota|quota exceeded/i;
const BEDROCK_THROTTLED = /ThrottlingException|Too many (?:tokens|requests)|\b429\b|rate (?:exceeded|limit)/i;
/**
 * Bedrock naming the model as one the account can't use: not enabled for it ("You don't have access
 * to the model with the specified model ID"), a wrong ID ("The provided model identifier is invalid")
 * or one that needs an inference profile. AWS's own wording, which no other service in a turn prints,
 * so the account is marked without asking AWS about its credentials again.
 */
const BEDROCK_MODEL_REFUSED =
  /don['’]t have access to the model with the specified model ID|provided model identifier is invalid|Invocation of model ID .{1,200} with on-demand throughput isn['’]t supported/i;
/**
 * Credentials or access refused. Only a hint: an AccessDenied or 403 can be another service's (an
 * MCP server's, a tool's), so the service checks the credentials with AWS before treating the
 * account as signed out (see `confirmSignedOut`).
 */
const BEDROCK_REFUSED =
  /AccessDeniedException|not authorized to perform|UnrecognizedClientException|InvalidSignatureException|security token included in the request is (?:invalid|expired)|ExpiredToken|Could not load (?:AWS )?credentials|SSO session|Unable to locate credentials|\b40[13]\b/i;
/**
 * How Claude Code words an API failure in its reply: "API Error: 429 …", "API Error (model): 400 …",
 * "AWS authentication failed · … · API Error: 403 …".
 */
const API_ERROR =
  /^(?:\[System Error\]\s*)?(?:API Error\b|AWS (?:authentication failed|credentials expired or invalid)\s*·)/i;

/**
 * Notices from a failed turn on Bedrock: its failure, its error rows, and Claude Code's own error
 * replies, which are those of the turn's last two replies (as the Claude detectors read, see `notices`)
 * worded as `API_ERROR`. A completed turn has none: its warnings and error rows (an MCP server's "HTTP
 * 401 Unauthorized" at startup, an AccessDenied in tool output) are other services', and an ordinary
 * reply mentioning a 429 isn't an error.
 */
function apiNotices(event: TurnEvent): string[] {
  if (event.outcome.kind !== "failed") return [];
  const found = notices(event, false);
  const timeline = event.turnId === null ? [] : event.timeline;
  let replies = 0;
  for (let index = timeline.length - 1; index >= 0 && replies < 2; index -= 1) {
    const item = timeline[index];
    if (!item) continue;
    if (isTurnPrompt(item)) break;
    if (item.type !== "assistant_message") continue;
    replies += 1;
    if (API_ERROR.test(item.text)) found.push(cut(item.text));
  }
  return found.filter(Boolean);
}

/**
 * A turn on an AWS Bedrock account that failed throttled or over a service quota (see `apiNotices`).
 * Bedrock has no 5-hour or weekly windows, so either is a short cooldown, as for Azure (see
 * `detectAzureLimit`).
 */
export function detectBedrockLimit(event: TurnEvent, now: Date = new Date()): LimitHit | null {
  for (const text of apiNotices(event)) {
    if (BEDROCK_QUOTA.test(text))
      return {
        kind: "budget",
        message: firstLine(text),
        resetsAt: new Date(now.getTime() + BEDROCK_QUOTA_MS).toISOString(),
      };
    if (BEDROCK_THROTTLED.test(text))
      return {
        kind: "window",
        message: firstLine(text),
        resetsAt: new Date(now.getTime() + BEDROCK_THROTTLE_MS).toISOString(),
      };
  }
  return null;
}

/**
 * A turn on an AWS Bedrock account that failed because its credentials, access or model were refused
 * (see `apiNotices`): what AWS said, and whether it named the model (`model`), which needs no check of
 * the credentials.
 */
export function detectBedrockRefusal(event: TurnEvent): { message: string; model: boolean } | null {
  const texts = apiNotices(event).filter((text) => !BEDROCK_THROTTLED.test(text) && !BEDROCK_QUOTA.test(text));
  for (const text of texts) if (BEDROCK_MODEL_REFUSED.test(text)) return { message: firstLine(text), model: true };
  for (const text of texts) if (BEDROCK_REFUSED.test(text)) return { message: firstLine(text), model: false };
  return null;
}

/**
 * Claude Code's words when the requested model isn't offered in the account's region: "The
 * model eu.anthropic.claude-sonnet-4-5-20250929-v1:0 is not available on your bedrock deployment. Try
 * --model to switch to …". It says so for a model alias (`sonnet`) whose built-in Bedrock default is
 * older than what the region has, so only that model is out, not the account.
 */
const BEDROCK_MODEL_UNAVAILABLE = /^The model (\S{1,200}) is not available on your bedrock deployment\b/i;

/**
 * A turn on an AWS Bedrock account whose model Claude Code found missing in the account's region (see
 * `BEDROCK_MODEL_UNAVAILABLE`), and the model it named. Read like Claude's notices: the failure,
 * error rows and the last two replies, of a failed or completed turn. The wording is Claude Code's
 * own, anchored at the start, so no other service's message or ordinary reply matches.
 */
export function detectBedrockModelUnavailable(event: TurnEvent): { message: string; model: string } | null {
  for (const text of notices(event, true)) {
    const line = firstLine(text);
    const match = line.match(BEDROCK_MODEL_UNAVAILABLE);
    if (match?.[1]) return { message: line, model: match[1] };
  }
  return null;
}

// --------------------------------------------------------------------------- reset times

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * "· resets 3pm (Asia/Kolkata)", "· resets 3:30pm (America/New_York)", "· resets Mon 12:00am",
 * "· resets Sep 25, 3pm (Europe/Berlin)" ("Sep 25 at 3pm" where the CLI's ICU is newer), or the
 * legacy "|1790150000" epoch. A reset in the next calendar year also carries the year
 * ("Jan 2, 2027"). A gateway's cap gives a day, which starts at 00:00 UTC ("· resets Dec 1",
 * "resets 2026-08-09 00:00 UTC", "resets on November 1 at 00:00 UTC").
 */
export function parseClaudeReset(text: string, now: Date): string | null {
  const epoch = text.match(/usage limit reached\|(\d{9,})/i);
  if (epoch?.[1]) {
    // The legacy wire unit is epoch seconds. A millisecond-scale (or otherwise implausible)
    // value scaled by 1000 lands in year 33658+, limiting the account for good: read as unknown.
    const at = new Date(Number(epoch[1]) * 1000);
    const year = Number.isFinite(at.getTime()) ? at.getUTCFullYear() : Number.NaN;
    return year >= 2000 && year <= 2100 ? at.toJSON() : null;
  }
  const dated = text.match(/resets\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s*UTC\b/i);
  if (dated) {
    const at = new Date(`${dated[1]}T${dated[2]}Z`);
    return Number.isFinite(at.getTime()) ? at.toJSON() : null;
  }
  const weekly = text.match(
    /resets\s+(sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?,?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?(?:\s*\(([^)]+)\))?/i,
  );
  if (weekly) {
    const [, day = "", hour, minute, meridiem, zone] = weekly;
    return nextOccurrence({ hour, minute, meridiem, zone, weekday: WEEKDAYS.indexOf(day.toLowerCase()) }, now);
  }
  const match = text.match(
    /resets\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?(?:\s*\(([^)]+)\))?/i,
  );
  if (match) return nextOccurrence(clockTime(match), now);
  const day = text.match(
    /resets\s+(?:on\s+)?([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:\s+at\s+00:00\s+UTC)?(?=\s*(?:·|\.|$))/i,
  );
  return day
    ? nextOccurrence({ month: day[1], day: day[2], year: day[3], hour: "12", meridiem: "a", zone: "UTC" }, now)
    : null;
}

/** "try again at 3:45 PM" or "try again at Sep 24th, 2026 3:45 PM", in the daemon's local time. */
export function parseCodexReset(text: string, now: Date): string | null {
  const match = text.match(
    /try again at\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4})\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?/i,
  );
  return match ? nextOccurrence(clockTime(match), now) : null;
}

/**
 * How long after its reset a notice still means that reset, not the next day's or year's. Notices give
 * the time to the minute, so a limit hit as its window ends names a time just past.
 */
const NOTICE_GRACE_MS = 60_000;

function zonedInstant(wall: number, now: number, clock?: Intl.DateTimeFormat): number {
  const before = wall - (localMinute(clock, wall - DAY_MS) - (wall - DAY_MS));
  const after = wall - (localMinute(clock, wall + DAY_MS) - (wall + DAY_MS));
  if (before === after) return before;
  const early = Math.min(before, after);
  const late = Math.max(before, after);
  // In a gap, move forward by the offset change. In a fold, use the next matching instant.
  if (localMinute(clock, early) !== wall) return late;
  return early < now - NOTICE_GRACE_MS && localMinute(clock, late) === wall ? late : early;
}

/** A notice's time as written: on a date, a weekday or, with neither, the next day it comes round. */
interface ClockTime {
  month?: string;
  day?: string;
  year?: string;
  /** 0 (Sunday) to 6. */
  weekday?: number;
  hour?: string;
  minute?: string;
  meridiem?: string;
  zone?: string;
}

function clockTime([, month, day, year, hour, minute, meridiem, zone]: RegExpMatchArray): ClockTime {
  return { month, day, year, hour, minute, meridiem, zone };
}

function nextOccurrence(time: ClockTime, now: Date): string | null {
  const { month: monthName, day: dayText, year: yearText, weekday, hour: hourText, minute: minuteText } = time;
  const { meridiem, zone } = time;
  const hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const hour24 = (hour % 12) + (meridiem?.toLowerCase() === "p" ? 12 : 0);
  let clock: Intl.DateTimeFormat | undefined;
  try {
    if (zone?.trim()) clock = localClock(zone.trim());
  } catch {
    // An unknown zone falls back to the daemon's clock.
  }
  const instant = now.getTime();
  const today = new Date(localMinute(clock, instant));
  const year = yearText ? Number(yearText) : today.getUTCFullYear();
  const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : today.getUTCMonth();
  const ahead = weekday === undefined ? 0 : (weekday - today.getUTCDay() + 7) % 7;
  const day = dayText ? Number(dayText) : today.getUTCDate() + ahead;
  const wall = Date.UTC(year, month, day, hour24, minute);
  if (dayText && new Date(wall).getUTCMonth() !== month) return null;
  const at = zonedInstant(wall, instant, clock);
  if (yearText || at >= instant - NOTICE_GRACE_MS) return new Date(at).toJSON();
  const next = dayText
    ? Date.UTC(year + 1, month, day, hour24, minute)
    : wall + (weekday === undefined ? 1 : 7) * DAY_MS;
  if (dayText && new Date(next).getUTCMonth() !== month) return null;
  return new Date(zonedInstant(next, instant, clock)).toJSON();
}
