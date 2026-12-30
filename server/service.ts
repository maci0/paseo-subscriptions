import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  PluginBeforeRequests,
  PluginHookContext,
  PluginHookEvents,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { codexFastDeadline, codexFastLive } from "../shared/codex-fast-date";
import {
  capsAccount,
  holdsApiKey,
  limitedModelPick,
  limitedPick,
  modelsError,
  shownAccounts,
  usesApiKey,
  windowScope,
} from "../shared/format";
import {
  ACCOUNT_METADATA_KEY,
  type AccountView,
  type ActivityEvent,
  AGENT_METADATA_KEY,
  type AgentRoute,
  ANTHROPIC_API,
  type ApiKeyKind,
  type ApiPrice,
  type ApiSummary,
  ApiSummarySchema,
  type AzureSummary,
  type BackupSummary,
  type BedrockModels,
  type BedrockSource,
  type BedrockSummary,
  type Billing,
  CODEX_FAST_METADATA_KEY,
  type Egress,
  FAMILIES,
  FAMILY_LABEL,
  type Family,
  HAND_OFF,
  HANDOFF_ACCOUNT_METADATA_KEY,
  isAzureAccount,
  isBedrockAccount,
  type LoginMethod,
  type LoginView,
  OPENAI_API_IDENTITY,
  OPENCODE_LABEL,
  OPENCODE_PROVIDER,
  OPTIONAL,
  OTHER_FAMILY,
  type Plan,
  type StateView,
  type TrafficSwitches,
  type Usage,
  type UsageWindow,
} from "../shared/model";
import { DEFAULT_PREFERENCES, effectiveModelFallbacks, type Preferences } from "../shared/preferences";
import { asRecord } from "../shared/record";
import type { RedeemResult, ReopenSummary, saveVertex } from "../shared/rpc";
import { capitalizeFirst, capText, fold, keyHint, lowerFirst, nfc, redactPersonalData, truncate } from "../shared/text";
import { type ForkDelivery, SWITCH_ROW_KIND, SWITCH_ROW_VERSION, type SwitchRow } from "../shared/timeline";
import {
  type AgentTimelineItem,
  applyEnv,
  type FamilyAdapter,
  type Identity,
  type LimitHit,
  type LimitKind,
  type LoginHandle,
  missingAdapter,
  type ProxyState,
  type RedeemReply,
  type TurnEvent,
  type UsageRead,
} from "./providers/adapter";
import {
  antigravityConversationId,
  copyAntigravityConversation,
  normalizeAntigravityGatewayUrl,
} from "./providers/antigravity";
import {
  azureIdentity,
  azureSummary,
  checkAzureKey,
  findRollout,
  normalizeAzureEndpoint,
  readAzureAccount,
  readRollout,
  writeAzureAccount,
} from "./providers/azure";
import {
  type BedrockAccount,
  type BedrockCheck,
  type BedrockHost,
  bedrockIdentity,
  bedrockSummary,
  findClaudeSession,
  HOST_AWS,
  normalizeRegion,
  type RegionSource,
  readBedrockAccount,
  readClaudeSessionAndSubagents,
  writeBedrockAccount,
} from "./providers/bedrock";
import { claudeCliCredentialConflict } from "./providers/claude";
import { canUseCodexFast, codexFastChoice, standardSpeed, syncCodexSpeed } from "./providers/codex-fast";
import {
  CODEX_WORKLOAD_IDENTITY_ENV,
  claudeCliFolderEnv,
  claudeMainDirs,
  claudeMainEnvs,
  claudeMainOf,
  claudeMainsSupported,
  FamilyResolver,
  setAccountHomes,
  setClaudeMains,
} from "./providers/families";
import {
  detectAzureLimit,
  detectAzureSignOut,
  detectBedrockLimit,
  detectBedrockModelUnavailable,
  detectBedrockRefusal,
  detectOpenAiKeyRefusal,
  lastTurn,
  turnRows,
} from "./providers/limits";
import { checkVertexFile, readVertexFile, vertexEnv, vertexModels } from "./providers/vertex";
import { vertexClientEnv } from "./providers/vertex-clients";
import {
  accountEmail,
  isOtherIdentity,
  openClaim,
  sameAccountIdentity,
  sameSubscription,
  withoutWorkspace,
} from "./routing/account-identity";
import {
  codexHandoffMode,
  encryptedResumeFailure,
  sameWorkspace,
  turnFailedText,
} from "./routing/codex-same-conversation";
import {
  type Agent,
  CodexContinuations,
  fitInstructions,
  MESSAGE_PREFIX,
  matchesTransfer,
  ready,
  sentDigestOf,
  snapshot,
  transferMarker,
  waitForCreated,
  waitForSource,
} from "./routing/continuations";
import {
  buildTranscript,
  type Continuation,
  continuationPrompt,
  continuedFrom,
  continuedTitle,
  continueInNewAgent,
  PARENT_LABEL,
  promptInstruction,
  updatePrompt,
} from "./routing/handoff";
import type { AgentChanges } from "./routing/agent-changes";
import { equivalentMode, withinMode } from "./routing/modes";
import { reopenSession, type SessionReopen } from "./routing/reopen";
import {
  chooseAccount,
  chooseCodexAccount,
  CodexModelUnavailable,
  headroomScore,
  mostAvailable,
  type Pacing,
  PENDING_MS,
  paceScore,
  paceView,
  type RouteDecision,
  type RouteInput,
  weeklyRoomScore,
  withBankedReset,
} from "./routing/selection";
import { SwitchGuard } from "./routing/switch-guard";
import { readUpdates, UnresolvableEpochError } from "./routing/timeline";
import type { BackgroundJob, MoveBeforeLimitReason, MoveBeforeLimitResult } from "./rpc-move";
import { deadline } from "./runtime/deadline";
import { canSignInWithBrowser } from "./runtime/machine";
import { readMainProxy } from "./runtime/main-proxy";
import { isAzureHome, isBedrockHome } from "./storage/account-files";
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
  scopeCoversModel,
} from "./storage/eligibility";
import {
  claudeMainHome,
  claudeMainSignedIn,
  claudeMainsOnDisk,
  codexSessionsShared,
  crossesInheritedProxy,
  hasClaudeMainHome,
  isAccountHome,
  moveHome,
  normalizeBaseUrl,
  plainHttp,
  prepareClaudeHome,
  prepareClaudeMainHome,
  prepareVertexClaudeHome,
  pruneClaudeMainHomes,
  purgeHomeTrash,
  readPiAccount,
  readPiAccountForAgents,
  removeHome,
  sentInTheClear,
  setShareMcpSignIns,
} from "./storage/homes";
import { forgetSyncs } from "./storage/sync-state";
import { KeyedMutex, listDirectoryNames, Mutex } from "./storage/json-file";
import { type LauncherAccount, type LauncherKind, launcherNames, writeLaunchers } from "./storage/launchers";
import {
  dataDir,
  homesDir,
  inHomesDir,
  isOwnHome,
  launcherDir,
  paseoBin,
  piLauncherDir,
  reachesCliHome,
  samePath,
  shownPath,
} from "./storage/paths";
import {
  chooseHomesDir,
  chooseImportedHome,
  chooseImportedPiHome,
  homesDirFor,
  PLACED,
  type PlacedFamily,
  placeFor,
} from "./storage/placement";
import { providerEnv } from "./storage/provider-config";
import { maskProxy, normalizeProxy } from "./storage/proxy-env";
import { describeError, maskProxyInText, redactIdentityIds } from "./storage/redact";
import {
  ALL_SOURCES,
  accountsOf,
  type Binding,
  type Cleanup,
  type ContinuationChain,
  type ConversationMemberPin,
  defaultAccount,
  findAccount,
  type LiveSession,
  MAIN_ACCOUNT_ID,
  type Move,
  mainAccount,
  type NextAgentPick,
  type OpenCodeFork,
  StateStore,
  type StoredAccount,
  type StoredState,
  type TimelineMark,
} from "./storage/state";
import { type ApiUsageFile, ApiUsageStore, currentMonth, planView } from "./usage/api-usage";
import { recordHistory, usageView } from "./usage/history";
import {
  elapsedMs,
  loadReadings,
  mergeUsage,
  pastReset,
  retryDelayMs,
  saveReadings,
  showLimit,
  withinTtl,
} from "./usage/readings";
import { fiveHourWindow } from "./usage/windows";

type PaseoApi = PluginHookContext["paseo"];
type TurnEnded = PluginHookEvents["agent.turn.after"];

const PROVIDER_NAME: Record<Family, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  grok: "Grok Build",
  antigravity: "Antigravity",
  muse: "Muse Code",
};
/** Usage polling intervals for active, default and other accounts. Adapters space reads further. */
const USAGE_BUSY_MS = 60_000;
const USAGE_DEFAULT_MS = 5 * 60_000;
const USAGE_IDLE_MS = 20 * 60_000;
/** Per-account minimum interval for slow background sign-in renewals. Explicit refreshes (↻) are exempt. */
const RENEW_LOGIN_MS = 30 * 60_000;
/** Account activity lasts this long after any agent starts or ends a turn. */
const ACTIVE_WINDOW_MS = 15 * 60_000;
const UPKEEP_MS = 30_000;
/** How often homes past their week in the trash are deleted, besides whenever one is trashed. */
const TRASH_PURGE_MS = 24 * 60 * 60_000;
const IDENTITY_MS = 30 * 60_000;
/**
 * Delay before re-reading a signed-in account that reads as signed out. Processes on a home share
 * its token, so a reading taken while another renews it can briefly say signed out; a sign-out
 * stands only when a second reading agrees.
 */
const SIGN_OUT_RECHECK_MS = 10_000;
const AVAILABILITY_MS = 10 * 60_000;
/** Assumed length of a window limit whose reset time couldn't be read. */
const WINDOW_LIMIT_MS = 60 * 60_000;
/** Budget limits (spend caps, credits) don't show in usage; retry after this long. */
const BUDGET_LIMIT_MS = 3 * 60 * 60_000;
/** A limit a turn just hit isn't second-guessed by usage readings for this long. */
const LIMIT_TRUST_MS = 15 * 60_000;
const LOGIN_TTL_MS = 15 * 60_000;
const LOGIN_GRACE_MS = 3_000;
/** Turn-end digests kept per agent (`endedTurns`): far more than hooks are redelivered within a turn. */
const ENDED_TURNS_KEPT = 16;
const REMOVED_WHILE_SIGNING_IN = "That account was removed while you were signing in, so it wasn't added back.";
const PRUNE_MS = 10 * 60_000;
/** Most agents one pruning pass looks up by ID (a page of Paseo's list); the rest wait for a later pass. */
const PRUNE_LOOKUPS = 200;
/**
 * An agent Paseo has but doesn't list as open (archived, say) isn't looked up again for this long
 * unless it's listed in between: a host can keep tens of thousands of archived agents.
 */
const PRUNE_RECHECK_MS = 24 * 60 * 60_000;
/** Upkeeps Paseo may fail to say what became of an agent before its earlier run's session record is left as it is. */
const ENDED_TRIES = 3;
/** Failed home sign-out or sign-in check passes allowed before cleanup gives up. */
const CLEANUP_TRIES = 3;
/** After a reset, limit notices from turns that were already running are stale. */
const RESET_GRACE_MS = 5 * 60_000;
/** A banked reset the provider wouldn't spend isn't counted on for this long, whatever readings show. */
const RESET_REFUSED_MS = 30 * 60_000;
const AGENT_LIST_MS = 3_000;
/** One still being read is shared for this long, so a request Paseo never answers holds up no later one. */
const AGENT_LIST_WAIT_MS = 10_000;
/** Cache availability for the state view because each read probes every provider. */
const OPENCODE_AVAILABLE_MS = 60_000;
/** Default-change wait for in-flight routes to record session accounts. */
const ROUTING_WAIT_MS = 5_000;
/** Turn-end timeout for Paseo timeline paging. The SDK waits 60 s. */
const TURN_READ_MS = 10_000;
/** An agent whose move to an account didn't land isn't moved there again for this long. */
const ALIGN_RETRY_MS = 30 * 60_000;
/** Wait before the first failover reload retry, doubling before each later retry. */
const FAILOVER_RELOAD_WAIT_MS = 15_000;
/**
 * Just after a turn starts or ends, or the user sends a message, alignment leaves the agent alone:
 * failover and waiting switches own it, and a reload would cancel a turn about to start.
 */
const TURN_SETTLE_MS = 60_000;
/**
 * An agent idle this long has no warm prompt cache on any account (Anthropic keeps one 5 minutes,
 * or an hour), so moving it costs its next turn nothing extra. A pacing move only takes these.
 */
const CACHE_COLD_MS = 60 * 60_000;
/** Maximum agents moved per pacing pass. The next live reading starts another if pacing still applies. */
const PACING_MOVES_PER_PASS = 3;
/** Pacing skips agents idle longer than this. */
const PACING_MOVE_MAX_IDLE_MS = 24 * 60 * 60_000;
/**
 * How long an RPC that moves agents or spends a reset waits for that before answering, since Paseo
 * gives up on an RPC after 30 s. The work continues, and timeline notes and the state say how it went.
 */
const REPLY_WAIT_MS = 20_000;
/** Manual usage refresh timeout. Sign-in renewal can take a minute. */
const USAGE_REPLY_MS = 15_000;
/**
 * How often to check the address each Claude and Pi account's requests come from, besides once the
 * daemon starts and when its proxy changes. Each check is a request Anthropic's edge sees without a key.
 */
const EGRESS_MS = 30 * 60_000;
/** Delay home moves after routing because the session may still be starting. */
const ROUTED_SETTLE_MS = 30_000;
/** Recheck immovable homes after this delay (see `FamilyAdapter.homeStays`). */
const HOME_STAYS_MS = 30 * 60_000;

interface LoginSession {
  id: string;
  family: Family;
  /** Existing account being signed back in. */
  accountId: string | null;
  /** CLI credential home. Null for the CLI login. */
  home: string | null;
  handle: LoginHandle | null;
  view: LoginView;
  finishedAt: number | null;
  /** The account is being written to the registry: its home is in use until that finishes. */
  saving: boolean;
  /** Signing the account in for this provider-owned config folder (`startLogin`). */
  scope?: string;
}

/** A move of an account's home under way; once `committed`, the account uses `to`. */
interface HomeMove {
  from: string;
  to: string;
  committed: boolean;
}

/** Move deferred for intervening work on the home (see `moveAccountHome`). */
class MoveGaveWay extends Error {}

/** Where the registry keeps the folder each family's added accounts' homes are kept in. */
const HOMES_KEY = { claude: "claudeHomes", pi: "piHomes" } as const satisfies Record<PlacedFamily, keyof StoredState>;

interface AgentInfo {
  id: string;
  provider: string;
  workspaceId: string | null;
  status: string;
  /** A turn is running now. Unlike `hasPendingTurn`, not one still queued. */
  inTurn: boolean;
  hasPendingTurn: boolean;
  archived: boolean;
  /** Conversation started, so Codex reasoning is already account-bound. */
  hasHistory: boolean;
  title: string | null;
  parentId: string | null;
  asking: boolean;
  /** When the user last sent it a message (ms), or 0. */
  lastMessageAt: number;
  /** When Paseo last changed the agent (ms), or 0. */
  updatedAt: number;
  /** Shells and monitors left running after the turn. Reload cancels them. */
  backgroundWork: number;
  waitingOn: number;
  /** Metadata includes the agent's ID (see `AGENT_METADATA_KEY`). */
  named: boolean;
  /** Model reported by Paseo, if available, for model-specific window limits. */
  model: string | null;
  managedFast: boolean;
}

/** Background-work count off a Paseo snapshot: finite and floored, else 0. Feeds the placeholder fill in `describeWork`. */
function backgroundWorkCount(agent: unknown): number {
  const count = (agent as { backgroundWork?: { count?: unknown } } | null)?.backgroundWork?.count;
  return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

/** Most unnamed placeholders `describeWork` fills in for a host reporting an implausible count. */
const MAX_BACKGROUND_WORK_PLACEHOLDERS = 100;

type OpenCodeCreateConfig = NonNullable<NonNullable<OpenCodeFork["pending"]>["config"]>;

/** New or existing continuation and destination reported in the row, or `skipped` with the reason nothing started. */
type ForkOutcome =
  | {
      fork: Continuation;
      to: string;
      toFamily: Family | null;
      toProvider: string | null;
      delivery: ForkDelivery;
      detail?: string;
    }
  | { skipped: string };

const MOVE_LOST = "Paseo Subscriptions restarted before the move was made.";

/** A timeline row's fields for work that carries on nowhere else. */
const NOT_CONTINUED = { continued: false, continuedIn: null, toFamily: null, toProvider: null } as const;

const UP_TO_DATE_DETAIL = "No update was sent: the OpenCode continuation already has everything from this agent.";
/** Canonical pages one receipt search may read before it stops, uncertain. */
const RECEIPT_PAGES = 10;
const FOUND_DETAIL =
  "Found the existing OpenCode continuation, but couldn't tell what it has already received. Nothing was sent; open that chat to inspect it against this agent's latest instructions.";
const HISTORY_GAP_DETAIL =
  "Paseo Subscriptions couldn't read this agent's handoff history, so it can't prove what the continuation has. Nothing was sent; check both chats.";
const uncertainDetail = (title: string, messageId: string): string =>
  `The last handoff to “${title}” couldn't be confirmed (transfer ${messageId}). Open that chat before retrying; Paseo Subscriptions won't send it a second copy. To continue in a new chat instead, archive that one.`;
const alreadyContinued = (title: string): string =>
  `This agent was already continued in “${title}”. Nothing was started; carry on in that chat.`;
/** Longest title, and most agents, a removal refusal names. */
const AGENT_TITLE_MAX = 80;
const AGENT_LINES_MAX = 10;
/** An agent on a line of its own: its title on one line, bounded (or as untitled), and its full ID. */
const agentLine = (agent: Pick<AgentInfo, "id" | "title">): string => {
  const title = agent.title?.replace(/\s+/g, " ").trim() ?? "";
  const shown = title.length > AGENT_TITLE_MAX ? `${title.slice(0, AGENT_TITLE_MAX - 1).trimEnd()}…` : title;
  return `• ${shown ? `“${shown}”` : "Untitled agent"} (${agent.id})`;
};
const agentLines = (agents: readonly Pick<AgentInfo, "id" | "title">[]): string => {
  const lines = agents.slice(0, AGENT_LINES_MAX).map(agentLine);
  if (agents.length > AGENT_LINES_MAX) lines.push(`• and ${agents.length - AGENT_LINES_MAX} more`);
  return lines.join("\n");
};
function atWork(agent: AgentInfo): string | null {
  if (busy(agent)) return "it's working right now";
  if (agent.asking) return "it's waiting for your permission";
  if (hasBackgroundWork(agent)) return "it has background work still running";
  if (agent.waitingOn > 0) return "it's waiting on agents it started or follows";
  return null;
}
const SUBAGENTS_OPEN = "its sub-agents are still open, and Paseo would archive them with it";
function heldRefusal(
  account: StoredAccount,
  held: readonly AgentInfo[],
  archived = 0,
  leftAlone: ReadonlyMap<string, string> = new Map(),
): string {
  const one = held.length === 1;
  const done = archived > 0 ? `Archived ${archived} conversation${archived === 1 ? "" : "s"}. ` : "";
  const shown = held
    .slice(0, AGENT_LINES_MAX)
    .map((agent) => `${agentLine(agent)}${leftAlone.has(agent.id) ? `: ${leftAlone.get(agent.id)}` : ""}`);
  if (held.length > AGENT_LINES_MAX) shown.push(`• and ${held.length - AGENT_LINES_MAX} more`);
  const elsewhere = HAND_OFF[account.family]
    ? ` To keep working on ${one ? "it" : "one"}, pick another account from its account button first: it carries on in a new tab there, and its old tab still needs archiving.`
    : "";
  return `${done}${held.length} ${FAMILY_LABEL[account.family]} conversation${one ? "" : "s"} still ${one ? "runs" : "run"} on ${account.label} and can't move to another account:\n${shown.join("\n")}\nArchive ${
    one ? "it" : "them"
  } (the work stays in your files), then remove ${account.label}.${elsewhere}`;
}
const MOVED_REFUSAL =
  "The existing OpenCode continuation moved, is working or is waiting for permission. Check that chat before retrying.";
const MODE_REFUSAL =
  "This agent's mode changed since the OpenCode continuation was set up. Nothing was sent; check both chats before retrying.";
const HOLD_REFUSAL =
  "Paseo Subscriptions' record of what it sent to OpenCode for this agent is damaged or incomplete, so it can't tell whether a continuation already has this work. Nothing was sent. Check this agent's OpenCode chats; to start a new continuation anyway, choose Continue on OpenCode again.";
const SOURCE_BUSY_REFUSAL =
  "This agent is working or waiting for permission. Wait for it to stop, then continue it elsewhere.";
const IN_USE_REFUSAL = "This agent was used or archived after it hit its limit.";
const NEWER_REFUSAL =
  "This agent received a newer message while Paseo Subscriptions prepared the handoff. Nothing was sent; try again.";

/** Timeline row types the handoff keeps; a Set so `meaningful` does no per-entry array scan. */
const MEANINGFUL_TYPES = new Set(["user_message", "assistant_message", "tool_call", "todo"]);

/** Handoff conversation excluding plugin rows and Paseo Subscriptions' handoff prompts. */
function meaningful<T extends { item: AgentTimelineItem }>(entries: readonly T[]): T[] {
  return entries.filter(
    (entry) =>
      MEANINGFUL_TYPES.has(entry.item.type) &&
      !(entry.item.type === "user_message" && entry.item.clientMessageId?.startsWith(MESSAGE_PREFIX)),
  );
}

/** The modes Paseo lists for the source's provider, then for the target's. */
function modesOf(paseo: PaseoApi, source: string, target: string) {
  const list = async (provider: string) => (await paseo.providers.listModes(provider)).modes ?? [];
  return Promise.all([list(source), list(target)]);
}

const noModeDetail = (
  target: string,
  modes: ReadonlyArray<{ id: string; label: string }>,
  currentId: string | null | undefined,
): string => {
  const current = modes.find((mode) => mode.id === currentId)?.label;
  return `${target} has no mode as careful as this agent's${current ? ` (“${current}”)` : ""}, so Paseo Subscriptions didn't continue it there.`;
};

/** Human-readable fork reference using the title or, if absent, the known agent ID. */
const forkRef = (fork: { id: string; title?: string | null }): string =>
  fork.title?.trim() ? fork.title : `${OPENCODE_LABEL} agent ${fork.id}`;

/** Compare OpenCode create requests to Paseo ignoring only the prompt's reason. */
function sameCreate(reserved: OpenCodeCreateConfig | undefined, next: OpenCodeCreateConfig): boolean {
  const keys = ["provider", "modeId", "thinkingOptionId", "workspaceId", "cwd", "parentId", "title"] as const;
  return reserved !== undefined && keys.every((key) => (reserved[key] ?? null) === (next[key] ?? null));
}

/**
 * The same place for a fork on another provider: the same workspace, or the same directory when
 * neither sits in one. (`samePlace` also demands the same provider, which a fork never shares.)
 */
function sameForkPlace(left: Agent, right: Agent): boolean {
  if (left.workspaceId !== right.workspaceId) return false;
  return Boolean(left.workspaceId) || left.cwd === right.cwd;
}

/** `unchecked`: Paseo couldn't say how the agent was doing, so it wasn't reloaded at all. */
type ReopenResult =
  | { outcome: "reopened"; speedError?: string; sameConversation?: true }
  | { outcome: "deferred" | "closed" }
  | { outcome: "failed"; error: string; timedOut: boolean; unchecked?: boolean };
/**
 * A move left for the end of the agent's turn: its timeline note, and whether nobody asked for it
 * (alignment), so it also waits for background work when it's finished (see `reopenAgent`).
 */
interface Deferred {
  row: SwitchRow | null;
  unattended: boolean;
  /** Moves a ChatGPT thread itself (see `keptSameConversation`, `revertSameConversation`). */
  sameConversation?: boolean;
  /** It waits until then: its last reload didn't land. */
  notBefore?: number;
}
/** Sessions opened during reload and what the first recorded and replaced. */
interface Reload {
  opens: number;
  opened?: { replaced: LiveSession | undefined; wrote: LiveSession };
}
interface Placement {
  rotation?: Family;
  accountId: string;
  at: number;
}
/** Interactive routing record, reverted if the session opens without it (see `onSessionOpen`). */
interface Opening {
  startedAt: number;
  session?: LiveSession;
  /** A thread pin or one-time binding it wrote, and the binding it replaced. */
  pin?: { wrote: Binding; replaced: Binding | undefined };
  nextPick?: { family: Family; value: NextAgentPick };
  placement?: Placement;
  /** The family is unavailable or no account can take the session. */
  unavailable?: boolean;
  /** The move waiting when the session was recorded. The session carries it out, but not one asked for since. */
  superseded?: Deferred;
}

/** Ignore a late turn or reading after a login or API profile changed in the same slot. */
function matchingAccount(state: StoredState, seen: StoredAccount): StoredAccount | undefined {
  const account = findAccount(state, seen.id);
  return account && (account.identity === seen.identity || sameAccountIdentity(account.family, account, seen))
    ? account
    : undefined;
}

/** When a limit ends, by the notice or, without a time in it, the assumed length of its kind. */
function limitUntil(hit: LimitHit, now: number): string {
  return hit.resetsAt ?? new Date(now + (hit.kind === "budget" ? BUDGET_LIMIT_MS : WINDOW_LIMIT_MS)).toISOString();
}

function latestReset(windows: readonly UsageWindow[], now: number): string | null {
  let latest: string | null = null;
  let end = now;
  for (const window of windows) {
    if (!window.resetsAt) continue;
    const at = Date.parse(window.resetsAt);
    if (at > end) {
      latest = window.resetsAt;
      end = at;
    }
  }
  return latest;
}

/**
 * Whether a reading's limit goes in place of the account's: it has none, or an earlier reading set it and the
 * end differs. Providers give the same end a few seconds apart, so one up to a minute earlier is the same.
 */
function replacesReading(account: StoredAccount, until: string, now: number): boolean {
  if (!isLimited(account, now)) return true;
  const later = Date.parse(until) - Date.parse(account.limitedUntil ?? "");
  return account.limitSource === "reading" && account.limitKind === "window" && (later > 0 || later < -60_000);
}

/** Why a turn stopped. `startedAt`: when that turn began, if it was noted (see `predatesReset`). */
type Problem = { kind: "limit"; hit: LimitHit; startedAt: number | undefined } | { kind: "signed_out" };

/** An agent whose turn stopped on `account`, as failover's steps share it. `base`: its row so far. */
interface StoppedTurn {
  paseo: PaseoApi;
  agentId: string;
  family: Family;
  account: StoredAccount;
  endedAt: number;
  now: number;
  base: Omit<SwitchRow, "to" | "reason" | "outcome">;
}

/** Shown on a former Cursor account's card until it signs in to Grok (see `mergeCursorAccounts`). */
const CURSOR_MERGED_NOTE = "Cursor accounts are Grok accounts now. Sign in with Grok to use this account.";

/** Why an agent of a provider without hand-off (see `HAND_OFF`) can't move to another account. */
function stays(family: Family, on: string | null): string {
  return `${FAMILY_LABEL[family]} conversations stay on the account they started on${on ? ` (${on})` : ""}. Start a new agent to use another account; new agents follow your pick and the default.`;
}

type ConversationSwitch = { reason: "manual" } | { reason: "limit"; message: string; endedAt: number };
/** What the registry says of a thread's account: its binding, and its entries in continuations. */
interface ThreadPin {
  binding: Binding;
  members: ConversationMemberPin[];
}

/** A thread's own move from `account` to `next`, with what the registry said of it before. */
interface SameConversationSwitch {
  paseo: PaseoApi;
  agentId: string;
  account: StoredAccount;
  next: StoredAccount;
  base: Omit<SwitchRow, "to" | "reason" | "outcome">;
  move: ConversationSwitch;
  previous: ThreadPin;
}

/**
 * Whether the agent has a session open. One whose last turn failed ("error": an API key out of
 * credit, say) still does, and its next message goes to that session as it is, so it's moved like an
 * idle one: by a reload.
 */
function isLive(status: string): boolean {
  return status === "idle" || status === "error" || status === "running" || status === "initializing";
}

/** Open and between turns: idle, or stopped by a failed turn. */
function settled(status: string): boolean {
  return status === "idle" || status === "error";
}

function emptySummary(): ReopenSummary {
  return { reopened: [], deferred: [], failed: [], pending: [], continuedIn: null };
}

/** In a turn (or starting one), which a reload would cancel. Every move waits for it. */
function busy(agent: AgentInfo): boolean {
  return agent.hasPendingTurn || agent.status === "running" || agent.status === "initializing";
}

/**
 * Between turns with background work still running (shells or monitors left after a turn), which a
 * reload would also cancel. Only moves nobody asked for wait for it: a dev server can run for hours,
 * so failover at a limit and switches the user makes go ahead.
 */
function hasBackgroundWork(agent: AgentInfo): boolean {
  return agent.backgroundWork > 0;
}

/** Retry unchanged when the agent or Paseo Subscriptions is busy and the request is valid. */
const RETRYABLE_MOVE_REASONS: ReadonlySet<MoveBeforeLimitReason | null> = new Set([
  "busy_turn",
  "background_work",
  "switch_guard",
  "in_progress",
  "reload_failed",
]);

type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
/** One item of Paseo's background-work list. */
type ListedWork = Awaited<ReturnType<AgentHandle["backgroundWork"]["list"]>>[number];

/**
 * Work the daemon itself runs for an agent, by the id prefix Paseo gives it: its own jobs (`daemon:`)
 * and heartbeats (`heartbeat:`). It outlives a reopen.
 */
const DAEMON_WORK_PREFIXES = ["daemon:", "heartbeat:"];

function daemonOwned(item: ListedWork): boolean {
  return DAEMON_WORK_PREFIXES.some((prefix) => item.id.startsWith(prefix));
}

/** Background work lost on reopen, excluding daemon jobs. Null if Paseo cannot list it. */
async function workAReopenEnds(paseo: PaseoApi, agentId: string): Promise<ListedWork[] | null> {
  try {
    const items = await paseo.agents.ref(agentId).backgroundWork.list({ timeout: 5_000 });
    return items.filter((item) => !daemonOwned(item));
  } catch (error) {
    // Null here means "couldn't tell", and the caller still warns about background work; log why
    // so the two are distinguishable in the daemon log.
    log(`could not list background work for ${agentId}`, error);
    return null;
  }
}

/** The jobs as the caller reads them; unnamed ones fill up to the count Paseo reported. */
function describeWork(listed: ListedWork[] | null, count: number): BackgroundJob[] {
  const jobs: BackgroundJob[] = (listed ?? []).map(describeJob);
  // Bounded: `count` is sanitized at the snapshot boundary (`backgroundWorkCount`), and the cap
  // keeps a host that reports an implausible count from padding an unbounded placeholder list.
  const placeholders = Math.min(count, MAX_BACKGROUND_WORK_PLACEHOLDERS) - jobs.length;
  for (let index = 0; listed === null && index < placeholders; index += 1)
    jobs.push({ kind: "other", description: null, command: null });
  return jobs;
}

function describeJob(item: ListedWork): BackgroundJob {
  return { kind: item.kind, description: item.description, command: item.command ?? null };
}

/** Longest a single stop of background work is waited for. */
const STOP_WORK_MS = 10_000;
/** Time kept back for the reload itself when stopping background work before a move. */
const RELOAD_RESERVE_MS = 5_000;

/** Puts a thread's binding back, and its account in every continuation record that has it. */
function applyThreadPin(draft: StoredState, agentId: string, { binding, members }: ThreadPin): void {
  draft.bindings[agentId] = binding;
  const saved = new Map(members.map((pin) => [pin.chainId, pin]));
  const account = findAccount(draft, binding.accountId);
  for (const [chainId, chain] of Object.entries(draft.continuations)) {
    const member = chain.members[agentId];
    // A record made after the pin was saved has no entry in it.
    const pin = saved.get(chainId) ?? (account && { ...account, accountId: account.id });
    if (!member || !pin) continue;
    member.accountId = pin.accountId;
    member.identity = pin.identity;
    member.email = pin.email;
  }
}

/** The other entry of the account's subscription, when that's in use instead: it shows and reminds of its renewal and resets. */
function stoodInBy(state: StoredState, account: StoredAccount): StoredAccount | undefined {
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
function planOwner(state: StoredState, { plans }: ApiUsageFile, account: StoredAccount): StoredAccount {
  if (plans?.[account.id] || account.auth !== "subscription") return account;
  const other = accountsOf(state, account.family).find(
    (entry) => plans?.[entry.id]?.plan.kind === "renewal" && stoodInBy(state, entry)?.id === account.id,
  );
  return other ?? account;
}

/** The entry of the account's subscription that gets its renewal date once the account no longer has it. */
function planHeir(state: StoredState, account: StoredAccount): string | undefined {
  const others = sameSubscription(state, account);
  // One out of use keeps the date for when it's back in use.
  return (stoodInBy(state, account) ?? others.find((entry) => entry.signedIn && !entry.disabled) ?? others[0])?.id;
}

/**
 * The account a thread's session runs on or, for a closed chat, last ran on: the one it's bound to, or came
 * from while its move waits. Undefined when neither is on record.
 */
function threadOn(state: StoredState, agentId: string): string | undefined {
  const { accountId, unproven } = state.bindings[agentId] ?? {};
  return state.sessions[agentId]?.accountId ?? (unproven ? (unproven.ranOn ?? unproven.fromAccountId) : accountId);
}

/** Drops an ended session's record, noting for a Codex thread's unproven move which account it ran on. */
function endSession(state: StoredState, agentId: string): void {
  const unproven = state.bindings[agentId]?.unproven;
  const session = state.sessions[agentId];
  if (unproven && session) unproven.ranOn = session.accountId;
  delete state.sessions[agentId];
}

function sameBinding(a: Binding | undefined, b: Binding | undefined): boolean {
  return a?.accountId === b?.accountId && a?.at === b?.at;
}

/** How long a "next new agent" pick waits to be used. */
const NEXT_PICK_MS = 10 * 60_000;

function nextPickUntil(state: StoredState, accountId: string, family: Family, now: number): string | null {
  const pick = state.nextAgent?.[family];
  return pick && pick.accountId === accountId && Date.parse(pick.until) > now ? pick.until : null;
}

function samePick(a: NextAgentPick | null | undefined, b: NextAgentPick | null | undefined): boolean {
  return a?.accountId === b?.accountId && a?.until === b?.until;
}

/** Forgets the "next new agent" pick of an account that can't take agents any more. */
function dropNextPick(state: StoredState, account: StoredAccount): void {
  if (state.nextAgent[account.family]?.accountId === account.id) state.nextAgent[account.family] = null;
}

/**
 * Whether a session may take the "next new agent" pick: one of the user's own agents, which always
 * open in a workspace. Paseo's helpers for branch names, commit messages and PR text open in none, and
 * a helper hidden from tabs and lists is a background agent.
 */
function takesNextPick(request: PluginSessionOpenRequest): boolean {
  return request.purpose === "interactive" && Boolean(request.workspaceId) && !request.background;
}

/** The requested model, for the first session, which opens before the agent can be looked up. */
const CREATED_MODEL_METADATA_KEY = "subscriptions.created-model";

type AgentCreateRequest = PluginBeforeRequests["agent.create"];

function metadataString(request: PluginSessionOpenRequest | AgentCreateRequest, key: string): string | undefined {
  const value = request.metadata?.[key];
  return typeof value === "string" && value ? value : undefined;
}

/**
 * The account named in a new agent's metadata: the one its composer's account control was set to
 * before the agent existed.
 */
function requestedAccount(request: PluginSessionOpenRequest | AgentCreateRequest): string | undefined {
  return metadataString(request, ACCOUNT_METADATA_KEY);
}

export class Service {
  private readonly continuations: CodexContinuations;
  private paseo: PaseoApi | null = null;
  private prefs: Preferences = DEFAULT_PREFERENCES;
  private syncingCodexSpeed = false;
  private codexSpeedRescan = false;
  private codexSpeedExpiry: ReturnType<typeof setTimeout> | undefined;
  private readonly codexSpeedLocks = new KeyedMutex();
  private readonly codexReloads = new Set<string>();
  private readonly codexReloadRescans = new Set<string>();
  private readonly usage = new Map<string, Usage>();
  /** When the provider last refused to spend an account's banked reset, or didn't answer. */
  private readonly resetRefusedAt = new Map<string, number>();
  /** An account's reading for choosing where agents go, without a banked reset that couldn't be spent. */
  private readonly usageOf = (accountId: string): Usage | undefined => {
    const usage = this.usage.get(accountId);
    return usage?.resets && withinTtl(this.resetRefusedAt.get(accountId) ?? 0, Date.now(), RESET_REFUSED_MS)
      ? { ...usage, resets: null }
      : usage;
  };
  /** Billing read with each account's live identity (`Identity.billing`); in memory only. */
  private readonly billing = new Map<string, Billing>();
  /** Agents whose metadata was asked to hold their ID, so each is asked once. */
  private readonly naming = new Set<string>();
  /** Those for which that failed: their composer can't show the Account control. */
  private readonly unnamed = new Set<string>();
  private readonly usageAttemptAt = new Map<string, number>();
  private readonly usageInFlight = new Map<string, Promise<void>>();
  private readonly identityCheckedAt = new Map<string, number>();
  private trashPurgedAt = 0;
  /** Latest identity check started per account; a slower earlier check must not commit over a newer one. */
  private readonly identitySeq = new Map<string, symbol>();
  /** The latest identity check per account, also once it's done (see `confirmSignedOut`). */
  private readonly identityChecks = new Map<string, Promise<void>>();
  private readonly availability = new Map<Family, { ok: boolean; detail: string | null; at: number }>();
  private readonly logins = new Map<string, LoginSession>();
  /** Subscription/blocked API accounts out for each provider-owned Claude config folder. */
  private readonly scopeSignedOut = new Map<string, Set<string>>();
  /** Provider-owned Claude config folder each agent last opened in. */
  private readonly agentMains = new Map<string, string>();
  private viewAgentsSeq = 0;
  /** Bounded in-memory ring buffer of recent routing, failover, limit, reset and fallback events. */
  private readonly activity: ActivityEvent[] = [];
  private activitySeq = 0;
  private readonly loginLocks = new KeyedMutex();
  /** Homes of API accounts being set up, which cleanup must leave alone. */
  private readonly creatingHomes = new Set<string>();
  /**
   * Agents whose account changed mid-turn (or while starting); reopened when the turn ends, or by
   * alignment once they're idle without one.
   */
  private readonly deferred = new Map<string, Deferred>();
  /** Agents whose same-tab reload isn't settled yet: `deferred` has them only after the last try. */
  private readonly unconfirmed = new Set<string>();
  /**
   * Agents being moved right now (failover, a switch, alignment), so nothing else moves them at the
   * same time. Each resolves when its move is done. See `claim` and `tryClaim`.
   */
  private readonly switching = new Map<string, Promise<void>>();
  /** Last unsuccessful alignment reload per agent, with time, target account and whether reported. */
  private readonly alignedAt = new Map<string, { accountId: string; at: number; noted?: boolean }>();
  /** Agents with failed last reloads and their targets. Clear on next session open. */
  private readonly failedMoves = new Map<string, string>();
  /** Per-agent reloads in progress, sessions opened since and what the first recorded and replaced. */
  private readonly reloads = new Map<string, Reload>();
  /**
   * Agents whose live session opened without routing's answer (routing failed, or Paseo stopped
   * waiting for it), so on the CLI login. Cleared when routing next opens one. See `onSessionOpen`.
   */
  private readonly unrouted = new Set<string>();
  /** Agents whose session routing has answered for since the plugin started (see `keepsSession`). */
  private readonly answered = new Set<string>();
  /** When each agent's last turn started or ended; see `noteTurn`. */
  private readonly turnAt = new Map<string, number>();
  /** Continue prompts already claimed per agent, by the turn they resume (see `carryOn`). One entry per agent. */
  private readonly continuedTurns = new Map<string, number>();
  /**
   * Turn-end digests already handled, by agent (see `onTurnEnded`): a redelivered hook for the same
   * turn must not fail over or carry on twice. A new turn's start stamp differs, so its digests
   * never match; the set is cleared when the agent leaves.
   * Only the latest digests are kept (`ENDED_TURNS_KEPT`): a redelivery arrives with its turn, and
   * keeping every digest for the daemon's lifetime would grow one set per turn forever.
   */
  private readonly endedTurns = new Map<string, Set<string>>();
  /** Timeline rows Paseo refused, as it does while a chat is closed, for the agent's next turn. */
  private readonly heldRows = new Map<string, SwitchRow[]>();
  /** The row of a Codex thread's move that waits for its closed chat to open, for when it lands. */
  private readonly waitingRows = new Map<string, SwitchRow>();
  /** Current or last noted turn start per agent (see `startOf`). */
  private readonly turnStartedAt = new Map<string, number>();
  /**
   * Turn id last noted started per agent: a redelivered start for a handled turn must not re-arm
   * its ended hook (see `onTurnStarted`). Cleared when the agent leaves.
   */
  private readonly turnStartedId = new Map<string, string>();
  /**
   * Chats whose reload onto the other account failed: they open a new tab until a turn completes. One
   * whose thread that account couldn't read does so for good (`Binding.newTabOnly`).
   */
  private readonly sameConversationBlocked = new Set<string>();
  private aligning = false;
  /**
   * Default changes pinning open agents right now. Until they're pinned, an agent that follows the
   * default looks due to move, so moves nobody asked for (alignment, waiting switches) hold off.
   */
  private pinning = 0;
  /** Where each Claude and Pi account's requests were last seen coming from (see `checkEgress`). */
  private readonly egress = new Map<string, Egress>();
  private readonly egressCheckedAt = new Map<string, number>();
  private readonly egressProbes = new Map<string, symbol>();
  /** Proxy checks depend on other accounts' settings, so serialize checks with their writes. */
  private readonly accountSettings = new Mutex();
  /** Concurrent home placement calls share one pass (see `placeHomes`). */
  private placing: Promise<void> | null = null;
  /** The move of each account's home under way now (see `moveAccountHome`). */
  private readonly moving = new Map<string, HomeMove>();
  /** Recorded moves being finished, by account (see `finishOne`). */
  private readonly finishing = new Map<string, Promise<void>>();
  /** Last completed move per account for sessions routed from earlier registry reads. */
  private readonly moved = new Map<string, { from: string; to: string }>();
  /** Home moves wait for these per-home plugin calls (see `onAccount`). */
  private readonly homeCalls = new Map<string, number>();
  /** When routing last opened a session on each account. */
  private readonly routedAt = new Map<string, number>();
  /** Pending home moves by account, with blockers or errors. */
  private readonly moveNotes = new Map<string, { waiting: string | null; error: string | null }>();
  /** Immovable account homes, reasons and check times (see `whyStays`). */
  private readonly staying = new Map<string, { home: string; why: string; at: number }>();
  /** Each account's script, as the launchers were last written. */
  private launcherFiles: Map<string, string> | null = null;
  private readonly launcherLock = new Mutex();
  /** Interactive sessions and agents being routed before recording where they open. */
  private readonly routing = new Map<Promise<unknown>, string>();
  private readonly claimedNextPicks = new Map<Family, Opening>();
  /** One failover at a time per exhausted account. */
  private readonly failoverLocks = new KeyedMutex();
  private readonly switchGuard = new SwitchGuard();
  /** Last timeline explanation for skipping a switch, keyed by agent and notice to prevent repeats. */
  private readonly guardNoticeAt = new Map<string, number>();
  /** When each account's agents last started or ended a turn, to read busy accounts often. */
  private readonly activeAt = new Map<string, number>();
  /** The provider asked that this account's usage not be read again before then. */
  private readonly usageRetryAt = new Map<string, { at: number; provider: boolean }>();
  /** When a usage read last asked each account's CLI to renew its sign-in. */
  private readonly renewAttemptAt = new Map<string, number>();
  /** Accounts with live last readings, excluding errors and CLI cache hits. */
  private readonly usageLive = new Set<string>();
  private usageDirty = false;
  private usageWrite = Promise.resolve();
  private usageSave: ReturnType<typeof setTimeout> | null = null;
  private readonly lastRedeemAt = new Map<string, number>();
  /** Accounts a banked reset is being spent on right now. */
  private readonly redeeming = new Map<string, { account: StoredAccount; task: Promise<RedeemReply> }>();
  private readonly browserSignIn = canSignInWithBrowser();
  /** `at`: when the read started or finished. `pending`: it hasn't finished. */
  private agentCache: { at: number; pending: boolean; agents: Promise<AgentInfo[]> } | null = null;
  /**
   * The model each agent runs, as last seen. Routing, alignment and the account button all decide
   * with this one value, so a session that opens somewhere is never moved again by another reading.
   */
  private readonly agentModels = new Map<string, string | null>();
  private openCodeCache: { at: number; available: boolean } | null = null;
  private checkingOpenCode: Promise<boolean> | null = null;
  private lastPrune = 0;
  /**
   * When pruning last asked Paseo about each recorded agent it doesn't list as open, and whether Paseo
   * still had it (`false`: no answer). See `unlistedGone`.
   */
  private readonly lookedUp = new Map<string, { at: number; found: boolean }>();
  private delayed?: Set<ReturnType<typeof setTimeout>>;
  private cleaning: Promise<void> | null = null;
  /** Failed cleanup attempts this run, by home. */
  private readonly cleanupFailures = new Map<string, number>();
  private readonly quotaWait = new Map<string, { account: StoredAccount; problem: Problem; endedAt: number }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private upkeep: Promise<void> | null = null;
  private stopped = false;
  /** Startup's steps have all worked; until they have, each upkeep tries them again. See `startUp`. */
  private started = false;
  private starting: Promise<void> | null = null;
  /** When this run began: a session recorded before it may have ended while Paseo Subscriptions was off. */
  private readonly startedAt = Date.now();
  /** Whether records of sessions that ended while Paseo Subscriptions was off are forgotten yet (once a run). */
  private endedForgotten = false;
  /** Upkeeps in which Paseo failed to say what became of each agent (see `forgetEndedSessions`). */
  private readonly endedUnanswered = new Map<string, number>();

  /** Homes no account claims, found at startup (see `reportStrayHomes`). */
  private unclaimedHomes?: string[];
  /** When each account got agents in the last `PENDING_MS`, which its latest usage reading may not show yet. */
  private readonly placements = new Map<string, number[]>();
  /** Placements made per family, for taking accounts in turn. */
  private readonly turns: Partial<Record<Family, number>> = {};
  /** Recent 5-hour readings per account, for the placement log line. */
  private readonly usageHistory = new Map<string, (number | "?")[]>();
  /** Accounts a pacing pass is moving agents off now. */
  private readonly relieving = new Set<string>();

  /** Tests shorten it; see `SIGN_OUT_RECHECK_MS`. */
  signOutRecheckMs = SIGN_OUT_RECHECK_MS;
  /** Tests shorten it; see `FAILOVER_RELOAD_WAIT_MS`. */
  failoverReloadWaitMs = FAILOVER_RELOAD_WAIT_MS;

  private readonly adapters: Record<Family, FamilyAdapter>;

  /** A family left out of `adapters` is never available here (see `missingAdapter`). */
  constructor(
    adapters: Partial<Record<Family, FamilyAdapter>> & Record<"claude" | "codex", FamilyAdapter>,
    private readonly store = new StateStore(),
    private readonly families = new FamilyResolver(),
    private readonly reopen: typeof reopenSession = reopenSession,
    private readonly apiUsage = new ApiUsageStore(),
    /** The host's AWS setup, for Bedrock accounts: its region and the credential check. */
    private readonly aws: BedrockHost = HOST_AWS,
    /**
     * Mints the ids the service persists (accounts, sign-ins, hand-off tabs/messages):
     * `randomUUID` in production, a seeded counter in tests/simulations so a replay is
     * byte-for-byte. Persisted account ids go through `mintedId`, which keeps their shape.
     */
    private readonly nextId: () => string = randomUUID,
  ) {
    this.adapters = Object.fromEntries(
      FAMILIES.map((family) => [family, adapters[family] ?? missingAdapter(family)]),
    ) as Record<Family, FamilyAdapter>;
    // One generator for the whole run: adapters mint reset-claim ids from it too, so a single
    // seed replays service, handoffs and claims byte-for-byte.
    for (const adapter of Object.values(this.adapters)) adapter.withIds?.(nextId);
    this.continuations = new CodexContinuations(store, nextId);
  }

  /**
   * The suffix of a persisted account or sign-in id, from `nextId`, keeping the `family-<12 hex>`
   * shape those ids have always had: a seeded counter in a replay, a digest of a fresh UUID
   * (48 bits, as the hex of six random bytes was) in production.
   */
  private mintedId(): string {
    const minted = this.nextId();
    return /^[0-9a-f]{12}$/.test(minted) ? minted : createHash("sha256").update(minted).digest("hex").slice(0, 12);
  }

  private recordActivity(event: Omit<ActivityEvent, "id" | "at">): void {
    this.activity.push({
      id: `${++this.activitySeq}`,
      at: new Date().toISOString(),
      ...event,
    });
    if (this.activity.length > 100) this.activity.splice(0, this.activity.length - 100);
  }

  /** Returns up to `limit` newest routing/failover/limit/reset/fallback events. */
  getActivity(limit = 50): ActivityEvent[] {
    const count = Math.max(1, Math.min(100, limit));
    return this.activity.slice(-count).reverse();
  }

  setPreferences(prefs: Preferences): void {
    const routingChanged =
      prefs.autoSwitch !== this.prefs.autoSwitch || prefs.paidApiFallback !== this.prefs.paidApiFallback;
    this.prefs = prefs;
    if (!prefs.autoResumeAfterLimit || !prefs.autoContinue) this.quotaWait.clear();
    setShareMcpSignIns(prefs.shareMcpSignIns);
    setClaudeMains(prefs.routeClaudeConfigDirs);
    // Whether limited accounts are skipped, and paid API accounts may stand in, decides where agents
    // belong: move them now, not at the next upkeep.
    if (routingChanged && this.paseo)
      void this.alignSessions(this.paseo).catch((error: unknown) => log("aligning agents failed", error));
  }

  /** Keeps the plugin's SDK connection for background work (cleanup, failover). */
  attach(paseo: PaseoApi): void {
    if (this.paseo) return;
    this.paseo = paseo;
    this.checkCodexSpeed();
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    const prefs = this.prefs;
    console.log(
      logLine(
        `[Paseo Subscriptions] data ${shownPath(dataDir())} launcher ${shownPath(launcherDir())} pi ${shownPath(piLauncherDir())} ` +
          `autoSwitch=${prefs.autoSwitch} paidApiFallback=${prefs.paidApiFallback} shareMcpSignIns=${prefs.shareMcpSignIns} ` +
          `autoContinue=${prefs.autoContinue} moveAgentsOnDefaultChange=${prefs.moveAgentsOnDefaultChange} ` +
          `balanceNewAgents=${prefs.balanceNewAgents} routingStrategy=${prefs.routingStrategy} ` +
          `autoRedeem=${prefs.autoRedeem} useCredits=${prefs.useCredits} forkOtherProvider=${prefs.forkOtherProvider} ` +
          `claudeForkDestination=${prefs.claudeForkDestination} codexSameConversation=${prefs.codexSameConversation} ` +
          `failoverRetries=${prefs.failoverRetries} modelFallback=${prefs.modelFallback ? "set" : "unset"} ` +
          `forkOpenCodeModel=${prefs.forkOpenCodeModel ? "set" : "unset"} forkOpenCodeThinking=${prefs.forkOpenCodeThinking ? "set" : "unset"} ` +
          `showComposerPill=${prefs.showComposerPill} keepComposerPill=${prefs.keepComposerPill}`,
      ),
    );
    // Upkeep runs even when a startup step fails (the registry can't be read or written for a
    // moment, say): it tries the step again until it works.
    this.timer = setInterval(() => void this.tick().catch((error: unknown) => log("upkeep failed", error)), UPKEEP_MS);
    this.timer.unref?.();
    await this.startUp();
    void this.tick().catch((error: unknown) => log("upkeep failed", error));
  }

  /** Shows the last readings and registers the CLIs' own logins, once it all works. */
  private startUp(): Promise<void> {
    if (this.started) return Promise.resolve();
    this.starting ??= (async () => {
      // The last readings show right away; fresh ones replace them as they arrive, so a failed read of
      // them is only logged.
      await loadReadings().then(
        (saved) => {
          for (const [accountId, reading] of saved) if (!this.usage.has(accountId)) this.usage.set(accountId, reading);
        },
        (error: unknown) => log("could not load saved usage readings", error),
      );
      await Promise.all(FAMILIES.map((family) => this.ensureFamily(family)));
      this.started = true;
      await this.reportStrayHomes().catch((error: unknown) => log("could not report unclaimed homes", error));
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    clearTimeout(this.codexSpeedExpiry);
    if (this.delayed) {
      for (const timer of this.delayed) clearTimeout(timer);
      this.delayed = undefined;
    }
    for (const login of this.logins.values()) if (!login.finishedAt) await this.cancelLogin(login.id);
    if (this.usageSave) clearTimeout(this.usageSave);
    // A CLI identity change committing during shutdown can still invalidate a saved reading.
    await Promise.allSettled([this.starting, this.upkeep, this.cleaning, this.placing]);
    await this.store.drain();
    // A reading a handover started while settling must land (or drop) before the last save.
    // An identity commit that landed after the drain above (its `forgetReading` already ran)
    // must still reach disk, or the previous person's reading survives in `usage.json`.
    await Promise.allSettled(this.usageInFlight.values());
    if (this.usageDirty) this.flushUsage();
    await this.usageWrite;
    await this.store.drain();
    if (this.usageDirty) {
      this.flushUsage();
      await this.usageWrite;
    }
  }

  // ------------------------------------------------------------------ upkeep

  /** Checks the CLI is installed and registers its own login as an account. */
  private async ensureFamily(family: Family): Promise<void> {
    const adapter = this.adapters[family];
    const availability = await adapter.available().catch((error: unknown) => ({ ok: false, detail: describe(error) }));
    this.availability.set(family, { ...availability, at: Date.now() });
    if (!availability.ok || this.stopped) return;
    const id = MAIN_ACCOUNT_ID[family];
    const seq = Symbol();
    this.identitySeq.set(id, seq);
    const identity = await adapter.identity(null, { livePlan: true }).catch((error: unknown) => {
      log(`could not read the CLI login's identity for ${family}`, error);
      return null;
    });
    if (this.stopped || this.identitySeq.get(id) !== seq) return;
    this.identityCheckedAt.set(id, Date.now());
    let handedOver = false;
    let heirId: string | undefined;
    let recheck = false;
    const changedPlans: string[] = [];
    await this.store.update((draft) => {
      if (this.identitySeq.get(id) !== seq) return;
      let main = findAccount(draft, id);
      if (!main) {
        main = newAccount({ id, family, kind: "main", home: null });
        main.signedIn = false;
        // Kept until a sign-in names it: Pi's never does.
        main.label = `${FAMILY_LABEL[family]} (CLI login)`;
        draft.accounts.unshift(main);
      }
      // A sign-out stands only once a second reading agrees (see `SIGN_OUT_RECHECK_MS`).
      recheck = main.signedIn && identity?.signedIn === false;
      if (identity && !recheck) {
        heirId = planHeir(draft, main);
        handedOver = applyCheckedIdentity(main, identity, draft, changedPlans, adapter.portable);
      }
      if (!main.label) main.label = `${FAMILY_LABEL[family]} (CLI login)`;
    });
    if (recheck) {
      void this.refreshIdentity(id, true).catch((error: unknown) => log(`identity refresh for ${id} failed`, error));
      return;
    }
    if (handedOver) {
      // A stop that began while this committed must not leave the previous person's cleared reading
      // only in memory: `stop()` drains this store and flushes the map it seeded from disk, so its
      // own flush (below) would bring back the reading `forgetReading` just dropped.
      if (this.stopped) this.clearReadings(id);
      else this.forgetReading(id, heirId);
    }
    this.invalidatePlans(changedPlans);
    if (identity && this.identitySeq.get(id) === seq) this.noteBilling(id, identity);
  }

  /** Keeps a live read's billing; a failed or empty read drops the previous one. */
  private noteBilling(accountId: string, identity: Identity): void {
    if (identity.signedIn && identity.billing === undefined) return;
    if (identity.signedIn && identity.billing) this.billing.set(accountId, identity.billing);
    else this.billing.delete(accountId);
  }

  private tick(): Promise<void> {
    this.upkeep ??= this.runUpkeep().finally(() => {
      this.upkeep = null;
    });
    return this.upkeep;
  }

  private async runUpkeep(): Promise<void> {
    if (this.stopped) return;
    if (!this.started)
      await this.startUp().catch((error: unknown) => log("startup still didn't finish; trying again in 30 s", error));
    if (this.stopped) return;
    const now = Date.now();
    for (const [id, times] of this.placements) {
      let kept = 0;
      for (const at of times) if (elapsedMs(at, now) < PENDING_MS) times[kept++] = at;
      if (kept) times.length = kept;
      else this.placements.delete(id);
    }
    if (elapsedMs(this.trashPurgedAt, now) >= TRASH_PURGE_MS) {
      this.trashPurgedAt = now;
      void purgeHomeTrash().catch((error: unknown) => log("could not purge trashed homes", error));
    }
    for (const family of FAMILIES) {
      const availability = this.availability.get(family);
      if (availability && !availability.ok && elapsedMs(availability.at, now) > AVAILABILITY_MS) {
        void this.ensureFamily(family).catch((error: unknown) => log(`could not check ${family} availability`, error));
      }
    }
    // Moves a stop cut short are finished first: the checks below read an account's folder, and the
    // sync further down would make the old one again.
    await this.finishRecordedMoves();
    if (this.stopped) return;
    let state = await this.store.read();
    if (state.pausedCliLogins && state.accounts.some((a) => this.canPauseCli(state, a))) {
      state = await this.store.update((draft) => this.pauseCliLogins(draft));
    }
    for (const account of state.accounts) {
      // One still on record (both folders there, say) waits: its folder isn't settled.
      if (state.moves[account.id]) continue;
      const busy = elapsedMs(this.activeAt.get(account.id) ?? 0, now) < ACTIVE_WINDOW_MS;
      const poll = account.signedIn && (!account.disabled || busy);
      let checking: Promise<void> | undefined;
      if (account.auth !== "api" && elapsedMs(this.identityCheckedAt.get(account.id) ?? 0, now) > IDENTITY_MS) {
        checking = this.refreshIdentity(account.id, true).catch((error: unknown) =>
          log(`identity refresh for ${account.label} failed`, error),
        );
      }
      const elapsed = elapsedMs(this.usageAttemptAt.get(account.id) ?? 0, now);
      if (poll && account.auth !== "api" && elapsed >= this.adapters[account.family].usageSpacingMs) {
        const due = busy
          ? elapsed > (account.family === "claude" ? 180_000 : USAGE_BUSY_MS)
          : elapsed > USAGE_IDLE_MS ||
            (elapsed > USAGE_DEFAULT_MS && defaultAccount(state, account.family)?.id === account.id);
        if (due || !this.usage.has(account.id)) {
          // Apply any plan change before evaluating the new windows.
          const refresh = checking ? checking.then(() => this.refreshUsage(account.id)) : this.refreshUsage(account.id);
          void refresh.catch((error: unknown) => log(`usage refresh for ${account.label} failed`, error));
        }
      }
      if (poll && elapsedMs(this.egressCheckedAt.get(account.id) ?? 0, now) >= EGRESS_MS)
        void this.checkEgress(account).catch((error: unknown) =>
          log(`egress check for ${account.label} failed`, error),
        );
    }
    for (const [id, login] of this.logins) {
      // Not `elapsedMs`: a clock set back must not cancel a sign-in under way.
      if (login.finishedAt && now - login.finishedAt > LOGIN_TTL_MS) this.logins.delete(id);
      else if (!login.finishedAt && now - Date.parse(login.view.startedAt) > LOGIN_TTL_MS)
        void this.cancelLogin(id).catch((error: unknown) =>
          log(`could not cancel the expired ${login.family} sign-in`, error),
        );
    }
    // Keep added Claude and Pi homes in step with main (shared entries, generated settings; a Pi home's
    // sign-ins too) even when they're only used from a terminal, which Paseo Subscriptions never sees start.
    // Homes sync independently (`prepareHome` takes that home's lock), so run them together: a tick
    // then waits for the slowest home, not the sum of all of them.
    const syncing = (await this.store.read()).accounts.filter(
      (account) =>
        (account.family === "claude" || account.family === "pi") &&
        account.kind === "managed" &&
        !account.vertex &&
        account.home &&
        !this.moving.has(account.id),
    );
    await Promise.all(
      syncing.map(async (account) => {
        if (this.stopped || !account.home) return;
        await this.adapters[account.family]
          .prepareHome(account.home, this.stillHas(account))
          .catch((error: unknown) => log(`could not refresh the home of ${account.label}`, error));
      }),
    );
    if (this.stopped) return;
    await this.syncClaudeMainHomes().catch((error: unknown) =>
      log("could not refresh Claude homes in other config folders", error),
    );
    await this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
    if (this.paseo) {
      this.checkCodexSpeed();
      await this.forgetEndedSessions(this.paseo).catch((error: unknown) =>
        log("could not check which agents closed while Paseo Subscriptions was off", error),
      );
      await this.resumeQuotaWaiters(this.paseo);
      void this.alignSessions(this.paseo).catch((error: unknown) => log("aligning agents failed", error));
      await this.cleanUpHomes(this.paseo);
    }
  }

  private async syncClaudeMainHomes(): Promise<void> {
    const state = await this.store.read();
    this.noteAccountHomes(state);
    const claude = state.accounts.filter((account) => account.family === "claude");
    const configured = claudeMainDirs();
    const running = Object.values(state.sessions)
      .filter((session) => session.family === "claude")
      .map((session) => session.accountId);
    await pruneClaudeMainHomes(
      new Set([...claude.map((account) => account.id), ...running]),
      this.prefs.routeClaudeConfigDirs && configured ? new Set(configured) : undefined,
      (home) => this.adapters.claude.logout(home),
    );
    if (!this.prefs.routeClaudeConfigDirs) return;
    for (const main of await claudeMainsOnDisk()) {
      if (!(await stat(main).catch(() => null))?.isDirectory()) continue;
      for (const account of claude) {
        if (this.moving.has(account.id) || !(await hasClaudeMainHome(main, account.id))) continue;
        await this.prepareMainHome(main, account, this.homeNow(account)).catch((error: unknown) =>
          log(`could not refresh the home of ${account.label} in ${main}`, error),
        );
      }
      await this.checkScopeSignIns(main, state);
    }
  }

  private noteAccountHomes(state: StoredState): void {
    const homes: string[] = [];
    for (const account of state.accounts) {
      if (account.home) homes.push(account.home);
      const now = this.homeNow(account);
      if (now) homes.push(now);
    }
    for (const move of Object.values(state.moves)) homes.push(move.from, move.to);
    setAccountHomes(homes);
  }

  private async checkScopeSignIns(main: string, state: StoredState): Promise<Set<string>> {
    const out = new Set<string>();
    for (const account of state.accounts) {
      if (account.family !== "claude") continue;
      if (
        account.auth === "api"
          ? await this.folderClearText(main, account)
          : !(await claudeMainSignedIn(main, account.id, account.identity))
      )
        out.add(account.id);
    }
    this.scopeSignedOut.set(main, out);
    return out;
  }

  private async folderClearText(main: string, account: StoredAccount): Promise<string | null> {
    const adapter = this.adapters.claude;
    const home = this.homeNow(account);
    if (!home || account.auth !== "api" || isBedrockAccount(account) || !adapter.clearTextProxy) return null;
    const api = await adapter.api?.(home).catch(() => null);
    if (!api || !plainHttp(api.baseUrl) || (await adapter.proxyState?.(home).catch(() => null))?.own) return null;
    const there = (await hasClaudeMainHome(main, account.id)) ? claudeMainHome(main, account.id) : main;
    for (const entryEnv of [{}, ...claudeMainEnvs(main)]) {
      const through = await adapter.clearTextProxy(there, api.baseUrl, undefined, entryEnv);
      if (through) return through;
    }
    return null;
  }

  private async cliFolderClearText(
    provider: string,
    account: StoredAccount,
    home: string | null,
  ): Promise<string | null> {
    const adapter = this.adapters.claude;
    const entryEnv = claudeCliFolderEnv(provider);
    if (!entryEnv || !home || account.auth !== "api" || isBedrockAccount(account) || !adapter.clearTextProxy)
      return null;
    if (this.moving.has(account.id) || (await this.store.read()).moves[account.id] !== undefined) {
      throw new Error(`${account.label}'s folder is being moved. Try again once that's done (its card says when).`);
    }
    const api = await adapter.api?.(home).catch(() => null);
    if (!api || !plainHttp(api.baseUrl) || (await adapter.proxyState?.(home).catch(() => null))?.own) return null;
    return adapter.clearTextProxy(home, api.baseUrl, undefined, entryEnv);
  }

  private noneSignedIn(state: StoredState, main: string | null | undefined): boolean {
    const out = main ? this.scopeSignedOut.get(main) : undefined;
    return (
      !!out &&
      state.accounts.every((account) => account.family !== "claude" || account.auth === "api" || out.has(account.id))
    );
  }

  private scopedState(state: StoredState, main: string | null | undefined): StoredState {
    const out = main ? this.scopeSignedOut.get(main) : undefined;
    if (!out || out.size === 0) return state;
    return {
      ...state,
      accounts: state.accounts.map((account) => (out.has(account.id) ? { ...account, signedIn: false } : account)),
    };
  }

  private agentState(state: StoredState, agentId: string): StoredState {
    return this.scopedState(state, this.agentMains.get(agentId));
  }

  private async noteAgentMain(
    agent: { id: string; provider: string },
    family: Family,
    state: StoredState,
  ): Promise<void> {
    const main = family === "claude" && !this.agentMains.has(agent.id) ? claudeMainOf(agent.provider) : null;
    if (!main) return;
    this.agentMains.set(agent.id, main);
    if (!this.scopeSignedOut.has(main)) await this.checkScopeSignIns(main, state);
  }

  private onFolderLogin(state: StoredState, agentId: string): boolean {
    return this.agentMains.has(agentId) && !state.sessions[agentId];
  }

  private refreshIdentity(accountId: string, livePlan = false, pendingUsage?: Promise<void>): Promise<void> {
    const check = this.checkIdentity(accountId, livePlan, pendingUsage);
    this.identityChecks.set(accountId, check);
    return check;
  }

  private async checkIdentity(accountId: string, livePlan: boolean, pendingUsage?: Promise<void>): Promise<void> {
    const seq = Symbol();
    this.identitySeq.set(accountId, seq);
    this.identityCheckedAt.set(accountId, Date.now());
    const account = findAccount(await this.store.read(), accountId);
    // Whether an API account's key works shows only when a turn runs.
    if (!account || account.auth === "api") return;
    // A check that can't tell (Claude's keychain unreadable just now, say) changes nothing; the next one may.
    const read = () =>
      this.adapters[account.family].identity(account.home, { livePlan }).catch((error: unknown) => {
        log(`could not check whether ${account.label} is signed in`, error);
        return null;
      });
    let identity = await read();
    if (identity && !identity.signedIn && account.signedIn) {
      // One reading taken while another process renews the token can say signed out (see `SIGN_OUT_RECHECK_MS`).
      await delay(this.signOutRecheckMs);
      identity = await read();
    }
    const current = () => !this.stopped && this.identitySeq.get(accountId) === seq;
    if (!identity || !current()) return;
    let handedOver = false;
    let heirId: string | undefined;
    let applied = false;
    const changedPlans: string[] = [];
    await this.store.update((draft) => {
      const target = findAccount(draft, accountId);
      // Another check or home move can start while this write waits for the registry.
      if (target?.home === account.home && current()) {
        // Someone else's login in an added account's folder: the account isn't theirs, so it's signed out.
        // Codex keys without a member don't tell whose they are.
        const known = target.family !== "codex" || (!!target.email && !!identity.email);
        if (target.kind === "managed" && known && isOtherLogin(target, identity)) {
          console.log(
            logLine(`[Paseo Subscriptions] ${target.label}'s folder holds another login; it needs a sign-in`),
          );
          target.signedIn = false;
          dropNextPick(draft, target);
          replaceSignedOut(draft, target, this.adapters[target.family].portable);
          return;
        }
        applied = true;
        const { portable } = this.adapters[target.family];
        heirId = planHeir(draft, target);
        handedOver = applyCheckedIdentity(target, identity, draft, changedPlans, portable);
      }
    });
    if (handedOver) this.forgetReading(accountId, heirId);
    this.invalidatePlans(changedPlans, pendingUsage);
    if (applied && current()) this.noteBilling(accountId, identity);
  }

  /** A plan change invalidates quota data, never a reset claim, provider backoff or turn refusal. */
  private invalidatePlans(ids: string[], pendingUsage?: Promise<void>): void {
    for (const id of ids) {
      this.setUsage(id, null);
      this.billing.delete(id);
      this.usageHistory.delete(id);
      this.usageLive.delete(id);
      if (pendingUsage && this.usageInFlight.get(id) === pendingUsage) continue;
      this.usageInFlight.delete(id);
    }
  }

  /**
   * This login now belongs to someone else, so the last reading, its refresh timing, a reset just spent
   * and a renewal date typed for it were the previous person's. The date goes to `heirId`, the other
   * entry of that person's subscription.
   */
  private forgetReading(accountId: string, heirId?: string): void {
    console.log(
      logLine(`[Paseo Subscriptions] the CLI login for ${accountId} changed hands; dropping its old usage and limit`),
    );
    this.clearReadings(accountId);
    void this.apiUsage
      .leavePlan(accountId, heirId)
      .catch((error: unknown) => log(`could not drop the renewal date of ${accountId}`, error));
    void this.refreshUsage(accountId, true).catch((error: unknown) =>
      log(`usage refresh for ${accountId} failed`, error),
    );
  }

  private clearReadings(accountId: string): void {
    this.setUsage(accountId, null);
    this.billing.delete(accountId);
    this.usageInFlight.delete(accountId);
    this.usageHistory.delete(accountId);
    this.usageLive.delete(accountId);
    this.usageRetryAt.delete(accountId);
    this.usageAttemptAt.delete(accountId);
    this.lastRedeemAt.delete(accountId);
    this.resetRefusedAt.delete(accountId);
    this.renewAttemptAt.delete(accountId);
  }

  /**
   * Forgets records from before this run of sessions that have ended since: an agent that closed
   * while Paseo Subscriptions was off sent no `agent.closed`, and opened again while Paseo Subscriptions is off it runs on
   * the CLI login. Once a run, once Paseo has said what became of each. Only open agents are listed and
   * the other recorded ones looked up by ID: listing archived agents pages through every agent the host
   * ever had. One that closed and opened again while Paseo Subscriptions was off looks like one that
   * stayed open, so its record stays until its session next opens.
   */
  private async forgetEndedSessions(paseo: PaseoApi): Promise<void> {
    if (this.endedForgotten) return;
    // Every session routing opens this run is recorded afresh, so only older records can be stale.
    const older = (session: LiveSession) => Date.parse(session.openedAt) < this.startedAt;
    const tries = (agentId: string) => this.endedUnanswered.get(agentId) ?? 0;
    // One Paseo couldn't say about is asked about after the rest, and left as it is after ENDED_TRIES.
    const recorded = Object.entries((await this.store.read()).sessions)
      .filter(([agentId, session]) => older(session) && tries(agentId) < ENDED_TRIES)
      .map(([agentId]) => agentId)
      .sort((left, right) => tries(left) - tries(right));
    if (!recorded.length) {
      this.endedForgotten = true;
      return;
    }
    const open = new Map<string, AgentInfo>();
    if (!(await scanAgents(paseo, { includeBackground: true }, (agent) => open.set(agent.id, toAgentInfo(agent)))))
      return;
    const ended = new Set<string>();
    let answered = true;
    for (const agentId of recorded) {
      const agent = open.get(agentId) ?? (await findAgent(paseo, agentId));
      // Paseo isn't answering: the rest are asked about at the next upkeep.
      if (agent === undefined) {
        this.endedUnanswered.set(agentId, tries(agentId) + 1);
        answered = false;
        break;
      }
      if (agent && (agent.archived || agent.status === "closed")) ended.add(agentId);
    }
    if (ended.size) {
      await this.store.update((draft) => {
        for (const agentId of ended) {
          // One that reopened during the check keeps its session, and what's known about it.
          const session = draft.sessions[agentId];
          if (session && !older(session)) ended.delete(agentId);
          else endSession(draft, agentId);
        }
      });
    }
    // No later hook drops what's kept for these: `onAgentArchived` never fires for an agent that ended
    // while Paseo Subscriptions was off. One that reopens notes its model and turns again.
    for (const agentId of ended) this.forgetAgent(agentId);
    if (answered) this.endedForgotten = true;
  }

  /**
   * Forget bindings and sessions of agents that no longer exist (including Paseo's internal helpers),
   * and tasks none of whose tabs is open any more.
   */
  private async prune(paseo: PaseoApi): Promise<void> {
    const now = Date.now();
    if (elapsedMs(this.lastPrune, now) < 6 * 60 * 60_000) return;
    this.lastPrune = now;
    const state = await this.store.read();
    const old = (at: string) => now - (Date.parse(at) || 0) > PRUNE_MS;
    const continuationEntries = Object.entries(state.continuations);
    if (
      !continuationEntries.length &&
      !Object.values(state.sessions).some((session) => old(session.openedAt)) &&
      !Object.values(state.bindings).some((binding) => old(binding.at))
    )
      return;
    // Only open agents are listed: with archived ones too, the list is every agent the host ever had.
    const listed = new Set<string>();
    const active = new Set<string>();
    const complete = await scanAgents(paseo, { includeBackground: true }, (agent) => {
      listed.add(agent.id);
      if (!agent.archivedAt) active.add(agent.id);
    });
    if (!complete) return; // Can't tell "not open" from "not listed".
    // A task none of whose tabs is open or switching is over. A hand-off that may have sent its prompt
    // keeps it on record while its tab could come back; a failed creation sent nothing.
    const over = (chain: ContinuationChain) =>
      Object.keys(chain.members).every((id) => !active.has(id) && !this.switching.has(id));
    const sentTo = (chain: ContinuationChain) =>
      chain.pending?.stage === "sending" ? chain.pending.agentId : undefined;
    const finished = continuationEntries.filter(([, chain]) => over(chain));
    // An unlisted agent is archived, gone, or hidden from the list, so one with a record is looked up:
    // only one Paseo doesn't know, or one of its hidden helpers, is gone.
    const unlisted = new Set(
      [
        ...Object.entries(state.sessions)
          .filter(([, session]) => old(session.openedAt))
          .map(([id]) => id),
        ...Object.entries(state.bindings)
          .filter(([, binding]) => old(binding.at))
          .map(([id]) => id),
        ...finished.flatMap(([, chain]) => sentTo(chain) ?? []),
      ].filter((id) => !listed.has(id)),
    );
    const gone = await this.unlistedGone(paseo, unlisted, now);
    // Asked again: a switch may have started on one of its tabs while Paseo was being asked.
    const stale = (chain: ContinuationChain) => {
      const tab = sentTo(chain);
      return over(chain) && (tab === undefined || gone.has(tab));
    };
    const chains = finished.filter(([, chain]) => stale(chain));
    // `onAgentArchived` never fires for an agent deleted in Paseo.
    for (const id of gone) {
      this.forgetAgent(id);
      // A reload under way when its agent vanished can't finish its speed check: drop its
      // records, or `codexReloadRescans` keeps the id (and re-checks a dead agent) forever.
      // `reloads` itself is deleted by the reload's own `finally`, so only these sets need it.
      this.codexReloads.delete(id);
      this.codexReloadRescans.delete(id);
    }
    if (!gone.size && !chains.length) return;
    await this.store.update((draft) => {
      for (const id of gone) {
        const session = draft.sessions[id];
        const binding = draft.bindings[id];
        if (session && old(session.openedAt)) delete draft.sessions[id];
        if (binding && old(binding.at)) delete draft.bindings[id];
      }
      for (const [id, previous] of chains) {
        const chain = draft.continuations[id];
        if (chain && isDeepStrictEqual(chain, previous) && stale(chain)) delete draft.continuations[id];
      }
    });
  }

  /**
   * The agents among these (none listed as open) that Paseo says are gone. One it still has isn't asked
   * about again for PRUNE_RECHECK_MS, and a pass asks about at most PRUNE_LOOKUPS: never-asked ones
   * first, then those asked longest ago. A pass stops at the first one Paseo can't say about, which
   * then waits behind the others.
   */
  private async unlistedGone(paseo: PaseoApi, unlisted: ReadonlySet<string>, now: number): Promise<Set<string>> {
    // One listed since (unarchived, say) is asked about afresh once it leaves the list again.
    for (const id of this.lookedUp.keys()) if (!unlisted.has(id)) this.lookedUp.delete(id);
    const askedAt = (id: string) => this.lookedUp.get(id)?.at ?? 0;
    const due = [...unlisted]
      .filter((id) => {
        const last = this.lookedUp.get(id);
        return !last?.found || now - last.at >= PRUNE_RECHECK_MS;
      })
      .sort((left, right) => askedAt(left) - askedAt(right))
      .slice(0, PRUNE_LOOKUPS);
    const gone = new Set<string>();
    for (const id of due) {
      const agent = await findAgent(paseo, id);
      if (agent === null) {
        gone.add(id);
        this.lookedUp.delete(id);
        continue;
      }
      this.lookedUp.set(id, { at: now, found: agent !== undefined });
      if (agent === undefined) break;
    }
    return gone;
  }

  /**
   * Signs out and deletes the homes listed for cleanup (see `StoredState.cleanup`): a removed
   * account's, and a new account's whose sign-in never finished, once no live agent session runs on
   * it any more. A home that isn't listed is never touched, whatever the registry says about it: a
   * damaged or hand-edited registry may be missing its account. One pass at a time.
   */
  cleanUpHomes(paseo: PaseoApi): Promise<void> {
    if (this.stopped) return this.cleaning ?? Promise.resolve();
    this.cleaning ??= this.cleanUpPass(paseo).finally(() => {
      this.cleaning = null;
    });
    return this.cleaning;
  }

  private async cleanUpPass(paseo: PaseoApi): Promise<void> {
    const state = await this.store.read();
    if (!Object.keys(state.cleanup).length) return;
    const owned = new Set(state.accounts.map((account) => account.home));
    const busy = new Set<string>();
    for (const login of this.logins.values()) {
      const active = !login.finishedAt || login.saving || withinTtl(login.finishedAt, Date.now(), LOGIN_GRACE_MS);
      if (active && login.home) busy.add(login.home);
    }
    for (const home of this.creatingHomes) busy.add(home);
    for (const [home, entry] of Object.entries(state.cleanup)) {
      if (busy.has(home)) continue;
      // Malformed sign-out-only requests are rejected, never fall through to managed cleanup.
      // Removed accounts in user folders are signed out, not deleted. Managed cleanup requires a
      // plugin-created folder in homes/. CLI homes are rejected in both cases, even hand-edited
      // entries, to protect the CLI login and its Keychain entry.
      const eligible = entry.signOutOnly
        ? entry.why === "removed" && isAbsolute(home)
        : isAccountHome(home, entry.family) && (await isOwnHome(home));
      if (!eligible || (await reachesCliHome(home))) {
        await this.store.update((draft) => {
          delete draft.cleanup[home];
        });
        console.error(logLine(`[Paseo Subscriptions] left ${shownPath(home)} alone: unsafe cleanup entry`));
        continue;
      }
      if (owned.has(home)) {
        // An account uses it again (put back manually, say), so it's never signed out from under it.
        await this.store.update((draft) => {
          if (draft.accounts.some((account) => account.home === home)) delete draft.cleanup[home];
        });
        continue;
      }
      await this.cleanUpHome(paseo, home, entry, state).catch((error: unknown) =>
        log(`cleaning up ${shownPath(home)} failed`, error),
      );
    }
  }

  private async cleanUpHome(paseo: PaseoApi, home: string, entry: Cleanup, state: StoredState): Promise<void> {
    const users = Object.entries(state.sessions)
      .filter(([, session]) => session.accountId === entry.accountId)
      .map(([agentId]) => agentId);
    // The lookups are independent; doing them one at a time made cleanup pay their sum.
    // A failed lookup (a thrown failure here) proves nothing about the agent, so it holds
    // the home like a live one; only a clean null (agent gone) lets deletion proceed. The
    // first thrown failure is logged after every lookup settles, not skipped past.
    const errors: unknown[] = [];
    const infos = await Promise.all(
      users.map((agentId) =>
        lookUpAgent(paseo, agentId).catch((error: unknown) => {
          errors.push({ agentId, error });
          return null;
        }),
      ),
    );
    if (errors.length > 0) {
      const first = errors[0] as { agentId: string; error: unknown };
      log(`could not check whether ${first.agentId} still uses ${shownPath(home)}; keeping its home`, first.error);
      return;
    }
    for (const info of infos) {
      if (info === null) continue; // A clean null: Paseo doesn't know the agent, so it can't be using the home.
      if (!info.archived && info.status !== "closed") return; // Still in use: a later pass.
    }
    // The registry this pass read may be out of date by now (Paseo took a while to answer, say).
    if (!(await this.stillToCleanUp(home))) return;
    // A sign-in this run saw end without an account is its own to undo. One left by an earlier run
    // only goes if it isn't signed in: a registry restored from an older copy can still list a
    // sign-in that has since become an account the registry no longer knows.
    // An API account (every Pi one) is saved, and its entry dropped, in one write (see `addApiAccount`):
    // an entry left means it never became an account, so its home goes, key and all, though Claude
    // Code calls a home with a key signed in.
    // So is an Azure OpenAI or AWS Bedrock account's (its home holds azure.json or bedrock.json):
    // nothing in it signs in.
    const apiRead = this.adapters[entry.family].api;
    const apiSummary = apiRead
      ? await apiRead(home).catch((error: unknown) => {
          log(`could not check whether ${shownPath(home)} is an API home; keeping it until it can be read`, error);
          return undefined;
        })
      : null;
    // An unreadable API summary proves nothing: hold the home like a live agent (above), rather
    // than reading it as "no API key" and deleting a home that may hold the only copy of a key.
    if (apiRead && apiSummary === undefined) return;
    const apiHome =
      entry.family === "pi" ||
      (entry.family === "codex" && isAzureHome(home)) ||
      (entry.family === "claude" && isBedrockHome(home)) ||
      apiSummary != null;
    const earlier = entry.why === "unfinished" && !apiHome && !this.endedHere(home);
    // The user's folder stays (see `remove`); only its sign-in goes.
    const keep = entry.signOutOnly === true;
    let deleteFolder = !keep;
    let outcome: string;
    try {
      if (earlier) {
        const signedIn = (await this.adapters[entry.family].identity(home)).signedIn;
        if (signedIn) deleteFolder = false;
        outcome = signedIn
          ? `left ${shownPath(home)} alone: no account uses it, but it's signed in, so it may be an account missing from the registry`
          : `deleted ${shownPath(home)}, left by a sign-in that never finished`;
      } else {
        await this.adapters[entry.family].logout(home);
        // The folder stays, so a sign-out that didn't take would leave the account working: one that
        // still reads as signed in (or can't be read) fails like a sign-out that threw, and is retried.
        if (keep && (await this.adapters[entry.family].identity(home)).signedIn)
          throw new Error(`${shownPath(home)} is still signed in after signing out`);
        outcome = keep
          ? `signed out ${shownPath(home)}; its folder is the user's, so it stays`
          : entry.why === "unfinished" && apiHome
            ? `deleted ${shownPath(home)}, left by an API account that was never saved`
            : `signed out and deleted ${shownPath(home)}`;
      }
    } catch (error) {
      const failures = (this.cleanupFailures.get(home) ?? 0) + 1;
      this.cleanupFailures.set(home, failures);
      log(`cleaning up ${shownPath(home)} failed`, error);
      if (failures < CLEANUP_TRIES) return;
      // A removed account's home goes anyway; one that may be a lost account stays.
      if (earlier) deleteFolder = false;
      outcome = earlier
        ? `gave up checking whether ${shownPath(home)} is signed in, and left it alone`
        : keep
          ? `gave up signing out ${shownPath(home)}, so its sign-in may still be valid; its folder stays`
          : `gave up signing out ${shownPath(home)}, so its sign-in may still be valid; deleted it anyway`;
    }
    this.cleanupFailures.delete(home);
    // Checked again just before the folder goes: signing out can take a while too.
    if (deleteFolder && !(await this.stillToCleanUp(home))) return;
    // A home that couldn't be moved to the trash is still on disk: keep its cleanup entry so a
    // later pass retries (and its sign-out isn't lost), and say so instead of reporting it gone.
    if (deleteFolder && !(await removeHome(home))) {
      console.log(
        logLine(
          `[Paseo Subscriptions] left ${shownPath(home)} alone: it could not be moved to the trash, so it stays on the cleanup list`,
        ),
      );
      return;
    }
    await this.store.update((draft) => {
      delete draft.cleanup[home];
      for (const agentId of users)
        if (draft.sessions[agentId]?.accountId === entry.accountId) delete draft.sessions[agentId];
    });
    console.log(logLine(`[Paseo Subscriptions] ${outcome}`));
  }

  /**
   * Whether `home` is still listed for cleanup with no account using it, read from the registry as it
   * is now. One an account uses again comes off the list, as in `cleanUpPass`.
   */
  private async stillToCleanUp(home: string): Promise<boolean> {
    const state = await this.store.read();
    if (!state.cleanup[home]) return false;
    if (!state.accounts.some((account) => account.home === home)) return true;
    await this.store.update((draft) => {
      if (draft.accounts.some((account) => account.home === home)) delete draft.cleanup[home];
    });
    return false;
  }

  /** Whether a sign-in into `home` ran in this process and has ended. */
  private endedHere(home: string): boolean {
    return [...this.logins.values()].some((login) => login.home === home && login.finishedAt !== null);
  }

  /**
   * Folders in `homesDir()` that no account uses and nothing will clean up: leftovers of an earlier
   * version, or homes of accounts a damaged registry lost. They are only reported.
   */
  async strayHomes(): Promise<string[]> {
    const state = await this.store.read();
    const known = new Set<string | null>([
      ...state.accounts.map((account) => account.home),
      ...Object.keys(state.cleanup),
    ]);
    // A directory that can't be listed isn't an empty one: reporting no strays would hide homes
    // a damaged registry lost, so the failure reaches the caller instead (see `listDirectoryNames`).
    const names = await listDirectoryNames(homesDir());
    // Sorted: directory order is the filesystem's, so reports (and their snapshots) must not inherit it.
    return names.filter((name) => !name.startsWith(".") && !known.has(join(homesDir(), name))).sort();
  }

  private async reportStrayHomes(): Promise<void> {
    const stray = await this.strayHomes();
    if (stray.length === 0) return;
    this.unclaimedHomes = stray.map((name) => shownPath(join(homesDir(), name)));
    console.error(
      logLine(
        `[Paseo Subscriptions] no account uses ${stray.join(", ")} in ${shownPath(homesDir())}, so ${stray.length === 1 ? "it is" : "they are"} left alone. ` +
          "If accounts are missing, restore state.json; otherwise sign them out and delete them yourself.",
      ),
    );
  }

  private after(ms: number, work: () => void): void {
    if (this.stopped) return;
    this.delayed ??= new Set();
    const timers = this.delayed;
    const timer = setTimeout(() => {
      timers.delete(timer);
      work();
    }, ms);
    timers.add(timer);
    timer.unref?.();
  }

  private scheduleCleanup(): void {
    const paseo = this.paseo;
    if (paseo)
      this.after(LOGIN_GRACE_MS + 500, () => {
        void this.cleanUpHomes(paseo).catch((error: unknown) => log("cleanup failed", error));
      });
  }

  // ------------------------------------------------------------------ hooks

  /**
   * Applies the temporary speed at creation before the provider starts the first turn. A hand-off
   * names the account it's bound to (`handoffAccount`): only that account decides.
   */
  private async codexFastOnCreate(
    request: AgentCreateRequest,
    paseo: PaseoApi,
    handoffAccount: string | undefined,
  ): Promise<AgentCreateRequest | undefined> {
    if ((await this.families.resolve(paseo))[request.config.provider] !== "codex") return undefined;
    const state = await this.store.read();
    if (!state.accounts.some((account) => account.codexFastUntil)) return undefined;
    const config = request.config as typeof request.config & { providerOptions?: Record<string, unknown> };

    const now = Date.now();
    const canUse = (account: StoredAccount | undefined) => this.canUseFast(account, now);
    // Every account the new agent may run on must allow Fast.
    let accounts: (StoredAccount | undefined)[];
    if (handoffAccount !== undefined) {
      // A hand-off is bound to its account before it's created.
      accounts = [findAccount(state, handoffAccount)];
    } else {
      // A late account decision may pick a different login when spreading, or consume a one-time
      // pick before this opens.
      const input: RouteInput = {
        agentId: "",
        family: "codex",
        reason: "create",
        now,
        portable: false,
        autoSwitch: this.prefs.autoSwitch,
        balanceNewAgents: this.prefs.balanceNewAgents,
        paidFallback: this.prefs.paidApiFallback,
        autoRedeem: this.prefs.autoRedeem,
        requested: requestedAccount(request),
        model: config.model,
        usageOf: this.usageOf,
        ...this.pacing(now),
        weightTurn: this.turns.codex,
      };
      const catalogs =
        (await this.codexCatalogs(state, "codex", config.model)) ?? new Map<string, ReadonlySet<string>>();
      let route: RouteDecision | null;
      let next: RouteDecision | null;
      try {
        route = chooseCodexAccount(state, input, catalogs);
        next = chooseCodexAccount(state, { ...input, allowNextPick: true }, catalogs);
      } catch (error) {
        if (error instanceof CodexModelUnavailable) return undefined;
        throw error;
      }
      if (
        this.prefs.balanceNewAgents &&
        route?.bind?.source !== "user" &&
        accountsOf(state, "codex").some((account) => account.signedIn && !account.disabled && !canUse(account))
      )
        return undefined;
      accounts = [route?.account, next?.account];
    }
    // The session can fall back to the CLI login if routing fails.
    const main = mainAccount(state, "codex");
    if (main?.signedIn) accounts.push(main);
    if (!accounts.every(canUse)) return undefined;

    const providerOptions = { ...config.featureValues, ...config.providerOptions };
    const provider = config.model ? `${config.provider}/${config.model}` : config.provider;
    const speed = await deadline(
      paseo.providers.listControls({ provider, cwd: config.cwd, providerOptions }),
      3_000,
      "Codex speed catalog timed out",
    );
    if (speed.error || !codexFastChoice(speed) || !standardSpeed(speed)) return undefined;
    const latest = await this.store.read();
    const checkedAt = Date.now();
    if (!accounts.every((account) => this.canUseFast(findAccount(latest, account?.id), checkedAt))) return undefined;

    return {
      ...request,
      config: { ...config, providerOptions: { ...providerOptions, service_tier: "fast" } },
      metadata: { ...request.metadata, [CODEX_FAST_METADATA_KEY]: true },
    };
  }

  private canUseFast(account: StoredAccount | undefined, now: number): boolean {
    return canUseCodexFast(account, account && this.usage.get(account.id), now);
  }

  /** Adjust an open agent without reloading its session. Codex reads its new speed on its next turn. */
  private checkCodexSpeed(rescan = false): void {
    const paseo = this.paseo;
    if (!paseo || this.stopped) return;
    if (this.syncingCodexSpeed) {
      this.codexSpeedRescan ||= rescan;
      return;
    }
    this.syncingCodexSpeed = true;
    void this.syncCodexAgents(paseo)
      .catch((error: unknown) => log("could not check Codex speed", error))
      .finally(() => {
        this.syncingCodexSpeed = false;
        if (!this.codexSpeedRescan) return;
        this.codexSpeedRescan = false;
        this.checkCodexSpeed();
      });
  }

  private async syncCodexAgents(paseo: PaseoApi): Promise<void> {
    const state = await this.store.read();
    if (this.stopped) return;
    const now = Date.now();
    clearTimeout(this.codexSpeedExpiry);
    const nextExpiry = Math.min(
      ...state.accounts
        .map((account) => codexFastDeadline(account.codexFastUntil, account.codexFastZone))
        .filter((expiry) => expiry > now),
    );
    if (Number.isFinite(nextExpiry)) {
      this.codexSpeedExpiry = setTimeout(() => this.checkCodexSpeed(true), Math.min(nextExpiry - now, 2_147_483_647));
      this.codexSpeedExpiry.unref?.();
    }
    const candidates: { id: string; provider: string; managed: boolean }[] = [];
    await scanAgents(paseo, { includeBackground: true }, (agent) => {
      if (agent.archivedAt || !isLive(agent.status)) return;
      const speed = agent;
      const managed = speed.metadata?.[CODEX_FAST_METADATA_KEY] === true;
      if (
        managed ||
        (codexFastChoice(speed) !== undefined &&
          standardSpeed(speed) &&
          this.canUseFast(findAccount(state, this.runningOn(state, agent.id, "codex")), now))
      ) {
        candidates.push({ id: agent.id, provider: agent.provider, managed });
      }
    });
    if (candidates.length === 0) return;
    const families = await this.families.resolve(paseo);
    for (const candidate of candidates) {
      if (this.stopped) return;
      if (families[candidate.provider] !== "codex" && !candidate.managed) continue;
      try {
        await this.syncCodexAgent(paseo, candidate.id, families);
      } catch (error) {
        log(`could not set Codex speed for ${candidate.id}`, error);
      }
    }
  }

  /** Serialize reload and background speed changes, reading the live account inside the lock. */
  private syncCodexAgent(
    paseo: PaseoApi,
    agentId: string,
    families: Record<string, Family>,
    reload?: Reload,
    wasManaged = false,
  ): Promise<void> {
    return this.codexSpeedLocks.run(agentId, async () => {
      const agent = paseo.agents.ref(agentId);
      const current = await agent
        .refresh()
        .then((result) => result?.agent)
        .catch((error: unknown) => {
          if (!reload || wasManaged) throw error;
          log(`could not refresh ${agentId} to check Codex speed`, error);
          return undefined;
        });
      if (!current || current.archivedAt || !isLive(current.status) || (!reload && current.status === "initializing")) {
        if (reload && wasManaged) throw new Error("Paseo couldn't check the reopened agent");
        return;
      }
      const managed = current.metadata?.[CODEX_FAST_METADATA_KEY] === true;
      if (reload && wasManaged && !current.metadata) throw new Error("Paseo didn't report the agent's speed metadata");
      if (reload && !managed) return;
      if (managed && !current.options) throw new Error("Paseo didn't report the managed Codex speed");
      const latest = await this.store.read();
      if (!reload && this.codexReloads.has(agentId)) {
        this.codexReloadRescans.add(agentId);
        return;
      }
      const session = latest.sessions[agentId];
      if (
        reload &&
        (this.unrouted.has(agentId) ||
          !session ||
          session.family !== "codex" ||
          (reload.opens === 1 &&
            (session.accountId !== reload.opened?.wrote.accountId ||
              session.openedAt !== reload.opened.wrote.openedAt)))
      ) {
        throw new Error("the reopened session's account changed before its speed could be checked");
      }
      const account = findAccount(latest, this.runningOn(latest, agentId, "codex"));
      const enable = families[current.provider] === "codex" && this.canUseFast(account, Date.now());
      if (reload && enable) return;
      const tier = current.options?.service_tier;
      if (managed && !enable && tier != null && tier !== "default" && tier !== "fast" && !codexFastChoice(current)) {
        throw new Error("Paseo didn't report the Fast speed choice");
      }
      await syncCodexSpeed(agent, current, enable);
      if (reload) {
        const after = (await this.store.read()).sessions[agentId];
        if (
          this.unrouted.has(agentId) ||
          !after ||
          after.accountId !== session?.accountId ||
          after.openedAt !== session.openedAt
        ) {
          throw new Error("the reopened session's account changed while its speed was being checked");
        }
      }
    });
  }

  private async modelOnCreate(request: AgentCreateRequest, paseo: PaseoApi): Promise<AgentCreateRequest> {
    const { config, metadata } = request;
    const { model, provider, thinkingOptionId } = config;
    if (provider === OPENCODE_PROVIDER && model && isVertexModel(model))
      return { ...request, metadata: { ...metadata, [CREATED_MODEL_METADATA_KEY]: model } };
    const needsModel = !model || model === "default";
    const resolved =
      (needsModel && provider === "pi") || !FAMILIES.some((family) => family === provider)
        ? (await this.families.resolve(paseo))[provider]
        : provider;
    // Pi's host catalog can be empty until the account's environment reaches the new session.
    if (resolved === "pi" && needsModel) {
      const state = await this.store.read();
      const requested = requestedAccount(request);
      const pick = state.nextAgent.pi;
      if (!requested && pick && Date.parse(pick.until) > Date.now()) return request;
      const account = findAccount(state, requested ?? state.defaults.pi);
      if (account?.family !== "pi" || !account.vertex?.model) return request;
      const id = `google-vertex/${account.vertex.model}`;
      if (!isUsable(account, Date.now(), id, this.usage.get(account.id))) return request;
      return {
        ...request,
        config: { ...config, model: id },
        metadata: { ...metadata, [CREATED_MODEL_METADATA_KEY]: id },
      };
    }
    const agy = resolved === "antigravity";
    if (needsModel) {
      if (!agy) return request;
      const catalog = paseo.providers.listModels(provider, { cwd: config.cwd }).catch(() => null);
      if (!(await settles(catalog, 1500))) return request;
      const result = await catalog;
      const id = result?.models?.find((entry) => entry.isDefault && entry.isSelectable !== false)?.id;
      if (!id || id === "default" || result?.error) return request;
      return { ...request, metadata: { ...metadata, [CREATED_MODEL_METADATA_KEY]: id } };
    }
    const allRules = effectiveModelFallbacks(this.prefs);
    const chain: string[] = [];
    let family: Family | null = null;
    if (this.prefs.autoSwitch && !requestedAccount(request)) {
      const seen = new Set<string>([model]);
      let current = model;
      for (let hop = 0; hop < 3; hop += 1) {
        const match = allRules.find(
          (rule) => rule.provider === provider && rule.from === current && rule.to !== current && rule.to !== "default",
        );
        if (!match || seen.has(match.to)) break;
        family ??= match.provider;
        seen.add(match.to);
        chain.push(match.to);
        current = match.to;
      }
    }
    const state = await this.store.read();
    const applies = chain.length > 0 && family !== null;
    if (
      !applies &&
      !agy &&
      resolved !== "codex" &&
      !state.accounts.some((a) => a.excludedModels?.length || Object.keys(a.modelLimits).length)
    )
      return request;
    // The new agent may not be queryable when its first session opens.
    const withModel = (id: string) => ({
      ...request,
      config: id === model ? config : { ...config, model: id },
      metadata: { ...metadata, [CREATED_MODEL_METADATA_KEY]: id },
    });
    if (!applies || !family) return withModel(model);
    const pickTarget = (
      snapshot: StoredState,
      candidates: readonly string[],
    ): { to: string; account: StoredAccount } | null => {
      const now = Date.now();
      const pick = snapshot.nextAgent?.[family];
      if (pick && Date.parse(pick.until) > now) return null;
      if (this.predict(snapshot, family, now, model)) return null;
      if (
        this.prefs.paidApiFallback &&
        snapshot.accounts.some(
          (a) => a.family === family && isPaidStandIn(a, true) && isUsable(a, now, model, this.usage.get(a.id)),
        )
      )
        return null;
      for (const to of candidates) {
        const target = this.predict(snapshot, family, now, to)?.account;
        if (target && canStandIn(target, now, to, this.usage.get(target.id))) return { to, account: target };
      }
      return null;
    };
    if (
      !pickTarget(state, chain) ||
      this.availability.get(family)?.ok === false ||
      (await this.families.resolve(paseo))[provider] !== family
    )
      return withModel(model);
    const catalog: Promise<{
      models?: { id: string; isSelectable?: boolean; thinkingOptions?: { id: string }[] }[];
      error?: unknown;
    } | null> = paseo.providers.listModels(provider, { cwd: config.cwd }).catch((error: unknown) => {
      log(`could not list models from ${provider} to check a fallback`, error);
      return null;
    });
    if (!(await settles(catalog, 1500))) return withModel(model);
    const result = await catalog;
    if (!result || result.error || !result.models) return withModel(model);
    const selectable = chain.filter((id) => {
      const target = result.models?.find((entry) => entry.id === id && entry.isSelectable !== false);
      if (!target) return false;
      return (
        !thinkingOptionId ||
        thinkingOptionId === "default" ||
        Boolean(target.thinkingOptions?.some((option) => option.id === thinkingOptionId))
      );
    });
    if (selectable.length === 0 || !this.prefs.autoSwitch) return withModel(model);
    const chosen = pickTarget(await this.store.read(), selectable);
    if (!chosen) return withModel(model);
    this.recordActivity({
      kind: "fallback",
      family,
      accountLabel: chosen.account.label,
      reason: `Model fallback ${model} → ${chosen.to}`,
    });
    return withModel(chosen.to);
  }

  async onAgentCreate(
    original: AgentCreateRequest,
    context: PluginHookContext,
  ): Promise<AgentCreateRequest | undefined> {
    this.attach(context.paseo);
    // A hand-off's account is only for this hook: it isn't kept on the agent.
    const { metadata: sent = {} } = original;
    const named = sent[HANDOFF_ACCOUNT_METADATA_KEY];
    const handoffAccount = typeof named === "string" ? named : undefined;
    let request = original;
    if (HANDOFF_ACCOUNT_METADATA_KEY in sent) {
      const { [HANDOFF_ACCOUNT_METADATA_KEY]: _removed, ...rest } = sent;
      request = { ...original, metadata: rest };
    }
    if (!handoffAccount || request.config.provider === OPENCODE_PROVIDER) {
      try {
        request = await this.modelOnCreate(request, context.paseo);
      } catch (error) {
        log("could not check the new agent's model", error);
      }
    }
    const unchanged = request === original ? undefined : request;

    const codex = await this.codexFastOnCreate(request, context.paseo, handoffAccount).catch((error: unknown) => {
      log("could not set speed for a new Codex agent", error);
      return undefined;
    });
    return codex ?? unchanged;
  }

  /**
   * Route provider sessions on create, resume, refresh and import. If routing fails or Paseo
   * stops waiting (`abandoned`), the interactive session opens on the CLI login and routing
   * records for it are rolled back.
   */
  async onSessionOpen(
    request: PluginSessionOpenRequest,
    context: PluginHookContext,
    abandoned?: AbortSignal,
  ): Promise<PluginSessionOpenRequest | undefined> {
    if (request.purpose !== "interactive") return this.route(request, context);
    // Nothing opens, so there's nothing to record, nor to undo should routing fail.
    if (await this.keepsSession(request, context.paseo))
      return this.route(request, context, undefined, abandoned, true);
    const { agentId } = request;
    const opening: Opening = { startedAt: Date.now() };
    const routed = this.route(request, context, opening, abandoned);
    this.routing.set(routed, agentId);
    // Noted before Paseo opens the session, so a reload waiting for it knows (see `reopenAgent`).
    const giveUp = () => this.unrouted.add(agentId);
    abandoned?.addEventListener("abort", giveUp, { once: true });
    try {
      const result = await routed;
      if (opening.unavailable) {
        await this.openedUnavailable(request, opening);
        return result;
      }
      if (!abandoned?.aborted) {
        if (result) {
          // The session runs on the routed account, so the switch it was routed with is done.
          const waiting = this.waitingRows.get(agentId) ?? opening.superseded?.row;
          if (this.deferred.get(agentId) === opening.superseded) this.deferred.delete(agentId);
          this.waitingRows.delete(agentId);
          if (waiting && !this.reloads.has(agentId))
            await this.noteLanded(context.paseo, agentId, waiting, opening.session);
          this.failedMoves.delete(agentId);
          this.unrouted.delete(agentId);
        }
        return result;
      }
      this.unrouted.add(agentId);
      await this.openedUnrouted(context.paseo, request, opening).catch((undo: unknown) =>
        log(`could not undo routing ${agentId}`, undo),
      );
      return undefined;
    } catch (error) {
      if (error instanceof CodexModelUnavailable) {
        if (opening.placement) this.undoPlacement(opening.placement);
        throw error;
      }
      this.unrouted.add(agentId);
      await this.openedUnrouted(context.paseo, request, opening).catch((undo: unknown) =>
        log(`could not undo routing ${agentId}`, undo),
      );
      throw error;
    } finally {
      abandoned?.removeEventListener("abort", giveUp);
      const pick = opening.nextPick;
      if (pick && this.claimedNextPicks.get(pick.family) === opening) this.claimedNextPicks.delete(pick.family);
      this.routing.delete(routed);
    }
  }

  /**
   * A session routing didn't answer for runs on the CLI login. Forgets the account recorded for it
   * (by this routing, or for the session before when routing never got that far), so `runningOn`
   * reads the CLI login, unless a session opened since replaced the record. A Codex thread's new pin
   * goes too: the thread starts out where it runs. A Codex thread with no history yet (a new one, or
   * a ChatGPT hand-off pinned before it first opened) writes its history on the CLI login, which no
   * other account can read, so it's pinned there instead.
   */
  private async openedUnrouted(paseo: PaseoApi, request: PluginSessionOpenRequest, opening: Opening): Promise<void> {
    const { agentId } = request;
    if (opening.placement) this.undoPlacement(opening.placement);
    const family = (await this.families.resolve(paseo))[request.provider];
    let startsHere: Family | null = null;
    if (family && !this.adapters[family].portable) {
      const info = request.reason === "create" ? null : await agentInfo(paseo, agentId);
      if (request.reason === "create" || (info && !info.hasHistory)) startsHere = family;
    }
    const ours = (session: LiveSession) =>
      session.accountId === opening.session?.accountId && session.openedAt === opening.session.openedAt;
    await this.store.update((draft) => {
      const recorded = draft.sessions[agentId];
      if (recorded && (ours(recorded) || Date.parse(recorded.openedAt) < opening.startedAt))
        delete draft.sessions[agentId];
      const { pin } = opening;
      if (pin && sameBinding(draft.bindings[agentId], pin.wrote)) {
        if (pin.replaced) draft.bindings[agentId] = pin.replaced;
        else delete draft.bindings[agentId];
      }
      const pick = opening.nextPick;
      if (
        pick &&
        this.claimedNextPicks.get(pick.family) === opening &&
        !draft.nextAgent[pick.family] &&
        Date.parse(pick.value.until) > Date.now()
      ) {
        const account = findAccount(draft, pick.value.accountId);
        if (account?.signedIn && !account.disabled) draft.nextAgent[pick.family] = pick.value;
      }
      const cliLogin = startsHere && !draft.sessions[agentId] ? mainAccount(draft, startsHere) : undefined;
      if (cliLogin)
        draft.bindings[agentId] = { accountId: cliLogin.id, source: "thread", at: new Date().toISOString() };
    });
  }

  private notePlacement(accountId: string, now: number, rotation?: Family): Placement {
    if (rotation) this.turns[rotation] = (this.turns[rotation] ?? 0) + 1;
    const times = this.placements.get(accountId);
    if (times) times.push(now);
    else this.placements.set(accountId, [now]);
    return { accountId, at: now, rotation };
  }

  private undoPlacement({ accountId, at, rotation }: Placement): void {
    if (rotation && this.turns[rotation] !== undefined) this.turns[rotation]--;
    const times = this.placements.get(accountId);
    if (!times) return;
    const index = times.indexOf(at);
    if (index !== -1) times.splice(index, 1);
    if (!times.length) this.placements.delete(accountId);
  }

  private pendingOn(accountId: string, now: number): number {
    let count = 0;
    const times = this.placements.get(accountId);
    if (times) for (const at of times) if (elapsedMs(at, now) < PENDING_MS) count++;
    return count;
  }

  private pacing(now: number): Pacing | undefined {
    return this.prefs.balanceNewAgents
      ? { routingStrategy: this.prefs.routingStrategy, pendingOf: (id) => this.pendingOn(id, now) }
      : undefined;
  }

  /** One log line per balanced placement: every candidate's pace scores (and a Claude account's weekly room) and recent 5-hour readings. */
  private logPlacement(
    state: StoredState,
    family: Family,
    agentId: string,
    chosen: StoredAccount,
    now: number,
    why: string,
  ): void {
    const parts = accountsOf(state, family)
      .filter((account) => canStandIn(account, now, null, this.usage.get(account.id)))
      .map((account) => {
        const pending = this.pendingOn(account.id, now);
        const usage = this.usage.get(account.id);
        const pace = paceScore(usage, pending, now);
        const seen = this.usageHistory.get(account.id)?.join("/") ?? "none";
        const room = family === "claude" ? weeklyRoomScore(usage, pending, now) : null;
        return `${account.label} 5h ${pace.fiveHour.toFixed(1)} wk ${pace.weekly.toFixed(1)} score ${pace.score.toFixed(1)} gated ${pace.gated ? "yes" : "no"} pending ${pending} seen 5h ${seen}${family === "claude" ? ` week room ${room === null ? "?" : room.toFixed(2)}` : ""}`;
      });
    console.log(logLine(`[Paseo Subscriptions] placed ${agentId} on ${chosen.label} (${why}): ${parts.join("; ")}`));
  }

  /**
   * An unrouted session uses the CLI login. Forget the previous session without overwriting a
   * concurrent open. Keep bindings for reactivation and count the reload as unsuccessful.
   */
  private async openedUnavailable(request: PluginSessionOpenRequest, opening: Opening): Promise<void> {
    const { agentId } = request;
    this.unrouted.add(agentId);
    const ended = (session: LiveSession | undefined) =>
      session !== undefined && Date.parse(session.openedAt) < opening.startedAt;
    if (!ended((await this.store.read()).sessions[agentId])) return;
    await this.store.update((draft) => {
      if (ended(draft.sessions[agentId])) delete draft.sessions[agentId];
    });
  }

  /**
   * Whether Paseo only asks where a running session would open, and keeps it for now. It asks with the
   * `refresh` a reopen sends, after the plugin (re)starts and when a plugin that runs before this one
   * changed. If the answer differs from how the session runs, Paseo reopens it once its turn, background
   * work and subagents have ended, and asks again then. Recording the first answer would blame the new
   * account for a limit the running session hits.
   *
   * A reopen cancels the turn before it asks, so a running turn settles it. So does being the first
   * question since the plugin started, as Paseo asks before it reopens a session it finds changed. The
   * agent's state can't: it doesn't show a running subagent. A reload forced before that question is
   * taken for it, until the session next opens. Any later question about a session
   * without a turn can't be told from a forced reload, and counts as a reopen.
   */
  private async keepsSession(request: PluginSessionOpenRequest, paseo: PaseoApi): Promise<boolean> {
    const { agentId } = request;
    const first = !this.answered.has(agentId);
    this.answered.add(agentId);
    if (request.reason !== "refresh" || this.reloads.has(agentId)) return false;
    if (first) return true;
    const info = await deadline(lookUpAgent(paseo, agentId), 3_000, "Paseo didn't answer in time").catch(
      (error: unknown) => {
        log(`could not check whether ${agentId}'s session is still running`, error);
        return null;
      },
    );
    return info?.inTurn === true;
  }

  /** Candidate Codex login model catalogs (cached 1 min so create + open share one read). */
  private async codexCatalogs(
    state: StoredState,
    family: Family,
    model: string | null | undefined,
  ): Promise<Map<string, ReadonlySet<string>> | null> {
    const adapter = this.adapters.codex;
    if (family !== "codex" || !model || model === "default" || !adapter.models) return null;
    const readModels = adapter.models.bind(adapter);
    const catalogs = new Map<string, ReadonlySet<string>>();
    const candidates = accountsOf(state, "codex").filter(
      (account) => account.signedIn && !account.disabled && !usesApiKey(account),
    );
    await Promise.all(
      candidates.map(async (account) => {
        const models = await readModels(this.homeNow(account));
        if (models) catalogs.set(account.id, models);
      }),
    );
    return catalogs;
  }

  /** `kept`: the session stays open for now (see `keepsSession`), so where it runs isn't changed. */
  private async route(
    request: PluginSessionOpenRequest,
    context: PluginHookContext,
    opening?: Opening,
    abandoned?: AbortSignal,
    kept = false,
  ): Promise<PluginSessionOpenRequest | undefined> {
    if (abandoned?.aborted) return undefined;
    this.attach(context.paseo);
    if (request.provider === OPENCODE_PROVIDER && request.purpose === "interactive") {
      const account = (await this.store.read()).accounts.find((a) => a.vertex?.openCode);
      if (
        !account?.vertex ||
        process.env.PASEO_OPENCODE_SERVER_URL ||
        request.env.PASEO_OPENCODE_SERVER_URL ||
        process.platform === "win32"
      )
        return undefined;
      const model =
        request.reason === "create"
          ? request.metadata?.[CREATED_MODEL_METADATA_KEY]
          : (await agentInfo(context.paseo, request.agentId))?.model;
      if (
        typeof model !== "string" ||
        !isVertexModel(model) ||
        !isUsable(account, Date.now(), model, this.usage.get(account.id))
      )
        return undefined;
      // A dedicated wrapper cannot be applied to a configured external server.
      const config = await context.paseo.config.get().catch(() => null);
      if (!config) return undefined;
      const provider = asRecord(asRecord(config.config.providers)?.[request.provider]);
      if (asRecord(provider?.env)?.PASEO_OPENCODE_SERVER_URL) return undefined;
      await assertVertexIdentity(account);
      const current = findAccount(await this.store.read(), account.id);
      if (
        !current ||
        !isDeepStrictEqual(current.vertex, account.vertex) ||
        current.identity !== account.identity ||
        !isUsable(current, Date.now(), model, this.usage.get(current.id))
      )
        return undefined;
      // OpenCode runs inference in a shared server unless the launch has a wrapper.
      return {
        ...request,
        wrap: request.wrap ?? ["/usr/bin/env"],
        env: applyEnv(vertexClientEnv("opencode", account.vertex), request.env),
      };
    }
    this.noteAccountHomes(await this.store.read());
    const family = (await this.families.resolve(context.paseo))[request.provider];
    if (!family) return undefined;
    // A family known not to work here (Antigravity off Linux, with a registry made on Linux, say) gives an
    // added account no env of its own: the session runs on the CLI login, so it isn't routed or
    // recorded. Until availability is first checked, sessions are routed as usual.
    if (this.availability.get(family)?.ok === false) {
      if (opening) opening.unavailable = true;
      console.log(
        logLine(
          `[Paseo Subscriptions] ${request.provider} agent ${request.agentId} not routed: ${PROVIDER_NAME[family]} isn't available here (${request.reason})`,
        ),
      );
      return undefined;
    }
    const adapter = this.adapters[family];
    // A move a stop cut short is finished first, so no session opens on a folder that has moved.
    await this.finishRecordedMoves(true);
    const now = Date.now();
    const interactive = request.purpose === "interactive";
    // The first session a Paseo Subscriptions reload opens is the one it rolls back if the reload fails.
    const reload = interactive ? this.reloads.get(request.agentId) : undefined;
    if (reload) reload.opens += 1;
    const ownReload = reload?.opens === 1;
    const firstOpen =
      request.reason === "create" &&
      !this.agentModels.has(request.agentId) &&
      request.metadata?.[AGENT_METADATA_KEY] !== request.agentId;
    const createdModel = firstOpen ? request.metadata?.[CREATED_MODEL_METADATA_KEY] : undefined;
    if (typeof createdModel === "string" && createdModel) this.agentModels.set(request.agentId, createdModel);
    else await settles(this.modelOf(context.paseo, request.agentId), 3_000);
    let state = await this.store.read();
    const main = family === "claude" ? claudeMainOf(request.provider) : null;
    if (main) {
      this.agentMains.set(request.agentId, main);
      await this.checkScopeSignIns(main, state);
    } else {
      this.agentMains.delete(request.agentId);
    }
    if (interactive && !reload && (await this.dropStaleMove(context.paseo, request, family, state, kept)))
      state = await this.store.read();
    const scoped = this.scopedState(state, main);
    const input: RouteInput = {
      agentId: request.agentId,
      family,
      reason: request.reason,
      now,
      autoSwitch: this.prefs.autoSwitch,
      balanceNewAgents: this.prefs.balanceNewAgents,
      paidFallback: this.prefs.paidApiFallback && !this.noneSignedIn(scoped, main),
      paidApi: this.prefs.paidApiFallback,
      autoRedeem: this.prefs.autoRedeem,
      portable: adapter.portable,
      usageOf: this.usageOf,
      // Alignment and the account button decide with the same stand-in rule, so a reopen lands where they expect.
      current:
        request.reason === "create"
          ? undefined
          : this.standingIn(scoped, request.agentId, family, request.reason === "refresh"),
      requested: request.reason === "create" ? requestedAccount(request) : undefined,
      allowNextPick: takesNextPick(request),
      ...this.pacing(now),
      weightTurn: this.turns[family],
      model: typeof createdModel === "string" ? createdModel : (this.agentModels.get(request.agentId) ?? null),
    };
    const catalogs =
      typeof createdModel === "string" && interactive ? await this.codexCatalogs(scoped, family, createdModel) : null;
    if (catalogs) {
      abandoned?.throwIfAborted();
      state = await this.store.read();
      input.now = Date.now();
    }
    const selectAccount = (current: StoredState) =>
      chooseCodexAccount(this.scopedState(current, main), input, catalogs ?? new Map());
    const first = selectAccount(state);
    if (!first) {
      if (opening) opening.unavailable = true;
      return undefined;
    }
    if (main && !first.account.signedIn) {
      if (opening) opening.unavailable = true;
      console.log(
        logLine(
          `[Paseo Subscriptions] ${request.provider} agent ${request.agentId} not routed: no account is signed in in ${shownPath(main)}`,
        ),
      );
      return undefined;
    }
    if (first.bind?.source === "balance")
      this.logPlacement(
        state,
        family,
        request.agentId,
        first.account,
        now,
        first.bind.selectionReason ? `new agent, ${first.bind.selectionReason}` : "new agent",
      );
    // Recorded before any await, so concurrent creates see each other's placements, and moved below
    // if the session opens elsewhere. Only the user's own agents count, not Paseo's helpers.
    const weighted =
      first.bind?.source === "balance" && this.prefs.routingStrategy === "weighted" && !usesApiKey(first.account);
    const placement =
      !kept && takesNextPick(request) && (request.reason === "create" || first.skipped)
        ? this.notePlacement(first.account.id, now, weighted ? family : undefined)
        : undefined;
    if (opening) opening.placement = placement;
    let decision = first;
    const assertRegistered = (latest: StoredState) => {
      const current = findAccount(latest, decision.account.id);
      if (!current) throw new Error(`${decision.account.label} was removed while its session was opening.`);
      if (main && !decision.account.signedIn)
        throw new Error(`${decision.account.label} is not signed in for ${shownPath(main)}.`);
      if (current.disabled && !decision.account.disabled && (input.portable || request.reason === "create"))
        throw new Error(`${current.label} was disabled while its session was opening.`);
      if (
        decision.account.vertex &&
        (!isDeepStrictEqual(current.vertex, decision.account.vertex) ||
          current.identity !== decision.account.identity ||
          current.disabled !== decision.account.disabled ||
          !current.signedIn)
      )
        throw new Error("Vertex AI settings changed while the session was opening. Try again.");
    };
    const prepare = async (account: StoredAccount) => {
      // Taken before anything else waits, so a move of this home that hasn't finished gives way (see
      // `moveAccountHome`); one that has is followed. Routing itself never waits for a move.
      const home = this.homeNow(account);
      this.routedAt.set(account.id, Date.now());
      if (account.vertex && home) {
        if (!isAccountHome(home, account.family) || !(await isOwnHome(home)))
          throw new Error("Invalid Vertex AI account folder.");
        await assertVertexIdentity(account);
        if (account.family === "claude") await prepareVertexClaudeHome(home);
        else await mkdir(home, { recursive: true, mode: 0o700 });
      } else if (account.kind === "managed" && home && home === account.home && !this.moving.has(account.id)) {
        await adapter
          .prepareHome(home, this.stillHas(account))
          .catch((error: unknown) => log(`could not refresh the home of ${account.label}`, error));
      }
    };

    await prepare(first.account);
    if (abandoned?.aborted) return undefined;
    const seenBinding = state.bindings[request.agentId]?.accountId;
    const bindingChanged = (bind: Binding | null) => bind !== null && seenBinding !== bind.accountId;
    // An interactive session is recorded even when it opens on the account the last one did: when it
    // opened tells it from a session that has ended since (see `onAgentClosed`, `forgetEndedSessions`).
    // Nothing is when no agent's session opens here: a pin is only given up for a session that moves.
    const opens = interactive && !kept;
    if (opens) {
      await this.store.update((draft) => {
        if (abandoned?.aborted) return;
        // The pick is claimed here, with the binding it brings, so only one session gets it: one that
        // finds it taken or changed since it decided decides again on what's there now.
        if (decision.nextPick && !samePick(draft.nextAgent[family], decision.nextPick)) {
          const replacement = selectAccount(draft);
          if (!replacement) throw new Error("The next-agent pick changed and no account can replace it.");
          decision = replacement;
        } else if (draft.bindings[request.agentId]?.accountId !== seenBinding) {
          // The user picked another account while this one was being prepared.
          decision = selectAccount(draft) ?? decision;
        }
        if (opening) opening.superseded = this.deferred.get(request.agentId);
        assertRegistered(draft);
        if (decision.nextPick) {
          draft.nextAgent[family] = null;
          if (opening) {
            opening.nextPick = { family, value: decision.nextPick };
            this.claimedNextPicks.set(family, opening);
          }
        }
        const { bind } = decision;
        // Don't overwrite a choice the user made during this decision.
        if (bind && bindingChanged(bind) && draft.bindings[request.agentId]?.accountId === seenBinding) {
          if (opening && (!adapter.portable || decision.nextPick))
            opening.pin = { wrote: bind, replaced: draft.bindings[request.agentId] };
          draft.bindings[request.agentId] = bind;
        }
        const session: LiveSession = { accountId: decision.account.id, family, openedAt: new Date(now).toISOString() };
        if (decision.account.vertex && decision.account.identity) session.vertexIdentity = decision.account.identity;
        if (this.fellBackTo(draft, request.agentId, family, decision.account)) session.standIn = true;
        if (reload && ownReload) reload.opened = { replaced: draft.sessions[request.agentId], wrote: session };
        draft.sessions[request.agentId] = session;
        if (opening) opening.session = session;
      });
    }
    if (abandoned?.aborted) return undefined;
    const { account } = decision;
    if (account.id !== first.account.id) {
      if (placement) {
        this.undoPlacement(placement);
        if (opening) opening.placement = this.notePlacement(account.id, now, placement.rotation);
      }
      await prepare(account);
    }
    const session = typeof request.cwd === "string" && request.cwd ? { cwd: request.cwd } : undefined;
    const env =
      account.vertex && account.home
        ? await vertexEnv(account, account.home, session?.cwd)
        : await adapter.env(this.homeNow(account), session);
    if (abandoned?.aborted) return undefined;
    assertRegistered(await this.store.read());
    const accountHome = this.homeNow(account);
    if (main) {
      const own = await this.claudeMainHomeFor(main, account, accountHome);
      const through = await this.folderClearText(main, account);
      if (through)
        throw new Error(
          `${account.label} sends its key over plain http://, and in ${shownPath(main)} it would go through ${maskProxy(through)}, which could read it.`,
        );
      env.CLAUDE_CONFIG_DIR = own;
      env.CLAUDE_SECURESTORAGE_CONFIG_DIR = own;
    } else if (family === "claude") {
      const through = await this.cliFolderClearText(request.provider, account, accountHome);
      if (through)
        throw new Error(
          `${account.label} sends its key over plain http://, and for ${request.provider} it would go through ${maskProxy(through)}, which could read it.`,
        );
    }
    if (decision.nextPick && Date.parse(decision.nextPick.until) > now) {
      console.log(
        logLine(
          `[Paseo Subscriptions] next-agent pick ${decision.bind?.source === "user" ? "used" : "dropped, as its account can't take agents now"}: ${request.agentId}`,
        ),
      );
    }
    // An agent is named as its session opens rather than all of them at once: the write counts as
    // a change to the agent, and would put every agent at the top of lists sorted by their last one.
    // Not waited for: Paseo applies a write to the agent being opened once it has opened.
    const { metadata } = request;
    if (interactive && metadata && metadata[AGENT_METADATA_KEY] !== request.agentId)
      this.nameAgent(context.paseo, request.agentId);
    // A new agent is in the next state the app reads, so its composer has its account at once. Paseo
    // lists the agent only after this, so the list is dropped again once it says so (`onAgentCreated`).
    if (request.reason === "create") this.agentCache = null;
    if (
      input.requested &&
      seenBinding === undefined &&
      !(decision.bind?.source === "user" && account.id === input.requested)
    ) {
      console.log(
        logLine(
          `[Paseo Subscriptions] the account chosen for ${request.agentId} before it started can't take it now, so it starts as any new agent would`,
        ),
      );
    }
    this.activeAt.set(account.id, now);
    if (interactive && (request.reason === "create" || decision.skipped)) {
      this.recordActivity({
        kind: decision.skipped ? "switch" : "route",
        family,
        accountLabel: account.label,
        fromLabel: decision.skipped?.account.label ?? null,
        agentId: request.agentId,
        reason: decision.skipped
          ? `Skipped ${decision.skipped.account.label} (${decision.skipped.why})`
          : decision.bind?.source === "balance"
            ? `New agent (${this.prefs.routingStrategy})`
            : `New agent (${request.reason})`,
      });
    }
    console.log(
      logLine(
        `[Paseo Subscriptions] ${request.provider} agent ${request.agentId} → ${account.label} (${request.reason}${
          decision.skipped ? `; skipped ${decision.skipped.account.label}: ${decision.skipped.why}` : ""
        }${kept && account.id !== this.runningOn(state, request.agentId, family) ? "; once its running work ends" : ""})`,
      ),
    );
    return { ...request, env: applyEnv(env, request.env) };
  }

  private async prepareMainHome(main: string, account: StoredAccount, home: string | null): Promise<string> {
    const proxy = account.kind === "main" ? (await readMainProxy()).proxy : null;
    return prepareClaudeMainHome(main, account.id, home, this.stillHas(account), proxy);
  }

  private async claudeMainHomeFor(main: string, account: StoredAccount, home: string | null): Promise<string> {
    const moving = async () => this.moving.has(account.id) || (await this.store.read()).moves[account.id] !== undefined;
    if (!(await moving())) {
      try {
        return await this.prepareMainHome(main, account, home);
      } catch (error) {
        if (!(await moving())) throw error;
      }
    }
    const key = account.auth === "api" && !isBedrockAccount(account);
    if (!key && (await hasClaudeMainHome(main, account.id))) return claudeMainHome(main, account.id);
    throw new Error(`${account.label}'s folder is being moved. Try again once that's done (its card says when).`);
  }

  /**
   * Notes a turn starting or ending on the agent, at a time no earlier event of the agent's shares, so
   * the time an event was noted at also tells whether another came after it (see `untouchedSince`).
   */
  private noteTurn(agentId: string): number {
    const at = Math.max(Date.now(), (this.turnAt.get(agentId) ?? 0) + 1);
    this.turnAt.set(agentId, at);
    this.quotaWait.delete(agentId);
    return at;
  }

  /** A turn uses the account from its first token, so a long one keeps its usage fresh too. */
  async onTurnStarted(
    agent: { id: string; provider: string; turnId?: string | null },
    context: PluginHookContext,
  ): Promise<void> {
    // A redelivered start for the turn already noted (and whose end may already be handled) must not
    // mint a fresh stamp: `endedTurns` keys on that stamp, so a new one would let the redelivered
    // end fail over and note a second time. A start with no id, or a different id, is a new turn.
    if (agent.turnId && this.turnStartedId.get(agent.id) === agent.turnId) return;
    if (agent.turnId) this.turnStartedId.set(agent.id, agent.turnId);
    else this.turnStartedId.delete(agent.id);
    this.turnStartedAt.set(agent.id, this.noteTurn(agent.id));
    // A noted start is a new turn, so its end is handled again even when it carries the id (and
    // filler) of a turn already handled: the ended hook dedups on that id only until here.
    this.endedTurns.delete(agent.id);
    this.attach(context.paseo);
    const family = (await this.families.resolve(context.paseo))[agent.provider];
    const state = await this.store.read();
    const accountId =
      family && (state.sessions[agent.id]?.accountId ?? this.unrecordedOn(state, agent.id, agent.provider, family));
    const held = this.heldRows.get(agent.id) ?? [];
    this.heldRows.delete(agent.id);
    const openedAt = Date.parse(state.sessions[agent.id]?.openedAt ?? "");
    for (const row of held) {
      // A switch that waited for the next session: this turn's made it, or one opened elsewhere since.
      if (row.outcome === "pending" && row.to === findAccount(state, accountId)?.label) {
        // An unconfirmed reload of a thread in its own tab landed after all, so nothing is left of its move.
        const waiting = this.deferred.get(agent.id);
        if (waiting?.sameConversation && waiting.row?.to === row.to) {
          this.deferred.delete(agent.id);
          if (row.reason === "limit") this.switchGuard.note(agent.id, Date.now());
        }
        const made: SwitchRow = { ...row, outcome: "switched", detail: null, at: new Date().toISOString() };
        await this.appendRow(context.paseo, agent.id, await this.landed(made, agent.id));
      } else if (row.outcome !== "pending" || !(openedAt > Date.parse(row.at)))
        await this.appendRow(context.paseo, agent.id, row);
    }
    if (accountId && findAccount(state, accountId)) this.activeAt.set(accountId, Date.now());
  }

  /**
   * When the ended turn began, if that was noted. A message that failed before its turn began ends
   * with no ID, and an ID on the last noted start makes that another turn's.
   */
  private startOf(agentId: string, event: TurnEnded): number | undefined {
    return !event.turnId && this.turnStartedId.has(agentId) ? undefined : this.turnStartedAt.get(agentId);
  }

  /**
   * Whether this turn end was handled already; notes it when it wasn't. A redelivered hook must not
   * fail over, carry on or finish a deferred move twice. The digest joins the turn's start stamp with
   * the delivery as sent, so a redelivery matches and the next turn (new stamp, however alike)
   * doesn't. Without a noted start (the plugin restarted mid-turn) the turn ID alone tells them
   * apart; with neither, nothing does, so the end is handled.
   */
  private alreadyEnded(agentId: string, event: TurnEnded): boolean {
    const stamp = this.startOf(agentId, event);
    if (stamp === undefined && !event.turnId) return false;
    const digest = createHash("sha256")
      .update(JSON.stringify([event.turnId ?? "", stamp ?? "", event.outcome]))
      .digest("hex");
    const handled = this.endedTurns.get(agentId) ?? new Set<string>();
    if (handled.has(digest)) return true;
    handled.add(digest);
    // A redelivery comes with its turn, so the oldest digests (insertion order) go.
    while (handled.size > ENDED_TURNS_KEPT) {
      const oldest = handled.values().next().value;
      if (oldest === undefined) break;
      handled.delete(oldest);
    }
    this.endedTurns.set(agentId, handled);
    return false;
  }

  async onTurnEnded(event: TurnEnded, context: PluginHookContext): Promise<void> {
    const agentId = event.agent.id;
    // Asked before the end is noted: a second noted end would read as newer activity, and cancel the
    // follow-up of the first delivery.
    if (this.alreadyEnded(agentId, event)) return;
    const startedAt = this.startOf(agentId, event);
    const endedAt = this.noteTurn(agentId);
    this.attach(context.paseo);
    const family = (await this.families.resolve(context.paseo))[event.agent.provider];
    if (!family) return;
    const adapter = this.adapters[family];
    // The account the turn ran on, read before anything that takes a while: the agent may be moved
    // meanwhile, and the limit is still this account's. While a Paseo Subscriptions reload is under way, it's the
    // account of the session that reload's record replaced: Paseo asks where the new session opens
    // before it closes the old one, which can go on answering until then.
    const ranOn = await this.store.read();
    const { opened } = this.reloads.get(agentId) ?? {};
    const recorded = opened ? opened.replaced : ranOn.sessions[agentId];
    const accountId = recorded?.accountId ?? this.unrecordedOn(ranOn, agentId, event.agent.provider, family) ?? null;
    const ranAccount = findAccount(ranOn, accountId);
    const session = opened ? opened.replaced : ranOn.sessions[agentId];
    if (session?.vertexIdentity && session.vertexIdentity !== ranAccount?.identity) {
      await this.finishDeferred(context.paseo, agentId, family);
      return;
    }
    if (ranAccount) this.activeAt.set(ranAccount.id, Date.now());
    const azure = ranAccount !== undefined && isAzureAccount(ranAccount);
    const bedrock = ranAccount !== undefined && isBedrockAccount(ranAccount);
    // Keys a redelivered turn-ended hook, so its uncounted note counts once (see `noteUncounted`).
    // Without a turn id it falls back to the turn's start, never its end: a redelivery notes a
    // fresher end time than the first delivery did.
    const turnKey = `${agentId}:${event.turnId ?? startedAt ?? endedAt}`;
    // A message Paseo couldn't start has neither, and used no tokens.
    const ran = Boolean(event.turnId) || startedAt !== undefined;
    if (ran && ranAccount?.auth === "api" && ranAccount.family === "codex" && accountId)
      void this.countAzureTurn(context.paseo, agentId, accountId, event.outcome.kind, turnKey).catch((error: unknown) =>
        log(`could not count the tokens of ${agentId}'s turn`, error),
      );
    if (ran && ranAccount?.auth === "api" && ranAccount.family === "claude" && accountId) {
      const openedAt = Date.parse(session?.openedAt ?? "") || 0;
      const since = startedAt ?? Math.max(openedAt, endedAt - 60 * 60_000);
      void this.countBedrockTurn(context.paseo, agentId, accountId, since, turnKey).catch((error: unknown) =>
        log(`could not count the tokens of ${agentId}'s turn`, error),
      );
    }
    if (event.outcome.kind === "completed") this.sameConversationBlocked.delete(agentId);
    if (event.outcome.kind !== "canceled") {
      const turn = await this.readTurn(context.paseo, event);
      // A turn on the account a pending move leaves says nothing of the one it goes to.
      const binding = ranOn.bindings[agentId];
      const unproven = binding?.accountId === accountId ? binding.unproven : undefined;
      if (binding && unproven && unproven.fromAccountId !== accountId && encryptedResumeFailure(turnFailedText(turn))) {
        await this.revertSameConversation(context.paseo, agentId, binding, unproven);
        await this.finishDeferred(context.paseo, agentId, family);
        return;
      }
      // A model the account's region doesn't offer is that model's problem, not the account's: the
      // agent stays, and its timeline says how to fix it (see `detectBedrockModelUnavailable`).
      const unavailable = bedrock ? detectBedrockModelUnavailable(turn) : null;
      if (unavailable && ranAccount) {
        console.log(
          logLine(
            `[Paseo Subscriptions] ${agentId}'s model isn't available on ${ranAccount.label}: ${unavailable.message}`,
          ),
        );
        await this.noteBedrockTurn(
          context.paseo,
          agentId,
          ranAccount,
          bedrockModelNote(ranAccount.label, unavailable.model),
        );
        await this.finishDeferred(context.paseo, agentId, family);
        return;
      }
      const hit = this.limitOf(family, ranAccount, turn);
      if (unproven && !hit && event.outcome.kind === "completed")
        await this.store.update((draft) => {
          const shown = draft.bindings[agentId];
          if (sameBinding(shown, binding)) delete shown?.unproven;
        });
      if (hit?.kind === "window" && family === "antigravity") {
        const model = await this.modelNow(context.paseo, agentId);
        if (model && fold(model) !== "default") {
          hit.scope = antigravityModelScope(model, accountId ? this.usage.get(accountId) : undefined) ?? model;
        }
      }
      if (
        hit?.kind === "budget" &&
        ranAccount &&
        (await this.onlyFableNeedsCredits(context.paseo, agentId, ranAccount))
      )
        Object.assign(hit, { kind: "window", scope: "fable" });
      const bedrockRefusal = bedrock ? detectBedrockRefusal(turn) : null;
      const refusal = azure
        ? detectAzureSignOut(turn)
        : bedrock
          ? (bedrockRefusal?.message ?? null)
          : // Nothing checks a key again, and a completed turn's reply or warning may be about another service.
            ((ranAccount?.auth === "api" && event.outcome.kind !== "failed" ? null : adapter.detectSignOut(turn)) ??
            (family === "codex" && ranAccount?.auth === "api" ? detectOpenAiKeyRefusal(turn) : null));
      // A Pi account holds an Anthropic key, and another provider refused its own here.
      const othersKey =
        family === "pi" &&
        refusal &&
        /^(?!anthropic\/)[^/]+\//.test((await this.modelNow(context.paseo, agentId)) ?? "");
      const problem: Problem | null = hit
        ? { kind: "limit", hit, startedAt: ran ? startedAt : endedAt }
        : ranAccount &&
            refusal &&
            !othersKey &&
            (await this.signedOutFor(agentId, ranAccount, refusal, bedrockRefusal?.model === true))
          ? { kind: "signed_out" }
          : null;
      if (problem) {
        await this.handleUnavailable(context.paseo, agentId, family, problem, endedAt, ranAccount);
        // A move asked for during the turn still happens when failover didn't move the agent
        // itself (automatic switching off, say), and goes where it was asked to.
        await this.finishDeferred(context.paseo, agentId, family);
        return;
      }
    }
    await this.finishDeferred(context.paseo, agentId, family);
    // The turn just used the account: read its usage again as soon as the provider allows.
    if (accountId)
      void this.refreshUsage(accountId).catch((error: unknown) => log(`usage refresh for ${accountId} failed`, error));
  }

  /**
   * Whether a spend limit that stopped the agent's turn holds only its Fable model: Fable uses credits
   * past its own allowance, and with room in the windows all models share, the others need none.
   */
  private async onlyFableNeedsCredits(paseo: PaseoApi, agentId: string, account: StoredAccount): Promise<boolean> {
    if (account.family !== "claude" || account.auth !== "subscription") return false;
    const shared = this.usage.get(account.id)?.windows.filter(capsAccount);
    if (!shared?.length || shared.some((window) => window.usedPercent >= 90)) return false;
    return /fable/i.test((await this.modelNow(paseo, agentId)) ?? "");
  }

  /** The limit a turn on `account` ended on. An API key fails on its API's errors, not a subscription's notices. */
  private limitOf(family: Family, account: StoredAccount | undefined, turn: TurnEvent): LimitHit | null {
    if (account && isBedrockAccount(account)) return detectBedrockLimit(turn);
    const own = account && isAzureAccount(account) ? null : this.adapters[family].detectLimit(turn);
    const onKey = account?.family === "codex" && usesApiKey(account);
    return own ?? (onKey ? detectAzureLimit(turn) : null);
  }

  /**
   * The ended turn with its rows, read from the tail of the agent's timeline: Claude reports its limits
   * as an ordinary reply. A turn that never started (`turnId === null`) has none. If the page can't be
   * read within `TURN_READ_MS` the turn has no rows: its failure is still read, and a switch waiting
   * for the turn to end isn't held up.
   *
   * The page can reach back into earlier turns, and a later turn may have started by the time it's
   * read, so only this turn's rows count (`turnRows()` in limits.ts): a turn Claude starts by itself
   * has no message to stop at, and must not find the last turn's limit again. Paseo's
   * `[System Error]` row carries no turn id, but it repeats the failure the hook sends.
   */
  private async readTurn(
    paseo: PaseoApi,
    event: TurnEnded,
  ): Promise<TurnEnded & { timeline: readonly AgentTimelineItem[] }> {
    const { turnId } = event;
    if (!turnId) return { ...event, timeline: [] };
    try {
      const page = await deadline(
        paseo.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", limit: 40 }),
        TURN_READ_MS,
        "Paseo didn't send the agent's timeline in time",
      );
      return { ...event, timeline: turnRows(page.entries, turnId) };
    } catch (error) {
      log(`could not read the last turn of ${event.agent.id}`, error);
      return { ...event, timeline: [] };
    }
  }

  /**
   * A closed agent runs nowhere until a session opens again: through routing, which records it, or
   * while Paseo Subscriptions is off, on the CLI login, which no record stands for. So its record goes, unless a
   * session opened since the close.
   */
  async onAgentClosed(agentId: string): Promise<void> {
    const closedAt = Date.now();
    const waiting = this.deferred.get(agentId);
    const unconfirmed = waiting?.sameConversation || this.unconfirmed.has(agentId);
    this.clearSession(agentId);
    if (waiting?.sameConversation && waiting.row) this.waitingRows.set(agentId, waiting.row);
    const ended = (session: LiveSession | undefined) =>
      session !== undefined && Date.parse(session.openedAt) < closedAt;
    if (!ended((await this.store.read()).sessions[agentId])) return;
    await this.store.update((draft) => {
      const session = draft.sessions[agentId];
      if (!session || !ended(session)) return;
      // An unconfirmed reload may never have opened the session it recorded, unless a turn ran in it.
      if (unconfirmed && !this.turnRan(agentId, session)) delete draft.sessions[agentId];
      else endSession(draft, agentId);
    });
  }

  /** Whether a turn has started since the agent's `session` opened. */
  private turnRan(agentId: string, session: LiveSession): boolean {
    return (this.turnStartedAt.get(agentId) ?? 0) >= Date.parse(session.openedAt);
  }

  /**
   * Paseo has listed a new agent. A list read between its session opening and now doesn't have it,
   * and would keep its composer without an account until the app next asks.
   */
  onAgentCreated(context?: PluginHookContext): void {
    this.agentCache = null;
    if (context) {
      this.attach(context.paseo);
      this.checkCodexSpeed(true);
    }
  }

  /** Drops everything kept in memory for an agent that's gone. */
  private forgetAgent(agentId: string): void {
    this.agentMains.delete(agentId);
    this.agentModels.delete(agentId);
    this.naming.delete(agentId);
    this.unnamed.delete(agentId);
    this.turnAt.delete(agentId);
    this.quotaWait.delete(agentId);
    this.continuedTurns.delete(agentId);
    this.turnStartedAt.delete(agentId);
    this.turnStartedId.delete(agentId);
    this.endedTurns.delete(agentId);
    this.heldRows.delete(agentId);
    this.waitingRows.delete(agentId);
    this.unconfirmed.delete(agentId);
    this.switchGuard.forget(agentId);
    this.guardNoticeAt.delete(agentId);
    this.guardNoticeAt.delete(`${agentId}:elsewhere`);
    this.sameConversationBlocked.delete(agentId);
    this.clearSession(agentId);
  }

  private clearSession(agentId: string): void {
    this.answered.delete(agentId);
    this.deferred.delete(agentId);
    this.alignedAt.delete(agentId);
    this.failedMoves.delete(agentId);
    this.unrouted.delete(agentId);
  }

  async onAgentArchived(agentId: string): Promise<void> {
    this.agentCache = null;
    this.forgetAgent(agentId);
    if (!(await this.store.read()).sessions[agentId]) return;
    await this.store.update((draft) => endSession(draft, agentId));
  }

  /** Timeline note for a rejected Bedrock turn that leaves the account unchanged. */
  private async noteBedrockTurn(
    paseo: PaseoApi,
    agentId: string,
    account: StoredAccount,
    detail: string,
  ): Promise<void> {
    await this.appendRow(paseo, agentId, {
      family: "claude",
      from: account.label,
      to: account.label,
      reason: "manual",
      resetsAt: null,
      ...NOT_CONTINUED,
      outcome: "stayed",
      detail,
      at: new Date().toISOString(),
    });
  }

  private async signedOutFor(
    agentId: string,
    account: StoredAccount,
    refusal: string | boolean,
    checked: boolean,
  ): Promise<boolean> {
    const main = this.agentMains.get(agentId);
    if (!main || account.family !== "claude" || account.auth === "api")
      return this.confirmSignedOut(account, refusal, checked);
    return (await this.checkScopeSignIns(main, await this.store.read())).has(account.id);
  }

  /** Re-checks the account an agent was using; true when it really is signed out now. */
  private async confirmSignedOut(
    account: StoredAccount,
    refusal: string | boolean,
    checked: boolean,
  ): Promise<boolean> {
    const accountId = account.id;
    if (account.auth === "api") {
      // An Azure key or AWS credentials are asked about first: the 401 or 403 (or AccessDenied) in the
      // turn may be another service's (an MCP server's, say). Only Azure or AWS refusing them now signs
      // the account out; a check that can't get an answer (the network, no aws command, another
      // status) leaves it as it is. A model Bedrock names as not enabled or invalid needs no check
      // (`checked`, see `detectBedrockRefusal`). Other keys have nothing to re-check against: the
      // refusal itself is the answer.
      if (isAzureAccount(account) && !(await this.azureRefusesKey(account))) return false;
      if (isBedrockAccount(account) && !checked) {
        const refused = await this.bedrockRefusesCredentials(account);
        if (refused === null) return false;
        refusal = refused;
      }
      let signedOut = false;
      await this.store.update((draft) => {
        const target = findAccount(draft, accountId);
        // The account may have a replacement key by the time the earlier refusal arrives.
        if (target?.auth !== "api" || target.identity !== account.identity || target.home !== account.home) return;
        target.signedIn = false;
        if (typeof refusal === "string" && isLastResort(target))
          target.apiError = truncate(
            redactIdentityIds(redactPersonalData(refusal.replace(/[\r\n]+/g, " "), homedir())),
            300,
          );
        dropNextPick(draft, target);
        signedOut = true;
      });
      return signedOut;
    }
    // A newer check (for another agent, or upkeep's) overtakes this one, and only its answer is kept.
    for (let check = this.refreshIdentity(accountId); ; ) {
      await check;
      const latest = this.identityChecks.get(accountId);
      if (!latest || latest === check) break;
      check = latest;
    }
    return findAccount(await this.store.read(), accountId)?.signedIn === false;
  }

  /** Whether Azure refuses the account's key now (401/403), or its home no longer holds one. */
  private async azureRefusesKey(account: StoredAccount): Promise<boolean> {
    const settings = account.home
      ? await readAzureAccount(account.home).catch((error: unknown) => {
          log(`could not read ${account.label}'s Azure settings`, error);
          return null;
        })
      : null;
    if (!settings) return true;
    const check = await checkAzureKey(settings.endpoint, settings.key);
    if (check.ok) return false;
    if (!check.fatal)
      console.log(
        logLine(
          `[Paseo Subscriptions] ${account.label}'s turn failed on what looked like a refused key, but it couldn't be checked: ${check.message} It stays signed in.`,
        ),
      );
    return check.fatal;
  }

  /**
   * What AWS says about a Bedrock account's credentials now (see `checkBedrock`): its refusal when it
   * refuses them, or null if they work or the check couldn't get an answer (no aws command, the
   * network, a role that can't list inference profiles), which leaves the account as it is.
   */
  private async bedrockRefusesCredentials(account: StoredAccount): Promise<string | null> {
    const settings = account.home
      ? await readBedrockAccount(account.home).catch((error: unknown) => {
          log(`could not read ${account.label}'s AWS settings`, error);
          return null;
        })
      : null;
    if (!settings) return "Its AWS settings (bedrock.json) are missing or unreadable.";
    const check = await this.aws.check(settings).catch(
      (error: unknown): BedrockCheck => ({
        ok: false,
        fatal: false,
        message: describe(error),
      }),
    );
    if (check.ok) return null;
    if (!check.fatal) {
      console.log(
        logLine(
          `[Paseo Subscriptions] ${account.label}'s turn failed on what looked like refused AWS credentials, but they couldn't be checked: ${check.message} It stays usable.`,
        ),
      );
      return null;
    }
    // A secret or session token can rotate under the same access key ID while AWS replies.
    const current = account.home ? await readBedrockAccount(account.home).catch(() => null) : null;
    return isDeepStrictEqual(settings, current) ? check.message : null;
  }

  /**
   * Carries out a switch that waited for the agent's turn to end, unless it's no longer wanted. While
   * another move has the agent, or a default change is pinning open agents, it keeps waiting, and
   * alignment picks it up once the agent is idle. `polled`: alignment found it idle, rather than its
   * turn just ending. Whoever finishes it, a move nobody asked for still waits for background work,
   * and one the user asked for doesn't (see `reopenAgent`).
   */
  private async finishDeferred(paseo: PaseoApi, agentId: string, family: Family, polled = false): Promise<void> {
    const waiting = this.deferred.get(agentId);
    if (!waiting || (waiting.notBefore ?? 0) > Date.now()) return;
    const release = this.pinning > 0 ? null : this.tryClaim(agentId);
    if (!release) return;
    try {
      const entry = this.deferred.get(agentId);
      // Dropped or done meanwhile (a turn end, a fresh session): nobody wants this move any more.
      if (!entry) return;
      const { row } = entry;
      this.deferred.delete(agentId);
      const state = await this.store.read();
      const current = this.runningOn(state, agentId, family);
      const target = this.targetFor(state, agentId, family, current);
      if (!target || (!current && !this.onFolderLogin(state, agentId))) return;
      if (target === current) {
        // Switched back meanwhile, unless its unconfirmed reload landed after all: its row still says pending.
        if (entry.sameConversation && row && findAccount(state, current)?.label === row.to) {
          if (row.reason !== "manual") this.switchGuard.note(agentId, Date.now());
          await this.appendRow(paseo, agentId, { ...row, at: new Date().toISOString() });
        }
        return;
      }
      if (entry.unattended) {
        // Left by alignment for a turn, during which the account may have come back (a limit lifted):
        // nobody asked for this move, so it only goes ahead off an account the agent can't work on.
        const info = await lookUpAgent(paseo, agentId).catch((error: unknown) => {
          // Unreadable here, the unattended move goes ahead below: say so, or a host outage reads
          // as a deliberate move off an account that may have come back meanwhile.
          log(`could not re-read ${agentId} before moving it unattended`, error);
          return null;
        });
        if (info && !this.movesUnattended(state, info, family, current, target, Date.now())) return;
      }
      const off =
        current !== undefined && entry.sameConversation && this.threadMoveOff(state, agentId, current, target);
      if (off && current !== undefined && (await this.settleRefusedMove(paseo, agentId, family, current, target, off)))
        return;
      const result = await this.reopenRoutedAgent(paseo, agentId, family, state, current, target, {
        row,
        settle: !polled,
        background: polled,
        unattended: entry.unattended,
        ...(entry.sameConversation ? { sameConversation: true } : {}),
      });
      // Moves the user asked for aren't counted: a thread's own says so in its row, another's has a row.
      const counted = entry.sameConversation
        ? row?.reason === "limit"
        : result.outcome === "reopened" && result.sameConversation
          ? row?.reason !== "manual"
          : !row;
      if (result.outcome === "reopened" && (counted || entry.unattended)) this.switchGuard.note(agentId, Date.now());
      const refused = entry.sameConversation && result.outcome === "failed" && !result.timedOut && !result.unchecked;
      if (
        refused &&
        current !== undefined &&
        (await this.settleRefusedMove(paseo, agentId, family, current, target, failureDetail(result)))
      )
        return;
      this.retryLater(agentId, entry, result);
      if (polled && result.outcome === "failed") {
        // Noted when its turn ended. The next pass looks again.
        if (result.unchecked) return;
        this.alignedAt.set(agentId, { accountId: target, at: Date.now(), noted: true });
      }
      // A thread's own move is noted as pending already: only where it lands is news.
      if (row && (!entry.sameConversation || result.outcome === "reopened"))
        await this.noteOutcome(paseo, agentId, row, result);
    } finally {
      release();
    }
  }

  // ------------------------------------------------------------------ limits and failover

  /**
   * Deals with a turn that `ranOn` an account at its limit or signed out. When another move has the
   * agent, or it has moved since the turn ended, the limit is still recorded against `ranOn`, but
   * where the agent goes is left to that move.
   */
  private async handleUnavailable(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    problem: Problem,
    endedAt: number,
    ranOn: StoredAccount | undefined,
  ): Promise<void> {
    if (!ranOn) return;
    // A limit of one model's window matters to this agent by its model: learn it before deciding.
    await this.modelNow(paseo, agentId);
    let release = this.tryClaim(agentId);
    if (!release) {
      // Another move has the agent (alignment, a switch asked for as the turn ended, a manual Codex
      // handoff). The limit is recorded now, so nothing is routed to the account meanwhile, then this
      // waits for that move: giving up would leave the agent waiting on the limit with nobody to carry
      // it on. Failover then finds the agent moved, or its task continued, and leaves it there.
      await this.noteLimit(ranOn, problem, agentId);
      release = await this.claim(agentId);
    }
    let exhausted = false;
    // A reload failover tries again, outside the account's lock but with the agent still claimed.
    let retry: (() => Promise<void>) | undefined;
    try {
      const state = await this.store.read();
      const account = matchingAccount(state, ranOn);
      if (!account) return;
      if (this.runningOn(state, agentId, family) !== account.id) {
        // Moved while the turn was being read (the user picked another account, say).
        await this.noteLimit(account, problem, agentId);
        return;
      }
      exhausted = true;
      retry = await this.failoverLocks.run(account.id, () =>
        this.failover(paseo, agentId, family, account, problem, endedAt),
      );
    } finally {
      if (!retry) release();
    }
    if (exhausted && this.prefs.autoSwitch && this.adapters[family].portable) {
      void this.moveIdleAgentsOff(
        paseo,
        ranOn.id,
        family,
        agentId,
        problem.kind,
        problem.kind === "limit" ? problem.hit.scope : null,
      ).catch((error: unknown) => log("moving idle agents failed", error));
    }
    if (retry) await retry().finally(release);
  }

  private async resumeQuotaWaiters(paseo: PaseoApi): Promise<void> {
    for (const [agentId, waiting] of this.quotaWait) {
      if (this.stopped || !this.prefs.autoResumeAfterLimit || !this.prefs.autoContinue) return;
      const { account, problem, endedAt } = waiting;
      const { family } = account;
      const release = this.tryClaim(agentId);
      if (!release) continue;
      try {
        const agent = await this.untouchedSince(paseo, agentId, endedAt);
        if (this.quotaWait.get(agentId) !== waiting) continue;
        if (!agent || this.continuedTurns.get(agentId) === endedAt) {
          this.quotaWait.delete(agentId);
          continue;
        }
        if (!ready(agent) || this.deferred.has(agentId)) continue;
        if (!this.adapters[family].portable && (await this.continuations.continuesElsewhere(paseo, agentId))) {
          this.quotaWait.delete(agentId);
          continue;
        }
        const state = await this.store.read();
        const current = matchingAccount(state, account);
        if (!current || this.runningOn(state, agentId, family) !== current.id) {
          this.quotaWait.delete(agentId);
          continue;
        }
        const now = Date.now();
        if (this.quotaWait.get(agentId) !== waiting || !this.switchGuard.allows(agentId, now)) continue;
        if (isUsable(current, now, this.agentModels.get(agentId), this.usage.get(current.id))) {
          if (await this.carryOn(paseo, agentId, endedAt)) {
            this.switchGuard.note(agentId, now);
            if (this.quotaWait.get(agentId) === waiting) this.quotaWait.delete(agentId);
          }
        } else if (this.prefs.autoSwitch) {
          const retry = await this.failoverLocks.run(current.id, () =>
            this.failover(paseo, agentId, family, current, problem, endedAt, undefined, true),
          );
          await retry?.();
        }
      } catch (error) {
        log(`could not resume ${agentId} after a limit`, error);
      } finally {
        release();
      }
    }
  }

  /** Records the limit a turn hit on `account`, unless a reset refilled the account just now. */
  private async noteLimit(account: StoredAccount, problem: Problem, agentId: string): Promise<void> {
    if (problem.kind !== "limit") return;
    const { hit } = problem;
    if (hit.kind === "window" && hit.scope) {
      this.rememberScope(agentId, hit.scope);
      await this.markModelLimited(account, hit.scope, limitUntil(hit, Date.now()), "turn");
      return;
    }
    if (await this.predatesReset(account, problem)) return;
    await this.markLimited(account, limitUntil(hit, Date.now()), hit.kind, "turn");
  }

  /**
   * Whether a turn hit a limit that a reset has lifted since: the reset is recent, and the turn began
   * before it (or nobody saw it begin). One that began after it hit a limit the reset didn't lift.
   */
  private async predatesReset(account: StoredAccount, problem: Problem): Promise<boolean> {
    if (problem.kind !== "limit" || problem.hit.kind !== "window" || problem.hit.scope) return false;
    const persistedAt = matchingAccount(await this.store.read(), account)?.lastResetAt;
    return (
      this.recentlyRedeemed(account.id, persistedAt) &&
      (problem.startedAt ?? 0) <= this.lastResetMs(account.id, persistedAt)
    );
  }

  /** Says, once per guard window, that the agent changed accounts too often to be moved or carried on again. */
  private async noteGuarded(stopped: Omit<StoppedTurn, "endedAt">, reason: Problem["kind"]): Promise<void> {
    const { paseo, agentId, account, now, base } = stopped;
    console.warn(
      logLine(
        `[Paseo Subscriptions] not switching ${agentId} again: it changed accounts ${this.switchGuard.limit} times in 10 minutes`,
      ),
    );
    if (!this.noticeDue(agentId, now)) return;
    await this.appendRow(paseo, agentId, {
      ...base,
      to: account.label,
      reason,
      outcome: "stayed",
      detail: `It changed accounts ${this.switchGuard.limit} times in 10 minutes, so Paseo Subscriptions stopped switching it for now. Pick an account from the account button to carry on.`,
    });
  }

  /** Returns what's left to do outside the account's lock: trying a reload that didn't land again (see `moveOff`). */
  private async failover(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    account: StoredAccount,
    problem: Problem,
    endedAt: number,
    prefer?: string,
    resuming = false,
  ): Promise<(() => Promise<void>) | undefined> {
    const adapter = this.adapters[family];
    const now = Date.now();
    // A parked Codex tab stays stopped: its task continues in another tab. A failed lookup must not
    // stop the limit from being recorded below.
    const elsewhere = adapter.portable
      ? null
      : await this.continuations.continuesElsewhere(paseo, agentId).catch((error: unknown) => {
          log(`could not find where ${agentId}'s task continues`, error);
          return null;
        });
    const row = (resetsAt: string | null): StoppedTurn["base"] => ({
      family,
      from: account.label,
      resetsAt,
      ...NOT_CONTINUED,
      detail: null,
      at: new Date(now).toISOString(),
    });
    if (!resuming && (await this.predatesReset(account, problem))) {
      // This turn hit the limit just before a reset refilled it (another agent's failover or the
      // user spent one moments ago). The account has room again: carry on instead of switching.
      if (elsewhere) {
        await this.noteElsewhere(paseo, agentId, account, "limit", null, elsewhere, "resume");
        return;
      }
      console.log(logLine(`[Paseo Subscriptions] ${account.label} was just reset; ${agentId} carries on where it is`));
      if (!this.prefs.autoContinue) return;
      if (this.switchGuard.allows(agentId, now)) {
        this.switchGuard.note(agentId, now);
        await this.carryOn(paseo, agentId, endedAt);
      } else await this.noteGuarded({ paseo, agentId, family, account, now, base: row(null) }, problem.kind);
      return;
    }
    const resetsAt =
      !resuming && problem.kind === "limit" ? await this.recordLimit(account, problem.hit, agentId, now) : null;
    const waitForQuota = () => {
      if (
        problem.kind === "limit" &&
        !usesApiKey(account) &&
        this.prefs.autoResumeAfterLimit &&
        this.prefs.autoContinue &&
        this.turnAt.get(agentId) === endedAt
      )
        this.quotaWait.set(agentId, { account, problem, endedAt });
    };
    if (problem.kind === "signed_out")
      console.log(logLine(`[Paseo Subscriptions] ${account.label} is signed out (agent ${agentId})`));

    if (!this.prefs.autoSwitch) {
      if (!resuming && !elsewhere) waitForQuota();
      return;
    }
    const latest = await this.store.read();
    if (!matchingAccount(latest, account)) return;
    if (problem.kind === "limit" && this.keptAtLimit(latest, agentId, account.id)) {
      // Pinned there with `allowLimited`: its work belongs on this account, so it stops where it is.
      // The row says so, so a caller sees the stop was intended (`allowLimited`), not a lack of room.
      console.log(
        logLine(`[Paseo Subscriptions] ${agentId} is kept on ${account.label} past its limit; not moving it`),
      );
      await this.appendRow(paseo, agentId, {
        family,
        from: account.label,
        to: account.label,
        reason: "limit",
        resetsAt,
        ...NOT_CONTINUED,
        outcome: "stayed",
        allowLimited: true,
        detail: `It's pinned to ${account.label} past its limit, so Paseo Subscriptions left it there. Pick another account from the account button to carry on elsewhere.`,
        at: new Date(now).toISOString(),
      });
      return;
    }
    if (elsewhere) {
      await this.noteElsewhere(paseo, agentId, account, problem.kind, resetsAt, elsewhere, "switch");
      return;
    }
    if (this.runningOn(latest, agentId, family) !== account.id) return; // Already moved.
    const base = row(resetsAt);
    const stopped: StoppedTurn = { paseo, agentId, family, account, endedAt, now, base };
    const reason = problem.kind;
    if (!this.switchGuard.allows(agentId, now)) {
      await this.noteGuarded(stopped, reason);
      return;
    }
    // Another subscription account comes first, then a banked reset (free), its own account's before
    // another's, and a paid API account (with `paidApiFallback` on) only once neither is to be had.
    const main = this.agentMains.get(agentId);
    if (main) await this.checkScopeSignIns(main, latest);
    const choose = (state: StoredState, paid: boolean) => {
      if (adapter.portable) return this.nextAccount(state, agentId, family, account.id, paid);
      // Where a refused reload was going, or the account the user picked for this thread, while its
      // reload there still waits.
      const waiting = state.bindings[agentId];
      const pickedId = prefer ?? (waiting?.unproven?.reason === "manual" ? waiting.accountId : undefined);
      const picked = pickedId ? findAccount(state, pickedId) : undefined;
      if (
        picked &&
        picked.id !== account.id &&
        isUsable(picked, Date.now(), this.agentModels.get(agentId), this.usage.get(picked.id))
      )
        return { account: picked, pin: false };
      const roomiest = mostAvailable(
        this.agentState(state, agentId),
        family,
        this.usageOf,
        Date.now(),
        new Set([account.id]),
        paid,
        this.pacing(Date.now()),
        this.agentModels.get(agentId),
      );
      return roomiest && { account: roomiest, pin: false };
    };
    let state = latest;
    let move = choose(
      resuming ? { ...state, accounts: state.accounts.filter((candidate) => !usesApiKey(candidate)) } : state,
      false,
    );
    let next = move?.account;
    if (resuming) {
      const agent = next && (await this.untouchedSince(paseo, agentId, endedAt));
      if (!agent || !ready(agent) || !this.prefs.autoResumeAfterLimit || !this.prefs.autoContinue) return;
    }
    if (!next) {
      if (
        problem.kind === "limit" &&
        problem.hit.kind === "window" &&
        !problem.hit.scope &&
        this.prefs.autoRedeem &&
        !account.disabled &&
        !usesApiKey(account) &&
        (await this.resetInstead(stopped, problem))
      )
        return;
      // Only for an agent that will go there by itself. An API key's throttle of a minute or so spends
      // one only before another paid account would take over.
      const throttled =
        usesApiKey(account) &&
        problem.kind === "limit" &&
        problem.hit.kind === "window" &&
        !(
          this.prefs.paidApiFallback &&
          mostAvailable(
            this.agentState(latest, agentId),
            family,
            this.usageOf,
            now,
            new Set([account.id]),
            true,
            undefined,
            this.agentModels.get(agentId),
          )
        );
      let refilled: Awaited<ReturnType<Service["resetElsewhere"]>>;
      if (this.prefs.autoRedeem && !throttled && (adapter.portable || (this.prefs.autoContinue && HAND_OFF[family]))) {
        refilled = await this.resetElsewhere(stopped);
      }
      // Whatever came of that, another agent or the user may have refilled an account meanwhile.
      state = await this.store.read();
      move = choose(state, false);
      next = move?.account;
      if (refilled && next?.id === refilled.account.id) base.detail = refilled.note;
    }
    if (!next && this.prefs.paidApiFallback) {
      move = choose(state, true);
      next = move?.account;
    }
    if (!next) {
      if (reason === "limit" && (await this.outOfAccounts(stopped, state))) waitForQuota();
      return;
    }

    if (resuming) this.quotaWait.delete(agentId);
    // The thread's earlier move, if one still waits, was off this same account: this one replaces it.
    await this.dropThreadMove(agentId, account);
    if (problem.kind === "limit" && !adapter.portable) {
      const kept = await this.keptSameConversation(paseo, agentId, account, next, base, {
        reason: "limit",
        message: problem.hit.message,
        endedAt,
      });
      if (kept === true) return;
      if (kept)
        return async () => {
          if (await kept()) return;
          // The thread is back where it was: failover starts over, for a new tab rather than another reload.
          this.sameConversationBlocked.add(agentId);
          const again = await this.failoverLocks.run(account.id, () =>
            this.failover(paseo, agentId, family, account, problem, endedAt, next.id, resuming),
          );
          await again?.();
        };
    }

    if (adapter.portable) {
      // Never pinned to a paid stand-in (Bedrock): it's only there until a subscription account has
      // room, and routing and alignment take the agent back then.
      if (move?.pin && !isPaidStandIn(next, this.prefs.paidApiFallback))
        await this.pin(agentId, next.id, latest.bindings[agentId]);
      // Only a Claude agent moves here. A ChatGPT hand-off's new agent counts itself as it opens.
      this.notePlacement(next.id, now);
      const row: SwitchRow = {
        ...base,
        to: next.label,
        reason,
        outcome: "switched",
      };
      return this.moveOff(paseo, agentId, family, account.id, row, endedAt);
    }

    try {
      if (
        family === "antigravity" &&
        (await this.switchAntigravityInPlace(paseo, agentId, account, next, "auto", { endedAt }))
      ) {
        this.switchGuard.note(agentId, now);
        const continued = await this.carryOn(paseo, agentId, endedAt);
        await this.appendRow(paseo, agentId, {
          ...base,
          to: next.label,
          reason,
          outcome: "switched",
          sameConversation: true,
          continued,
        });
        return;
      }
    } catch (error) {
      log(`could not switch ${agentId} on ${next.label}`, error);
      await this.appendRow(paseo, agentId, {
        ...base,
        to: next.label,
        reason,
        outcome: "stayed",
        detail: joinDetails(base.detail, describe(error)),
      });
      return;
    }

    // If the native session cannot move, carry the work on in a new agent.
    if (!this.prefs.autoContinue || !HAND_OFF[family]) {
      await this.appendRow(paseo, agentId, {
        ...base,
        to: next.label,
        reason,
        outcome: "stayed",
        detail: this.newAgentsNote(state, family, next),
      });
      return;
    }
    const paid = isPaidStandIn(next, this.prefs.paidApiFallback);
    const why =
      (reason === "limit"
        ? `its ${FAMILY_LABEL[family]} account (${account.label}) reached its usage limit`
        : `its ${FAMILY_LABEL[family]} account (${account.label}) was signed out`) +
      (paid
        ? ` and every other ChatGPT account is out too, so it moved to ${next.label} (${isAzureAccount(next) ? "Azure OpenAI, a paid API billed per token" : "an OpenAI API key, billed per use"})`
        : "");
    try {
      const continuation = await this.continueElsewhere(paseo, agentId, next, why, "auto", endedAt, undefined, now);
      this.switchGuard.note(agentId, now);
      await this.appendRow(paseo, agentId, {
        ...base,
        to: next.label,
        reason,
        continued: true,
        continuedIn: continuation,
        outcome: "continued",
        detail: joinDetails(base.detail, paid ? paidFallbackNote(next) : null),
      });
    } catch (error) {
      log(`could not continue ${agentId} on ${next.label}`, error);
      await this.appendRow(paseo, agentId, {
        ...base,
        to: next.label,
        reason,
        outcome: "stayed",
        detail: joinDetails(base.detail, `Couldn't continue on ${next.label}: ${describe(error)}`),
      });
    }
    return undefined;
  }

  /**
   * Records the limit a stopped turn reported on `account`, for its model alone when the notice names
   * one, then asks for the exact reset time. Returns when the limit ends.
   */
  private async recordLimit(account: StoredAccount, hit: LimitHit, agentId: string, now: number): Promise<string> {
    this.recordActivity({
      kind: "limit",
      family: account.family,
      accountLabel: account.label,
      agentId,
      reason: hit.scope ? `${hit.scope} ${hit.kind} limit` : `${hit.kind} limit reached`,
    });
    let resetsAt = limitUntil(hit, now);
    if (hit.kind === "window" && hit.scope) {
      this.rememberScope(agentId, hit.scope);
      await this.markModelLimited(account, hit.scope, resetsAt, "turn");
    } else {
      await this.markLimited(account, resetsAt, hit.kind, "turn");
      // The notice is the freshest word on usage: show that window full until a new reading lands.
      const shown = this.usage.get(account.id);
      if (hit.kind === "window" && shown) this.setUsage(account.id, showLimit(shown, hit.resetsAt));
    }
    if (hit.kind === "window") {
      // The account was just used, so its token is fresh.
      await settles(this.refreshUsage(account.id, true), 12_000);
      const exact = this.resetFromUsage(account.id, hit.scope ?? undefined);
      if (exact && Date.parse(exact) > now) {
        resetsAt = exact;
        if (hit.scope) await this.markModelLimited(account, hit.scope, exact, "turn");
        else await this.markLimited(account, exact, "window", "turn");
      }
    }
    console.log(
      logLine(
        `[Paseo Subscriptions] ${account.label} hit ${hit.kind === "window" && hit.scope ? `its ${hit.scope}` : `a ${hit.kind}`} limit (agent ${agentId}): ${hit.message}`,
      ),
    );
    return resetsAt;
  }

  /** Spends a banked reset on the stopped agent's account and carries on there. `false`: it's still out. */
  private async resetInstead(
    { paseo, agentId, account, endedAt, now, base }: StoppedTurn,
    problem: Problem,
  ): Promise<boolean> {
    const persistedAt = findAccount(await this.store.read(), account.id)?.lastResetAt;
    if (this.recentlyRedeemed(account.id, persistedAt) && !(await this.predatesReset(account, problem))) {
      console.log(
        logLine(`[Paseo Subscriptions] no automatic reset for ${account.label}: the last one didn't lift this limit`),
      );
      this.refuseResets(await this.store.read(), account);
      return false;
    }
    if (withinTtl(this.resetRefusedAt.get(account.id) ?? 0, Date.now(), RESET_REFUSED_MS)) return false;
    const reply = await this.redeemOn(account, true, await this.modelOf(paseo, agentId));
    if (reply.outcome === "reset") {
      this.switchGuard.note(agentId, now);
      const continued = await this.carryOn(paseo, agentId, endedAt);
      await this.appendRow(paseo, agentId, {
        ...base,
        to: account.label,
        reason: "limit",
        continued,
        outcome: "reset",
        detail: reply.message,
      });
      return true;
    }
    if (reply.outcome === "not_limited") {
      // Refilled since this turn stopped (another host sharing the account, or the user, spent a
      // reset), so carry on here without spending a second one.
      console.log(logLine(`[Paseo Subscriptions] ${account.label} has room again; ${agentId} carries on where it is`));
      this.switchGuard.note(agentId, now);
      await this.refilled(account.id, reply.left);
      if (this.prefs.autoContinue) await this.carryOn(paseo, agentId, endedAt);
      return true;
    }
    console.log(logLine(`[Paseo Subscriptions] no automatic reset for ${account.label}: ${reply.message}`));
    return false;
  }

  /**
   * Refills another limited account of the stopped agent's provider with its banked reset, so the agent
   * can move there. Accounts are tried in `withBankedReset`'s order. `note`: what the agent's row says of it.
   */
  private async resetElsewhere({
    agentId,
    family,
    account,
  }: StoppedTurn): Promise<{ account: StoredAccount; note: string | null } | undefined> {
    const model = this.agentModels.get(agentId);
    const tried = new Set([account.id]);
    for (const twin of sameSubscription(await this.store.read(), account)) tried.add(twin.id);
    for (;;) {
      const state = await this.store.read();
      const left = { ...state, accounts: state.accounts.filter((entry) => !tried.has(entry.id)) };
      const banked = withBankedReset(left, family, this.usageOf, Date.now(), model);
      if (!banked) return undefined;
      tried.add(banked.id);
      // One already being spent there refills it for this agent too.
      const running = await this.pendingReset(banked)?.catch(() => undefined);
      if (running?.outcome === "reset") return { account: banked, note: null };
      // Limited again since its last reset: another one now would go the same way.
      if (this.recentlyRedeemed(banked.id, banked.lastResetAt)) {
        this.refuseResets(state, banked);
        continue;
      }
      const reply = await this.redeemOn(banked, true, model);
      if (reply.outcome === "reset") return { account: banked, note: `A banked reset was used on ${banked.label}.` };
      if (reply.outcome === "not_limited") {
        await this.refilled(banked.id, reply.left);
        return { account: banked, note: null };
      }
      console.log(logLine(`[Paseo Subscriptions] no automatic reset for ${banked.label}: ${reply.message}`));
    }
  }

  /**
   * Every account of the agent's provider is out. With `forkOtherProvider` on, its task continues on
   * the other provider, or on the host's OpenCode when a stopped Claude chat was pointed there.
   * Otherwise it stays, with a row saying what else would help and why each account was skipped.
   */
  private async outOfAccounts(stopped: StoppedTurn, state: StoredState): Promise<boolean> {
    const { paseo, agentId, family, account, endedAt, now, base } = stopped;
    let detail: string | null = null;
    const otherFamily = OTHER_FAMILY[family];
    const toOpenCode = family === "claude" && this.prefs.claudeForkDestination === "opencode";
    const destination = toOpenCode ? OPENCODE_LABEL : otherFamily && FAMILY_LABEL[otherFamily];
    if (this.prefs.forkOtherProvider && destination) {
      const result = await (toOpenCode
        ? this.forkToOpenCode(paseo, agentId, "auto", endedAt)
        : this.forkToOtherProvider(paseo, agentId, family, "auto", endedAt)
      ).catch((error: unknown) => ({
        skipped: `Couldn't continue on ${destination}: ${describe(error)}`,
      }));
      if ("fork" in result) {
        if (result.delivery === "sent") {
          this.switchGuard.note(agentId, now);
          await this.dropThreadMove(agentId, account);
        }
        await this.appendRow(paseo, agentId, {
          ...base,
          to: result.to,
          toFamily: result.toFamily,
          toProvider: result.toProvider,
          reason: "exhausted",
          continued: result.delivery === "sent",
          continuedIn: result.fork,
          outcome: result.delivery === "sent" ? "continued" : "stayed",
          delivery: result.delivery,
          detail: result.detail ?? null,
        });
        return false;
      }
      console.log(logLine(`[Paseo Subscriptions] not continuing ${agentId}: ${result.skipped}`));
      detail = result.skipped;
    } else if (
      otherFamily &&
      mostAvailable(state, otherFamily, this.usageOf, now, new Set(), this.prefs.paidApiFallback)
    ) {
      detail = `Or continue on ${FAMILY_LABEL[otherFamily]} in a new agent from the account button.`;
    }
    const skipped = accountsOf(state, family).flatMap((candidate) => {
      if (candidate.id === account.id) return [];
      const why = this.skipReason(candidate, now, this.agentModels.get(agentId));
      return why ? [`${candidate.label} · ${why}`] : [];
    });
    await this.appendRow(paseo, agentId, {
      ...base,
      to: account.label,
      reason: "exhausted",
      outcome: "stayed",
      detail: joinDetails(
        detail,
        this.paidFallbackHint(stopped, state),
        skipped.length ? `${skipped.join(", ")}.` : null,
      ),
    });
    return true;
  }

  /** Where to turn on paid fallback, when it's off and a paid account could run the stopped agent. */
  private paidFallbackHint({ agentId, family, account, now }: StoppedTurn, state: StoredState): string | null {
    if (this.prefs.paidApiFallback) return null;
    const model = this.agentModels.get(agentId);
    const fits = accountsOf(state, family).some(
      (candidate) =>
        candidate.id !== account.id &&
        isPaidStandIn(candidate, true) &&
        isUsable(candidate, now, model, this.usage.get(candidate.id)),
    );
    return fits
      ? "Enable Accounts\u00a0→ Account settings\u00a0→ Limits\u00a0→ Paid fallback to use a paid API account when every subscription is out."
      : null;
  }

  /**
   * Failover's move of a Claude agent off `from`: reloads it, notes how that went, and carries it on
   * once it has landed. A reload that doesn't land is tried again by the function this returns, which
   * runs outside the exhausted account's lock, so the account's other agents don't wait for it.
   */
  private async moveOff(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    from: string,
    row: SwitchRow,
    endedAt: number,
  ): Promise<(() => Promise<void>) | undefined> {
    const retries = this.prefs.failoverRetries;
    const result = await this.reopenAgent(paseo, agentId, { settle: true, retried: retries > 0 });
    if (result.outcome === "failed" && retries > 0) {
      return () => this.retryFailover(paseo, agentId, family, from, row, endedAt, result, retries);
    }
    await this.noteFailover(paseo, agentId, family, from, row, result, endedAt);
    return undefined;
  }

  /**
   * Tries failover's reload again until one lands, each try a while after the last. Nothing else would
   * move the agent soon or carry it on (alignment leaves one with background work alone, and sends no
   * follow-up), and a later reload often lands: Paseo goes on closing the old session after a reload
   * fails or runs out of time, and the next reload waits for that close. Only a reload that lands says
   * where the session runs, so one that doesn't takes back the session it recorded, even one Paseo may
   * still finish: the next one records where the session opens. An agent that looks closed or busy may
   * be one Paseo is reopening just then, or whose old session is answering (a reload never cuts a turn
   * short), so it's tried again too. It stops early once the account the agent is leaving can take it
   * again (a reset refilled it, say), or routing would keep the agent there.
   */
  private async retryFailover(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    from: string,
    row: SwitchRow,
    endedAt: number,
    failed: Extract<ReopenResult, { outcome: "failed" }>,
    retries: number,
  ): Promise<void> {
    let result: ReopenResult = failed;
    let failure = failed;
    // A message can open its closed chat there between two tries.
    const opened = ({ sessions }: StoredState) => (sessions[agentId]?.accountId ?? from) !== from;
    for (let retry = 0; retry < retries && result.outcome !== "reopened"; retry += 1) {
      await delay(this.failoverReloadWaitMs * 2 ** retry);
      const state = await this.store.read();
      const leaving = findAccount(state, from);
      const stays =
        (leaving && isUsable(leaving, Date.now(), this.agentModels.get(agentId), this.usage.get(from))) ||
        this.targetFor(state, agentId, family, from) === from;
      if (this.stopped || (stays && !opened(state))) break;
      result = opened(state)
        ? { outcome: "reopened" }
        : await this.reopenAgent(paseo, agentId, { settle: true, retried: retry + 1 < retries });
      if (result.outcome === "failed") failure = result;
    }
    if ((result.outcome === "deferred" || result.outcome === "closed") && opened(await this.store.read()))
      result = { outcome: "reopened" };
    await this.noteFailover(
      paseo,
      agentId,
      family,
      from,
      row,
      result.outcome === "reopened" ? result : failure,
      endedAt,
    );
  }

  /** Notes where failover's reload left the agent, and once it has landed, carries the agent on. */
  private async noteFailover(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    from: string,
    row: SwitchRow,
    result: ReopenResult,
    endedAt: number,
  ): Promise<void> {
    const moved = result.outcome === "reopened";
    if (moved) this.switchGuard.note(agentId, Date.now());
    const since =
      moved && this.prefs.autoContinue ? await this.stoppedSince(paseo, agentId, family, from, endedAt) : null;
    const detail = joinDetails(row.detail, result.outcome === "failed" ? failureDetail(result) : null);
    const landed = await this.landed(
      { ...row, continued: false, outcome: moved ? "switched" : "pending", detail },
      agentId,
    );
    if (since !== null) landed.continued = await this.carryOn(paseo, agentId, since);
    await this.appendRow(paseo, agentId, landed);
  }

  /**
   * The end of the turn failover's follow-up carries the agent on from: the one that stopped at the
   * limit, when nothing has happened to the agent since, or a later one that stopped at a limit too,
   * as one the old session answered while the agent was moving does. Null while a turn runs, or after
   * one that ended otherwise: the agent is in use.
   */
  private async stoppedSince(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    from: string,
    endedAt: number,
  ): Promise<number | null> {
    const latest = this.turnAt.get(agentId);
    if (latest === endedAt) return endedAt;
    if (latest === undefined || latest === this.turnStartedAt.get(agentId)) return null;
    const ranOn = findAccount(await this.store.read(), from);
    return (await this.lastTurnHitLimit(paseo, agentId, family, ranOn)) === true ? latest : null;
  }

  /** True once per guard window for each agent and notice, so repeated skips don't flood its timeline. */
  private noticeDue(key: string, now: number): boolean {
    if (elapsedMs(this.guardNoticeAt.get(key) ?? 0, now) <= this.switchGuard.windowMs) return false;
    this.guardNoticeAt.set(key, now);
    // Bounded like `placements`: a record past its window decides nothing, and agents that end
    // without `onAgentArchived` (or notices keyed per agent) would otherwise accumulate forever.
    for (const [noticedKey, at] of this.guardNoticeAt) {
      if (elapsedMs(at, now) > this.switchGuard.windowMs) this.guardNoticeAt.delete(noticedKey);
    }
    return true;
  }

  /** Says why Paseo Subscriptions left a parked Codex tab alone. */
  private async noteElsewhere(
    paseo: PaseoApi,
    agentId: string,
    account: StoredAccount,
    reason: "limit" | "signed_out",
    resetsAt: string | null,
    elsewhere: Continuation,
    skipped: "switch" | "resume",
  ): Promise<void> {
    console.log(
      logLine(
        `[Paseo Subscriptions] not ${skipped === "switch" ? "switching" : "resuming"} ${agentId} automatically: its task continues in ${elsewhere.agentId}`,
      ),
    );
    const now = Date.now();
    if (!this.noticeDue(`${agentId}:elsewhere`, now)) return;
    await this.appendRow(paseo, agentId, {
      family: account.family,
      from: account.label,
      to: account.label,
      reason,
      resetsAt,
      ...NOT_CONTINUED,
      outcome: "stayed",
      detail: `This task continues in “${elsewhere.title}”, so Paseo Subscriptions didn't ${skipped} this tab automatically. Carry on there, or pick an account from the account button to continue from here.`,
      at: new Date(now).toISOString(),
    });
  }

  private async markLimited(
    seen: StoredAccount,
    until: string,
    kind: LimitKind,
    source: "turn" | "reading",
    validReading?: () => boolean,
  ): Promise<void> {
    await this.store.update((draft) => {
      const account = matchingAccount(draft, seen);
      if (!account || (validReading && !validReading())) return;
      const now = Date.now();
      if (source === "reading" && !replacesReading(account, until, now)) return;
      const limit: Limit = {
        limitedUntil: until,
        limitKind: kind,
        limitedAt: new Date(now).toISOString(),
        limitSource: source,
      };
      // A quota belongs to the subscription, so every slot signed into it is out of room.
      for (const slot of [account, ...sameSubscription(draft, account)]) {
        if (source === "turn" || !isLimited(slot, now)) Object.assign(slot, limit);
        // Another end for the same limit doesn't restart its trust period.
        else if (replacesReading(slot, until, now)) slot.limitedUntil = until;
      }
    });
  }

  /** Records the limit of one model's own window; every slot signed into the subscription shares it. */
  private async markModelLimited(
    seen: StoredAccount,
    scope: string,
    until: string,
    source: "turn" | "reading",
  ): Promise<void> {
    await this.store.update((draft) => {
      const account = matchingAccount(draft, seen);
      if (!account) return;
      const limit = { until, at: new Date().toISOString(), source };
      for (const slot of [account, ...sameSubscription(draft, account)]) slot.modelLimits[scope] = limit;
    });
  }

  // ------------------------------------------------------------------ banked resets

  /** When a reset was last spent on this account: the persisted stamp (survives a restart) or the
   * in-memory one (covers a spend whose write hasn't landed yet), whichever is later. */
  private lastResetMs(accountId: string, persistedAt?: string): number {
    const persisted = persistedAt ? Date.parse(persistedAt) : 0;
    return Math.max(this.lastRedeemAt.get(accountId) ?? 0, Number.isFinite(persisted) ? persisted : 0);
  }

  private recentlyRedeemed(accountId: string, persistedAt?: string): boolean {
    return withinTtl(this.lastResetMs(accountId, persistedAt), Date.now(), RESET_GRACE_MS);
  }

  private pendingReset(account: StoredAccount): Promise<RedeemReply> | undefined {
    for (const { account: active, task } of this.redeeming.values()) {
      if (
        active.id === account.id ||
        (active.family === account.family && sameAccountIdentity(account.family, active, account))
      )
        return task;
    }
    return undefined;
  }

  /**
   * Spends one banked reset on `account`, one attempt at a time per subscription. A reset this host just
   * spent is shared: concurrent failovers carry on with it, and asking again manually (a retry after
   * Paseo stopped waiting, say) doesn't spend a second one. `automatic` use spends one only while
   * the provider still sees the limit, so hosts sharing the account can't spend two on the same limit.
   */
  private async redeemOn(account: StoredAccount, automatic: boolean, model?: string | null): Promise<RedeemReply> {
    for (let pending = this.pendingReset(account); pending; pending = this.pendingReset(account)) {
      await pending.catch(() => undefined);
    }
    const task = this.spendReset(account, automatic, model).finally(() => this.redeeming.delete(account.id));
    this.redeeming.set(account.id, { account, task });
    return task;
  }

  private async spendReset(account: StoredAccount, automatic: boolean, model?: string | null): Promise<RedeemReply> {
    // A cap can be set while a failover waits to redeem.
    const current = await this.store.read();
    // The account snapshot this call was handed may predate stamps written since (a twin's spend).
    const stored = findAccount(current, account.id);
    const changed: RedeemReply = {
      outcome: "unavailable",
      message: "The account changed. Check Accounts before using a reset.",
      left: null,
    };
    if (
      !stored?.signedIn ||
      stored.identity !== account.identity ||
      stored.home !== account.home ||
      (automatic && stored.disabled)
    )
      return changed;
    const persistedAt = stored.lastResetAt;
    if (
      automatic &&
      (excludesModel(stored, model) || modelQuotaLimit(stored, Date.now(), model, this.usage.get(stored.id)))
    )
      return { outcome: "unavailable", message: "This model is unavailable on the account.", left: null };
    if (automatic && this.atQuotaCeiling(current, account.id, Date.now())) {
      return { outcome: "unavailable", message: "The account has reached its configured quota maximum.", left: null };
    }
    if (this.recentlyRedeemed(account.id, persistedAt)) {
      if (automatic) return { outcome: "reset", message: "A reset was just used on this account.", left: null };
      const minutes = Math.floor((Date.now() - this.lastResetMs(account.id, persistedAt)) / 60_000);
      return {
        outcome: "already_used",
        message: `A reset was used on ${account.label} ${minutes < 1 ? "moments" : `${minutes} min`} ago, so another one wasn't spent. Refresh usage to see its limits.`,
        left: null,
      };
    }
    // Persist one dedup id per logical claim before calling so retries after restart reuse it.
    // Refuse expired claims (lost reply may have landed, provider no longer dedups) until refresh.
    const claim = openClaim(current, stored, Date.now());
    if (claim?.expired) {
      return {
        outcome: automatic ? "unavailable" : "already_used",
        message: `A reset attempt on ${account.label} didn't get an answer a while ago, so another one wasn't spent. Refresh usage to see whether it went through before trying again.`,
        left: null,
      };
    }
    const minted = claim ? undefined : this.mintedId() + this.mintedId();
    if (minted) {
      await this.store
        .update((draft) => {
          const target = findAccount(draft, account.id);
          if (
            target?.signedIn &&
            target.identity === account.identity &&
            target.home === account.home &&
            !openClaim(draft, target, Date.now())
          )
            target.pendingReset = {
              key: `${account.family}|${account.id}`,
              claimId: minted,
              at: new Date().toISOString(),
            };
        })
        .catch((error: unknown) => log(`could not persist the pending reset claim for ${account.label}`, error));
    }
    const beforeCall = await this.store.read();
    const latest = findAccount(beforeCall, account.id);
    const usage = this.usage.get(account.id);
    const now = Date.now();
    if (
      !latest?.signedIn ||
      latest.identity !== account.identity ||
      latest.home !== account.home ||
      (automatic &&
        (!this.prefs.autoRedeem ||
          latest.disabled ||
          excludesModel(latest, model) ||
          modelQuotaLimit(latest, now, model, usage) ||
          quotaCeilingHit(latest, usage, now)))
    ) {
      // Only this attempt's unsent claim is safe to discard. An earlier request may have landed.
      if (minted) await this.clearPendingReset(minted);
      return changed;
    }
    const pending = openClaim(beforeCall, latest, now)?.claimId;
    if (!pending)
      return { outcome: "error", message: "Could not save the reset request. No reset was used.", left: null };
    const reply = await this.adapters[account.family]
      .redeemReset(account.home, {
        onlyAtLimit: automatic,
        claimId: pending,
        retry: pending !== minted,
      })
      .catch((error: unknown): RedeemReply => ({ outcome: "error", message: describe(error), left: null }));
    console.log(logLine(`[Paseo Subscriptions] banked reset on ${account.label}: ${reply.outcome}`));
    const afterCall = await this.store.read();
    const answered = findAccount(afterCall, account.id);
    if (!answered || openClaim(afterCall, answered, Date.now())?.claimId !== pending) return changed;
    const retried = pending !== minted;
    // "Already used" under an earlier claim says that its request went through and only the reply was lost.
    const landed = reply.outcome === "reset" || (retried && reply.outcome === "already_used");
    if (landed) {
      const at = Date.now();
      for (const { id } of [account, ...sameSubscription(afterCall, account)]) {
        this.lastRedeemAt.set(id, at);
        this.resetRefusedAt.delete(id);
      }
      await this.refilled(account.id, reply.left, true);
    } else {
      if (reply.outcome !== "not_limited") this.refuseResets(afterCall, account);
      if (reply.left !== null) this.updateResetCount(account.id, reply.left);
    }
    // Any definitive reply (success or refusal) ends the claim; an error keeps it for the retry.
    // Claude keeps a 5xx/429 claim in its own map too, so its next call reuses the same id either way.
    if (reply.outcome !== "error" || (reply.unspent && !retried)) await this.clearPendingReset(pending);
    return landed && reply.outcome !== "reset"
      ? {
          outcome: "reset",
          message: `The earlier reset on ${account.label} went through, so another one wasn't spent.`,
          left: reply.left,
        }
      : reply;
  }

  /** Leaves an account's banked resets out of routing for `RESET_REFUSED_MS`, on every slot of its subscription. */
  private refuseResets(state: StoredState, account: StoredAccount): void {
    const now = Date.now();
    for (const { id } of [account, ...sameSubscription(state, account)]) this.resetRefusedAt.set(id, now);
  }

  private async clearPendingReset(claimId: string): Promise<void> {
    await this.store
      .update((draft) => {
        for (const slot of draft.accounts) if (slot.pendingReset?.claimId === claimId) delete slot.pendingReset;
      })
      .catch((error: unknown) => log("could not clear a pending reset claim", error));
  }

  /** Lifts the limits of a subscription the provider says has room again. `spent`: a reset was used for it just now. */
  private async refilled(accountId: string, left: number | null, spent = false): Promise<void> {
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) return;
      // Persist the spend with the limit it lifted: the in-memory grace alone would let a restart
      // minutes later spend a second banked credit on a repeated request.
      const at = new Date().toISOString();
      for (const slot of [account, ...sameSubscription(draft, account)]) {
        liftLimit(slot);
        if (spent) slot.lastResetAt = at;
      }
    });
    if (left !== null) this.updateResetCount(accountId, left);
    // Let the provider settle before reading the refilled usage.
    this.after(5_000, () => {
      this.usageAttemptAt.delete(accountId);
      void this.refreshUsage(accountId, true).catch((error: unknown) =>
        log(`usage refresh for ${accountId} failed`, error),
      );
    });
  }

  private updateResetCount(accountId: string, left: number): void {
    const usage = this.usage.get(accountId);
    if (!usage?.resets) return;
    this.setUsage(accountId, { ...usage, resets: left > 0 ? { ...usage.resets, available: left } : null });
  }

  /**
   * A user-requested reset, optionally resuming the agent that was stopped by the limit. Renewing the
   * sign-in and the provider's answer can take longer than Paseo waits for an RPC, so after a while
   * this answers `pending` and the reset goes on: the account's usage, and the agent's timeline if it
   * continues, show the result. A second request meanwhile is answered `pending` too, and one just
   * after a reset `already_used`; neither spends another.
   */
  async redeem(paseo: PaseoApi, accountId: string, agentId?: string): Promise<RedeemResult> {
    const askedAt = Date.now();
    const turn = agentId ? this.turnAt.get(agentId) : undefined;
    const replyBy = performance.now() + REPLY_WAIT_MS;
    this.attach(paseo);
    const state = await this.store.read();
    const account = findAccount(state, accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (usesApiKey(account)) throw new Error(`${account.label} uses an API key, which has no banked resets.`);
    if (!account.signedIn) throw new Error(`${account.label} is signed out. Sign it in first.`);
    // The agent named proceeds only on this account: spending its credit for another
    // family's agent (or one running elsewhere) would refill a subscription nothing resumes.
    if (agentId) {
      const info = await lookUpAgent(paseo, agentId);
      const family = info ? (await this.families.resolve(paseo))[info.provider] : undefined;
      if (!info || family !== account.family || this.worksOn(state, info, account.family) !== account.id)
        throw new Error("That agent doesn't run on this account.");
    }
    const pending = (message: string): RedeemResult => ({ outcome: "pending", message, left: null, continued: false });
    if (this.pendingReset(account)) {
      return pending(
        `A reset is already being used on ${account.label}. Its limits show here once it's done; don't use another.`,
      );
    }
    const task = (async (): Promise<RedeemResult> => {
      const reply = await this.redeemOn(account, false);
      const spent = reply.outcome === "reset";
      // Nothing to reset says nothing about a credit limit.
      const now = findAccount(await this.store.read(), account.id);
      const hasRoom = reply.outcome === "not_limited" && !(now?.limitKind === "budget" && isLimited(now, Date.now()));
      if (hasRoom) await this.refilled(account.id, reply.left);
      let continued = false;
      if ((spent || hasRoom) && agentId) {
        const detail = spent ? reply.message : null;
        continued = await this.continueAfterReset(paseo, agentId, account, detail, turn, askedAt).catch(
          (error: unknown) => {
            log(`could not carry ${agentId} on after a reset`, error);
            return false;
          },
        );
      }
      return { ...reply, continued };
    })();
    task.catch((error: unknown) => log(`using a reset on ${account.label} failed`, error));
    if (await settles(task, replyBy - performance.now())) return task;
    return pending(
      `Still using the reset on ${account.label}. Its limits show here once it's done${agentId && this.prefs.autoContinue ? ", and the agent carries on if a limit stopped it" : ""}; don't use another.`,
    );
  }

  /** `detail`: what the agent's row says of the reset; null when none was spent, which leaves no row. */
  private async continueAfterReset(
    paseo: PaseoApi,
    agentId: string,
    account: StoredAccount,
    detail: string | null,
    turn: number | undefined,
    askedAt: number,
  ): Promise<boolean> {
    if (!this.prefs.autoContinue || this.turnAt.get(agentId) !== turn) return false;
    const release = this.tryClaim(agentId);
    if (!release) return false;
    try {
      const state = await this.store.read();
      if (this.runningOn(state, agentId, account.family) !== account.id) return false;
      const current = findAccount(state, account.id);
      const model = this.agentModels.get(agentId);
      if (detail === null && (!current || isLimitedFor(current, Date.now(), model, this.usage.get(account.id))))
        return false;
      // Only resume an agent that this limit is known to have stopped.
      if ((await this.lastTurnHitLimit(paseo, agentId, account.family, account)) !== true) return false;
      const elsewhere = this.adapters[account.family].portable
        ? null
        : await this.continuations.continuesElsewhere(paseo, agentId);
      if (elsewhere) {
        await this.noteElsewhere(paseo, agentId, account, "limit", null, elsewhere, "resume");
        return false;
      }
      if (!(await this.carryOn(paseo, agentId, turn, askedAt))) return false;
      if (detail === null) return true;
      await this.appendRow(paseo, agentId, {
        family: account.family,
        from: account.label,
        to: account.label,
        reason: "limit",
        resetsAt: null,
        continued: true,
        continuedIn: null,
        toFamily: null,
        toProvider: null,
        outcome: "reset",
        detail,
        // The row's stamp is the ask's, not the send's: a retried reset carries the same ask, so its
        // note hashes to the same timeline id (see `appendRow`) instead of landing as a second copy.
        at: new Date(askedAt).toISOString(),
      });
      return true;
    } finally {
      release();
    }
  }

  /**
   * The account an agent's live session really runs on. Paseo Subscriptions records every session it routes; one
   * it never routed (opened before Paseo Subscriptions was installed, or while it was stopped) has no account
   * override, so it runs on the CLI login.
   */
  private runningOn(state: StoredState, agentId: string, family: Family): string | undefined {
    if (this.onFolderLogin(state, agentId)) return undefined;
    return state.sessions[agentId]?.accountId ?? mainAccount(state, family)?.id;
  }

  private unrecordedOn(state: StoredState, agentId: string, provider: string, family: Family): string | undefined {
    return this.agentMains.has(agentId) || claudeMainOf(provider) ? undefined : mainAccount(state, family)?.id;
  }

  /**
   * The account a session opening now may stay on as a stand-in (see `RouteInput.current`): where a
   * live agent runs. A closed one runs on none, so only an account its last session is still recorded
   * on counts, never the CLI login it would fall back to.
   */
  private standingIn(state: StoredState, agentId: string, family: Family, live: boolean): string | undefined {
    return live ? this.runningOn(state, agentId, family) : state.sessions[agentId]?.accountId;
  }

  /** Where an agent runs, or a closed one's next session opens, as its account button shows. */
  private worksOn(state: StoredState, { id, status }: AgentInfo, family: Family): string | undefined {
    if (isLive(status)) return this.runningOn(state, id, family);
    return this.routeFor(state, id, family, this.standingIn(state, id, family, false))?.account.id;
  }

  /** The reset time of the window that's full, from the freshest live usage reading. */
  private resetFromUsage(accountId: string, scope?: string): string | null {
    const usage = this.usage.get(accountId);
    if (!usage || usage.cached || usage.error) return null;
    const now = Date.now();
    const full = usage.windows.filter((window) => window.usedPercent >= 99);
    // A limit of one model's own window is lifted by that window alone.
    if (scope) {
      const own = full.filter((window) => !capsAccount(window) && scopeCoversModel(windowScope(window), scope));
      return latestReset(own, now);
    }
    // A full window of one model's only is what the turn hit when none of the account's own is full,
    // so a later-resetting model window doesn't stretch a 5-hour limit to days.
    return latestReset(full.filter(capsAccount), now) ?? latestReset(full, now);
  }

  /**
   * Did this agent's own last turn end on a limit? Then its own failover (with a follow-up) handles
   * it. Null when its timeline can't be read. `account`: the one that turn ran on.
   */
  private async lastTurnHitLimit(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    account: StoredAccount | undefined,
  ): Promise<boolean | null> {
    const hit = await this.lastTurnLimit(paseo, agentId, family, account);
    return hit === undefined ? null : hit !== null;
  }

  private async lastTurnLimit(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    account: StoredAccount | undefined,
  ): Promise<LimitHit | null | undefined> {
    try {
      const page = await deadline(
        paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 40 }),
        TURN_READ_MS,
        "Paseo didn't send the agent's timeline in time",
      );
      return this.limitOf(family, account, lastTurn(page.entries.map((entry) => entry.item)));
    } catch (error) {
      log(`could not read the last turn of ${agentId} to check for a ${family} limit`, error);
      return undefined;
    }
  }

  private async carryOn(
    paseo: PaseoApi,
    agentId: string,
    turn: number | undefined,
    messageBy?: number,
  ): Promise<boolean> {
    if (!this.prefs.autoContinue) return false;
    const agent = await this.untouchedSince(paseo, agentId, turn, messageBy);
    if (!agent || !ready(agent) || this.stopped || this.turnAt.get(agentId) !== turn) {
      console.log(logLine(`[Paseo Subscriptions] not continuing ${agentId}: it was used or put away since its limit`));
      return false;
    }
    if (!this.prefs.autoContinue) return false;
    // Claim this turn's continue before sending: concurrent callers for it see the claim and stop,
    // and the turn-derived messageId lets the host dedup a retry whose first send still landed.
    const claimKey = turn ?? messageBy;
    if (claimKey !== undefined) {
      if (this.continuedTurns.get(agentId) === claimKey) return false;
      this.continuedTurns.set(agentId, claimKey);
    }
    try {
      // A user turn can still reach the host before this send arrives.
      await paseo.agents.ref(agentId).send(this.prefs.continuePrompt, {
        activeTurnBehavior: "queue",
        messageId: claimKey === undefined ? undefined : `${MESSAGE_PREFIX}continue-${claimKey}`,
      });
      return true;
    } catch (error) {
      // Release the claim, or this turn can never be continued: a retry re-sends under the same
      // message id above, so the host dedups it if the failed send actually landed.
      if (claimKey !== undefined && this.continuedTurns.get(agentId) === claimKey) this.continuedTurns.delete(agentId);
      log(`could not continue ${agentId}`, error);
      return false;
    }
  }

  /** Check the turn again after reading the host, which may return a snapshot from before a new turn. */
  private async untouchedSince(
    paseo: PaseoApi,
    agentId: string,
    turn: number | undefined,
    messageBy = turn ?? Date.now(),
  ): Promise<Agent | undefined> {
    if (this.stopped || this.turnAt.get(agentId) !== turn) return;
    const agent = await snapshot(paseo, agentId).catch(() => undefined);
    if (
      this.stopped ||
      this.turnAt.get(agentId) !== turn ||
      !agent ||
      agent.archivedAt ||
      agent.status === "closed" ||
      Date.parse(agent.lastUserMessageAt ?? "") > messageBy
    )
      return;
    return agent;
  }

  /**
   * The timeline's word on an agent that moved onto a paid stand-in (`paidFallbackNote`), unless that's
   * where it routes anyway: the account it's bound to, or the default it follows. Then it isn't there
   * because every subscription account is out.
   */
  private paidNote(state: StoredState, agentId: string, family: Family, next: StoredAccount): string | null {
    return this.fellBackTo(state, agentId, family, next) ? paidFallbackNote(next) : null;
  }

  /**
   * Where an agent moves off an `exhausted` account: where it's routed now when that's another
   * account as chosen (one picked for it, perhaps while its turn ran, or the default it follows),
   * else the roomiest other one, which it's then pinned to. Undefined when there's none. `paid`: a
   * paid stand-in (Bedrock) may be chosen by itself, as `paidApiFallback` allows; failover asks
   * without it first, so a banked reset comes before one (see `failover`), and one that's still there
   * keeps a paid stand-in from being chosen, as routing would use the reset. Where it's routed only
   * counts when that account can take it now: with every subscription out, a throttled stand-in's
   * route is the limited subscription it stood in for, and its agents stay put rather than go back.
   * Moving idle agents off an account (`moveIdleAgentsOff`) asks here too.
   */
  private nextAccount(
    state: StoredState,
    agentId: string,
    family: Family,
    exhausted: string,
    paid = this.prefs.paidApiFallback,
  ): { account: StoredAccount; pin: boolean } | undefined {
    const now = Date.now();
    const model = this.agentModels.get(agentId);
    state = this.agentState(state, agentId);
    if (this.noneSignedIn(state, this.agentMains.get(agentId))) paid = false;
    const routed = this.routeFor(state, agentId, family, exhausted, paid, now);
    if (routed && routed.account.id !== exhausted && !routed.skipped) {
      const usage = this.usage.get(routed.account.id);
      // A pin with `allowLimited` holds at a limit too: pinning the agent elsewhere would undo it.
      if (
        isUsable(routed.account, now, model, usage) ||
        keepsPastLimit(routed.account, state.bindings[agentId], now, usage, model)
      )
        return { account: routed.account, pin: false };
    }
    const roomiest = mostAvailable(
      state,
      family,
      this.usageOf,
      now,
      new Set([exhausted]),
      paid && !(this.prefs.autoRedeem && withBankedReset(state, family, this.usageOf, now, model)),
      this.pacing(now),
      model,
    );
    return roomiest && { account: roomiest, pin: true };
  }

  /** Pins an agent to the account an automatic switch moved it to, unless the user picked one since `seen`. */
  private async pin(agentId: string, accountId: string, seen: Binding | undefined): Promise<void> {
    await this.store.update((draft) => {
      if (sameBinding(draft.bindings[agentId], seen))
        draft.bindings[agentId] = { accountId, source: "auto", at: new Date().toISOString() };
    });
  }

  /**
   * Idle agents still on an exhausted account would fail on their next turn; move them now.
   * With `pacing`, the account still works but is projected past the 5-hour gate. Only agents whose
   * prompt cache is cold move (not those idle over a day), at most `PACING_MOVES_PER_PASS` of them, and
   * only to an account that stays under the gate and under `WEEK_NEARLY_USED_PERCENT` of its week with them.
   */
  private async moveIdleAgentsOff(
    paseo: PaseoApi,
    accountId: string,
    family: Family,
    except: string,
    reason: "limit" | "signed_out" | "pacing",
    scope?: string | null,
  ): Promise<void> {
    const state = await this.store.read();
    const from = findAccount(state, accountId);
    if (!from) return;
    // One a reset refilled just before this turn's limit came in still has room (see `failover`).
    // A limit of one model's window leaves the account usable: only agents on that model move.
    const out = (account: StoredAccount | undefined, at: number) =>
      account !== undefined && (scope ? isLimitedFor(account, at, scope) : !isUsable(account, at));
    if (reason === "pacing" ? !this.paced(from, Date.now()) : !out(from, Date.now())) return;
    const families = await this.families.resolve(paseo);
    const candidates = (await this.cachedAgents(paseo))
      .filter(
        (agent) =>
          agent.id !== except &&
          !agent.archived &&
          families[agent.provider] === family &&
          this.runningOn(state, agent.id, family) === accountId &&
          !(reason === "pacing" && state.bindings[agent.id]?.source === "user") &&
          !(reason === "limit" && this.keptAtLimit(state, agent.id, accountId)) &&
          (!scope || scopeCoversModel(scope, this.agentModels.get(agent.id))),
      )
      .map((agent) => agent.id);
    let moved = 0;
    for (const agentId of candidates) {
      if (reason === "pacing" && moved >= PACING_MOVES_PER_PASS) return;
      if (!this.switchGuard.allows(agentId, Date.now())) continue;
      const info = await agentInfo(paseo, agentId);
      // One the user is using right now is left for alignment to move once it's quiet.
      if (
        !info ||
        info.archived ||
        !settled(info.status) ||
        busy(info) ||
        hasBackgroundWork(info) ||
        (reason === "pacing"
          ? !this.cacheCold(info, Date.now()) || this.idleFor(info, Date.now()) > PACING_MOVE_MAX_IDLE_MS
          : this.recentlyActive(info, Date.now()))
      )
        continue;
      // Left for its own failover, or alone when that can't be told.
      if ((await this.lastTurnHitLimit(paseo, agentId, family, from)) !== false) continue;
      const release = this.tryClaim(agentId);
      if (!release) continue;
      try {
        const now = Date.now();
        const latest = await this.store.read();
        // The account may have room again (a reset, say) since the last agent moved.
        if (
          this.stopped ||
          (reason !== "pacing" && (!this.prefs.autoSwitch || !out(findAccount(latest, accountId), now)))
        )
          return;
        if (this.runningOn(latest, agentId, family) !== accountId) continue;
        // The user may have picked its account since the pass listed it.
        if (reason === "pacing" && latest.bindings[agentId]?.source === "user") continue;
        // Or pinned it there with `allowLimited` since.
        if (reason === "limit" && this.keptAtLimit(latest, agentId, accountId)) continue;
        let move: { account: StoredAccount; pin: boolean } | undefined;
        if (reason === "pacing") {
          // Turning either preference off stops a pass that's already running.
          if (
            !this.prefs.balanceNewAgents ||
            this.prefs.routingStrategy !== "usage" ||
            !this.prefs.autoSwitch ||
            !this.paced(findAccount(latest, accountId), now)
          )
            return;
          // Only to an account with room in both windows that stays under the gate with this agent.
          const fits = (other: StoredAccount) => {
            const usage = this.usage.get(other.id);
            if (headroomScore(usage, now) >= 100) return false;
            const pace = paceScore(usage, this.pendingOn(other.id, now) + 1, now);
            return !pace.gated && !pace.weekHeld;
          };
          // User order ranks ahead of the gate (see `mostAvailable`): a numbered account that can't
          // take the agent mustn't keep it from the next number.
          const unfit = accountsOf(latest, family)
            .filter((other) => other.priority && !fits(other))
            .map((other) => other.id);
          const main = this.agentMains.get(agentId);
          if (main) await this.checkScopeSignIns(main, latest);
          const next = mostAvailable(
            this.agentState(latest, agentId),
            family,
            this.usageOf,
            now,
            new Set([accountId, ...sameSubscription(latest, from).map(({ id }) => id), ...unfit]),
            false,
            this.pacing(now),
            this.agentModels.get(agentId),
          );
          if (!next || !fits(next)) continue;
          move = { account: next, pin: true };
          this.logPlacement(latest, family, agentId, next, now, "pacing move");
        } else {
          move = this.nextAccount(latest, agentId, family, accountId);
        }
        // The target depends on the agent's model (a model's own limit can rule an account out), so
        // an agent with nowhere to go doesn't stop the pass: a later one on another model may still move.
        if (!move) continue;
        const next = move.account;
        this.notePlacement(next.id, now);
        moved += 1;
        if (move.pin && !isPaidStandIn(next, this.prefs.paidApiFallback))
          await this.pin(agentId, next.id, latest.bindings[agentId]);
        const row: SwitchRow = {
          family,
          from: from.label,
          to: next.label,
          reason,
          resetsAt:
            reason === "pacing"
              ? null
              : limitEnd(findAccount(latest, accountId), this.agentModels.get(agentId), now, this.usage.get(accountId)),
          ...NOT_CONTINUED,
          outcome: "switched",
          detail: null,
          at: new Date(now).toISOString(),
        };
        const result = await this.reopenAgent(paseo, agentId, { row, background: true });
        if (result.outcome === "reopened") this.switchGuard.note(agentId, now);
        await this.noteOutcome(paseo, agentId, row, result);
      } finally {
        release();
      }
    }
  }

  /**
   * Carries an agent's work on in a new agent on the other provider (Claude ↔ ChatGPT), for when
   * every account of its own provider is out. The new agent gets the conversation so far and a mode
   * no more permissive than the original's; the original stays as it was.
   */
  private async forkToOtherProvider(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    source: "auto" | "user",
    endedAt?: number,
  ): Promise<ForkOutcome> {
    const other = OTHER_FAMILY[family];
    if (!other) return { skipped: `${FAMILY_LABEL[family]} agents don't carry on with another provider.` };
    const name = FAMILY_LABEL[other];
    const families = await this.families.resolve(paseo);
    const state = await this.store.read();
    // Prompting the original again while it's still out mustn't start a second copy of the work.
    const copies = await continuationTabs(paseo, agentId);
    const earlier = copies.find((agent) => families[agent.provider] === other);
    const earlierAccount =
      earlier && (findAccount(state, state.bindings[earlier.id]?.accountId) ?? mainAccount(state, other));
    // A ChatGPT task has its record of the current tab, which may be this one again: its other tabs don't count then.
    const task = Object.values(state.continuations).find(({ members }) => members[agentId])?.members;
    const elsewhere = family === "codex" ? await this.continuations.continuesElsewhere(paseo, agentId) : null;
    const latest = copies.find((agent) => elsewhere || !task?.[agent.id]);
    if (earlier && latest && (source === "user" || families[latest.provider] !== other))
      return { skipped: alreadyContinued(forkRef(latest)) };
    // On its own provider.
    const own =
      elsewhere ??
      copies.find((agent) => families[agent.provider] === family && agent.lastMessageAt > 0 && !task?.[agent.id]);
    if (!earlier && own) return { skipped: alreadyContinued(own.title ?? `${FAMILY_LABEL[family]} agent`) };
    if (earlier && earlierAccount) {
      return {
        fork: { agentId: earlier.id, title: earlier.title ?? `${name} agent` },
        to: earlierAccount.label,
        toFamily: other,
        toProvider: null,
        delivery: "found",
        ...(isPaidStandIn(earlierAccount, this.prefs.paidApiFallback)
          ? { detail: paidFallbackNote(earlierAccount) }
          : {}),
      };
    }

    const openCodeCopy = copies.find((agent) => agent.provider === OPENCODE_PROVIDER);
    if (openCodeCopy) return { skipped: alreadyContinued(forkRef(openCodeCopy)) };
    // An OpenCode reservation is a continuation while its fork exists. One whose create never landed,
    // or whose fork was archived, is dropped here: nothing more is ever sent to it without its record.
    const reservation = state.opencodeForks[agentId]?.pending;
    if (reservation) {
      const target = await snapshot(paseo, reservation.targetId);
      if (target && !target.archivedAt) return { skipped: alreadyContinued(forkRef(target)) };
    }

    if (this.availability.get(other)?.ok === false)
      return { skipped: `${PROVIDER_NAME[other]} isn't installed where the daemon runs.` };
    const provider = families[other] === other ? other : Object.keys(families).find((id) => families[id] === other);
    const available = provider
      ? (await paseo.providers.listAvailable()).providers?.some(
          (entry) => entry.provider === provider && entry.available,
        )
      : false;
    if (!provider || !available) return { skipped: `${name} isn't available in Paseo on this host.` };
    const now = Date.now();
    let account = mostAvailable(
      state,
      other,
      this.usageOf,
      now,
      new Set(),
      this.prefs.paidApiFallback,
      this.pacing(now),
    );
    // A free banked reset goes before a paid stand-in here too: failover spends it once the new agent's
    // first turn hits the limit.
    if (
      this.prefs.autoSwitch &&
      this.prefs.autoRedeem &&
      (!account || isPaidStandIn(account, this.prefs.paidApiFallback))
    ) {
      account = withBankedReset(state, other, this.usageOf, now) ?? account;
    }
    if (!account) {
      // API accounts are billed per use, so they take over automatically only with
      // `paidApiFallback`; say so rather than "at its limit".
      // The setting is suggested only where it would help: off, and an account it would let stand in
      // has room. A Claude key on another endpoint never stands in.
      const api = accountsOf(state, other).filter((entry) => usesApiKey(entry) && isUsable(entry, now));
      const setting = !this.prefs.paidApiFallback && api.some((entry) => isPaidStandIn(entry, true));
      return {
        skipped:
          api.length > 0
            ? `The only ${name} accounts with room use an API key, which Paseo Subscriptions doesn't move work onto by itself. To use one, start a ${name} agent and pick it from the agent's account button${setting ? ", or turn on “Use paid APIs as a last resort”" : ""}.`
            : `Every ${name} account is at its limit too.`,
      };
    }

    // An automatic fork is dropped once the agent was used or archived after the turn that hit the
    // limit: two agents would work in one place.
    const first = await (endedAt === undefined
      ? snapshot(paseo, agentId)
      : this.untouchedSince(paseo, agentId, endedAt));
    if (!first && endedAt !== undefined) return { skipped: IN_USE_REFUSAL };
    if (!first) throw new Error("That agent is no longer available.");
    const original = source === "auto" ? await waitForSource(paseo, first, "auto").catch(() => undefined) : first;
    if (!original || !ready(original)) return { skipped: SOURCE_BUSY_REFUSAL };
    const [sourceModes, targetModes] = await modesOf(paseo, original.provider, provider);
    const modeId = equivalentMode(
      sourceModes,
      original.currentModeId,
      targetModes,
      source === "auto" && other === "claude" ? "auto" : undefined,
    );
    if (!modeId) return { skipped: noModeDetail(name, sourceModes, original.currentModeId) };

    if (endedAt !== undefined && !(await this.untouchedSince(paseo, agentId, endedAt)))
      return { skipped: IN_USE_REFUSAL };
    // Every check that can refuse has passed, so the stale reservation goes now.
    if (reservation) {
      await this.store.update((draft) => {
        if (draft.opencodeForks[agentId]?.pending?.messageId === reservation.messageId)
          delete draft.opencodeForks[agentId];
      });
    }
    const fork = await continueInNewAgent({
      paseo,
      sourceAgentId: agentId,
      nextId: this.nextId,
      why:
        source === "auto"
          ? `every ${FAMILY_LABEL[family]} account reached its usage limit`
          : `the work was moved to ${name}`,
      previous: PROVIDER_NAME[family],
      target: { provider, label: name, modeId },
      parentId: await this.continuations.parentFor(paseo, agentId),
      accountId: account.id,
      bind: async (newAgentId) => {
        await this.store.update((draft) => {
          // A fork that lands on a paid stand-in (Bedrock) isn't the user's pick, even when they asked
          // for the fork: it's held there only until a subscription account can take it (see `chooseAccount`).
          const portable = this.adapters[other].portable;
          const standIn = portable && isPaidStandIn(account, this.prefs.paidApiFallback);
          draft.bindings[newAgentId] = {
            accountId: account.id,
            source: standIn ? "auto" : source === "user" ? "user" : portable ? "auto" : "thread",
            at: new Date(now).toISOString(),
            ...(standIn ? { standIn: true as const } : {}),
          };
        });
      },
    });
    console.log(logLine(`[Paseo Subscriptions] ${agentId} continues on ${name} (${account.label}) in ${fork.agentId}`));
    return {
      fork,
      to: account.label,
      toFamily: other,
      toProvider: null,
      delivery: "sent",
      ...(isPaidStandIn(account, this.prefs.paidApiFallback) ? { detail: paidFallbackNote(account) } : {}),
    };
  }

  /**
   * Carries a stopped Claude chat on in a new agent on this host's OpenCode, when that's the chosen
   * destination and every Claude account is out. OpenCode is an agent program, not an account provider, so
   * the new agent gets no account binding. Its model, thinking option, and mode all come from this
   * host's catalog. The mode is Plan or Build under the host's own permission policy, which can
   * allow more than Claude does. Anything else refuses the fork. The caller holds the agent's claim,
   * so one hand-off runs at a time. The SDK has no compare-and-send: that and the checks before each
   * send are all that keeps two copies from starting. `endedAt`: the turn that hit the limit, for an
   * automatic fork, which is dropped once the agent was used or archived since.
   */
  private async forkToOpenCode(
    paseo: PaseoApi,
    agentId: string,
    source: "auto" | "user",
    endedAt?: number,
  ): Promise<ForkOutcome> {
    const available = (await paseo.providers.listAvailable()).providers?.some(
      (entry) => entry.provider === OPENCODE_PROVIDER && entry.available,
    );
    if (!available) return { skipped: `${OPENCODE_LABEL} isn't available in Paseo on this host.` };

    const first = await (endedAt === undefined
      ? snapshot(paseo, agentId)
      : this.untouchedSince(paseo, agentId, endedAt));
    if (!first && endedAt !== undefined) return { skipped: IN_USE_REFUSAL };
    if (!first) throw new Error("That agent is no longer available.");
    // turn_ended can arrive just before the source reports idle: an automatic fork waits a moment,
    // refusing if a newer message arrives meanwhile.
    const original = source === "auto" ? await waitForSource(paseo, first, "auto").catch(() => undefined) : first;
    if (!original || !ready(original)) return { skipped: SOURCE_BUSY_REFUSAL };

    const create = (retry?: NonNullable<OpenCodeFork["pending"]>, copies?: AgentInfo[]) =>
      this.createOpenCodeFork(paseo, agentId, original, source, endedAt, retry, copies);

    await this.settleGlobalHold(paseo);
    const recordRead = await this.store.read();
    let record = recordRead.opencodeForks[agentId];
    // Recovery lost what was sent for this source. A missing, archived or unlisted fork proves
    // nothing, so nothing is forked or sent on its own; a person asked once may start a new one.
    if (!record && (recordRead.opencodeHolds[agentId] ?? recordRead.opencodeHolds[ALL_SOURCES])) {
      const refusal = await this.askBeforeUnproven(agentId, source);
      if (refusal) return refusal;
    }
    // Prompting the original again while it's still out must reuse its fork, not start a second one.
    const copies = record?.forkAgentId ? undefined : await continuationTabs(paseo, agentId);
    const forkId = record?.forkAgentId ?? copies?.find((agent) => agent.provider === OPENCODE_PROVIDER)?.id;
    if (!forkId) return create(undefined, copies);

    let fork = await snapshot(paseo, forkId);
    // Reconcile a reservation an earlier call left behind, before anything else happens.
    if (record?.pending) {
      const pending = record.pending;
      if (pending.stage === "creating") {
        if (fork && !fork.archivedAt && !fork.lastUserMessageAt) {
          // Created but never prompted: deliver the reserved initial handoff under its reserved ID.
          return this.deliverReservedOpenCode(paseo, agentId, fork);
        }
        if (!fork) {
          // The create never landed, so nothing was sent. A create seen to fail is built again from
          // today's settings and source; one whose outcome is unknown is sent again unchanged.
          return create(pending);
        }
        if (fork.archivedAt) {
          // Nothing was sent, so dropping the reservation cannot duplicate work.
          await this.store.update((draft) => {
            delete draft.opencodeForks[agentId];
          });
          return create();
        }
        return {
          skipped: `The unstarted OpenCode fork “${fork.title ?? OPENCODE_LABEL}” received another message. Check it and archive it before retrying.`,
        };
      }
      if (!fork || fork.archivedAt) {
        // The fork of an unconfirmed send was archived or is gone: whatever it received stays there,
        // and nothing more can reach it, so the reservation goes and the work continues in a new fork.
        await this.store.update((draft) => {
          if (draft.opencodeForks[agentId]?.pending?.messageId === pending.messageId)
            delete draft.opencodeForks[agentId];
        });
        return create();
      }
      if (
        pending.sentDigest !== undefined &&
        (await this.hasReceipt(paseo, forkId, pending.messageId, pending.sentDigest))
      ) {
        await this.settleOpenCode(agentId, pending.messageId);
        fork = await snapshot(paseo, forkId);
        record = (await this.store.read()).opencodeForks[agentId];
      } else {
        return this.openCodeUncertain(forkId, fork.title, pending.messageId);
      }
    }

    if (!fork || fork.archivedAt) {
      // A new fork may replace a missing or archived settled fork. Without a checkpoint,
      // nothing proves what it received, so it's treated like a lost record.
      if (!record?.seen) {
        const refusal = await this.askBeforeUnproven(agentId, source);
        if (refusal) return refusal;
      }
      return create();
    }
    if (!record?.seen) {
      // A fork from an earlier release, or one without a checkpoint: what it has can't be proven,
      // so nothing is sent and nothing is adopted silently.
      return this.openCodeFound(fork);
    }
    // Fresh checks before sending: same place, same parent, not working, nobody waiting on it.
    const checked = await this.freshOpenCodeTarget(paseo, agentId, fork.id);
    if ("refused" in checked) return { skipped: checked.refused };
    if (endedAt !== undefined && !(await this.untouchedSince(paseo, agentId, endedAt)))
      return { skipped: IN_USE_REFUSAL };
    return this.updateOpenCodeFork(paseo, agentId, checked.fork, record.seen, checked.original.lastUserMessageAt);
  }

  /**
   * Settles the hold recovery put on every source when it couldn't read the fork records at all.
   * Only a source with an OpenCode continuation (archived ones included) can have lost a record, so
   * each such source gets its own hold and the global hold goes: agents without one, and agents
   * created later, can fork again. It stays while Paseo's agent list can't be read whole.
   */
  private async settleGlobalHold(paseo: PaseoApi): Promise<void> {
    if (!(await this.store.read()).opencodeHolds[ALL_SOURCES]) return;
    const sources = new Set<string>();
    const complete = await scanAgents(paseo, { includeArchived: true, includeBackground: true }, (agent) => {
      const source = continuedFrom(agent.labels);
      if (source && agent.provider === OPENCODE_PROVIDER) sources.add(source);
    });
    if (!complete) return;
    await this.store.update((draft) => {
      const hold = draft.opencodeHolds[ALL_SOURCES];
      if (!hold) return;
      for (const source of sources) if (!draft.opencodeForks[source]) draft.opencodeHolds[source] ??= { at: hold.at };
      delete draft.opencodeHolds[ALL_SOURCES];
    });
  }

  /**
   * Nothing proves what this source's OpenCode fork already received. An automatic fork never goes
   * ahead; a person is told once, and the next manual request may start a new fork. The hold is
   * cleared when that fork's reservation is written.
   */
  private async askBeforeUnproven(agentId: string, source: "auto" | "user"): Promise<ForkOutcome | undefined> {
    if (source === "user" && (await this.store.read()).opencodeHolds[agentId]?.told) return undefined;
    const at = new Date().toISOString();
    await this.store.update((draft) => {
      const hold = draft.opencodeHolds[agentId] ?? { at };
      draft.opencodeHolds[agentId] = source === "user" ? { at: hold.at, told: true } : hold;
    });
    return { skipped: HOLD_REFUSAL };
  }

  private async openCodeSource(
    paseo: PaseoApi,
    agentId: string,
    config?: OpenCodeCreateConfig,
  ): Promise<{ original: Agent; parentId: string | undefined } | undefined> {
    const original = await snapshot(paseo, agentId);
    if (!original || !ready(original)) return undefined;
    const parentId = await this.continuations.parentFor(paseo, agentId);
    if (config) {
      if (
        config.workspaceId === undefined ||
        config.cwd === undefined ||
        config.parentId === undefined ||
        config.title === undefined
      )
        return undefined;
      if ((original.workspaceId ?? null) !== config.workspaceId || (original.cwd ?? null) !== config.cwd)
        return undefined;
      if ((parentId ?? null) !== config.parentId) return undefined;
      if (continuedTitle(original.title, "Task", OPENCODE_LABEL) !== config.title) return undefined;
    }
    return { original, parentId };
  }

  /**
   * The checks run before a reservation is written and again right before its send: the source has
   * nothing newer than `mark` and is ready and in place; the target is ready, in place, under the same
   * parent, and in a mode whose Paseo tier is no higher than the source's current one (tiers only, not
   * OpenCode's permission policy). A reserved creation first waits for its new target to finish
   * initializing, and the target must still be the promptless agent it reserved. The snapshots are
   * read last, after every timeline read, so the comparison sees the modes as of the send. The SDK has
   * no compare-and-send: a change after these reads and before the send is still possible.
   */
  private async freshOpenCodeTarget(
    paseo: PaseoApi,
    agentId: string,
    forkId: string,
    mark?: TimelineMark,
    config?: OpenCodeCreateConfig,
  ): Promise<{ original: Agent; fork: Agent } | { refused: string; unreadable?: true }> {
    if (config) await waitForCreated(paseo, forkId);
    if (mark) {
      const since = await this.sourceSince(paseo, agentId, mark);
      if (since === "newer") return { refused: NEWER_REFUSAL };
      // Unreadable history proves no newer message either: the caller reports it as an inspection.
      if (since !== "same") return { refused: since === "epoch" ? FOUND_DETAIL : HISTORY_GAP_DETAIL, unreadable: true };
    }
    const source = await this.openCodeSource(paseo, agentId, config);
    if (!source) return { refused: MOVED_REFUSAL };
    const [sourceModes, targetModes] = await modesOf(paseo, source.original.provider, OPENCODE_PROVIDER);
    // The parent is resolved again after the catalog reads, then the snapshots come last.
    const parentId = await this.continuations.parentFor(paseo, agentId);
    const [original, fork] = await Promise.all([snapshot(paseo, agentId), snapshot(paseo, forkId)]);
    if (!original || !ready(original)) return { refused: MOVED_REFUSAL };
    if (original.lastUserMessageAt !== source.original.lastUserMessageAt) return { refused: NEWER_REFUSAL };
    const expectedParent = config ? (config.parentId ?? undefined) : source.parentId;
    if (parentId !== expectedParent || original.labels?.[PARENT_LABEL] !== source.original.labels?.[PARENT_LABEL])
      return { refused: MOVED_REFUSAL };
    // A reserved creation's source must still be where it was reserved; the fork moving with it isn't enough.
    if (config && ((original.workspaceId ?? null) !== config.workspaceId || (original.cwd ?? null) !== config.cwd))
      return { refused: MOVED_REFUSAL };
    if (
      !fork ||
      !ready(fork) ||
      fork.provider !== OPENCODE_PROVIDER ||
      continuedFrom(fork.labels) !== agentId ||
      !sameForkPlace(original, fork) ||
      fork.labels?.[PARENT_LABEL]?.trim() !== expectedParent
    )
      return { refused: MOVED_REFUSAL };
    if (config && (fork.lastUserMessageAt || fork.title !== config.title)) return { refused: MOVED_REFUSAL };
    if (!withinMode(sourceModes, original.currentModeId, targetModes, fork.currentModeId))
      return { refused: MODE_REFUSAL };
    return { original, fork };
  }

  /** What the source gained after `mark`: proven newer conversation, nothing, or unreadable history. */
  private async sourceSince(
    paseo: PaseoApi,
    agentId: string,
    mark: TimelineMark,
  ): Promise<"newer" | "same" | "epoch" | "gap"> {
    try {
      const { entries } = await readUpdates(paseo, agentId, mark, undefined, { onEpochReset: "unresolvable" });
      return meaningful(entries).length > 0 ? "newer" : "same";
    } catch (error) {
      return error instanceof UnresolvableEpochError ? "epoch" : "gap";
    }
  }

  /** A found fork with no provable checkpoint, or history that can't be read: link it, send nothing. */
  private openCodeFound(fork: { id: string; title?: string | null }, detail = FOUND_DETAIL): ForkOutcome {
    return {
      fork: { agentId: fork.id, title: forkRef(fork) },
      to: OPENCODE_LABEL,
      toFamily: null,
      toProvider: OPENCODE_PROVIDER,
      delivery: "found",
      detail,
    };
  }

  /** An unconfirmed handoff: the reservation stays, the row links the fork, nothing is claimed. */
  private openCodeUncertain(forkId: string, title: string | null | undefined, messageId: string): ForkOutcome {
    const ref = forkRef({ id: forkId, title });
    return {
      fork: { agentId: forkId, title: ref },
      to: OPENCODE_LABEL,
      toFamily: null,
      toProvider: OPENCODE_PROVIDER,
      delivery: "uncertain",
      detail: uncertainDetail(ref, messageId),
    };
  }

  /** Whether the fork's timeline proves this exact message arrived, by ID or by marker plus digest. */
  private async hasReceipt(paseo: PaseoApi, forkId: string, messageId: string, digest: string): Promise<boolean> {
    // An incomplete or failed scan proves nothing: the caller keeps the reservation, never resends.
    try {
      const timeline = paseo.agents.ref(forkId).timeline;
      let page = await deadline(
        timeline.refetch({ direction: "tail", limit: 500 }),
        TURN_READ_MS,
        "Paseo didn't send the fork's timeline in time",
      );
      for (let pages = 1; ; pages += 1) {
        if (page.entries.some((entry) => matchesTransfer(entry, messageId, digest))) return true;
        if (!page.hasOlder || page.gap || page.staleCursor || pages >= RECEIPT_PAGES || !page.startCursor) return false;
        page = await deadline(
          timeline.refetch({ direction: "before", cursor: page.startCursor, limit: 500 }),
          TURN_READ_MS,
          "Paseo didn't send the fork's timeline in time",
        );
        if (page.gap || page.staleCursor) return false;
      }
    } catch (error) {
      log(`could not scan ${forkId}'s timeline for a transfer receipt`, error);
      return false;
    }
  }

  /** Records what the fork has seen once its receipt matched, clearing the reservation. */
  private async settleOpenCode(agentId: string, messageId: string): Promise<void> {
    await this.store.update((draft) => {
      const record = draft.opencodeForks[agentId];
      if (record?.pending?.messageId === messageId) {
        record.seen = record.pending.seen;
        delete record.pending;
      }
    });
  }

  /**
   * Sends the source's newest instructions to an existing OpenCode fork, once, under one message ID.
   * `sourceAt` is the source's last user message time as checked before its history was read.
   */
  private async updateOpenCodeFork(
    paseo: PaseoApi,
    agentId: string,
    fork: Agent,
    seen: TimelineMark,
    sourceAt: string | null | undefined,
  ): Promise<ForkOutcome> {
    let delta: Awaited<ReturnType<typeof readUpdates>>;
    try {
      delta = await readUpdates(paseo, agentId, seen, undefined, { onEpochReset: "unresolvable" });
    } catch (error) {
      // A gap or new epoch means what the fork has can't be proven: refuse.
      return this.openCodeFound(fork, error instanceof UnresolvableEpochError ? FOUND_DETAIL : HISTORY_GAP_DETAIL);
    }
    // Only meaningful conversation advances a turn. Plugin rows, Paseo Subscriptions' notes included, do not.
    const items = meaningful(delta.entries).map((entry) => entry.item);
    if (!items.length) {
      await this.store.update((draft) => {
        const record = draft.opencodeForks[agentId];
        if (record) record.seen = delta.mark;
      });
      // Input can land while the watermark is saved. The mark stays where it was inspected, and
      // "up to date" holds only if the source still has nothing newer and is still stopped.
      const since = await this.sourceSince(paseo, agentId, delta.mark);
      if (since === "newer") return { skipped: NEWER_REFUSAL };
      if (since !== "same") return this.openCodeFound(fork, since === "epoch" ? FOUND_DETAIL : HISTORY_GAP_DETAIL);
      const now = await snapshot(paseo, agentId);
      if (!now || !ready(now)) return { skipped: SOURCE_BUSY_REFUSAL };
      // A message that landed after the history read shows only in the source's own timestamp.
      if (now.lastUserMessageAt !== sourceAt) return { skipped: NEWER_REFUSAL };
      return {
        fork: { agentId: fork.id, title: forkRef(fork) },
        to: OPENCODE_LABEL,
        toFamily: null,
        toProvider: OPENCODE_PROVIDER,
        delivery: "up-to-date",
        detail: UP_TO_DATE_DETAIL,
      };
    }
    // Instructions are prompts from a human, another agent or a schedule, as in a Codex continuation.
    const instructions = fitInstructions(
      items.flatMap((item) => {
        const text = promptInstruction(item);
        return text?.trim() ? [text] : [];
      }),
    );
    const progress = buildTranscript(items.filter((item) => promptInstruction(item) === null));
    const messageId = `${MESSAGE_PREFIX}${this.nextId()}`;
    const prompt = updatePrompt(instructions, progress, PROVIDER_NAME.claude, transferMarker(messageId));
    const checked = await this.freshOpenCodeTarget(paseo, agentId, fork.id, delta.mark);
    if ("refused" in checked)
      return checked.unreadable ? this.openCodeFound(fork, checked.refused) : { skipped: checked.refused };
    // Reserved before any send: an uncertain dispatch must never send a second copy.
    await this.store.update((draft) => {
      const record = draft.opencodeForks[agentId] ?? { forkAgentId: fork.id };
      record.pending = {
        stage: "sending",
        targetId: fork.id,
        messageId,
        seen: delta.mark,
        sentDigest: sentDigestOf(prompt),
      };
      draft.opencodeForks[agentId] = record;
    });
    // Again after the write: input or modes can change while it commits. Nothing is sent yet, so a
    // refusal here drops the reservation instead of leaving it uncertain.
    const recheck = await this.freshOpenCodeTarget(paseo, agentId, fork.id, delta.mark);
    if ("refused" in recheck) {
      await this.store.update((draft) => {
        const record = draft.opencodeForks[agentId];
        if (record?.pending?.messageId === messageId) delete record.pending;
      });
      return recheck.unreadable ? this.openCodeFound(fork, recheck.refused) : { skipped: recheck.refused };
    }
    return this.sendReserved(paseo, agentId, recheck.fork, prompt, messageId);
  }

  /**
   * Starts a fresh OpenCode fork: reserve the target and its create request, create promptless, then
   * deliver the initial handoff under the reserved message ID. `retry` is a reservation whose create
   * never landed: its target ID, message ID and reason are kept, and the rest is read afresh.
   */
  private async createOpenCodeFork(
    paseo: PaseoApi,
    agentId: string,
    original: Agent,
    source: "auto" | "user",
    endedAt?: number,
    retry?: NonNullable<OpenCodeFork["pending"]>,
    copies?: AgentInfo[],
  ): Promise<ForkOutcome> {
    const chatGptCopy = (copies ?? (await continuationTabs(paseo, agentId))).find(
      (agent) => agent.provider !== OPENCODE_PROVIDER,
    );
    if (chatGptCopy)
      return { skipped: alreadyContinued(chatGptCopy.title ?? `${PROVIDER_NAME.codex} agent ${chatGptCopy.id}`) };
    // A create whose outcome was never seen may be in Paseo under its key, which stays tied to its
    // first request: only that exact request may be sent again.
    if (retry && !retry.createFailed) {
      const reserved = retry.config;
      // A reservation saved before the request was frozen whole can't be repeated exactly.
      if (
        !reserved?.title ||
        reserved.workspaceId === undefined ||
        reserved.cwd === undefined ||
        reserved.parentId === undefined
      ) {
        return this.openCodeUncertain(retry.targetId, null, retry.messageId);
      }
      return this.sendReservedCreate(
        paseo,
        agentId,
        retry.targetId,
        retry.messageId,
        { ...reserved, title: reserved.title },
        true,
      );
    }
    const { models, error } = await paseo.providers.listModels(OPENCODE_PROVIDER);
    if (error) {
      log(`could not list ${OPENCODE_LABEL} models to continue ${agentId}`, error);
      return { skipped: modelsError(`Couldn't read this host's ${OPENCODE_LABEL} models`, error) };
    }
    const savedModel = this.prefs.forkOpenCodeModel;
    const model = savedModel
      ? models?.find((entry) => entry.id === savedModel)
      : models?.find((entry) => entry.isDefault);
    if (savedModel && !model) {
      return {
        skipped:
          "The saved OpenCode model is no longer in this host's catalog. Pick one in Paseo Subscriptions' settings.",
      };
    }
    if (!model)
      return {
        skipped: `No OpenCode model is marked default on this host. Pick one in Paseo Subscriptions' settings.`,
      };
    // A "default" saved from Paseo's own Default option sends no variant, as the model default does.
    const thinking = this.prefs.forkOpenCodeThinking === "default" ? "" : this.prefs.forkOpenCodeThinking;
    if (thinking && !model.thinkingOptions?.some((option) => option.id === thinking)) {
      return {
        skipped: `“${model.label}” no longer offers the saved thinking option. Pick one in Paseo Subscriptions' settings.`,
      };
    }

    const [sourceModes, targetModes] = await modesOf(paseo, original.provider, OPENCODE_PROVIDER);
    const modeId = equivalentMode(sourceModes, original.currentModeId, targetModes);
    if (!modeId) return { skipped: noModeDetail(OPENCODE_LABEL, sourceModes, original.currentModeId) };

    let delta: Awaited<ReturnType<typeof readUpdates>>;
    try {
      delta = await readUpdates(paseo, agentId);
    } catch (error) {
      log(`could not read ${agentId}'s handoff history for an OpenCode continuation`, error);
      return { skipped: HISTORY_GAP_DETAIL };
    }

    const parentId = await this.continuations.parentFor(paseo, agentId);
    const config = {
      provider: `${OPENCODE_PROVIDER}/${model.id}`,
      modeId,
      ...(thinking ? { thinkingOptionId: thinking } : {}),
      workspaceId: original.workspaceId ?? null,
      cwd: original.cwd ?? null,
      parentId: parentId ?? null,
      title: continuedTitle(original.title, "Task", OPENCODE_LABEL),
    };
    // Paseo keeps a failed create's request under its key: the same request may use that key again,
    // and any other request needs new IDs. The failed one can't land later, so this can't double.
    // A key Paseo answers with outcome unknown stays failed for good, so it's never reused.
    const reuse = retry !== undefined && !retry.createOutcomeUnknown && sameCreate(retry.config, config);
    const targetId = reuse ? retry.targetId : this.nextId();
    const messageId = reuse ? retry.messageId : `${MESSAGE_PREFIX}${this.nextId()}`;
    const why =
      (reuse ? retry.config?.why : undefined) ??
      (source === "auto" ? "every Claude account reached its usage limit" : "the work was moved to OpenCode");
    const prompt = [
      continuationPrompt(buildTranscript(delta.entries.map((entry) => entry.item)), why, PROVIDER_NAME.claude),
      transferMarker(messageId),
    ].join("\n");
    if (endedAt !== undefined && !(await this.untouchedSince(paseo, agentId, endedAt)))
      return { skipped: IN_USE_REFUSAL };
    await this.store.update((draft) => {
      // A new reservation is this source's journal again; a hold it was told about is spent.
      delete draft.opencodeHolds[agentId];
      draft.opencodeForks[agentId] = {
        forkAgentId: targetId,
        pending: {
          stage: "creating",
          targetId,
          messageId,
          seen: delta.mark,
          config: { ...config, why },
          sentDigest: sentDigestOf(prompt),
        },
      };
    });
    return this.sendReservedCreate(paseo, agentId, targetId, messageId, config, false);
  }

  /**
   * Sends a reserved promptless create, then its reserved handoff once the fork exists.
   * `outcomeUnknown`: Paseo may hold this key's request with no answer seen, so a refusal keeps it.
   */
  private async sendReservedCreate(
    paseo: PaseoApi,
    agentId: string,
    targetId: string,
    messageId: string,
    config: OpenCodeCreateConfig & { title: string },
    outcomeUnknown: boolean,
  ): Promise<ForkOutcome> {
    const markFailed = (keyLost = false) =>
      this.store.update((draft) => {
        const pending = draft.opencodeForks[agentId]?.pending;
        if (pending?.messageId !== messageId) return;
        pending.createFailed = true;
        if (keyLost) pending.createOutcomeUnknown = true;
      });
    let sending = false;
    try {
      await continueInNewAgent({
        paseo,
        sourceAgentId: agentId,
        previous: PROVIDER_NAME.claude,
        nextId: this.nextId,
        agentId: targetId, // also the create's idempotency key, so a retried create can't double it
        deferPrompt: true,
        target: {
          provider: OPENCODE_PROVIDER,
          label: OPENCODE_LABEL,
          modeId: config.modeId,
          model: config.provider.slice(`${OPENCODE_PROVIDER}/`.length),
          ...(config.thinkingOptionId ? { thinkingOptionId: config.thinkingOptionId } : {}),
        },
        parentId: config.parentId ?? undefined,
        reserved: { title: config.title, workspaceId: config.workspaceId ?? null, cwd: config.cwd ?? null },
        // OpenCode is an agent program, not an account provider: no binding to record. Binding is the
        // helper's last step before it sends the create.
        bind: async () => {
          sending = true;
        },
        onCreateRejected: markFailed,
      });
    } catch (error) {
      // Refused before the create was sent: Paseo has no record under this key, or only a failed one.
      if (!sending && !outcomeUnknown) await markFailed();
      throw error;
    }
    const fork = await waitForCreated(paseo, targetId);
    if (!fork) return this.openCodeUncertain(targetId, null, messageId);
    return this.deliverReservedOpenCode(paseo, agentId, fork);
  }

  /** Sends the reserved initial handoff to a created promptless fork, under its reserved message ID. */
  private async deliverReservedOpenCode(paseo: PaseoApi, agentId: string, fork: Agent): Promise<ForkOutcome> {
    const pending = (await this.store.read()).opencodeForks[agentId]?.pending;
    if (pending?.stage !== "creating") {
      throw new Error("The OpenCode fork's reservation changed during the handoff. Check the fork's chat and retry.");
    }
    const config = pending.config;
    // The prompt is rebuilt from the reason frozen with the reservation: a retry's own trigger must
    // not change it, and a reservation old enough to lack the reason can't be reconstructed safely.
    if (!config?.why || !pending.sentDigest) return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    let delta: Awaited<ReturnType<typeof readUpdates>>;
    try {
      delta = await readUpdates(paseo, agentId, undefined, undefined, { onEpochReset: "unresolvable" });
    } catch (error) {
      log(
        `could not rebuild the reserved OpenCode handoff for ${agentId} to fork ${fork.id}; the reservation stays and nothing was sent`,
        error,
      );
      return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    }
    if (delta.mark.epoch !== pending.seen.epoch) return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    const why = config.why;
    const compose = (items: AgentTimelineItem[], legacyBudget = false) =>
      [
        continuationPrompt(buildTranscript(items, undefined, legacyBudget), why, PROVIDER_NAME.claude),
        transferMarker(pending.messageId),
      ].join("\n");
    // The reserved prompt must still rebuild to its digest before anything is sent or rebuilt.
    const reservedItems = delta.entries.filter((entry) => entry.seqEnd <= pending.seen.seq).map((entry) => entry.item);
    const reserved = compose(reservedItems);
    // Earlier versions could exceed the transcript cap. Require their exact digest before replacing it.
    if (
      sentDigestOf(reserved) !== pending.sentDigest &&
      sentDigestOf(compose(reservedItems, true)) !== pending.sentDigest
    ) {
      return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    }
    // Nothing has been sent yet (the target is checked promptless below), so source instructions newer
    // than the reservation are folded in by rebuilding it, never left behind an older request.
    const newer = meaningful(delta.entries.filter((entry) => entry.seqEnd > pending.seen.seq)).length > 0;
    const prompt = newer ? compose(delta.entries.map((entry) => entry.item)) : reserved;
    const checked = await this.freshOpenCodeTarget(paseo, agentId, fork.id, delta.mark, config);
    if ("refused" in checked) return this.openCodeUncertain(fork.id, fork.title, pending.messageId);
    await this.store.update((draft) => {
      const record = draft.opencodeForks[agentId];
      if (record?.pending?.messageId === pending.messageId) {
        record.pending.stage = "sending";
        record.pending.seen = newer ? delta.mark : pending.seen;
        record.pending.sentDigest = sentDigestOf(prompt);
      }
    });
    // Again after the write. Nothing is sent yet, so a refusal returns the reservation to the
    // promptless state it was frozen in, for the next call to rebuild.
    const recheck = await this.freshOpenCodeTarget(paseo, agentId, fork.id, delta.mark, config);
    if ("refused" in recheck) {
      await this.store.update((draft) => {
        const record = draft.opencodeForks[agentId];
        if (record?.pending?.messageId === pending.messageId) record.pending = pending;
      });
      return recheck.unreadable
        ? this.openCodeUncertain(fork.id, fork.title, pending.messageId)
        : { skipped: recheck.refused };
    }
    return this.sendReserved(paseo, agentId, recheck.fork, prompt, pending.messageId);
  }

  /**
   * Sends a reserved prompt. A send can fail after the daemon took it, so a throw proves nothing:
   * the receipt decides, and without one the reservation stays and the result is uncertain.
   */
  private async sendReserved(
    paseo: PaseoApi,
    agentId: string,
    fork: Agent,
    prompt: string,
    messageId: string,
  ): Promise<ForkOutcome> {
    try {
      await paseo.agents.ref(fork.id).send(prompt, { messageId });
    } catch (error) {
      // Possibly delivered: the receipt decides. Logged so an operator can tell a failed send
      // (left uncertain, retried under the same message id) from one the receipt never confirmed.
      log(`sending the reserved OpenCode handoff to fork ${fork.id} failed; checking for its receipt`, error);
    }
    return this.confirmOpenCode(paseo, agentId, fork, messageId);
  }

  /** Checks the fork's timeline for the reserved message; a match settles, anything else stays reserved. */
  private async confirmOpenCode(
    paseo: PaseoApi,
    agentId: string,
    fork: { id: string; title?: string | null },
    messageId: string,
  ): Promise<ForkOutcome> {
    const pending = (await this.store.read()).opencodeForks[agentId]?.pending;
    if (
      pending?.stage === "sending" &&
      pending.messageId === messageId &&
      pending.sentDigest !== undefined &&
      (await this.hasReceipt(paseo, fork.id, messageId, pending.sentDigest))
    ) {
      await this.settleOpenCode(agentId, messageId);
      return {
        fork: { agentId: fork.id, title: forkRef(fork) },
        to: OPENCODE_LABEL,
        toFamily: null,
        toProvider: OPENCODE_PROVIDER,
        delivery: "sent",
      };
    }
    return this.openCodeUncertain(fork.id, fork.title, messageId);
  }

  /** "Continue on …" from an agent's account button: the same fork, asked for by the user. */
  async forkAgent(
    paseo: PaseoApi,
    agentId: string,
    destination: "other" | "opencode" = "other",
  ): Promise<Continuation & { delivery: ForkDelivery }> {
    return this.withSwitch(agentId, () => this.forkAgentNow(paseo, agentId, destination));
  }

  /** Manual continuations share the automatic failover guard, including cross-provider forks. */
  private async withSwitch<T>(agentId: string, action: () => Promise<T>): Promise<T> {
    const release = this.tryClaim(agentId);
    if (!release) throw new Error("This agent is already switching accounts. Wait for its handoff to finish.");
    try {
      return await action();
    } finally {
      release();
    }
  }

  /** Claims an agent for a move, or returns null while another move has it. */
  private tryClaim(agentId: string): (() => void) | null {
    if (this.switching.has(agentId)) return null;
    let done = () => {};
    this.switching.set(agentId, new Promise<void>((resolve) => (done = resolve)));
    return () => {
      this.switching.delete(agentId);
      done();
    };
  }

  /** Claims an agent for a move once any move it's in has finished. */
  private async claim(agentId: string): Promise<() => void> {
    for (;;) {
      const release = this.tryClaim(agentId);
      if (release) return release;
      await this.switching.get(agentId);
    }
  }

  private async forkAgentNow(
    paseo: PaseoApi,
    agentId: string,
    destination: "other" | "opencode",
  ): Promise<Continuation & { delivery: ForkDelivery }> {
    this.attach(paseo);
    const info = await lookUpAgent(paseo, agentId);
    if (!info || info.archived) throw new Error("That agent is no longer available.");
    const family = (await this.families.resolve(paseo))[info.provider];
    if (!family) throw new Error(`${info.provider} agents don't use accounts managed by this plugin.`);
    if (busy(info)) {
      throw new Error("This agent is working right now. Wait for its turn to finish, then continue it elsewhere.");
    }
    let result: ForkOutcome;
    if (destination === "opencode") {
      if (family !== "claude") throw new Error("Only Claude agents can continue on OpenCode.");
      result = await this.forkToOpenCode(paseo, agentId, "user");
    } else {
      result = await this.forkToOtherProvider(paseo, agentId, family, "user");
    }
    if ("skipped" in result) throw new Error(result.skipped);
    const state = await this.store.read();
    const from = findAccount(
      state,
      isLive(info.status) ? this.runningOn(state, agentId, family) : threadOn(state, agentId),
    );
    if (from && result.delivery === "sent") await this.dropThreadMove(agentId, from);
    await this.appendRow(paseo, agentId, {
      family,
      from: from?.label ?? null,
      to: result.to,
      reason: "manual",
      resetsAt: null,
      continued: result.delivery === "sent",
      continuedIn: result.fork,
      toFamily: result.toFamily,
      toProvider: result.toProvider,
      outcome: result.delivery === "sent" ? "continued" : "stayed",
      delivery: result.delivery,
      detail: result.detail ?? null,
      at: new Date().toISOString(),
    });
    return { ...result.fork, delivery: result.delivery };
  }

  /**
   * Reloads this Codex agent on `next` when both share a workspace and `next` links `sessions/`.
   * One write updates binding and continuation record (keeps one tab). Failed reloads roll back and
   * return `false` (caller opens a new tab). Timed-out reloads may still land, so no new tab opens;
   * for limits, returns a function that tries again (**Reload retries**). One still unconfirmed queues
   * `Deferred`, as a manual move does at once.
   */
  private async keptSameConversation(
    paseo: PaseoApi,
    agentId: string,
    account: StoredAccount,
    next: StoredAccount,
    base: Omit<SwitchRow, "to" | "reason" | "outcome">,
    move: ConversationSwitch,
  ): Promise<boolean | (() => Promise<boolean>)> {
    if (account.family !== "codex" || next.family !== "codex") return false;
    let limitMessage = move.reason === "limit" ? move.message : null;
    if (move.reason === "manual" && account.limitKind === "budget" && isLimited(account, Date.now())) {
      const hit = await this.lastTurnLimit(paseo, agentId, "codex", account);
      if (!hit) return false;
      limitMessage = hit.message;
    }
    const eligible = codexHandoffMode({
      enabled:
        this.prefs.codexSameConversation &&
        !this.sameConversationBlocked.has(agentId) &&
        !(await this.store.read()).bindings[agentId]?.newTabOnly,
      // A login on an API key has its earlier ChatGPT login's identity, not its workspace.
      sameWorkspace: !holdsApiKey(account) && !holdsApiKey(next) && sameWorkspace(account.identity, next.identity),
      limitMessage,
    });
    if (eligible === "new-tab") return false;
    // The link is checked after the other gates, so a disabled option does not touch homes.
    await this.prepareSharedSessions(account);
    await this.prepareSharedSessions(next);
    if (!(await codexSessionsShared(next.home, account.home))) return false;

    const previous = this.threadPin(await this.store.read(), agentId, account);
    // Moved before a turn showed that `account` can read the thread: the last one that could is the
    // one to go back to.
    const { unproven: earlier, ...previousBinding } = previous.binding;
    const { fromAccountId, members } = earlier ?? { fromAccountId: account.id, members: previous.members };
    const unproven = {
      reason: move.reason,
      fromAccountId,
      previousBinding: earlier?.previousBinding ?? previousBinding,
      members,
      ranOn: account.id,
    };
    await this.store.update((draft) => {
      draft.bindings[agentId] = {
        accountId: next.id,
        source: move.reason === "manual" ? "user" : "auto",
        at: new Date().toISOString(),
        unproven,
      };
      for (const chain of Object.values(draft.continuations)) {
        const member = chain.members[agentId];
        if (!member) continue;
        member.accountId = next.id;
        member.identity = next.identity;
        member.email = next.email;
      }
    });
    const retries = move.reason === "limit" ? this.prefs.failoverRetries : 0;
    const reload = (retried: boolean) =>
      this.reopenAgent(paseo, agentId, { settle: true, sameConversation: true, retried });
    const switching = { paseo, agentId, account, next, base, move, previous };
    let result: ReopenResult;
    this.unconfirmed.add(agentId);
    let retrying = false;
    try {
      result = await reload(retries > 0);
      const timedOut = result.outcome === "failed" && result.timedOut;
      if (!timedOut || retries === 0) return await this.settleSameConversation(switching, result, timedOut);
      retrying = true;
    } finally {
      if (!retrying) this.unconfirmed.delete(agentId);
    }
    return async () => {
      try {
        // Only a reload that lands or that Paseo refuses says where the thread is.
        const known = () =>
          result.outcome === "reopened" || (result.outcome === "failed" && !result.timedOut && !result.unchecked);
        for (let retry = 0; retry < retries && !known() && !this.stopped; retry += 1) {
          await delay(this.failoverReloadWaitMs * 2 ** retry);
          if (this.stopped || (await this.openedOn(agentId, next.id))) break;
          result = await reload(retry + 1 < retries);
        }
        return await this.settleSameConversation(switching, result, !known());
      } finally {
        this.unconfirmed.delete(agentId);
      }
    };
  }

  /** The agent's session on `accountId`, once a turn has started in it: a message can open a closed chat between two tries. */
  private async openedOn(agentId: string, accountId: string): Promise<LiveSession | null> {
    const session = (await this.store.read()).sessions[agentId];
    return session?.accountId === accountId && this.turnRan(agentId, session) ? session : null;
  }

  /** Notes where a same-conversation reload left the thread. False once it's back on its account, for a new tab. */
  private async settleSameConversation(
    { paseo, agentId, account, next, base, move, previous }: SameConversationSwitch,
    result: ReopenResult,
    unconfirmed: boolean,
  ): Promise<boolean> {
    const session = (await this.store.read()).sessions[agentId];
    const landed = session?.accountId === next.id;
    // Paseo closes an idle agent's session. The thread opens on the other account with its next message.
    if (move.reason === "manual" && result.outcome === "closed" && !this.stopped) {
      const info = await agentInfo(paseo, agentId);
      if (info && !info.archived && info.status === "closed") {
        const row: SwitchRow = {
          ...base,
          to: next.label,
          reason: move.reason,
          outcome: "switched",
          sameConversation: true,
        };
        this.waitingRows.set(agentId, row);
        // A session still on record is one an earlier unconfirmed reload is starting: the thread moves once it's open.
        if (session) this.deferred.set(agentId, { row, unattended: false, sameConversation: true });
        return true;
      }
    }
    if (!unconfirmed && (result.outcome !== "reopened" || !landed)) {
      this.deferred.delete(agentId);
      await this.restoreThreadPin(agentId, previous);
      return false;
    }
    // One still waiting is counted when it lands, and one the user asked for isn't.
    if (move.reason === "limit" && result.outcome === "reopened") this.switchGuard.note(agentId, Date.now());
    if (result.outcome !== "reopened") {
      const row: SwitchRow = {
        ...base,
        to: next.label,
        reason: move.reason,
        outcome: "switched",
        sameConversation: true,
      };
      const opened = await this.openedOn(agentId, next.id);
      if (opened) {
        this.deferred.delete(agentId);
        await this.noteLanded(paseo, agentId, row, opened);
        return true;
      }
      const waiting = this.deferred.get(agentId);
      this.deferred.set(
        agentId,
        waiting
          ? { ...waiting, row: waiting.row ?? row }
          : { row, unattended: false, sameConversation: true, notBefore: Date.now() + ALIGN_RETRY_MS },
      );
      await this.appendRow(paseo, agentId, {
        ...base,
        to: next.label,
        reason: move.reason,
        outcome: "pending",
        sameConversation: true,
        detail: joinDetails(base.detail, result.outcome === "failed" ? failureDetail(result) : null),
      });
      return true;
    }
    const since =
      move.reason === "limit" && !result.speedError
        ? await this.stoppedSince(paseo, agentId, "codex", account.id, move.endedAt)
        : null;
    const continued = since !== null && (await this.carryOn(paseo, agentId, since));
    await this.appendRow(paseo, agentId, {
      ...base,
      to: next.label,
      reason: move.reason,
      continued,
      outcome: "switched",
      sameConversation: true,
      detail: result.speedError
        ? joinDetails(base.detail, `Couldn't check Codex speed, so nothing was sent: ${result.speedError}`)
        : base.detail,
    });
    return true;
  }

  /**
   * Puts the thread back on the account that can read it, unless it was moved again since the turn on
   * `binding`, then hands off to the other: a new tab there, or only a note while Keep going after a
   * switch is off.
   */
  private async revertSameConversation(
    paseo: PaseoApi,
    agentId: string,
    binding: Binding,
    unproven: NonNullable<Binding["unproven"]>,
  ): Promise<void> {
    const family = "codex";
    const release = await this.claim(agentId);
    try {
      if (!sameBinding((await this.store.read()).bindings[agentId], binding)) return;
      // The undone move landed, though its reload may still be waiting to be confirmed.
      this.deferred.delete(agentId);
      await this.restoreThreadPin(agentId, {
        binding: { ...unproven.previousBinding, newTabOnly: true },
        members: unproven.members,
      });
      const back = await this.reopenAgent(paseo, agentId, { settle: true, sameConversation: true });
      // Tried once more as soon as this returns, then at most every `ALIGN_RETRY_MS`.
      if (back.outcome === "failed" && !this.deferred.has(agentId))
        this.deferred.set(agentId, { row: null, unattended: false, sameConversation: true });
      const state = await this.store.read();
      const from = findAccount(state, unproven.fromAccountId);
      const to = findAccount(state, binding.accountId);
      if (!from || !to) return;
      const manual = unproven.reason === "manual";
      let continuedIn: Continuation | null = null;
      let detail = this.newAgentsNote(state, family, to);
      if (manual || this.prefs.autoContinue) {
        const why = manual ? `you selected ${to.label}` : `its ChatGPT account (${from.label}) reached its usage limit`;
        try {
          continuedIn = await this.continueElsewhere(
            paseo,
            agentId,
            to,
            `${why}, and ${to.label} could not resume the thread`,
            manual ? "user" : "auto",
          );
          detail = `${to.label} could not resume this thread.`;
        } catch (error) {
          detail = `Couldn't continue on ${to.label}: ${describe(error)}`;
          log(`could not continue ${agentId} on ${to.label}`, error);
        }
      }
      await this.appendRow(paseo, agentId, {
        family,
        from: from.label,
        to: to.label,
        reason: unproven.reason,
        resetsAt: manual ? null : from.limitedUntil,
        continued: continuedIn !== null,
        continuedIn,
        toFamily: null,
        toProvider: null,
        outcome: continuedIn ? "continued" : "stayed",
        detail,
        at: new Date().toISOString(),
      });
    } finally {
      release();
    }
  }

  /** Why a Codex thread's waiting reload onto `target` isn't wanted any more; null while it is. */
  private threadMoveOff(state: StoredState, agentId: string, current: string, target: string): string | null {
    const from = findAccount(state, current);
    const to = findAccount(state, target);
    const usable = (account: StoredAccount) =>
      isUsable(account, Date.now(), this.agentModels.get(agentId), this.usage.get(account.id));
    if (!to?.signedIn || to.disabled || (this.prefs.autoSwitch && !usable(to)))
      return `${to?.label ?? target} can't take it now.`;
    if (state.bindings[agentId]?.unproven?.reason === "limit" && from && usable(from))
      return `${from.label} has room again.`;
    return null;
  }

  /**
   * Leaves a Codex thread where it is, as Paseo opens a session for it or asks where one would open, when
   * its move still waits and isn't wanted any more. A move made before the plugin restarted isn't either,
   * while the chat is open. For a session that stays for now (`kept`), only such a lost move is dropped. False without such a move.
   */
  private async dropStaleMove(
    paseo: PaseoApi,
    { agentId, reason }: PluginSessionOpenRequest,
    family: Family,
    state: StoredState,
    kept: boolean,
  ): Promise<boolean> {
    const binding = state.bindings[agentId];
    const current = threadOn(state, agentId);
    if (!binding?.unproven || !current || current === binding.accountId) return false;
    const lost = reason === "refresh" && Date.parse(binding.at) < this.startedAt ? MOVE_LOST : null;
    if (kept && !lost) return false;
    const off = this.threadMoveOff(state, agentId, current, binding.accountId) ?? lost;
    if (off === null) return false;
    this.deferred.delete(agentId);
    this.waitingRows.delete(agentId);
    // The row isn't waited for: Paseo is waiting for this answer to open the session.
    return this.settleRefusedMove(paseo, agentId, family, current, binding.accountId, off, false);
  }

  /** Says that a waiting move is made, when a session Paseo opened by itself landed it. */
  private async noteLanded(paseo: PaseoApi, agentId: string, row: SwitchRow, session?: LiveSession): Promise<void> {
    if (!session || findAccount(await this.store.read(), session.accountId)?.label !== row.to) return;
    if (row.reason === "limit") this.switchGuard.note(agentId, Date.now());
    // Not waited for, as above.
    void this.appendRow(paseo, agentId, { ...row, at: new Date().toISOString() });
  }

  /**
   * Keeps a Codex thread on `current` when its unconfirmed reload onto `target` is refused on the
   * retry, or isn't wanted any more (`detail` says which): routed on to `target`, it would count as
   * moved at the next limit and nothing would carry it on. False for a move that isn't that.
   */
  private async settleRefusedMove(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    current: string,
    target: string,
    detail: string,
    waits = true,
  ): Promise<boolean> {
    const state = await this.store.read();
    const binding = state.bindings[agentId];
    const from = findAccount(state, current);
    const to = findAccount(state, target);
    if (!binding?.unproven || binding.accountId !== target || !from || !to) return false;
    const { unproven } = binding;
    await this.restoreThreadPin(agentId, this.threadPin(state, agentId, from));
    const noted = this.appendRow(paseo, agentId, {
      family,
      from: from.label,
      to: to.label,
      reason: unproven.reason,
      resetsAt: unproven.reason === "manual" ? null : from.limitedUntil,
      continued: false,
      continuedIn: null,
      toFamily: null,
      toProvider: null,
      outcome: "stayed",
      detail,
      at: new Date().toISOString(),
    });
    if (waits) await noted;
    return true;
  }

  /**
   * The binding and continuation entries of a Codex thread on `account`, which it runs on. A move that
   * never landed has written the account it goes to in them: those are the ones from before it.
   */
  private threadPin(state: StoredState, agentId: string, account: StoredAccount): ThreadPin {
    const binding = state.bindings[agentId];
    const members: ConversationMemberPin[] = [];
    for (const [chainId, chain] of Object.entries(state.continuations)) {
      const member = chain.members[agentId];
      if (!member) continue;
      const { accountId, identity, email } = member;
      members.push({ chainId, accountId, identity, email });
    }
    const unproven = binding?.unproven;
    if (binding?.accountId === account.id)
      return { binding: unproven ? { ...binding, unproven: { ...unproven, ranOn: account.id } } : binding, members };
    if (unproven?.fromAccountId === account.id) return { binding: unproven.previousBinding, members: unproven.members };
    const { id: accountId, identity, email } = account;
    return {
      binding: { accountId, source: "thread", at: new Date().toISOString(), newTabOnly: binding?.newTabOnly, unproven },
      members: members.map(({ chainId }) => ({ chainId, accountId, identity, email })),
    };
  }

  private async restoreThreadPin(agentId: string, pin: ThreadPin): Promise<void> {
    await this.store.update((draft) => applyThreadPin(draft, agentId, pin));
  }

  /** Drops a Codex thread's move that hasn't landed: it still runs on `account`, or would open there. */
  private async dropThreadMove(agentId: string, account: StoredAccount): Promise<void> {
    const state = await this.store.read();
    const binding = state.bindings[agentId];
    if (binding?.accountId === account.id) {
      // It landed after all: nothing of it is left to finish.
      const waits = binding.unproven || this.deferred.get(agentId)?.sameConversation;
      if (waits && state.sessions[agentId]?.accountId === account.id) this.deferred.delete(agentId);
      return;
    }
    if (!binding?.unproven) return;
    if (threadOn(state, agentId) !== account.id) return;
    this.deferred.delete(agentId);
    this.waitingRows.delete(agentId);
    await this.restoreThreadPin(agentId, this.threadPin(state, agentId, account));
  }

  /** Makes the shared session link before a same-conversation reload. A failed link only warns. */
  private async prepareSharedSessions(account: StoredAccount): Promise<void> {
    if (account.kind !== "managed" || !account.home || account.family !== "codex") return;
    await this.adapters.codex
      .prepareHome(account.home, this.stillHas(account))
      .catch((error: unknown) => log(`could not refresh the home of ${account.label}`, error));
  }

  private async switchAntigravityInPlace(
    paseo: PaseoApi,
    agentId: string,
    from: StoredAccount,
    to: StoredAccount,
    source: "auto" | "user",
    options: { endedAt?: number; ceiling?: true } = {},
  ): Promise<boolean> {
    const { endedAt, ceiling } = options;
    const initial = await (endedAt === undefined
      ? snapshot(paseo, agentId)
      : this.untouchedSince(paseo, agentId, endedAt));
    if (!initial || initial.archivedAt || initial.status === "closed") return false;
    const turn = this.turnAt.get(agentId);
    const before = await waitForSource(paseo, initial, source);
    const sessionId = before.runtimeInfo?.sessionId;
    if (!sessionId || before.status === "closed") return false;
    const nativeId = antigravityConversationId(sessionId);
    if (!nativeId) return false;
    const fromHome = this.homeNow(from);
    const toHome = this.homeNow(to);
    const copied = await copyAntigravityConversation(nativeId, fromHome, toHome).catch((error: unknown) => {
      log(`could not snapshot Antigravity conversation for ${agentId}`, error);
      return false;
    });
    if (!copied) return false;
    const current = await snapshot(paseo, agentId);
    if (
      !current ||
      !ready(current) ||
      current.status === "closed" ||
      current.lastUserMessageAt !== before.lastUserMessageAt ||
      current.runtimeInfo?.sessionId !== sessionId
    ) {
      throw new Error("The original chat changed during the switch. Try again when it is idle.");
    }
    let previous: Binding | undefined;
    const switched: Binding = { accountId: to.id, source, at: new Date().toISOString() };
    await this.store.update((draft) => {
      const origin = findAccount(draft, from.id);
      const target = findAccount(draft, to.id);
      const now = Date.now();
      if (
        this.stopped ||
        this.turnAt.get(agentId) !== turn ||
        !origin ||
        origin.identity !== from.identity ||
        this.homeNow(origin) !== fromHome ||
        !target?.signedIn ||
        target.disabled ||
        target.identity !== to.identity ||
        this.homeNow(target) !== toHome ||
        (source === "auto" &&
          (!this.prefs.autoSwitch ||
            (ceiling && !this.atQuotaCeiling(draft, from.id, now)) ||
            !isUsable(target, now, this.agentModels.get(agentId), this.usage.get(target.id)))) ||
        this.runningOn(draft, agentId, "antigravity") !== from.id
      ) {
        throw new Error("The Antigravity account changed during the switch. Check Accounts and try again.");
      }
      if (source === "user")
        this.assertManualPick(
          target,
          current.model ?? current.runtimeInfo?.model ?? this.agentModels.get(agentId),
          false,
        );
      previous = draft.bindings[agentId];
      draft.bindings[agentId] = switched;
    });
    let result: ReopenResult | undefined;
    let landed = false;
    try {
      result = await this.reopenAgent(paseo, agentId, {
        settle: source === "auto" && !ceiling,
        sameConversation: true,
        unattended: ceiling,
      });
      const after = result.outcome === "reopened" ? await snapshot(paseo, agentId).catch(() => undefined) : undefined;
      landed =
        after?.runtimeInfo?.sessionId === sessionId && (await this.store.read()).sessions[agentId]?.accountId === to.id;
      if (landed) return true;
    } finally {
      if (!landed) {
        this.deferred.delete(agentId);
        await this.store.update((draft) => {
          if (!sameBinding(draft.bindings[agentId], switched)) return;
          draft.bindings[agentId] = previous ?? { accountId: from.id, source: "thread", at: new Date().toISOString() };
        });
      }
    }
    if (result?.outcome === "failed" && result.timedOut) {
      throw new Error("Paseo did not confirm the Antigravity reload. Check the original tab before retrying.");
    }
    if (result?.outcome === "reopened" || this.runningOn(await this.store.read(), agentId, "antigravity") !== from.id) {
      const restored = await this.reopenAgent(paseo, agentId, { sameConversation: true });
      const original =
        restored.outcome === "reopened" ? await snapshot(paseo, agentId).catch(() => undefined) : undefined;
      if (restored.outcome === "deferred") this.deferred.delete(agentId);
      if (
        original?.runtimeInfo?.sessionId !== sessionId ||
        this.runningOn(await this.store.read(), agentId, "antigravity") !== from.id
      ) {
        throw new Error("Paseo could not restore the original Antigravity session. Check that tab before retrying.");
      }
    }
    return false;
  }

  private async continueElsewhere(
    paseo: PaseoApi,
    agentId: string,
    target: StoredAccount,
    why: string,
    source: "auto" | "user",
    endedAt?: number,
    tryReload?: () => Promise<boolean>,
    // The caller's instant (the turn's end / the ask): one clock for the whole handoff, as in
    // `CodexContinuations.continue`. Production callers omit it and get the wall clock here.
    now?: number,
  ): Promise<Continuation> {
    const at = now ?? Date.now();
    if (target.family === "codex")
      return this.continuations.continue(paseo, agentId, target, why, source, tryReload, at);
    const turn = this.turnAt.get(agentId);
    const before = await (endedAt === undefined
      ? snapshot(paseo, agentId)
      : this.untouchedSince(paseo, agentId, endedAt));
    if (!before)
      throw new Error(
        endedAt === undefined
          ? "The original agent is no longer available."
          : "The original chat was used or closed after the quota error.",
      );
    // Prompting the original again while it's still out mustn't start a second copy of the work.
    const { bindings } = await this.store.read();
    const earlier = (await continuationTabs(paseo, agentId)).find(
      (tab) =>
        tab.provider === before.provider &&
        tab.lastMessageAt > 0 &&
        (source === "auto" || bindings[tab.id]?.accountId === target.id),
    );
    if (earlier) throw new Error(alreadyContinued(earlier.title ?? `${FAMILY_LABEL[target.family]} agent`));
    const { entries } = await readUpdates(paseo, agentId);
    const items = entries.map((entry) => entry.item);
    const continuation = await continueInNewAgent({
      paseo,
      sourceAgentId: agentId,
      nextId: this.nextId,
      deferPrompt: true,
      previous: FAMILY_LABEL[target.family],
      parentId: await this.continuations.parentFor(paseo, agentId),
      accountId: target.id,
      bind: async (newAgentId) => {
        await this.store.update((draft) => {
          draft.bindings[newAgentId] = {
            accountId: target.id,
            source: source === "user" ? "user" : "thread",
            at: new Date(at).toISOString(),
          };
        });
      },
    });
    const created = await waitForCreated(paseo, continuation.agentId);
    const state = await this.store.read();
    const current = findAccount(state, target.id);
    if (
      !created ||
      !ready(created) ||
      created.status !== "idle" ||
      created.lastUserMessageAt ||
      !current?.signedIn ||
      current.disabled ||
      current.identity !== target.identity ||
      state.sessions[continuation.agentId]?.accountId !== target.id ||
      state.bindings[continuation.agentId]?.accountId !== target.id
    ) {
      throw new Error(`The new tab is not ready on ${target.label}. No conversation context was sent.`);
    }
    const original = await snapshot(paseo, agentId);
    if (
      !original ||
      !ready(original) ||
      original.lastUserMessageAt !== before.lastUserMessageAt ||
      this.stopped ||
      this.turnAt.get(agentId) !== turn
    ) {
      throw new Error("The original chat was used or closed during the switch. No conversation context was sent.");
    }
    const messageId = `${MESSAGE_PREFIX}${continuation.agentId}`;
    await paseo.agents
      .ref(continuation.agentId)
      .send(continuationPrompt(buildTranscript(items), why, FAMILY_LABEL[target.family]), { messageId });
    return continuation;
  }

  // ------------------------------------------------------------------ reopening sessions

  /**
   * How routing would open this agent's next session now, including skipping exhausted accounts.
   * `current` is the account its session runs on, which it keeps while that can stand in.
   */
  private routeFor(
    state: StoredState,
    agentId: string,
    family: Family,
    current?: string,
    paid = this.prefs.paidApiFallback,
    now = Date.now(),
    fallbacks?: Map<string, StoredAccount | null>,
  ): RouteDecision | null {
    return chooseAccount(
      this.agentState(state, agentId),
      {
        agentId,
        family,
        reason: "refresh",
        now,
        autoSwitch: this.prefs.autoSwitch,
        balanceNewAgents: this.prefs.balanceNewAgents,
        paidFallback: paid && !this.noneSignedIn(state, this.agentMains.get(agentId)),
        paidApi: this.prefs.paidApiFallback,
        autoRedeem: this.prefs.autoRedeem,
        portable:
          this.adapters[family].portable ||
          (family === "antigravity" && this.prefs.autoSwitch && this.atQuotaCeiling(state, current, now)),
        usageOf: this.usageOf,
        current,
        ...this.pacing(now),
        weightTurn: this.turns[family],
        model: this.agentModels.get(agentId) ?? null,
      },
      fallbacks,
    );
  }

  /** Where new agents go now, for a row of one that stays. `next`: where it would have gone itself. */
  private newAgentsNote(state: StoredState, family: Family, next: StoredAccount): string {
    const account = this.predict(state, family, Date.now())?.account ?? next;
    return `New ${FAMILY_LABEL[family]} agents will use ${account.label}.`;
  }

  private predict(state: StoredState, family: Family, now: number, model?: string) {
    const decision = chooseAccount(state, {
      agentId: "",
      family,
      reason: "create",
      now,
      model,
      allowNextPick: true,
      autoSwitch: this.prefs.autoSwitch,
      balanceNewAgents: this.prefs.balanceNewAgents,
      paidFallback: this.prefs.paidApiFallback,
      paidApi: this.prefs.paidApiFallback,
      autoRedeem: this.prefs.autoRedeem,
      portable: this.adapters[family].portable,
      usageOf: this.usageOf,
      ...this.pacing(now),
      weightTurn: this.turns[family],
    });
    const chosen = decision?.account;
    if (!chosen?.signedIn || chosen.disabled) return null;
    if (
      this.prefs.autoSwitch &&
      isLimitedFor(chosen, now, model, this.usage.get(chosen.id)) &&
      !(this.prefs.autoRedeem && withBankedReset(state, family, this.usageOf, now, model)?.id === chosen.id)
    )
      return null;
    return decision;
  }

  private nextAccounts(state: StoredState, now: number) {
    const nextAccount: Record<string, string> = {};
    const pacedNext: Record<string, string> | undefined = this.prefs.balanceNewAgents ? {} : undefined;
    for (const family of new Set(state.accounts.map((a) => a.family))) {
      const decision = this.predict(state, family, now);
      if (!decision) continue;
      nextAccount[family] = decision.account.id;
      if (pacedNext && decision.bind?.source === "balance") pacedNext[family] = decision.account.id;
    }
    return { nextAccount, pacedNext };
  }

  private skipReason(account: StoredAccount, now: number, model?: string | null): string | null {
    if (!account.signedIn) return "signed out";
    if (account.disabled) return "disabled";
    const usage = this.usage.get(account.id);
    if (quotaCeilingHit(account, usage, now)) return "quota maximum reached";
    if (isLimited(account, now)) return "provider limit";
    if (excludesModel(account, model)) return "model excluded";
    if (isLimitedFor(account, now, model, usage)) return "model limit";
    if (account.family === "pi") return "manual selection only";
    if (usesApiKey(account)) {
      if (!isPaidStandIn(account, true)) return "manual selection only";
      if (!this.prefs.paidApiFallback) return "paid fallback off";
    }
    return null;
  }

  async discoverVertex(input: { project: string; region: string; accountId?: string }) {
    if (!input.accountId) return vertexModels(input);
    const account = findAccount(await this.store.read(), input.accountId);
    if (!account?.vertex || account.disabled || !account.signedIn || account.vertex.project !== input.project)
      throw new Error("Choose an enabled Vertex AI account for this project.");
    await assertVertexIdentity(account);
    return vertexModels(input, account.vertex.credentialsPath);
  }

  async saveVertex(input: typeof saveVertex.input._output) {
    const { family, accountId, region, openCode, label, model } = input;
    if (model && (family === "pi" ? !model.startsWith("gemini-") : !openCode))
      throw new Error("Use a Gemini model for Pi or enable OpenCode for this shortcut.");
    if (family === "antigravity" && process.platform !== "linux")
      throw new Error("Antigravity accounts require Linux.");
    if (family === "antigravity" && !["global", "us", "eu"].includes(region))
      throw new Error("Choose global, us or eu for Antigravity.");
    if (openCode && (process.platform === "win32" || process.env.PASEO_OPENCODE_SERVER_URL))
      throw new Error("OpenCode needs a local server on Linux or macOS.");
    const previous = accountId ? findAccount(await this.store.read(), accountId) : undefined;
    if (accountId && (!previous?.vertex || previous.family !== family))
      throw new Error("That Vertex AI account no longer exists.");
    const file = await checkVertexFile(input.credentialsPath ?? previous?.vertex?.credentialsPath);
    const project = input.project ?? file.project;
    const id = accountId ?? `${family}-${this.mintedId()}`;
    const identity = `vertex|${keyDigest(file.email)}|${project}|${region}`;
    await this.store.update((draft) => {
      const existing = findAccount(draft, id);
      if (
        accountId &&
        (!existing?.vertex || existing.family !== family || !isDeepStrictEqual(existing.vertex, previous?.vertex))
      )
        throw new Error("The account changed. Reopen its settings and try again.");
      if (draft.accounts.some((a) => a.id !== id && a.family === family && a.identity === identity))
        throw new Error("This service account is already connected to that project and location.");
      if (openCode && draft.accounts.some((a) => a.id !== id && a.vertex?.openCode))
        throw new Error("Turn off OpenCode on the other Vertex AI account first.");
      const account = existing ?? newAccount({ id, family, kind: "managed", home: join(homesDir(), id), auth: "api" });
      if (!existing) draft.accounts.push(account);
      if (existing && existing.identity !== identity) liftLimits(account);
      account.vertex = { project, region, openCode, model, credentialsPath: file.credentialsPath };
      account.identity = identity;
      account.label = label;
      account.autoLabel = false;
      account.plan = "Vertex AI";
      account.signedIn = true;
    });
    console.log(
      logLine(
        `[Paseo Subscriptions] ${previous ? "updated" : "added"} Vertex AI account ${label} (${project}, ${region})`,
      ),
    );
    return { accountId: id };
  }

  async previewRoute(family: Family, model: string, unavailable?: string) {
    const state = await this.store.read();
    const now = Date.now();
    const accounts = accountsOf(state, family);
    const simulated = unavailable
      ? { ...state, accounts: state.accounts.map((a) => (a.id === unavailable ? { ...a, disabled: true } : a)) }
      : state;
    const decision = this.predict(simulated, family, now, model || undefined);
    const chosen = decision?.account;
    const reason =
      decision?.bind?.source === "user"
        ? "one-time pick"
        : chosen && usesApiKey(chosen)
          ? "paid account"
          : decision?.skipped
            ? "fallback"
            : decision?.bind?.source !== "balance"
              ? "default"
              : this.prefs.routingStrategy === "weighted"
                ? "weighted rotation"
                : this.prefs.routingStrategy === "soonest"
                  ? "soonest reset"
                  : "available quota";
    return {
      selected: chosen?.label ?? null,
      reasons: accounts.map((a) => ({
        label: a.label,
        reason: capitalizeFirst(
          a.id === unavailable
            ? "simulated unavailable"
            : a === chosen
              ? reason
              : (this.skipReason(a, now, model) ??
                (usesApiKey(a)
                  ? "paid reserve"
                  : chosen && (a.priority ?? 10) > (chosen.priority ?? 10)
                    ? "lower priority"
                    : "eligible")),
        ),
      })),
    };
  }

  /**
   * Where this agent's session belongs now. One on a usable stand-in, `current` (see `standingIn`),
   * belongs where it is.
   */
  private targetFor(
    state: StoredState,
    agentId: string,
    family: Family,
    current: string | undefined,
  ): string | undefined {
    const target = this.routeFor(state, agentId, family, current)?.account.id;
    const main = this.agentMains.get(agentId);
    if (target && main && this.scopeSignedOut.get(main)?.has(target)) return undefined;
    return target;
  }

  /** Names the account the agent actually reopened on in its timeline note, and says when it's a paid stand-in. */
  private async landed(row: SwitchRow, agentId: string): Promise<SwitchRow> {
    if (row.outcome !== "switched") return row;
    const state = await this.store.read();
    const account = findAccount(state, state.sessions[agentId]?.accountId);
    if (!account) return row;
    const detail = joinDetails(row.detail, this.paidNote(state, agentId, row.family, account));
    return { ...row, to: account.label, detail };
  }

  /** The agent is pinned to `accountId` with `allowLimited`, and the account may keep it past a limit (see `keepsPastLimit`). */
  private keptAtLimit(state: StoredState, agentId: string, accountId: string): boolean {
    const account = findAccount(state, accountId);
    return (
      !!account &&
      keepsPastLimit(
        account,
        state.bindings[agentId],
        Date.now(),
        this.usage.get(account.id),
        this.agentModels.get(agentId),
      )
    );
  }

  private atQuotaCeiling(state: StoredState, accountId: string | undefined, now: number): boolean {
    const account = findAccount(state, accountId);
    return !!account && !!quotaCeilingHit(account, this.usage.get(account.id), now);
  }

  /** The user was using the agent a moment ago: a turn started or ended, or they sent a message. */
  private recentlyActive(agent: AgentInfo, now: number): boolean {
    return now - Math.max(this.turnAt.get(agent.id) ?? 0, agent.lastMessageAt) < TURN_SETTLE_MS;
  }

  /** Nothing touched the agent for `CACHE_COLD_MS`: no turn, message or other change. */
  private cacheCold(agent: AgentInfo, now: number): boolean {
    return this.idleFor(agent, now) >= CACHE_COLD_MS;
  }

  private idleFor(agent: AgentInfo, now: number): number {
    return now - Math.max(this.turnAt.get(agent.id) ?? 0, agent.lastMessageAt, agent.updatedAt);
  }

  /** The account can still take agents but is projected past the 5-hour gate. */
  private paced(account: StoredAccount | undefined, now: number): account is StoredAccount {
    return (
      !!account &&
      canStandIn(account, now, null, this.usage.get(account.id)) &&
      paceScore(this.usage.get(account.id), this.pendingOn(account.id, now), now).gated
    );
  }

  /**
   * After a live reading: with spreading and automatic switching on, moves cold idle agents off a
   * portable account projected past the 5-hour gate (see `moveIdleAgentsOff`).
   */
  private relieveIfPaced(accountId: string): void {
    const paseo = this.paseo;
    if (
      !paseo ||
      !this.prefs.balanceNewAgents ||
      this.prefs.routingStrategy !== "usage" ||
      !this.prefs.autoSwitch ||
      this.relieving.has(accountId)
    )
      return;
    this.relieving.add(accountId);
    void (async () => {
      const state = await this.store.read();
      const from = findAccount(state, accountId);
      if (!this.paced(from, Date.now()) || !this.adapters[from.family].portable) return;
      await this.moveIdleAgentsOff(paseo, accountId, from.family, "", "pacing");
    })()
      .catch((error: unknown) => log("moving idle agents off a busy account failed", error))
      .finally(() => this.relieving.delete(accountId));
  }

  /**
   * Reopens an idle agent now, or defers a busy one until its turn ends. `settle` waits a moment for
   * an agent whose turn just ended to report idle, since nothing else would reopen it later. A reload
   * cancels a running turn, so the agent is looked at again right before it; a `background` move
   * (alignment's pass) then also waits for the turn of an agent that was in use a moment ago, and an
   * `unattended` one (nobody asked for it; alignment's by default) for background work to stop.
   * Alignment carries either out once it's quiet. A `retried` reload is tried again if it doesn't land
   * (see `retryFailover`).
   */
  private async reopenAgent(
    paseo: PaseoApi,
    agentId: string,
    options: {
      row?: SwitchRow | null;
      settle?: boolean;
      background?: boolean;
      unattended?: boolean;
      sameConversation?: boolean;
      retried?: boolean;
    } = {},
  ): Promise<ReopenResult> {
    const { row = null, settle = false, background = false, unattended = background } = options;
    let info: AgentInfo | null;
    try {
      info = await lookUpAgent(paseo, agentId);
      for (let attempt = 0; settle && info && attempt < 20 && busy(info); attempt += 1) {
        await delay(300);
        info = await lookUpAgent(paseo, agentId);
      }
    } catch (error) {
      return unchecked(error);
    }
    if (!info) return { outcome: "closed" };
    if (busy(info)) return this.defer(agentId, row, unattended, options.sameConversation);
    // Reloading an archived agent would unarchive it; a closed one routes itself when it next opens.
    if (info.archived || info.status === "closed") return { outcome: "closed" };
    const families = await this.families.resolve(paseo);
    const family = families[info.provider];
    const state = await this.store.read();
    // A thread whose session opened without Paseo Subscriptions (on the CLI login) belongs to the account it's
    // pinned to, which holds its history, so it reopens there.
    // A same-conversation reload already pinned this thread to the other account, and one on its way
    // back to the account that can read it to that. This guard would pin it to the session it's leaving.
    const pinned = state.bindings[agentId];
    const wayBack = pinned?.newTabOnly && pinned.accountId !== state.sessions[agentId]?.accountId;
    if (
      !options.sameConversation &&
      !wayBack &&
      family &&
      !this.adapters[family].portable &&
      info.hasHistory &&
      (state.sessions[agentId] || !state.bindings[agentId])
    ) {
      // The thread gained history while waiting, so it can no longer change accounts: keep it put.
      const current = findAccount(state, this.runningOn(state, agentId, family));
      if (current && pinned?.unproven && pinned.accountId !== current.id) {
        const off = this.threadMoveOff(state, agentId, current.id, pinned.accountId) ?? MOVE_LOST;
        if (await this.settleRefusedMove(paseo, agentId, family, current.id, pinned.accountId, off))
          return { outcome: "closed" };
      }
      if (current) {
        const { binding, members } = this.threadPin(state, agentId, current);
        const { accountId, newTabOnly, unproven } = binding;
        const at = new Date().toISOString();
        await this.restoreThreadPin(agentId, {
          binding: { accountId, source: "thread", at, newTabOnly, unproven },
          members,
        });
      }
      return { outcome: "closed" };
    }
    // Recheck: a reload would cancel a turn started meanwhile.
    let latest: AgentInfo | null;
    try {
      latest = await lookUpAgent(paseo, agentId);
    } catch (error) {
      return unchecked(error);
    }
    if (!latest || latest.archived || latest.status === "closed") return { outcome: "closed" };
    const now = Date.now();
    // Background work holds an unattended move back. Work the daemon owns outlives the reopen, so it
    // doesn't count once Paseo can list it.
    const working = unattended && (await this.workingInBackground(paseo, latest)) !== null;
    if (busy(latest) || working || (background && this.recentlyActive(latest, now)))
      return this.defer(agentId, row, unattended, options.sameConversation);
    // Once stopped, routing's hooks are gone: the session would reopen on the CLI login.
    if (this.stopped) return { outcome: "closed" };
    const reload: Reload = { opens: 0 };
    this.reloads.set(agentId, reload);
    if (family === "codex") this.codexReloads.add(agentId);
    let rescanAfterReload = false;
    try {
      let result: SessionReopen;
      try {
        result = await this.reopen(paseo, agentId);
      } finally {
        this.reloads.delete(agentId);
      }
      if (result.ok && reload.opens === 0) {
        result = {
          ok: false,
          error: "Paseo reported a reload but did not open a new provider session",
          timedOut: false,
        };
      }
      if (result.ok && this.unrouted.has(agentId)) {
        // Paseo stopped waiting for routing and reopened the session as it was (see `onSessionOpen`).
        result = {
          ok: false,
          error: "Paseo Subscriptions couldn't pick its account in time, so it reopened on your CLI login",
          timedOut: false,
        };
      }
      if (!result.ok) {
        console.warn(logLine(`[Paseo Subscriptions] could not reopen ${agentId}: ${result.error}`));
        // Paseo asks for the new session's environment before it closes the old one, so a failed reload
        // has still recorded a session that never opened. One that ran out of time may yet open, unless
        // it's tried again: the next reload records where the session opens. Only this reload's own
        // record is undone: a session opened since (another reload) stands.
        const { opened } = reload;
        // Paseo closes a thread's old session before it opens the new one, so for a closed chat only
        // the recorded one may still open, also when no retry comes to reload it.
        const starting =
          result.timedOut && options.sameConversation && (await agentInfo(paseo, agentId))?.status === "closed";
        if ((!result.timedOut || (options.retried && !starting)) && opened && reload.opens === 1) {
          await this.store.update((draft) => {
            const recorded = draft.sessions[agentId];
            if (recorded?.openedAt !== opened.wrote.openedAt || recorded.accountId !== opened.wrote.accountId) return;
            if (opened.replaced) draft.sessions[agentId] = opened.replaced;
            else delete draft.sessions[agentId];
          });
        }
        if (!result.timedOut && options.sameConversation) {
          const { sessions, bindings } = await this.store.read();
          const running = sessions[agentId]?.accountId;
          // An earlier reload that ran out of time landed before Paseo refused this one.
          if (running && running === bindings[agentId]?.accountId) {
            rescanAfterReload = true;
            return { outcome: "reopened" };
          }
        }
        if (!result.timedOut && family) {
          const latest = await this.store.read();
          const target = this.targetFor(latest, agentId, family, this.runningOn(latest, agentId, family));
          if (target) this.failedMoves.set(agentId, target);
        }
        rescanAfterReload = !result.timedOut && !this.unrouted.has(agentId) && reload.opens === 1;
        return { outcome: "failed", error: result.error, timedOut: result.timedOut };
      }
      rescanAfterReload = true;
      let speedError: string | undefined;
      if (family === "codex" && reload.opened) {
        try {
          await this.syncCodexAgent(paseo, agentId, families, reload, latest.managedFast);
        } catch (error) {
          speedError = describe(error);
          log(`could not check Codex speed after reopening ${agentId}`, error);
        }
      }
      // A move alignment asked for has landed, so a later one to the same account isn't held back.
      if (this.alignedAt.get(agentId)?.accountId === (await this.store.read()).sessions[agentId]?.accountId)
        this.alignedAt.delete(agentId);
      return { outcome: "reopened", ...(speedError ? { speedError } : {}) };
    } finally {
      if (family === "codex") {
        this.codexReloads.delete(agentId);
        if (this.codexReloadRescans.delete(agentId) && rescanAfterReload) this.checkCodexSpeed(true);
      }
    }
  }

  /**
   * Leaves the move for the end of the agent's turn, keeping the note of a move already waiting. One
   * the user asked for stays theirs when alignment defers it again.
   */
  private defer(agentId: string, row: SwitchRow | null, unattended: boolean, sameConversation = false): ReopenResult {
    const waiting = this.deferred.get(agentId);
    this.deferred.set(agentId, {
      row: row ?? waiting?.row ?? null,
      unattended: unattended && (waiting?.unattended ?? true),
      ...(sameConversation || waiting?.sameConversation ? { sameConversation: true } : {}),
    });
    return { outcome: "deferred" };
  }

  /**
   * Leaves a move that failed for a later try, when nothing else would make it: the agent couldn't be
   * looked up, or its thread can only be read on the account it goes back to. A newer move stands.
   */
  private retryLater(agentId: string, move: Deferred, result: ReopenResult): void {
    if (result.outcome !== "failed" || this.deferred.has(agentId)) return;
    if (result.unchecked) this.deferred.set(agentId, move);
    else if (move.sameConversation) this.deferred.set(agentId, { ...move, notBefore: Date.now() + ALIGN_RETRY_MS });
  }

  private async reopenRoutedAgent(
    paseo: PaseoApi,
    agentId: string,
    family: Family,
    state: StoredState,
    current: string | undefined,
    target: string,
    options: Parameters<Service["reopenAgent"]>[2] = {},
  ): Promise<ReopenResult> {
    if (family !== "antigravity" || !this.prefs.autoSwitch || !this.atQuotaCeiling(state, current, Date.now())) {
      return this.reopenAgent(paseo, agentId, options);
    }
    const from = findAccount(state, current);
    const to = findAccount(state, target);
    if (!from || !to) return { outcome: "closed" };
    try {
      const agent = await lookUpAgent(paseo, agentId);
      if (!agent || agent.archived || agent.status === "closed") return { outcome: "closed" };
      if (
        (busy(agent) && !options.settle) ||
        (options.background && this.recentlyActive(agent, Date.now())) ||
        (options.unattended && (await this.workingInBackground(paseo, agent)) !== null)
      ) {
        return this.defer(agentId, options.row ?? null, options.unattended ?? false);
      }
      if (await this.switchAntigravityInPlace(paseo, agentId, from, to, "auto", { ceiling: true })) {
        return { outcome: "reopened", sameConversation: true };
      }
      return {
        outcome: "failed",
        error: "Couldn't reopen the Antigravity conversation on the other account.",
        timedOut: false,
      };
    } catch (error) {
      return { outcome: "failed", error: describe(error), timedOut: false };
    }
  }

  /** Notes how a move came out: where the agent landed, or that it moves when its session next starts. */
  private async noteOutcome(paseo: PaseoApi, agentId: string, row: SwitchRow, result: ReopenResult): Promise<void> {
    if (result.outcome === "reopened") {
      const detail = result.speedError
        ? joinDetails(row.detail, `Couldn't check Codex speed: ${result.speedError}`)
        : row.detail;
      await this.appendRow(
        paseo,
        agentId,
        await this.landed({ ...row, detail, ...(result.sameConversation ? { sameConversation: true } : {}) }, agentId),
      );
    } else if (result.outcome === "failed") {
      await this.appendRow(paseo, agentId, {
        ...row,
        outcome: "pending",
        detail: failureDetail(result),
        at: new Date().toISOString(),
      });
    }
  }

  /**
   * Reopens live agents whose session account differs from their routed account and logs outcomes
   * to each timeline (busy agents switch after their turn). Without `reason`, notes explain why the
   * account no longer fits.
   *
   * Claims each agent while moving to prevent duplicate reloads. User-initiated moves wait for an
   * active move then recheck. `background` (alignment) skips claimed/recently active agents; with
   * `expected`, applies only pre-decided moves. `summary` fills incrementally with remaining agents
   * in `pending`.
   */
  private async reconcile(
    paseo: PaseoApi,
    reason: SwitchRow["reason"] | null,
    agentIds?: readonly string[],
    fromLabels: ReadonlyMap<string, string> = new Map(),
    options: { summary?: ReopenSummary; background?: boolean; expected?: ReadonlyMap<string, string> } = {},
  ): Promise<ReopenSummary> {
    const summary = options.summary ?? emptySummary();
    const families = await this.families.resolve(paseo);
    const initial = await this.store.read();
    const due: Array<{ agentId: string; family: Family }> = [];
    // A thread's reload in its own tab is tried again when it's due, while its account can take it. Any
    // other reload would pin the thread back.
    const waits = (state: StoredState, agentId: string, target: string) => {
      const to = findAccount(state, target);
      return this.deferred.get(agentId)?.sameConversation === true && to?.signedIn === true && !to.disabled;
    };
    for (const agent of await this.liveAgents(paseo, agentIds)) {
      const family = families[agent.provider];
      if (!family) continue;
      await this.noteAgentMain(agent, family, initial);
      const current = this.runningOn(initial, agent.id, family);
      const target = this.targetFor(initial, agent.id, family, current);
      if (
        target &&
        target !== current &&
        (current || this.onFolderLogin(initial, agent.id)) &&
        !waits(initial, agent.id, target)
      )
        due.push({ agentId: agent.id, family });
    }
    summary.pending.push(...due.map(({ agentId }) => agentId));
    for (const { agentId, family } of due) {
      if (this.stopped) break;
      const release = options.background ? this.tryClaim(agentId) : await this.claim(agentId);
      try {
        if (!release) continue;
        const state = await this.store.read();
        const current = this.runningOn(state, agentId, family);
        const target = this.targetFor(state, agentId, family, current);
        if (!target || target === current || (!current && !this.onFolderLogin(state, agentId))) continue;
        if (waits(state, agentId, target)) continue;
        if (options.expected && options.expected.get(agentId) !== target) continue;
        const why = reason ?? this.driftReason(state, agentId, current, target, Date.now());
        const row: SwitchRow = {
          family,
          from: findAccount(state, current)?.label ?? (current ? fromLabels.get(current) : undefined) ?? null,
          to: findAccount(state, target)?.label ?? target,
          reason: why,
          resetsAt:
            why === "limit"
              ? limitEnd(
                  findAccount(state, current),
                  this.agentModels.get(agentId),
                  Date.now(),
                  current ? this.usage.get(current) : undefined,
                )
              : null,
          ...NOT_CONTINUED,
          outcome: "switched",
          detail: null,
          at: new Date().toISOString(),
        };
        const result = await this.reopenRoutedAgent(paseo, agentId, family, state, current, target, {
          row,
          background: options.background,
          unattended: options.background,
        });
        if (result.outcome === "reopened") summary.reopened.push(agentId);
        else if (result.outcome === "deferred") summary.deferred.push(agentId);
        else if (result.outcome === "failed") summary.failed.push({ agentId, error: result.error });
        if (!options.background) this.retryLater(agentId, { row, unattended: false }, result);
        if (options.background && result.outcome === "failed") {
          // A reload alignment tried that didn't land is tried again after a while, and noted once. One
          // that never got as far as a reload is tried again next pass, without a note.
          if (result.unchecked) continue;
          const tried = this.alignedAt.get(agentId);
          const noted = tried?.accountId === target && tried.noted === true;
          this.alignedAt.set(agentId, { accountId: target, at: Date.now(), noted: true });
          if (noted) continue;
        }
        await this.noteOutcome(paseo, agentId, row, result);
      } finally {
        release?.();
        const index = summary.pending.indexOf(agentId);
        if (index >= 0) summary.pending.splice(index, 1);
      }
    }
    return summary;
  }

  /**
   * Answers an RPC that moves agents by `replyBy` with what's known: agents still moving are in
   * `pending`, and the move continues, its outcome in each agent's timeline and the next state.
   */
  private async answerBy(
    replyBy: number,
    moves: Promise<ReopenSummary>,
    summary: ReopenSummary,
  ): Promise<ReopenSummary> {
    // What the moves follow from (a new default, a disabled account) is saved already, so a move that
    // throws doesn't fail the answer: the agents it didn't get to stay in `pending`, for alignment.
    const answer = moves.catch((error: unknown) => {
      log("moving agents failed", error);
      return structuredClone(summary);
    });
    if (await settles(answer, replyBy - performance.now())) return answer;
    return structuredClone(summary);
  }

  /**
   * Moves live agents off unusable accounts (limited, signed out, disabled, removed) to routed
   * accounts, catching usage-limit readings, pre-routing opens, and deferred switches whose turn
   * never came. Agents on usable accounts are not moved unattended (button shows pending move;
   * applied on next open). Idle agents move now; busy ones after their turn; background-work ones
   * once stopped; recently active ones once quiet. Failed moves pause before retry.
   */
  async alignSessions(paseo: PaseoApi): Promise<ReopenSummary> {
    if (this.aligning || this.stopped || this.pinning > 0) return emptySummary();
    this.aligning = true;
    try {
      const state = await this.store.read();
      const families = await this.families.resolve(paseo);
      const routing = new Set(this.routing.values());
      const now = Date.now();
      const due = new Map<string, string>();
      const waiting: Array<{ agentId: string; family: Family }> = [];
      for (const agent of await this.liveAgents(paseo)) {
        const agentId = agent.id;
        const family = families[agent.provider];
        // A reload can't move an agent of a family that isn't available here: its session opens on
        // the CLI login again (see `route`).
        if (
          !family ||
          this.availability.get(family)?.ok === false ||
          routing.has(agentId) ||
          this.switching.has(agentId) ||
          this.quotaWait.has(agentId)
        )
          continue;
        await this.noteAgentMain(agent, family, state);
        const active = this.recentlyActive(agent, now);
        if (this.deferred.has(agentId)) {
          // Its switch waited for a turn that never came (it was only starting), or ended without it.
          const held = (this.deferred.get(agentId)?.notBefore ?? 0) > now;
          if (!active && !held && settled(agent.status)) waiting.push({ agentId, family });
          continue;
        }
        const current = this.runningOn(state, agentId, family);
        if (active && !this.atQuotaCeiling(state, current, now)) continue;
        const target = this.targetFor(state, agentId, family, current);
        if (!target || target === current || (!current && !this.onFolderLogin(state, agentId))) continue;
        // A reload cancels what the agent is doing, so nobody having asked, it only leaves an account
        // it can't work on. One whose account still works moves when its session reopens. A
        // ChatGPT thread with history can't work anywhere but the account holding it (see `reopenAgent`).
        if (!this.alignmentTries(state, agent, family, current, target, now)) continue;
        due.set(agentId, target);
      }
      await Promise.all(waiting.map(({ agentId, family }) => this.finishDeferred(paseo, agentId, family, true)));
      if (due.size === 0) return emptySummary();
      const summary = await this.reconcile(paseo, null, [...due.keys()], undefined, {
        background: true,
        expected: due,
      });
      for (const agentId of summary.reopened) this.switchGuard.note(agentId, Date.now());
      if (summary.reopened.length + summary.deferred.length + summary.failed.length > 0) {
        console.log(
          logLine(
            `[Paseo Subscriptions] aligned agents with their accounts: ${summary.reopened.length} moved, ${summary.deferred.length} after their turn, ${summary.failed.length} failed`,
          ),
        );
      }
      return summary;
    } finally {
      this.aligning = false;
    }
  }

  /**
   * When an agent whose session runs on `current` moves to `target`: after its turn, once its
   * background work stops, once it's idle (alignment), or only when its session next starts.
   */
  private movesWhen(
    state: StoredState,
    agent: AgentInfo,
    family: Family,
    current: string,
    target: string,
    now: number,
  ): NonNullable<AgentRoute["waiting"]> {
    if (this.failedMoves.get(agent.id) === target || this.availability.get(family)?.ok === false) return "restart";
    const deferred = this.deferred.get(agent.id);
    // Only a move left for its turn, or one alignment tries, happens before the session next starts.
    // One left for its turn goes ahead as `finishDeferred` checks: always when asked for, and when
    // nobody asked, only while alignment would still make it.
    const happens = deferred
      ? !deferred.unattended || this.movesUnattended(state, agent, family, current, target, now)
      : this.alignmentTries(state, agent, family, current, target, now);
    if (!happens || (deferred?.notBefore ?? 0) > now) return "restart";
    if (busy(agent)) return "turn";
    if (hasBackgroundWork(agent) && (deferred?.unattended ?? true)) return "background";
    return "idle";
  }

  /**
   * Whether alignment's next passes try to move the agent from `current` to `target`: a move it makes
   * (see `movesUnattended`), not tried just now without landing, and not held back by the switch guard.
   */
  private alignmentTries(
    state: StoredState,
    agent: AgentInfo,
    family: Family,
    current: string | undefined,
    target: string,
    now: number,
  ): boolean {
    if (!this.movesUnattended(state, agent, family, current, target, now)) return false;
    const tried = this.alignedAt.get(agent.id);
    if (tried?.accountId === target && elapsedMs(tried.at, now) < ALIGN_RETRY_MS) return false;
    return this.switchGuard.allows(agent.id, now);
  }

  /**
   * Whether alignment moves the agent by itself: only off an account it can't work on, or a ChatGPT
   * thread with history away from the account holding it.
   */
  private movesUnattended(
    state: StoredState,
    agent: AgentInfo,
    family: Family,
    current: string | undefined,
    target: string,
    now: number,
  ): boolean {
    if (current === undefined) return true;
    state = this.agentState(state, agent.id);
    const reason = this.driftReason(state, agent.id, current, target, now);
    const stranded = !this.adapters[family].portable && agent.hasHistory;
    // A throttled paid stand-in (Bedrock) is no reason to move: the target can only be an account
    // that's out too, so the agent would be reopened where it can't work.
    const from = findAccount(state, current);
    const to = findAccount(state, target);
    if (
      from &&
      isPaidStandIn(from, this.prefs.paidApiFallback) &&
      isLimited(from, now) &&
      (!to || !isUsable(to, now, this.agentModels.get(agent.id), this.usage.get(to.id)))
    )
      return false;
    return stranded || (reason !== "manual" && reason !== "default");
  }

  /** Why an agent's session no longer runs on the account it's routed to, for its timeline note. */
  private driftReason(
    state: StoredState,
    agentId: string,
    current: string | undefined,
    target: string,
    now: number,
  ): SwitchRow["reason"] {
    state = this.agentState(state, agentId);
    if (current === undefined) return state.bindings[agentId]?.accountId === target ? "manual" : "default";
    const from = findAccount(state, current);
    if (!from) return "removed";
    if (!from.signedIn) return "signed_out";
    if (from.disabled) return "disabled";
    if (isLimitedFor(from, now, this.agentModels.get(agentId), this.usage.get(from.id))) return "limit";
    if (this.leavesPaid(state, agentId, current, target, now)) return "room";
    return state.bindings[agentId]?.accountId === target ? "manual" : "default";
  }

  /**
   * Whether a move takes an agent off a paid stand-in (Bedrock) onto a subscription account: routing
   * sends it back once its own account, or the default it follows, has room again, and alignment makes
   * that move by itself, so the agent doesn't stay on the bill. One the user put on the stand-in
   * (picked for it, or made the default) is routed there anyway, so it never comes to this.
   *
   * A Claude key is a stand-in only while `paidApiFallback` is on. A session paid fallback opened on
   * one (`LiveSession.standIn`), or a binding Paseo Subscriptions made to one (`Binding.standIn`), still counts
   * after the setting is turned off, so the agent is moved back, once the account it goes
   * to can take it: not onto one that's out too. So does a login that Paseo Subscriptions bound the
   * agent to before it switched to an API key. A stand-in that's the agent's own route is where it
   * belongs, so a move onto it (Bedrock to the key the user picked) goes ahead as on any other account.
   */
  private leavesPaid(state: StoredState, agentId: string, current: string, target: string, now: number): boolean {
    const from = findAccount(state, current);
    const to = findAccount(state, target);
    if (!from || !to) return false;
    if (isPaidStandIn(to, this.prefs.paidApiFallback) && this.routeOf(state, agentId, to.family)?.id !== to.id)
      return false;
    if (isPaidStandIn(from, this.prefs.paidApiFallback)) return true;
    if (!isUsable(to, now, this.agentModels.get(agentId), this.usage.get(to.id))) return false;
    const session = state.sessions[agentId];
    const binding = state.bindings[agentId];
    return (
      (session?.standIn === true && session.accountId === current) ||
      (binding?.accountId === current && (binding.standIn === true || (binding.source === "auto" && holdsApiKey(from))))
    );
  }

  /**
   * Whether a session opening on `account` is there only by paid fallback: a paid stand-in, or an
   * account Paseo Subscriptions bound the agent to as one (`Binding.standIn`), that isn't where the agent routes
   * (see `routeOf`).
   */
  private fellBackTo(state: StoredState, agentId: string, family: Family, account: StoredAccount): boolean {
    const binding = state.bindings[agentId];
    const bound = binding?.standIn === true && binding.accountId === account.id;
    return (
      (bound || isPaidStandIn(account, this.prefs.paidApiFallback)) &&
      this.routeOf(state, agentId, family)?.id !== account.id
    );
  }

  /**
   * Where an agent routes by its own choice: the account it's bound to, or else the default it
   * follows. A binding Paseo Subscriptions made to a paid stand-in (`Binding.standIn`) isn't its choice.
   */
  private routeOf(state: StoredState, agentId: string, family: Family): StoredAccount | undefined {
    const binding = state.bindings[agentId];
    const bound = binding?.standIn ? undefined : findAccount(state, binding?.accountId);
    return bound?.family === family ? bound : defaultAccount(state, family);
  }

  private async appendRow(paseo: PaseoApi, agentId: string, row: SwitchRow): Promise<void> {
    if (row.outcome === "switched" || row.outcome === "reset") {
      this.recordActivity({
        kind: row.outcome === "reset" ? "reset" : "switch",
        family: row.family,
        accountLabel: row.to,
        fromLabel: row.from,
        agentId,
        reason: row.outcome === "reset" ? "Spent banked reset" : `Switched (${row.reason})`,
      });
    }
    const held = this.heldRows.get(agentId);
    // The thread's move is made, so a held row that says it's still to come has nothing left to say.
    if (held && row.sameConversation && row.outcome === "switched")
      this.heldRows.set(
        agentId,
        held.filter((other) => !(other.sameConversation && other.outcome === "pending" && other.to === row.to)),
      );
    try {
      // The id hashes the agent and the row: a retried append lands on the same id, while two
      // different notes in the same millisecond no longer share one (and overwrite each other).
      const id = `switch-${createHash("sha256")
        .update(`${agentId}\0${JSON.stringify(row)}`)
        .digest("hex")
        .slice(0, 16)}`;
      await paseo.agents.ref(agentId).timeline.append({
        type: "plugin",
        id,
        kind: SWITCH_ROW_KIND,
        version: SWITCH_ROW_VERSION,
        data: row,
      });
    } catch (error) {
      log(`could not add a timeline note to ${agentId}; trying again at its next turn`, error);
      this.heldRows.set(agentId, [...(this.heldRows.get(agentId) ?? []), row]);
    }
  }

  // ------------------------------------------------------------------ usage

  /**
   * `renewLogin` lets the CLI refresh an expired sign-in first (explicit refreshes: it's slow). Other
   * reads may renew it too, at most every RENEW_LOGIN_MS (see `renewsInBackground`).
   */
  refreshUsage(accountId: string, force = false, renewLogin = false, refreshPlan = false): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const check = (pending?: Promise<void>) =>
      this.refreshIdentity(accountId, true, pending).catch((error: unknown) =>
        log(`identity refresh for ${accountId} failed`, error),
      );
    const pending = this.usageInFlight.get(accountId);
    if (pending) return refreshPlan ? pending.then(() => check()) : pending;
    const now = Date.now();
    const retry = this.usageRetryAt.get(accountId);
    if (retry && now < retry.at && (retry.provider || !renewLogin)) return refreshPlan ? check() : Promise.resolve();
    const since = elapsedMs(this.usageAttemptAt.get(accountId) ?? 0, now);
    const current = (): boolean => !this.stopped && this.usageInFlight.get(accountId) === task;
    const task: Promise<void> = (async () => {
      let account = findAccount(await this.store.read(), accountId);
      if (!current()) return;
      // An API account (an added Pi account) has no subscription windows to read. A signed-out one's
      // folder can hold another login, whose usage isn't the account's: only a sign-in check tells.
      if (!account || account.auth === "api" || (!account.signedIn && !refreshPlan)) return;
      const spacing = this.adapters[account.family].usageSpacingMs;
      if (since < (force ? spacing : Math.max(spacing, 60_000))) {
        if (refreshPlan) await check();
        return;
      }
      const askedAt = Date.now();
      this.usageAttemptAt.set(accountId, askedAt);
      // Claude's usage is the stored subscription's, which a login on an API key doesn't use. Antigravity reports none.
      const skipped = account.family !== "codex" && holdsApiKey(account);
      const renew = !skipped && (renewLogin || this.renewsInBackground(account, Date.now()));
      if (renew) this.renewAttemptAt.set(accountId, Date.now());
      const nothing = (error: string | null): UsageRead => ({
        fetchedAt: new Date().toISOString(),
        windows: [],
        error,
        cached: false,
        resets: null,
      });
      const { retryAt, ...read } = skipped
        ? nothing(null)
        : await this.adapters[account.family]
            .usage(account.home, { renewLogin: renew })
            .catch((error: unknown) => nothing(describe(error)));
      if (!current()) return;
      if (retryAt) this.usageRetryAt.set(accountId, { at: retryAt, provider: true });
      else if (read.error) this.usageRetryAt.set(accountId, { at: Date.now() + retryDelayMs(null), provider: false });
      else this.usageRetryAt.delete(accountId);
      if (refreshPlan) {
        // Usage may renew an expired login. Check its plan before merging any old windows or credits.
        const previousPlan = account.plan;
        await check(this.usageInFlight.get(accountId));
        account = findAccount(await this.store.read(), accountId);
        if (!current() || !account?.signedIn) return;
        if (read.cached && fold(previousPlan) !== fold(account.plan)) return;
        if (account.family !== "codex" && holdsApiKey(account) !== skipped) {
          // Read for the sign-in it had before: the next refresh reads this one's.
          this.usageAttemptAt.delete(accountId);
          return;
        }
      }
      // Asked before a reset refilled the account, it may still show the limit the reset lifted.
      const { lastResetAt } = findAccount(await this.store.read(), accountId) ?? {};
      if (!current()) return;
      if (askedAt <= this.lastResetMs(accountId, lastResetAt)) {
        this.usageAttemptAt.delete(accountId);
        return;
      }
      const usage: Usage = { ...read, credits: read.credits ?? null };
      this.setUsage(accountId, mergeUsage(this.usage.get(accountId), usage, Boolean(retryAt)));
      if (account.codexFastUntil) this.checkCodexSpeed(true);
      // Only a live reading may change an account's limit state.
      if (retryAt || usage.windows.length === 0 || usage.error || usage.cached) {
        this.usageLive.delete(accountId);
        return;
      }
      this.usageLive.add(accountId);
      const now = Date.now();
      // Only an explicit live refresh can resolve an unanswered claim after deduplication expires.
      const claim = openClaim(await this.store.read(), account, now);
      if (!current()) return;
      if (renewLogin && claim?.expired && !this.pendingReset(account)) {
        await this.clearPendingReset(claim.claimId);
        if (!current()) return;
      }
      const history = this.usageHistory.get(accountId) ?? [];
      while (history.length >= 4) history.shift();
      history.push(fiveHourWindow(usage)?.usedPercent ?? "?");
      this.usageHistory.set(accountId, history);
      if (this.prefs.autoSwitch && this.paseo) {
        const latest = await this.store.read();
        if (!current()) return;
        if (this.prefs.autoSwitch && this.paseo && this.atQuotaCeiling(latest, accountId, now)) {
          void this.alignSessions(this.paseo).catch((error: unknown) => log("aligning agents failed", error));
        }
      }
      // With "Use ChatGPT credits at the limit" on, credits keep an account going past a
      // full window, so a full window alone isn't a limit then.
      const creditsCover = this.prefs.useCredits && usage.credits != null;
      // One model's own full window (Claude's "Weekly · Opus") leaves the account usable for the rest:
      // it limits only that model (see `noteModelWindows`), never the account.
      const full = creditsCover
        ? []
        : usage.windows.filter((window) => window.usedPercent >= 100 && capsAccount(window));
      const reset = latestReset(full, now);
      // One without its reset time still stops the account: for the assumed length, then looked at again.
      const assumed = !reset && full.some((window) => !window.resetsAt);
      const cutOff = assumed ? limitUntil({ kind: "window", resetsAt: null, message: "" }, now) : reset;
      await this.noteModelWindows(account, usage.windows, now, current);
      if (!current()) return;
      if (cutOff && (assumed ? !isLimited(account, now) : replacesReading(account, cutOff, now))) {
        await this.markLimited(account, cutOff, "window", "reading", current);
        return;
      }
      // A window limit clears once usage shows room again, or once credits cover it if a reading set
      // it: a limit a turn ran into stands, credits or not. Budget limits never appear in usage
      // windows, and a turn's fresh limit is trusted for a while (it may be on a window usage doesn't show).
      // Only the account's own windows set or hold its limit, whoever reported it: a model's full
      // window (Claude's "Weekly · Fable") is its own limit, and doesn't hold one a turn set, nor one
      // saved by a version that took any full window for the account's.
      const fromReading = account.limitSource === "reading";
      const settled = fromReading || !account.limitedAt || now - Date.parse(account.limitedAt) > LIMIT_TRUST_MS;
      if (
        !cutOff &&
        account.limitedUntil &&
        account.limitKind === "window" &&
        settled &&
        ((creditsCover && fromReading) ||
          usage.windows.every((window) => !capsAccount(window) || window.usedPercent < 90))
      ) {
        await this.store.update((draft) => {
          // The limit belongs to the subscription, so every slot carrying this same limit lifts
          // with it; a slot limited again since is left alone.
          for (const target of [findAccount(draft, accountId), ...sameSubscription(draft, account)]) {
            if (
              !target ||
              !current() ||
              (target.identity !== account.identity && !sameAccountIdentity(target.family, target, account)) ||
              target.limitedAt !== account.limitedAt ||
              target.limitedUntil !== account.limitedUntil
            )
              continue;
            liftLimit(target);
          }
        });
      }
      this.relieveIfPaced(accountId);
    })().finally(() => {
      if (this.usageInFlight.get(accountId) === task) this.usageInFlight.delete(accountId);
    });
    this.usageInFlight.set(accountId, task);
    return task;
  }

  /**
   * Keeps an account's model limits (see `modelLimits`) in step with a live reading: a model's own
   * window at 100% limits that model until its reset, unless a limit still stands; one with room
   * again (under 90%) lifts a limit a reading set, or a turn's once it has settled. Past ones are dropped.
   */
  private async noteModelWindows(
    seen: StoredAccount,
    windows: readonly UsageWindow[],
    now: number,
    current: () => boolean,
  ): Promise<void> {
    if (
      !Object.keys(seen.modelLimits).length &&
      !windows.some((window) => window.usedPercent >= 100 && window.resetsAt && !capsAccount(window))
    )
      return;
    // A group can have both weekly and short windows. Room in one cannot lift the other.
    const full = new Map<string, string>();
    for (const window of windows) {
      if (capsAccount(window) || window.usedPercent < 100 || !window.resetsAt) continue;
      const scope = windowScope(window);
      const until = full.get(scope);
      if (Date.parse(window.resetsAt) > (until ? Date.parse(until) : now)) full.set(scope, window.resetsAt);
    }
    const apply = (limits: StoredAccount["modelLimits"]): boolean => {
      let changed = false;
      for (const [scope, limit] of Object.entries(limits)) {
        if (Date.parse(limit.until) > now) continue;
        delete limits[scope];
        changed = true;
      }
      for (const window of windows) {
        if (capsAccount(window)) continue;
        const scope = windowScope(window);
        const held = limits[scope];
        const until = full.get(scope);
        if (until) {
          if (held?.source === "turn" || held?.until === until) continue;
          limits[scope] = { until, at: new Date(now).toISOString(), source: "reading" };
          changed = true;
        } else if (
          held &&
          window.usedPercent < 90 &&
          (held.source === "reading" || now - Date.parse(held.at) > LIMIT_TRUST_MS)
        ) {
          delete limits[scope];
          changed = true;
        }
      }
      return changed;
    };
    // Write the registry only when a reading changes it. `seen` is one slot's snapshot, so probe
    // every slot of the subscription: a twin may carry a limit this slot lacks.
    if (!apply({ ...seen.modelLimits })) {
      const probe = await this.store.read();
      if (!sameSubscription(probe, seen).some((account) => apply({ ...account.modelLimits }))) return;
    }
    await this.store.update((draft) => {
      if (!current()) return;
      // A model limit is a fact about the subscription, not the slot: spread it, and its lifting,
      // to the same subscription's other slots, as `markModelLimited` does for a turn's limit.
      // `sameSubscription` excludes the account itself, so it is applied first.
      for (const account of [findAccount(draft, seen.id), ...sameSubscription(draft, seen)]) {
        if (account && (account.identity === seen.identity || sameAccountIdentity(account.family, account, seen)))
          apply(account.modelLimits);
      }
    });
  }

  /**
   * A read nobody asked to renew the sign-in for still renews it when the reading is past a reset
   * (its old numbers would stay up until the account is next used), or when a window limit has no
   * live reading (a reset used on another machine, or an early one, wouldn't lift it). At most
   * every RENEW_LOGIN_MS, and not for a disabled account.
   */
  private renewsInBackground(account: StoredAccount, now: number): boolean {
    if (account.disabled || elapsedMs(this.renewAttemptAt.get(account.id) ?? 0, now) < RENEW_LOGIN_MS) return false;
    const windowLimited = account.limitKind === "window" && isLimited(account, now);
    return pastReset(this.usage.get(account.id), now) || (windowLimited && !this.usageLive.has(account.id));
  }

  /** Records a reading and saves the readings shortly after, so a restart shows them straight away. */
  private setUsage(accountId: string, usage: Usage | null): void {
    if (usage) this.usage.set(accountId, recordHistory(this.usage.get(accountId), usage));
    else if (!this.usage.delete(accountId)) return;
    this.usageDirty = true;
    if (this.stopped || this.usageSave) return;
    this.usageSave = setTimeout(() => this.flushUsage(), 3_000);
    this.usageSave.unref?.();
  }

  private flushUsage(): void {
    this.usageDirty = false;
    this.usageSave = null;
    // Capture now: the queued write runs after earlier writes settle, and readings set meanwhile
    // belong to the next flush, not this one.
    const readings = new Map(this.usage);
    this.usageWrite = this.usageWrite
      .then(() => saveReadings(readings))
      .catch((error: unknown) => {
        log("could not save usage", error);
        // The save failed, so these readings are not on disk. Mark them dirty again (merging any
        // newer ones, which `setUsage` already flags) so the next flush (the 3 s debounced one, or
        // `stop()`'s final save) retries instead of dropping them silently.
        this.usageDirty = true;
        if (!this.stopped && !this.usageSave) {
          this.usageSave = setTimeout(() => this.flushUsage(), 3_000);
          this.usageSave.unref?.();
        }
      });
  }

  // ------------------------------------------------------------------ RPC: state

  /** Listed accounts and preferences for alerts, or `null` before Paseo attaches. */
  async alertInputs(): Promise<{ accounts: AccountView[]; prefs: Preferences } | null> {
    return this.paseo ? { accounts: shownAccounts(await this.view(this.paseo)), prefs: this.prefs } : null;
  }

  /** With `refreshUsage`, reads usage now first: `accountId`'s only, or every account's. */
  async view(
    paseo: PaseoApi,
    refreshUsage = false,
    accountId?: string,
    agentsSince?: string,
    changes?: AgentChanges,
    familyFilter?: Family,
  ): Promise<StateView> {
    this.attach(paseo);
    if (refreshUsage) {
      const state = await this.store.read();
      const accounts = accountId
        ? state.accounts.filter((account) => account.id === accountId)
        : familyFilter
          ? state.accounts.filter((account) => account.family === familyFilter)
          : state.accounts;
      // Renewing a sign-in can take longer than Paseo waits for an answer; later readings show at the next poll.
      await settles(
        Promise.allSettled(
          accounts.map(async (account) => {
            const refreshPlan = account.auth === "subscription" && account.family !== "pi";
            await this.refreshUsage(account.id, true, true, refreshPlan).catch((error: unknown) =>
              log(`usage refresh for ${account.label} failed`, error),
            );
          }),
        ),
        USAGE_REPLY_MS,
      );
    }
    void this.prune(paseo).catch((error: unknown) => log("prune failed", error));
    const [state, families, agents] = await Promise.all([
      this.store.read(),
      this.families.resolve(paseo),
      this.cachedAgents(paseo),
    ]);
    const agentsSeq = ++this.viewAgentsSeq;
    const now = Date.now();

    const routes: AgentRoute[] = [];
    const unbound = new Map<string, string | null>();
    const fallbacks = new Map<string, StoredAccount | null>();
    const counts = new Map<string, number>();
    for (const agent of agents) {
      const family = families[agent.provider];
      if (!family || agent.archived) continue;
      await this.noteAgentMain(agent, family, state);
      const live = isLive(agent.status);
      const current = this.standingIn(state, agent.id, family, live);
      const binding = state.bindings[agent.id];
      const main = this.agentMains.get(agent.id);
      // Without a binding or session, live agents run on main and closed agents have no current account.
      const key =
        binding || state.sessions[agent.id]
          ? null
          : `${family}:${live}:${main ?? ""}:${this.agentModels.get(agent.id) ?? ""}`;
      let accountId = key ? unbound.get(key) : undefined;
      if (accountId === undefined) {
        const picked =
          this.routeFor(state, agent.id, family, current, this.prefs.paidApiFallback, now, main ? undefined : fallbacks)
            ?.account.id ?? null;
        accountId = picked && main && this.scopeSignedOut.get(main)?.has(picked) ? null : picked;
        if (key) unbound.set(key, accountId);
      }
      if (!accountId) continue;
      counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
      const pending = live && current && current !== accountId ? current : null;
      routes.push({
        agentId: agent.id,
        family,
        accountId,
        pinned: Boolean(binding && binding.source !== "thread"),
        // Only while the agent is still on the account that was picked for it.
        selectionReason:
          binding?.source === "balance" &&
          binding.accountId === accountId &&
          (binding.selectionReason === "weekly_reset" || binding.selectionReason === "weekly_room")
            ? binding.selectionReason
            : undefined,
        pendingAccountId: pending,
        waiting: !pending ? null : this.movesWhen(state, agent, family, pending, accountId, now),
        movable: this.adapters[family].portable || !agent.hasHistory,
        allowLimited: binding?.allowLimited === true && binding.accountId === accountId,
        // Named, or being named as its session opened: the list read here may be from before that.
        inComposer: agent.named || (this.naming.has(agent.id) && !this.unnamed.has(agent.id)),
        ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
        ...(agent.provider === family ? {} : { provider: agent.provider }),
      });
    }

    const claudeScripts = this.launcherAccounts(state);
    const piScripts = this.launcherAccounts(state, "pi");
    const bin = claudeScripts.length ? paseoBin() : null;
    const mirrored = state.claudeLaunchers === "both" && bin;
    const launcherOf =
      this.launcherFiles ??
      new Map([...(mirrored ? [] : launcherNames(claudeScripts)), ...launcherNames(piScripts, new Map(), "pi")]);
    const proxies = new Map<string, ProxyState>();
    const apis = new Map<string, ApiSummary | null>();
    const azures = new Map<string, AzureSummary>();
    const bedrocks = new Map<string, BedrockSummary>();
    const apiMonths: ApiUsageFile = await this.apiUsage.read().catch((error: unknown) => {
      log("could not read API usage counts", error);
      return { accounts: {}, threads: {} } as ApiUsageFile;
    });
    const external = new Set<string>();
    const sessions = new Map<string, boolean>();
    const readers = new Map<Family, Pick<FamilyAdapter, "proxyState" | "api">>();
    await Promise.all(
      state.accounts.map(async (account) => {
        const adapter = this.adapters[account.family];
        if (account.vertex) return;
        let reader = readers.get(account.family);
        if (!reader) {
          reader = adapter.accountViewReader?.() ?? adapter;
          readers.set(account.family, reader);
        }
        // Null: the CLI login, whose files are only read here. Of Antigravity's, only gateways take a proxy.
        if (
          reader.proxyState &&
          (account.kind === "main" || account.home) &&
          (account.family !== "antigravity" || account.auth === "api")
        ) {
          const unknown = (error: unknown): ProxyState => ({
            own: null,
            file: null,
            inherited: null,
            blocked: describe(error),
          });
          proxies.set(account.id, await reader.proxyState(account.home).catch(unknown));
        }
        const unreadable = (what: string) => (error: unknown) => {
          log(`could not read ${what} for ${account.label} for the account view`, error);
          return null;
        };
        if (account.kind === "main" && adapter.mainApi && reader.api)
          apis.set(account.id, await reader.api(null).catch(unreadable("API usage")));
        if (account.kind !== "managed" || !account.home) return;
        if (adapter.homesInUse && !(await isOwnHome(account.home))) external.add(account.id);
        if (adapter.sessionsShared)
          sessions.set(
            account.id,
            await adapter.sessionsShared(account.home).catch((error: unknown) => {
              log(`could not tell whether ${account.label}'s sessions are shared`, error);
              return false;
            }),
          );
        if (account.auth === "api" && reader.api)
          apis.set(account.id, await reader.api(account.home).catch(unreadable("API usage")));
        if (isAzureAccount(account)) {
          // Only the key's hint goes to the app (see azureSummary).
          const settings = await readAzureAccount(account.home).catch(unreadable("Azure settings"));
          if (settings)
            azures.set(account.id, azureSummary(settings, currentMonth(apiMonths.accounts[account.id], now)));
        }
        if (isBedrockAccount(account)) {
          // Never the secret or session token, only the key ID's hint (see bedrockSummary).
          const settings = await readBedrockAccount(account.home).catch(unreadable("AWS settings"));
          if (settings)
            bedrocks.set(account.id, bedrockSummary(settings, currentMonth(apiMonths.accounts[account.id], now)));
        }
      }),
    );
    // A proxy kept in the user's file (Pi's own login's in its settings) is also the one every added
    // account without its own goes through.
    const followers = (family: Family) =>
      state.accounts
        .filter((other) => other.family === family && other.kind === "managed" && proxies.get(other.id)?.own === null)
        .map((other) => other.label);
    const homesNow = (family: PlacedFamily) => homesDirFor(family, state[HOMES_KEY[family]]);
    const due = new Set((await this.dueMoves(state)).map((account) => account.id));
    const scopeHomes = new Map<string, NonNullable<AccountView["scopeHomes"]>>();
    for (const main of this.prefs.routeClaudeConfigDirs ? (claudeMainDirs() ?? []) : []) {
      const out = await this.checkScopeSignIns(main, state);
      for (const account of state.accounts) {
        if (account.family !== "claude" || account.auth === "api") continue;
        scopeHomes.set(account.id, [
          ...(scopeHomes.get(account.id) ?? []),
          { folder: main, signedIn: !out.has(account.id) },
        ]);
      }
    }
    const moving = (account: StoredAccount): AccountView["moving"] => {
      const move = state.moves[account.id];
      if (!move && !due.has(account.id)) return null;
      const note = this.moveNotes.get(account.id);
      const stays = this.staying.get(account.id);
      return {
        to: shownPath(move?.to ?? homesNow(account.family === "pi" ? "pi" : "claude")),
        waiting: note?.waiting ?? null,
        error: note?.error ?? null,
        stays: !move && stays?.home === account.home ? stays.why : null,
      };
    };
    // Pacing only chooses between two or more accounts that can take agents by themselves.
    const pacedFamilies = new Map<Family, number>();
    if (this.prefs.balanceNewAgents && this.prefs.routingStrategy === "usage") {
      for (const account of state.accounts) {
        if (canStandIn(account, now, null, this.usage.get(account.id))) {
          pacedFamilies.set(account.family, (pacedFamilies.get(account.family) ?? 0) + 1);
        }
      }
    }
    const today = new Date(now).toISOString().slice(0, 10);
    const accounts: AccountView[] = state.accounts.map((account) => {
      const billing = this.billing.get(account.id);
      const usage = this.usage.get(account.id);
      const ceiling = quotaCeilingHit(account, usage, now);
      const limited = isLimited(account, now);
      const modelLimit = modelQuotaLimit(account, now, undefined, usage);
      const proxy = proxies.get(account.id);
      const paused = stoodInBy(state, account) !== undefined;
      const reading = usageView(usage);
      return {
        id: account.id,
        family: account.family,
        label: account.label,
        kind: account.kind,
        email: account.email,
        plan: account.signedIn ? account.plan : null,
        organization: account.organization,
        status: !account.signedIn
          ? "signed_out"
          : account.disabled
            ? "disabled"
            : limited || ceiling || modelLimit
              ? "limited"
              : "ready",
        disabled: account.disabled,
        isDefault: defaultAccount(state, account.family)?.id === account.id,
        nextAgentUntil: nextPickUntil(state, account.id, account.family, now),
        limitedUntil: accountLimitEnd(limited ? account.limitedUntil : null, ceiling, modelLimit?.until),
        ...(paused ? {} : planView(apiMonths, planOwner(state, apiMonths, account).id, now)),
        ...(!paused && account.signedIn && account.auth === "subscription" && billing && billing.date >= today
          ? { billing }
          : {}),
        excludedModels: account.excludedModels,
        quotaCeilings: account.quotaCeilings,
        // Neither counts for a login on an API key, which may still have them from its subscription.
        ...(account.priority && !usesApiKey(account) ? { priority: account.priority } : {}),
        ...(account.weight && !usesApiKey(account) ? { weight: account.weight } : {}),
        codexFastUntil: holdsApiKey(account) ? undefined : account.codexFastUntil,
        ...(account.codexFastZone ? { codexFastZone: account.codexFastZone } : {}),
        ceilingHit: !!ceiling,
        usage:
          paused && reading
            ? { ...reading, resets: null, fableResets: undefined, checkResetsInClaude: undefined }
            : reading,
        agentCount: counts.get(account.id) ?? 0,
        home: account.home,
        ...(scopeHomes.has(account.id) ? { scopeHomes: scopeHomes.get(account.id) } : {}),
        auth: account.auth,
        ...(account.vertex && {
          vertex: {
            project: account.vertex.project,
            region: account.vertex.region,
            openCode: account.vertex.openCode,
            model: account.vertex.model,
          },
        }),
        api: apiView(apis.get(account.id)),
        fallbackEligible: account.auth === "api" ? isPaidStandIn(account, true) : undefined,
        // Azure and Bedrock accounts have forms of their own (see `azure`, `bedrock`).
        apiEditable:
          (account.auth === "api" && !account.vertex && !isLastResort(account)) ||
          (account.kind === "main" && this.adapters[account.family].mainApi === true),
        proxy: proxy?.own ? maskProxy(proxy.own) : null,
        proxyEditable: proxy !== undefined,
        proxyBlocked: proxy?.blocked ?? null,
        inheritedProxy: proxy?.inherited ? { ...proxy.inherited, proxy: maskProxy(proxy.inherited.proxy) } : null,
        proxyFile: proxy?.file ?? null,
        proxyFollowers: proxy?.file ? followers(account.family) : [],
        launcher: launcherOf.get(account.id) ?? null,
        egress: this.egress.get(account.id) ?? null,
        externalHome: external.has(account.id),
        sessionsShared: sessions.get(account.id) ?? null,
        moving: moving(account),
        pace:
          (pacedFamilies.get(account.family) ?? 0) > 1 && canStandIn(account, now, null, this.usage.get(account.id))
            ? paceView(this.usage.get(account.id), this.pendingOn(account.id, now), now)
            : null,
        azure: azures.get(account.id) ?? null,
        bedrock: bedrocks.get(account.id) ?? null,
        apiError: account.signedIn
          ? null
          : isLastResort(account)
            ? (account.apiError ?? null)
            : account.mergedFromCursor
              ? CURSOR_MERGED_NOTE
              : null,
      };
    });

    const view: StateView = {
      version: 1 as const,
      accounts,
      hideCliLogins: state.pausedCliLogins !== undefined,
      agents: routes,
      logins: [...this.logins.values()].map((login) => login.view),
      providers: families,
      canReopen: true,
      browserSignIn: this.browserSignIn,
      claudeConfigDirs: claudeMainsSupported(),
      showComposerPill: this.prefs.showComposerPill,
      keepComposerPill: this.prefs.keepComposerPill,
      openCodeAvailable: await this.openCodeAvailable(paseo),
      autoSwitch: this.prefs.autoSwitch,
      balanceNewAgents: this.prefs.balanceNewAgents,
      ...this.nextAccounts(state, now),
      routingStrategy: this.prefs.routingStrategy,
      unclaimedHomes: this.unclaimedHomes,
      agentMetadata: true,
      paidApiFallback: this.prefs.paidApiFallback,
      autoContinue: this.prefs.autoContinue,
      warnings: this.warnings(state),
      launchers: claudeScripts.length ? (state.claudeLaunchers && bin) || launcherDir() : null,
      launcherMigration: state.claudeLaunchers ? undefined : (bin ?? undefined),
      piLaunchers: piScripts.length > 0 ? piLauncherDir() : null,
      claudeHomes: this.adapters.claude.homesInUse
        ? { dir: shownPath(homesNow("claude")), isDefault: state.claudeHomes.dir === null }
        : null,
      piHomes: this.adapters.pi.homesInUse
        ? { dir: shownPath(homesNow("pi")), isDefault: state.piHomes.dir === null }
        : null,
    };
    return changes ? changes.answer(view, agentsSince, agentsSeq) : view;
  }

  /**
   * Caches successful OpenCode availability checks for one minute. A failed read keeps the last good
   * answer and must not break the state view. Only the menu entry uses this; the fork checks itself.
   */
  private async openCodeAvailable(paseo: PaseoApi): Promise<boolean> {
    if (this.openCodeCache && withinTtl(this.openCodeCache.at, Date.now(), OPENCODE_AVAILABLE_MS))
      return this.openCodeCache.available;
    this.checkingOpenCode ??= this.checkOpenCode(paseo).finally(() => {
      this.checkingOpenCode = null;
    });
    return this.checkingOpenCode;
  }

  private async checkOpenCode(paseo: PaseoApi): Promise<boolean> {
    try {
      const result = await paseo.providers.listAvailable();
      if (result.error) throw new Error(result.error);
      const available = Boolean(
        result.providers?.some((entry) => entry.provider === OPENCODE_PROVIDER && entry.available),
      );
      this.openCodeCache = { at: Date.now(), available };
      return available;
    } catch (error) {
      log("could not check whether OpenCode is available", error);
      return this.openCodeCache?.available ?? false;
    }
  }

  /** Agents with a live session: the given ones (looked up fresh), or every one. */
  private async liveAgents(paseo: PaseoApi, agentIds?: readonly string[]): Promise<AgentInfo[]> {
    const agents = agentIds
      ? (await Promise.all(agentIds.map((agentId) => agentInfo(paseo, agentId)))).filter(
          (agent): agent is AgentInfo => agent !== null,
        )
      : await this.cachedAgents(paseo);
    return agents.filter((agent) => !agent.archived && isLive(agent.status));
  }

  /**
   * Writes an agent's ID into its own metadata (see `AGENT_METADATA_KEY`), once. The Account
   * control in the agent's composer reads it from there, having no other way to tell which agent
   * it belongs to. Until an agent from before this has opened a session, its account button stays.
   */
  private nameAgent(paseo: PaseoApi, agentId: string): void {
    if (this.naming.has(agentId)) return;
    this.naming.add(agentId);
    void paseo.agents
      .ref(agentId)
      .setMetadata({ [AGENT_METADATA_KEY]: agentId })
      .catch((error: unknown) => {
        if (this.naming.has(agentId)) this.unnamed.add(agentId);
        log(`could not write ${agentId}'s ID to its metadata; its account button stays above the message box`, error);
      });
  }

  /** Remembers the model Paseo reports; one it doesn't report leaves what's known (see `rememberScope`). */
  private noteModel(agent: AgentInfo): void {
    if (agent.model) this.agentModels.set(agent.id, agent.model);
    else if (!this.agentModels.has(agent.id)) this.agentModels.set(agent.id, null);
  }

  /** The agent's model: known, else looked up once. A lookup that fails says null and isn't remembered. */
  private async modelOf(paseo: PaseoApi, agentId: string): Promise<string | null> {
    if (this.agentModels.has(agentId)) return this.agentModels.get(agentId) ?? null;
    const info = await agentInfo(paseo, agentId);
    if (!info) return null;
    this.noteModel(info);
    return this.agentModels.get(agentId) ?? null;
  }

  /** The model the agent runs now: asked afresh, else (without an answer in 3 s, say) what's known. */
  private async modelNow(paseo: PaseoApi, agentId: string): Promise<string | null> {
    const asked = agentInfo(paseo, agentId).then((info) => {
      if (info) this.noteModel(info);
    });
    await settles(asked, 3_000);
    return this.agentModels.get(agentId) ?? null;
  }

  /** An agent whose model Paseo doesn't report is taken to run the model whose limit it just hit. */
  private rememberScope(agentId: string, scope: string): void {
    const known = this.agentModels.get(agentId);
    if (!known || fold(known) === "default") this.agentModels.set(agentId, scope);
  }

  private cachedAgents(paseo: PaseoApi): Promise<AgentInfo[]> {
    const cached = this.agentCache;
    if (cached && withinTtl(cached.at, Date.now(), cached.pending ? AGENT_LIST_WAIT_MS : AGENT_LIST_MS))
      return cached.agents;
    const result: AgentInfo[] = [];
    const agents: Promise<AgentInfo[]> = scanAgents(paseo, undefined, (agent) => result.push(toAgentInfo(agent))).then(
      () => {
        if (this.agentCache?.agents !== agents) return result;
        for (const agent of result) this.noteModel(agent);
        return result;
      },
    );
    this.agentCache = { at: Date.now(), pending: true, agents };
    void agents.then(
      () => {
        if (this.agentCache?.agents === agents) this.agentCache = { at: Date.now(), pending: false, agents };
      },
      () => {
        if (this.agentCache?.agents === agents) this.agentCache = null;
      },
    );
    return agents;
  }

  private warnings(state: StoredState): string[] {
    const warnings: string[] = [];
    for (const family of FAMILIES) {
      const availability = this.availability.get(family);
      // An optional provider (Pi, Grok, Antigravity) is only missed once an account of it was added.
      if (
        OPTIONAL[family] &&
        !state.accounts.some((account) => account.family === family && account.kind === "managed")
      )
        continue;
      if (availability && !availability.ok) {
        warnings.push(
          `${PROVIDER_NAME[family]} isn't installed where the daemon can run it${availability.detail ? ` (${availability.detail})` : ""}. Install it to add ${FAMILY_LABEL[family]} accounts.`,
        );
      }
    }
    // A provider's `env` in Paseo's config overlays the daemon's environment for its sessions, so
    // a credential set in either place reaches the CLI login (see `spawnEnv`); blanking the
    // provider's value to empty unsets it for that provider.
    const setting = (family: Family, key: string): string | undefined => {
      const provider = providerEnv(family)[key];
      return provider !== undefined ? provider || undefined : process.env[key];
    };
    if (
      setting("claude", "CLAUDE_CODE_OAUTH_TOKEN") ||
      setting("claude", "ANTHROPIC_AUTH_TOKEN") ||
      setting("claude", "ANTHROPIC_API_KEY")
    ) {
      warnings.push(
        "Your Claude environment sets an API key or token. Agents on your CLI login use it; agents on added accounts use their own sign-in.",
      );
    } else if (setting("claude", "ANTHROPIC_PROFILE") || setting("claude", "ANTHROPIC_FEDERATION_RULE_ID")) {
      warnings.push(
        "Your Claude environment sets an Anthropic profile or workload identity. Agents on your CLI login use it; agents on added accounts use their own sign-in.",
      );
    }
    if (setting("codex", "CODEX_ACCESS_TOKEN")) {
      warnings.push(
        "Your Codex environment sets CODEX_ACCESS_TOKEN. Codex agents on your CLI login use it instead of a ChatGPT sign-in.",
      );
    }
    if (setting("codex", CODEX_WORKLOAD_IDENTITY_ENV)) {
      warnings.push(
        `Your Codex environment sets a workload identity (${CODEX_WORKLOAD_IDENTITY_ENV}). Codex uses it instead of any sign-in, so agents on added accounts run on it too. To use those accounts, remove it and restart Paseo's daemon.`,
      );
    }
    // Only once Grok is on the Accounts screen (CLI login registered or an account added), like `shownFamilies`.
    const grokSignIn =
      setting("grok", "GROK_AUTH_PROVIDER_COMMAND") ||
      (setting("grok", "GROK_OIDC_ISSUER") && setting("grok", "GROK_OIDC_CLIENT_ID"));
    if (grokSignIn && state.accounts.some((account) => account.family === "grok")) {
      warnings.push(
        "Your Grok environment sets a sign-in (GROK_AUTH_PROVIDER_COMMAND, or GROK_OIDC_ISSUER and GROK_OIDC_CLIENT_ID). Grok agents on your CLI login use it; added Grok accounts don't, so one that can only sign in that way may fail to sign in or stay signed in.",
      );
    }
    // Cursor's key or token, which the unified binary may read when run as `cursor-agent`.
    const cursorLogin = ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"].filter((key) => setting("grok", key));
    if (cursorLogin.length > 0 && state.accounts.some((account) => account.family === "grok")) {
      const it = cursorLogin.length > 1 ? "them" : "it";
      warnings.push(
        `Your Grok environment sets ${cursorLogin.join(" and ")}. Agents on your CLI login may use ${it}; added Grok accounts don't.`,
      );
    }
    if (setting("muse", "META_API_KEY") && state.accounts.some((account) => account.family === "muse")) {
      warnings.push(
        "Your Muse environment sets META_API_KEY. Muse agents on your CLI login use it instead of a Meta sign-in; added Muse accounts don't.",
      );
    }
    return warnings;
  }

  // ------------------------------------------------------------------ RPC: accounts

  /** Picks (or clears) the account the next new agent of its family starts on, for NEXT_PICK_MS. */
  async setNextAgent(accountId: string, enabled: boolean): Promise<{ until: string | null }> {
    const until = enabled ? new Date(Date.now() + NEXT_PICK_MS).toISOString() : null;
    const state = await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) throw new Error("That account no longer exists.");
      if (enabled && !account.signedIn) throw new Error(`${account.label} is signed out. Sign it in first.`);
      if (enabled && account.disabled) throw new Error(`${account.label} is disabled. Enable it first.`);
      if (enabled && this.atQuotaCeiling(draft, account.id, Date.now()))
        throw new Error(`${account.label} reached its quota maximum. Raise it in Accounts or pick another account.`);
      if (enabled || this.claimedNextPicks.get(account.family)?.nextPick?.value.accountId === accountId)
        this.claimedNextPicks.delete(account.family);
      if (until) draft.nextAgent[account.family] = { accountId: account.id, until };
      else if (draft.nextAgent[account.family]?.accountId === account.id) draft.nextAgent[account.family] = null;
    });
    const account = findAccount(state, accountId);
    if (!account) throw new Error("That account no longer exists.");
    console.log(
      logLine(`[Paseo Subscriptions] next new ${account.family} agent: ${enabled ? account.label : "pick canceled"}`),
    );
    return { until };
  }

  /** Makes an account the default. Moving agents can outlast the RPC: see `answerBy`. */
  async setDefault(paseo: PaseoApi, accountId: string): Promise<ReopenSummary> {
    const replyBy = performance.now() + REPLY_WAIT_MS;
    this.attach(paseo);
    const eligible = (state: StoredState) => {
      const account = findAccount(state, accountId);
      if (!account) throw new Error("That account no longer exists.");
      if (!account.signedIn) throw new Error(`${account.label} is signed out. Sign it in first.`);
      if (account.disabled) throw new Error(`${account.label} is disabled. Enable it before making it the default.`);
      // A quota maximum is the user's own ceiling: it refuses a new default with or without
      // automatic switching, as it refuses a pin.
      if (this.atQuotaCeiling(state, account.id, Date.now()))
        throw new Error(`${account.label} reached its quota maximum. Raise it in Accounts or pick another account.`);
      return account;
    };
    const account = eligible(await this.store.read());
    const portable = this.adapters[account.family].portable;
    if (!portable) await this.pinThreads(paseo, account.family);
    // Conversations that can't move (Codex threads) are pinned, so this only moves portable ones.
    let agentIds: string[] | undefined;
    let kept = 0;
    this.pinning += 1;
    try {
      const keepOpen = portable && !this.prefs.moveAgentsOnDefaultChange;
      let openToKeep: Awaited<ReturnType<typeof matchingAgents>> | null = null;
      let beforeOpen = 0;
      if (keepOpen) {
        // A session being routed may have gone by the old default: let it record where it opens first.
        if (this.routing.size > 0) await settles(Promise.allSettled(this.routing.keys()), ROUTING_WAIT_MS);
        beforeOpen = Date.now();
        const families = await this.families.resolve(paseo);
        openToKeep = await matchingAgents(
          paseo,
          (agent) => families[agent.provider] === account.family && !agent.archivedAt && isLive(agent.status),
        );
        // This listing is fresh, so it's also where the agents' models are read from.
        for (const agent of openToKeep) this.noteModel(agent);
      }
      await this.store.update((draft) => {
        const target = eligible(draft);
        const previous = draft.defaults[target.family] ?? null;
        draft.defaults[target.family] = target.id;
        // Explicitly choosing an Antigravity default can pair entries added before identity was available.
        const peer = target.family === "antigravity" ? subscriptionLoginPeer(draft, target) : undefined;
        if (peer?.signedIn) preferSubscriptionLogin(draft, target, peer, portable);
        if (openToKeep) {
          // Write the new default and open-agent pins in one atomic update so a crash can't leave
          // open agents unpinned against the "move open agents" setting.
          const pinned = this.applyOpenAgentPins(draft, account.family, target.id, previous, openToKeep, beforeOpen);
          kept = pinned.kept;
          agentIds = pinned.moving;
        }
      });
      if (keepOpen) {
        console.log(
          logLine(
            `[Paseo Subscriptions] ${account.label} is the default now; ${kept} open agent${kept === 1 ? " stays on its" : "s stay on their"} account`,
          ),
        );
      }
    } finally {
      this.pinning -= 1;
    }
    if (agentIds?.length === 0) return emptySummary();
    const summary = emptySummary();
    return this.answerBy(replyBy, this.reconcile(paseo, "default", agentIds, undefined, { summary }), summary);
  }

  private replacement(state: StoredState, account: StoredAccount) {
    return mostAvailable(
      state,
      account.family,
      this.usageOf,
      Date.now(),
      new Set([account.id]),
      this.prefs.paidApiFallback,
    );
  }

  private canPauseCli(state: StoredState, account: StoredAccount) {
    if (account.kind !== "main" || account.disabled || account.family === "pi") return false;
    // One paused for the login takes its place again.
    const paused = accountsOf(state, account.family).some(
      (other) => other.pausedFor === account.id && other.signedIn && !holdsApiKey(other),
    );
    return paused || this.replacement(state, account) !== undefined;
  }

  private pauseCliLogins(state: StoredState) {
    if (!state.pausedCliLogins) return;
    for (const account of state.accounts) {
      if (!this.canPauseCli(state, account)) continue;
      // Already recorded (a login re-enabled since, say): keep one entry, not a repeat per pass.
      if (!state.pausedCliLogins.includes(account.id)) state.pausedCliLogins.push(account.id);
      account.disabled = true;
      dropNextPick(state, account);
      resumePartners(state, account);
      resumeKeyLogins(state, account.family);
    }
  }

  async setCliLoginsHidden(paseo: PaseoApi, hidden: boolean): Promise<ReopenSummary> {
    this.attach(paseo);
    const replyBy = performance.now() + REPLY_WAIT_MS;
    await this.store.update((draft) => {
      if (hidden) {
        draft.pausedCliLogins ??= [];
        this.pauseCliLogins(draft);
      } else if (draft.pausedCliLogins) {
        for (const id of draft.pausedCliLogins) {
          const account = findAccount(draft, id);
          if (account?.kind !== "main") continue;
          const peer = subscriptionLoginPeer(draft, account);
          if (!peer?.signedIn || peer.disabled) account.disabled = false;
          else {
            preferSubscriptionLogin(draft, peer, account, this.adapters[account.family].portable);
            account.pausedFor = peer.id;
          }
        }
        delete draft.pausedCliLogins;
      }
    });
    const summary = emptySummary();
    return this.answerBy(
      replyBy,
      this.reconcile(paseo, hidden ? "disabled" : "enabled", undefined, undefined, { summary }),
      summary,
    );
  }

  /**
   * Sets an account aside for a while, or brings it back. A disabled account stays signed in, but
   * nothing is routed to it: its agents move to the next account now (busy ones after their turn)
   * and return when it's enabled again. ChatGPT conversations can't change accounts, so the ones
   * already on it stay there; `stayed` counts them.
   */
  async setAccountEnabled(
    paseo: PaseoApi,
    accountId: string,
    enabled: boolean,
  ): Promise<ReopenSummary & { stayed: number }> {
    const replyBy = performance.now() + REPLY_WAIT_MS;
    this.attach(paseo);
    const state = await this.store.read();
    const account = findAccount(state, accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (account.disabled === !enabled) return { ...emptySummary(), stayed: 0 };
    let changed = false;
    await this.store.update((draft) => {
      const target = findAccount(draft, accountId);
      if (!target) throw new Error("That account no longer exists.");
      if (target.disabled === !enabled) return;
      if (enabled && target.kind === "main" && draft.pausedCliLogins)
        throw new Error("Show CLI logins in Account display first.");
      if (!enabled && target.family === "pi") {
        // No Pi account stands in for another (each key may be billed), so a disabled one would still be used.
        throw new Error(
          "Pi accounts can't be disabled. Make another one the default, pick another for its agents or remove it.",
        );
      }
      if (!enabled && !this.replacement(draft, target)) {
        // Routing only stands in a usable account for a disabled one. Without one, its
        // agents and new ones would stay on it, or silently fall back to the CLI login.
        const name = FAMILY_LABEL[target.family];
        const others = accountsOf(draft, target.family).filter(
          (other) => other.id !== target.id && other.signedIn && !other.disabled,
        );
        if (!others.length)
          throw new Error(`${target.label} is the only ${name} account in use. Add or enable another one first.`);
        const paid = this.prefs.paidApiFallback;
        const nowhere = `${target.label}'s agents would have nowhere to go`;
        if (others.some((other) => !usesApiKey(other) || isPaidStandIn(other, paid)))
          throw new Error(
            `${nowhere}: the other ${name} accounts that can take over are at their limit. Wait for one to reset, or add or enable another account first.`,
          );
        const setting = !paid && others.some((other) => isPaidStandIn(other, true) && isUsable(other, Date.now()));
        throw new Error(
          `${nowhere}: your other ${name} accounts use an API key and don't take over by themselves. Add or enable another account first${setting ? ", or turn on “Use paid APIs as a last resort”" : ""}.`,
        );
      }
      const peer = subscriptionLoginPeer(draft, target);
      if (enabled && peer && !peer.disabled && !target.signedIn) {
        throw new Error(`Sign in to ${target.label} before switching away from ${peer.label}.`);
      }
      target.disabled = !enabled;
      delete target.pausedFor;
      if (enabled && target.signedIn && peer)
        preferSubscriptionLogin(draft, target, peer, this.adapters[target.family].portable);
      if (!enabled) dropNextPick(draft, target);
      changed = true;
    });
    if (!changed) return { ...emptySummary(), stayed: 0 };
    console.log(logLine(`[Paseo Subscriptions] ${account.label} is ${enabled ? "enabled" : "disabled"}`));
    let stayed = 0;
    if (!enabled && !this.adapters[account.family].portable) {
      // Threads with history can't move, so they stay whatever reconciling does.
      const families = await this.families.resolve(paseo);
      const latest = await this.store.read();
      try {
        await scanAgents(paseo, { includeBackground: true }, (agent) => {
          if (
            families[agent.provider] === account.family &&
            agent.lastUserMessageAt &&
            this.targetFor(latest, agent.id, account.family, this.runningOn(latest, agent.id, account.family)) ===
              accountId
          )
            stayed++;
        });
      } catch (error) {
        log(`could not count the ${FAMILY_LABEL[account.family]} conversations that stay on ${account.label}`, error);
      }
    }
    const summary = emptySummary();
    const moved = await this.answerBy(
      replyBy,
      this.reconcile(paseo, enabled ? "enabled" : "disabled", undefined, undefined, { summary }),
      summary,
    );
    return { ...moved, stayed };
  }

  /**
   * Pins every existing agent of a non-portable provider to the account it runs on now, before the
   * default changes. Agents that haven't opened a session since Paseo Subscriptions was installed have no pin yet.
   */
  private async pinThreads(paseo: PaseoApi, family: Family): Promise<void> {
    const families = await this.families.resolve(paseo);
    const ids: string[] = [];
    const complete = await scanAgents(paseo, { includeArchived: true, includeBackground: true }, (agent) => {
      if (families[agent.provider] === family) ids.push(agent.id);
    });
    if (!complete) throw new Error(INCOMPLETE_AGENTS);
    const state = await this.store.read();
    const current = defaultAccount(state, family);
    if (!current || ids.every((id) => state.bindings[id])) return;
    const at = new Date().toISOString();
    await this.store.update((draft) => {
      for (const id of ids) {
        if (draft.bindings[id]) continue;
        // A thread lives where its session ran: the CLI login when Paseo Subscriptions never routed it.
        draft.bindings[id] = { accountId: this.runningOn(draft, id, family) ?? current.id, source: "thread", at };
      }
    });
  }

  /**
   * Pins each open agent that follows the default to the account it runs on, so the new default
   * doesn't move it, now or when it next opens. Runs once the new default is in place, so an agent
   * that opened under the old one just before is kept too, even if its session was still being
   * routed. Agents already on the new default keep following it. An account that's gone, signed
   * out, disabled or at its limit is no place to keep work, so those agents come back in `moving`.
   * One on a paid stand-in (Bedrock) is kept there as the user's pick when that was the old default
   * (`previous`), which they chose; otherwise it was only standing in, and an "auto" binding there
   * lets it go once a subscription account can take it (see `chooseAccount`).
   */
  private applyOpenAgentPins(
    draft: StoredState,
    family: Family,
    newDefault: string,
    previous: string | null,
    open: Awaited<ReturnType<typeof matchingAgents>>,
    beforeOpen: number,
  ): { kept: number; moving: string[] } {
    let kept = 0;
    const moving: string[] = [];
    const now = Date.now();
    const at = new Date(now).toISOString();
    // Where these open isn't recorded yet, and a session routed after this update goes by the new default.
    const seen = new Set<string>();
    const pinOne = (agentId: string, status: string | null) => {
      seen.add(agentId);
      // An agent with an account of its own never followed the default.
      if (findAccount(draft, draft.bindings[agentId]?.accountId)?.family === family) return;
      // Still starting, and not routed yet: it will be, by the new default.
      if (status === "initializing" && !draft.sessions[agentId]) return;
      const current = findAccount(draft, this.runningOn(draft, agentId, family));
      if (
        !current ||
        current.family !== family ||
        !isUsable(current, now, this.agentModels.get(agentId), this.usage.get(current.id))
      ) {
        moving.push(agentId);
      } else if (current.id !== newDefault) {
        // "auto", like a limit switch, so the account button still offers "Follow default". On a paid
        // stand-in it wasn't on by the old default, it's there only because every subscription was out:
        // also when paid fallback opened its session there and the setting has been turned off since.
        const session = draft.sessions[agentId];
        const standIn =
          isPaidStandIn(current, this.prefs.paidApiFallback) ||
          (session?.standIn === true && session.accountId === current.id);
        draft.bindings[agentId] =
          standIn && current.id === previous
            ? { accountId: current.id, source: "user", at }
            : { accountId: current.id, source: "auto", at, ...(standIn ? { standIn: true as const } : {}) };
        kept += 1;
      }
    };
    for (const agent of open) pinOne(agent.id, agent.status);
    // Also pin any agent that opened under the old default while `matchingAgents` was in flight.
    for (const [agentId, session] of Object.entries(draft.sessions)) {
      if (seen.has(agentId) || session.family !== family) continue;
      if (Date.parse(session.openedAt) >= beforeOpen) pinOne(agentId, null);
    }
    return { kept, moving };
  }

  async clearLimit(accountId: string): Promise<void> {
    const state = await this.store.update((draft) => {
      if (this.atQuotaCeiling(draft, accountId, Date.now()))
        throw new Error("Raise the quota maximum before marking this account available.");
      const account = findAccount(draft, accountId);
      if (!account) return;
      for (const slot of [account, ...sameSubscription(draft, account)]) {
        liftLimits(slot);
      }
    });
    const cleared = findAccount(state, accountId);
    if (!cleared) throw new Error("That account no longer exists.");
    // An Antigravity model group is out for as long as its reading shows it full (see `modelQuotaLimit`).
    if (cleared.family === "antigravity")
      for (const { id } of [cleared, ...sameSubscription(state, cleared)]) {
        const usage = this.usage.get(id);
        if (usage) this.setUsage(id, { ...usage, windows: usage.windows.filter((window) => window.usedPercent < 100) });
      }
    void this.refreshUsage(accountId, true).catch((error: unknown) =>
      log(`usage refresh for ${accountId} failed`, error),
    );
  }

  /** Bulk family pool action: clear limits, enable all, or pause non-default accounts. */
  async familyAction(
    paseo: PaseoApi,
    family: Family,
    action: "clear_limits" | "enable_all" | "pause_non_default",
  ): Promise<{ changed: number; moves: ReopenSummary }> {
    const replyBy = performance.now() + REPLY_WAIT_MS;
    this.attach(paseo);
    if (action === "pause_non_default" && family === "pi") {
      throw new Error("Pi accounts can't be disabled.");
    }
    let changed = 0;
    const touchedIds: string[] = [];
    const now = Date.now();
    await this.store.update((draft) => {
      const preferred = defaultAccount(draft, family)?.id ?? null;
      for (const account of draft.accounts) {
        if (account.family !== family) continue;
        if (action === "clear_limits") {
          const hasLimit = account.limitedUntil !== null || Object.keys(account.modelLimits).length > 0;
          if (!hasLimit || this.atQuotaCeiling(draft, account.id, now)) continue;
          liftLimits(account);
          changed += 1;
          touchedIds.push(account.id);
        } else if (action === "enable_all") {
          if (!account.disabled) continue;
          account.disabled = false;
          delete account.pausedFor;
          changed += 1;
          touchedIds.push(account.id);
        } else if (action === "pause_non_default") {
          if (account.disabled || account.id === preferred) continue;
          account.disabled = true;
          dropNextPick(draft, account);
          changed += 1;
          touchedIds.push(account.id);
        }
      }
    });
    if (action === "clear_limits") {
      if (family === "antigravity") {
        for (const id of touchedIds) {
          const usage = this.usage.get(id);
          if (usage)
            this.setUsage(id, { ...usage, windows: usage.windows.filter((window) => window.usedPercent < 100) });
        }
      }
      for (const id of touchedIds) {
        void this.refreshUsage(id, true).catch((error: unknown) => log(`usage refresh for ${id} failed`, error));
      }
    }
    if (changed > 0) {
      this.recordActivity({
        kind: action === "clear_limits" ? "reset" : "switch",
        family,
        accountLabel: `${FAMILY_LABEL[family]} (${changed})`,
        reason:
          action === "clear_limits"
            ? "Cleared family limits"
            : action === "enable_all"
              ? "Enabled all accounts"
              : "Paused non-default accounts",
      });
    }
    const summary = emptySummary();
    const moves =
      changed > 0 && action !== "clear_limits"
        ? await this.answerBy(replyBy, this.reconcile(paseo, null, undefined, new Map(), { summary }), summary)
        : summary;
    return { changed, moves };
  }

  /** Lists recent registry snapshots with label diffs (no secrets/emails). */
  listBackups(): Promise<BackupSummary[]> {
    return this.store.listBackups();
  }

  private assertCanRestoreBackup(current?: StoredState): void {
    if (this.moving.size > 0 || (current && Object.keys(current.moves).length > 0)) {
      throw new Error("Wait for active home moves to finish before restoring a backup.");
    }
    for (const login of this.logins.values()) {
      if (!login.finishedAt || login.saving) {
        throw new Error("Wait for the active sign-in to finish before restoring a backup.");
      }
    }
    if (this.creatingHomes.size > 0) {
      throw new Error("Wait for account setup to finish before restoring a backup.");
    }
    if (this.redeeming.size > 0) {
      throw new Error("Wait for the active limit reset to finish before restoring a backup.");
    }
    if (this.switching.size > 0 || this.reloads.size > 0 || this.pinning > 0) {
      throw new Error("Wait for active account switches to finish before restoring a backup.");
    }
  }

  /** Restores a validated registry snapshot after backing up current state. */
  async restoreBackup(paseo: PaseoApi, name: string): Promise<{ accounts: number }> {
    this.attach(paseo);
    this.assertCanRestoreBackup();
    const restored = await this.store.restoreBackup(name, (current) => this.assertCanRestoreBackup(current));
    this.agentCache = null;
    this.noteAccountHomes(restored);
    void this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
    void this.alignSessions(paseo).catch((error: unknown) => log("aligning agents failed", error));
    console.log(
      logLine(`[Paseo Subscriptions] restored registry snapshot ${name} (${restored.accounts.length} accounts)`),
    );
    return { accounts: restored.accounts.length };
  }

  private assertManualPick(target: StoredAccount, model: string | null | undefined, allowLimited: boolean): void {
    if (!target.signedIn) throw new Error(`${target.label} is signed out. Sign it in first.`);
    if (target.disabled) throw new Error(`${target.label} is disabled. Enable it in Accounts first.`);
    const now = Date.now();
    const usage = this.usage.get(target.id);
    if (quotaCeilingHit(target, usage, now))
      throw new Error(`${target.label} reached its quota maximum. Raise it in Accounts or pick another account.`);
    if (excludesModel(target, model))
      throw new Error(`${target.label} excludes this agent's model. Pick another account or another model.`);
    const limit = modelQuotaLimit(target, now, model, usage);
    if (limit?.scope) throw new Error(limitedModelPick(target.label, limit.scope));
    if (limit)
      throw new Error(`All reported model groups on ${target.label} reached their limits. Pick another account.`);
    if (this.prefs.autoSwitch && !allowLimited && isLimited(target, now)) throw new Error(limitedPick(target.label));
  }

  /**
   * Moves one agent to an account, or back to following the default. With automatic switching on,
   * an account at its limit is refused, since the agent would be moved straight off it. While a
   * switch of the agent is under way, one whose family moves in place moves here once it's done; a
   * thread that would be handed off is refused (`withSwitch`). With `allowLimited`,
   * an account at a provider limit is taken too, and the agent stays on it while it's limited (see
   * `Binding`); a quota maximum still refuses it. Only agents that move in place take the flag.
   */
  async setAgentAccount(
    paseo: PaseoApi,
    agentId: string,
    accountId: string | null,
    options: { allowLimited?: boolean } = {},
  ): Promise<ReopenSummary> {
    const replyBy = performance.now() + REPLY_WAIT_MS;
    const allowLimited = options.allowLimited === true;
    if (allowLimited && !accountId) throw new Error("Name the account to keep the agent on.");
    this.attach(paseo);
    const info = await lookUpAgent(paseo, agentId);
    if (!info) throw new Error("That agent is no longer available.");
    const family = (await this.families.resolve(paseo))[info.provider];
    if (!family) throw new Error(`${info.provider} agents don't use accounts managed by this plugin.`);
    const adapter = this.adapters[family];
    const state = await this.store.read();
    const target = accountId ? findAccount(state, accountId) : defaultAccount(state, family);
    const directMove = accountId !== null || (!adapter.portable && info.hasHistory);
    if (!target || target.family !== family) throw new Error("That account can't be used with this agent.");
    this.noteModel(info);
    const model = this.agentModels.get(agentId);
    if (directMove) this.assertManualPick(target, model, allowLimited);
    else if (!target.signedIn) throw new Error(`${target.label} is signed out. Sign it in first.`);
    const main = family === "claude" ? (this.agentMains.get(agentId) ?? claudeMainOf(info.provider)) : null;
    if (main && accountId && (await this.checkScopeSignIns(main, state)).has(target.id)) {
      throw new Error(
        target.auth === "api"
          ? `${target.label} sends its key over plain http://, and in ${shownPath(main)} it would go through a proxy that could read it.`
          : `${target.label} isn't signed in for ${shownPath(main)} yet. Sign it in for that folder from its card first.`,
      );
    }
    // A thread that can't move in place is handed off to a new agent instead, which a pin past the
    // limit couldn't follow: refused rather than ignored.
    if (allowLimited && !adapter.portable)
      throw new Error(`${FAMILY_LABEL[family]} agents can't be kept on an account past its limit.`);
    const now = Date.now();
    if (!adapter.portable) {
      if (busy(info)) {
        throw new Error("This agent is working right now. Wait for its turn to finish, then switch.");
      }
      if (info.hasHistory) {
        const binding = state.bindings[agentId];
        const current =
          binding && (binding.source === "thread" || binding.newTabOnly)
            ? binding.accountId
            : (state.sessions[agentId]?.accountId ?? binding?.accountId ?? this.runningOn(state, agentId, family));
        // A closed chat's move that still waits: the thread is on the account it came from.
        const cameFrom = !state.sessions[agentId] && binding?.unproven ? threadOn(state, agentId) : undefined;
        if ((cameFrom ?? current) === target.id) {
          if (binding?.unproven && binding.accountId !== target.id)
            await this.withSwitch(agentId, () => this.dropThreadMove(agentId, target));
          return emptySummary();
        }
        if (!HAND_OFF[family]) throw new Error(stays(family, findAccount(state, current)?.label ?? null));
        const account = findAccount(state, cameFrom ?? current);
        const row = {
          family,
          from: account?.label ?? null,
          to: target.label,
          reason: "manual" as const,
          resetsAt: null,
          toFamily: null,
          toProvider: null,
          at: new Date().toISOString(),
          continued: false,
          continuedIn: null,
          detail: null,
        };
        const handoff = this.withSwitch(agentId, async (): Promise<ReopenSummary> => {
          // This pick replaces a move that still waits to leave the same account.
          if (account) await this.dropThreadMove(agentId, account);
          if (
            family === "antigravity" &&
            account &&
            (await this.switchAntigravityInPlace(paseo, agentId, account, target, "user"))
          ) {
            await this.appendRow(paseo, agentId, { ...row, outcome: "switched", sameConversation: true });
            return { ...emptySummary(), reopened: [agentId] };
          }
          const continuation = await this.continueElsewhere(
            paseo,
            agentId,
            target,
            `you moved the work to your ${FAMILY_LABEL[family]} account “${target.label}”`,
            "user",
            undefined,
            accountId && account && this.prefs.codexSameConversation
              ? async () =>
                  (await this.keptSameConversation(paseo, agentId, account, target, row, { reason: "manual" })) === true
              : undefined,
            now,
          );
          if (continuation.agentId === agentId) return { ...emptySummary(), reopened: [agentId] };
          await this.appendRow(paseo, agentId, {
            ...row,
            continued: true,
            continuedIn: continuation,
            outcome: "continued",
          });
          return { ...emptySummary(), continuedIn: continuation };
        });
        if (await settles(handoff, replyBy - performance.now())) return handoff;
        // Creating the other tab outlasts the RPC: it finishes in the background, and says if it can't.
        handoff.catch(async (error: unknown) => {
          log(`could not continue ${agentId} on ${target.label}`, error);
          await this.appendRow(paseo, agentId, {
            ...row,
            outcome: "stayed",
            detail: `Couldn't continue on ${target.label}: ${describe(error)}`,
          });
        });
        return { ...emptySummary(), pending: [agentId] };
      }
    }

    await this.store.update((draft) => {
      if (accountId) {
        const current = findAccount(draft, accountId);
        if (!current || current.family !== family || current.identity !== target.identity)
          throw new Error("The account changed during the switch. Check Accounts and try again.");
        this.assertManualPick(current, model, allowLimited);
        draft.bindings[agentId] = {
          accountId,
          source: adapter.portable ? "user" : "thread",
          at: new Date().toISOString(),
          ...(allowLimited ? { allowLimited: true as const } : {}),
        };
      } else delete draft.bindings[agentId];
    });
    const summary = emptySummary();
    return this.answerBy(replyBy, this.reconcile(paseo, "manual", [agentId], undefined, { summary }), summary);
  }

  async setQuotaCeiling(accountId: string, windowId: string, percent: number): Promise<void> {
    if (!this.usage.get(accountId)?.windows.some((window) => window.id === windowId)) {
      throw new Error("That usage window is no longer available.");
    }
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) throw new Error("That account no longer exists.");
      const ceilings = { ...account.quotaCeilings };
      if (percent === 100) delete ceilings[windowId];
      else ceilings[windowId] = percent;
      if (percent === 100 && !Object.keys(ceilings).length) delete account.quotaCeilings;
      else account.quotaCeilings = ceilings;
    });
    if (this.paseo) void this.alignSessions(this.paseo).catch((error: unknown) => log("aligning agents failed", error));
  }

  async managedUsageAccounts() {
    return (await this.store.read()).accounts
      .filter((a) => a.kind === "managed" && !usesApiKey(a) && a.signedIn && !a.disabled)
      .map((a) => ({ key: a.id, input: a.id, label: a.label, provider: a.family }));
  }

  cachedUsage(id: string) {
    return this.usage.get(id);
  }

  async setPlan(accountId: string, plan: Plan | null) {
    const state = await this.store.read();
    const account = findAccount(state, accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (plan?.kind === "budget" && (account.auth !== "api" || !["claude", "codex"].includes(account.family))) {
      throw new Error("Budgets require a Claude or Codex API account.");
    }
    if (plan?.kind === "renewal" && account.auth !== "subscription") throw new Error("Choose a subscription.");
    const inUse = plan && stoodInBy(state, account);
    if (inUse)
      throw new Error(
        `${account.label} is out of use. Set the date on ${inUse.label}, which has the same subscription.`,
      );
    await this.apiUsage.setPlan(accountId, plan);
    // The account may show the date typed on the entry it's used in place of (see `planOwner`): this one replaces it.
    if (account.auth === "subscription")
      for (const other of accountsOf(state, account.family))
        if (stoodInBy(state, other)?.id === accountId) await this.apiUsage.setPlan(other.id, null);
  }

  async setPriority(
    accountId: string,
    priority?: number | null,
    weight?: number,
    excludedModels?: string[],
  ): Promise<void> {
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) throw new Error("That account no longer exists.");
      if (priority === null) delete account.priority;
      else if (priority !== undefined) account.priority = priority;
      if (excludedModels?.length) account.excludedModels = [...new Set(excludedModels.map((id) => fold(id)))];
      else if (excludedModels) delete account.excludedModels;
      if (weight === 1) delete account.weight;
      else if (weight !== undefined) account.weight = weight;
    });
  }

  async setCodexFastUntil(paseo: PaseoApi, accountId: string, until: string, zone?: string): Promise<void> {
    await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) throw new Error("That account no longer exists.");
      if (account.family !== "codex" || account.auth !== "subscription" || holdsApiKey(account)) {
        throw new Error("Fast mode needs a ChatGPT subscription.");
      }
      if (until && !codexFastLive(until, zone, Date.now()))
        throw new Error("That date has passed. Use today or later.");
      if (until) {
        account.codexFastUntil = until;
        if (zone) account.codexFastZone = zone;
        else delete account.codexFastZone;
      } else {
        delete account.codexFastUntil;
        delete account.codexFastZone;
      }
    });
    this.attach(paseo);
    this.checkCodexSpeed(true);
    if (until)
      void this.refreshUsage(accountId, true).catch((error: unknown) =>
        log("could not refresh ChatGPT usage for Fast mode", error),
      );
  }

  /** The background work a reopen would end, or null if there's none (work the daemon owns doesn't count). */
  private async workingInBackground(
    paseo: PaseoApi,
    info: AgentInfo,
  ): Promise<{ listed: ListedWork[] | null; jobs: BackgroundJob[] } | null> {
    if (!hasBackgroundWork(info)) return null;
    const listed = await workAReopenEnds(paseo, info.id);
    if (listed !== null && listed.length === 0) return null;
    return { listed, jobs: describeWork(listed, info.backgroundWork) };
  }

  /**
   * Moves one unpinned, movable live agent between turns to an eligible subscription `accountId`
   * before its current account hits a limit (binding `auto`, same guards as limit failover; requires
   * auto-switch on).
   *
   * Writes nothing until the move can run now: running turns/background work return `waiting`, and
   * failed reloads restore the binding. Answers within `REPLY_WAIT_MS` (else returns `pending` and
   * finishes in background).
   */
  async moveBeforeLimit(
    paseo: PaseoApi,
    agentId: string,
    accountId: string,
    options: { stopBackgroundWork?: boolean } = {},
  ): Promise<MoveBeforeLimitResult> {
    const replyBy = performance.now() + REPLY_WAIT_MS;
    this.attach(paseo);
    const stopWork = options.stopBackgroundWork === true;
    let liveOn: string | null = null;
    const reply = (
      outcome: MoveBeforeLimitResult["outcome"],
      reason: MoveBeforeLimitReason | null,
      detail: string | null,
      more: Partial<MoveBeforeLimitResult> = {},
    ): MoveBeforeLimitResult => ({
      outcome,
      reason,
      retryable: RETRYABLE_MOVE_REASONS.has(reason),
      accountId: liveOn,
      detail,
      waitingFor: null,
      backgroundWork: [],
      stopped: [],
      ...more,
    });
    const waitTurn = (stopped: BackgroundJob[] = []) =>
      reply("waiting", "busy_turn", "It's in a turn. Ask again once it ends.", { waitingFor: "turn", stopped });
    const waitWork = (jobs: BackgroundJob[], stopped: BackgroundJob[] = []) =>
      reply(
        "waiting",
        "background_work",
        "It has background work running. Ask again once it ends, or with stopBackgroundWork.",
        { waitingFor: "background", backgroundWork: jobs, stopped },
      );

    if (!this.prefs.autoSwitch) return reply("refused", "auto_switch_off", "Automatic switching is off.");
    const info = await agentInfo(paseo, agentId);
    if (!info || info.archived || info.status === "closed")
      return reply("refused", "not_open", "The agent isn't open.");
    const family = (await this.families.resolve(paseo))[info.provider];
    if (!family || !this.adapters[family].portable)
      return reply("refused", "unsupported_provider", "This agent's conversation can't change accounts in place.");
    const state = await this.store.read();
    const current = this.runningOn(state, agentId, family);
    liveOn = current ?? null;
    // A user-pinned agent stays put, so the move is refused before anything of its is stopped.
    if (state.bindings[agentId]?.source === "user")
      return reply("refused", "user_pinned", "It stays on the account picked for it.");
    const target = findAccount(state, accountId);
    const now = Date.now();
    // A limit of one model's window rules an account out only for agents on that model.
    await settles(this.modelOf(paseo, agentId), 3_000);
    // Only where routing could move the agent by itself: no API key or paid stand-in, under every quota maximum.
    if (
      !target ||
      target.family !== family ||
      !canStandIn(target, now, this.agentModels.get(agentId), this.usage.get(target.id)) ||
      isPaidStandIn(target, this.prefs.paidApiFallback)
    ) {
      return reply("refused", "ineligible_target", "That account can't take it now.");
    }
    if (current === target.id) return reply("already", null, null);
    const main = family === "claude" ? (this.agentMains.get(agentId) ?? claudeMainOf(info.provider)) : null;
    if (main && (await this.checkScopeSignIns(main, state)).has(target.id)) {
      return reply("refused", "ineligible_target", `${target.label} isn't signed in for ${shownPath(main)}.`);
    }
    if (busy(info)) return waitTurn();
    let work = await this.workingInBackground(paseo, info);
    if (work && !stopWork) return waitWork(work.jobs);
    if (!this.switchGuard.allows(agentId, now))
      return reply("refused", "switch_guard", "It changed accounts too often just now.");
    const release = this.tryClaim(agentId);
    if (!release) return reply("refused", "in_progress", "It's changing accounts already.");
    let handedOff = false;
    try {
      // Stop what Paseo can stop, within the time left to answer; the reload ends the rest.
      const stopped: BackgroundJob[] = [];
      const { backgroundWork } = paseo.agents.ref(agentId);
      for (const item of work?.listed ?? []) {
        if (!item.canStop) continue;
        const left = replyBy - performance.now() - RELOAD_RESERVE_MS;
        if (left <= 0) break;
        const done = await backgroundWork.stop(item, { timeout: Math.min(STOP_WORK_MS, left) }).then(
          () => true,
          (error: unknown) => {
            log(`stopping background work of ${agentId} failed`, error);
            return false;
          },
        );
        if (done) stopped.push(describeJob(item));
      }
      // Stopping takes a while: a turn may have started, or new work, which the reload would cut short.
      const fresh = await agentInfo(paseo, agentId);
      if (!fresh || fresh.archived || fresh.status === "closed")
        return reply("refused", "not_open", "The agent isn't open.", { stopped });
      if (busy(fresh)) return waitTurn(stopped);
      work = await this.workingInBackground(paseo, fresh);
      const unstoppable = (work?.listed ?? []).filter((item) => !item.canStop);
      // Left running: work it couldn't stop in time, or new work. Work Paseo can't stop is ended by the reload.
      if (work && (!stopWork || (work.listed !== null && work.listed.length > unstoppable.length))) {
        return waitWork(work.jobs, stopped);
      }
      const ended = [...stopped, ...(work ? (work.listed === null ? work.jobs : unstoppable.map(describeJob)) : [])];

      const seen = state.bindings[agentId];
      let wrote: Binding | undefined;
      await this.store.update((draft) => {
        if (!sameBinding(draft.bindings[agentId], seen)) return;
        wrote = { accountId: target.id, source: "auto", at: new Date().toISOString() };
        draft.bindings[agentId] = wrote;
      });
      if (!wrote) {
        const picked = (await this.store.read()).bindings[agentId]?.source === "user";
        return picked
          ? reply("refused", "user_pinned", "It stays on the account picked for it.", { stopped })
          : reply("refused", "in_progress", "It's changing accounts already.", { stopped });
      }
      const pinned = wrote;
      /** Puts the binding back as it was, unless something else changed it since. */
      const restore = async () => {
        await this.store.update((draft) => {
          if (!sameBinding(draft.bindings[agentId], pinned)) return;
          if (seen) draft.bindings[agentId] = seen;
          else delete draft.bindings[agentId];
        });
      };
      const row: SwitchRow = {
        family,
        from: findAccount(state, current)?.label ?? null,
        to: target.label,
        reason: "near_limit",
        resetsAt: null,
        ...NOT_CONTINUED,
        outcome: "switched",
        detail:
          ended.length > 0
            ? `${ended.length === 1 ? "Its background job was" : `Its ${ended.length} background jobs were`} stopped to move it.`
            : null,
        at: new Date(now).toISOString(),
      };
      const hadDeferred = this.deferred.has(agentId);
      const move = (async (): Promise<MoveBeforeLimitResult> => {
        try {
          // Background work was dealt with above; a turn that starts now still holds the reload back.
          const result = await this.reopenAgent(paseo, agentId, { unattended: !stopWork });
          const after = await this.store.read();
          liveOn = this.runningOn(after, agentId, family) ?? liveOn;
          if (result.outcome === "deferred") {
            // Nothing is left waiting: the caller asks again.
            if (!hadDeferred) this.deferred.delete(agentId);
            await restore();
            const latest = await agentInfo(paseo, agentId);
            const left = latest && !busy(latest) ? await this.workingInBackground(paseo, latest) : null;
            return left ? waitWork(left.jobs, stopped) : waitTurn(stopped);
          }
          if (result.outcome === "reopened" && liveOn === current) {
            // Routing kept it where it was: the account couldn't take it by the time it reopened.
            await restore();
            return reply(
              "refused",
              "ineligible_target",
              `${target.label} couldn't take it by then, so it stayed where it was.`,
              { stopped: ended },
            );
          }
          if (result.outcome === "reopened") {
            // Counted once it has changed accounts, wherever it landed.
            this.switchGuard.note(agentId, Date.now());
            this.notePlacement(liveOn ?? target.id, Date.now());
            await this.appendRow(paseo, agentId, await this.landed(row, agentId));
            if (liveOn === target.id) return reply("moved", null, null, { stopped: ended });
            const there = findAccount(after, liveOn)?.label ?? liveOn;
            return reply(
              "refused",
              "landed_elsewhere",
              `It reopened on ${there ?? "another account"} instead: ${target.label} couldn't take it by then.`,
              { stopped: ended },
            );
          }
          if (result.outcome === "failed" && result.timedOut) {
            // The reload may yet open: the binding stays, and the row says the move is still to come.
            await this.noteOutcome(paseo, agentId, row, result);
            return reply(
              "pending",
              null,
              "The reload is taking a while. The agent's timeline and subscriptions.state say where it lands.",
              { stopped: ended },
            );
          }
          await restore();
          if (result.outcome === "failed")
            return reply("refused", "reload_failed", `It couldn't be reopened on that account: ${result.error}`, {
              stopped,
            });
          return reply("refused", "not_open", "The agent isn't open.", { stopped });
        } finally {
          release();
        }
      })();
      handedOff = true;
      if (await settles(move, replyBy - performance.now())) return move;
      move.catch((error: unknown) => log(`moving ${agentId} before the limit failed`, error));
      return reply(
        "pending",
        null,
        "It's still moving. The agent's timeline and subscriptions.state say where it lands.",
        { stopped: ended },
      );
    } finally {
      if (!handedOff) release();
    }
  }

  async rename(accountId: string, label: string): Promise<void> {
    const state = await this.store.update((draft) => {
      const account = findAccount(draft, accountId);
      if (!account) return;
      account.label = nfc(label);
      account.autoLabel = false;
    });
    if (!findAccount(state, accountId)) throw new Error("That account no longer exists.");
    // A Pi account's script is named after it.
    await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
  }

  /** Conversations on non-portable providers that keep `account` from being removed. */
  private async heldOn(
    paseo: PaseoApi,
    state: StoredState,
    account: StoredAccount,
    listed?: readonly AgentInfo[],
  ): Promise<AgentInfo[]> {
    if (this.adapters[account.family].portable) return [];
    const families = await this.families.resolve(paseo);
    const matches = (agent: { id: string; provider: string; archived: boolean; hasHistory: boolean }) =>
      !agent.archived &&
      families[agent.provider] === account.family &&
      agent.hasHistory &&
      [state.bindings[agent.id]?.accountId, state.sessions[agent.id]?.accountId].includes(account.id);
    if (listed) return listed.filter(matches);
    return matchingAgents(paseo, (agent) =>
      matches({
        id: agent.id,
        provider: agent.provider,
        archived: Boolean(agent.archivedAt),
        hasHistory: Boolean(agent.lastUserMessageAt),
      }),
    );
  }

  /** Conversations keeping `accountId` from being removed, for the Remove dialog. */
  async heldConversations(
    paseo: PaseoApi,
    accountId: string,
  ): Promise<Array<{ agentId: string; title: string | null }>> {
    this.attach(paseo);
    const state = await this.store.read();
    const account = findAccount(state, accountId);
    if (!account) throw new Error("That account no longer exists.");
    return (await this.heldOn(paseo, state, account)).map((agent) => ({ agentId: agent.id, title: agent.title }));
  }

  /** Archives idle requested conversations holding `account` (sub-agents first, bounded by `ARCHIVE_WAIT_MS`). */
  private async archiveHeld(
    paseo: PaseoApi,
    account: StoredAccount,
    wanted: ReadonlySet<string>,
    leftAlone: Map<string, string>,
  ): Promise<string[]> {
    const until = Date.now() + 12_000;
    const all = await matchingAgents(paseo, () => true);
    const remaining = new Map(
      (await this.heldOn(paseo, await this.store.read(), account, all))
        .filter((agent) => wanted.has(agent.id))
        .map((agent) => [agent.id, agent]),
    );
    const children = new Map<string, string[]>();
    for (const agent of all) {
      if (!agent.archived && agent.parentId && agent.parentId !== agent.id)
        children.set(agent.parentId, [...(children.get(agent.parentId) ?? []), agent.id]);
    }
    const archived: string[] = [];
    const gone = new Set<string>();
    const open = (agentId: string) => (children.get(agentId) ?? []).filter((child) => !gone.has(child));
    const archiveOne = async (agentId: string): Promise<void> => {
      remaining.delete(agentId);
      try {
        const latest = await findAgent(paseo, agentId);
        if (latest === undefined) {
          leftAlone.set(agentId, "Paseo couldn't say what it's doing just now");
          return;
        }
        if (latest === null || latest.archived) {
          gone.add(agentId);
          return;
        }
        const why = atWork(latest);
        if (why) {
          leftAlone.set(agentId, why);
          return;
        }
        await paseo.agents.ref(agentId).archive();
        archived.push(agentId);
        gone.add(agentId);
      } catch (error) {
        leftAlone.set(agentId, `it couldn't be archived (${describe(error).replace(/\.$/, "")})`);
      }
    };
    for (const agent of remaining.values()) {
      const why = atWork(agent);
      if (why) {
        leftAlone.set(agent.id, why);
        remaining.delete(agent.id);
      }
    }
    let late = false;
    while (remaining.size > 0 && !late) {
      const blocked = [...remaining.keys()].filter((agentId) => open(agentId).some((child) => !remaining.has(child)));
      for (const agentId of blocked) {
        leftAlone.set(agentId, SUBAGENTS_OPEN);
        remaining.delete(agentId);
      }
      if (blocked.length > 0) continue;
      const readyIds = [...remaining.keys()].filter((agentId) => open(agentId).length === 0);
      if (readyIds.length === 0) {
        for (const agentId of remaining.keys()) leftAlone.set(agentId, SUBAGENTS_OPEN);
        break;
      }
      for (let start = 0; start < readyIds.length && !late; start += 8) {
        late = Date.now() >= until;
        if (!late) await Promise.all(readyIds.slice(start, start + 8).map(archiveOne));
      }
    }
    if (archived.length > 0)
      console.log(
        logLine(
          `[Paseo Subscriptions] archived ${archived.length} conversation(s) that kept ${account.label} from being removed`,
        ),
      );
    return archived;
  }

  /** Removes an account. Moving its agents can outlast the RPC: see `answerBy`. */
  async remove(
    paseo: PaseoApi,
    accountId: string,
    signOut = false,
    archive: readonly string[] = [],
  ): Promise<{ affected: number; moves: ReopenSummary; archived: number }> {
    const replyBy = performance.now() + REPLY_WAIT_MS;
    this.attach(paseo);
    let state = await this.store.read();
    const account = findAccount(state, accountId);
    if (!account) throw new Error("That account no longer exists.");
    if (account.kind === "main") {
      throw new Error(
        "Your CLI login can't be removed here. Sign out with `claude auth logout`, `codex logout`, `grok logout`, `muse logout`, Antigravity's /logout, or Pi's /logout instead.",
      );
    }
    const portable = this.adapters[account.family].portable;
    let archived: string[] = [];
    if (!portable) {
      const leftAlone = new Map<string, string>();
      if (archive.length > 0) {
        archived = await this.archiveHeld(paseo, account, new Set(archive), leftAlone);
        state = await this.store.read();
      }
      const held = await this.heldOn(paseo, state, account);
      if (held.length > 0) throw new Error(heldRefusal(account, held, archived.length, leftAlone));
      const returning = await matchingAgents(
        paseo,
        (agent) => state.bindings[agent.id]?.unproven?.fromAccountId === accountId,
      );
      if (returning.length > 0) {
        const one = returning.length === 1;
        throw new Error(
          `${returning.length} ${FAMILY_LABEL[account.family]} conversation${one ? "" : "s"} moved off ${account.label} and may have to come back, since no turn has finished on the new account yet:\n${agentLines(returning)}\nSend ${
            one ? "it" : "each"
          } a message, or archive ${one ? "it" : "them"}, then remove ${account.label}.`,
        );
      }
    }
    // A home kept outside the plugin's `homes/` (where added Claude and Pi accounts are kept) is the
    // user's: removing its account only takes it out of Paseo Subscriptions, and its folder, sign-in or key and
    // script stay. Asked to, it's signed out too, once nothing runs on it. A Pi or Claude API account's
    // sign-in is the key in its folder, which stays, so there's nothing to sign out.
    const { home } = account;
    const kept = home !== null && !(await isOwnHome(home));
    const signsOut =
      kept && signOut && account.family !== "pi" && account.auth !== "api" && !(await reachesCliHome(home));
    let affected: string[] = [];
    let heirId: string | undefined;
    // A move with neither folder left can't be finished.
    const move = state.moves[accountId];
    const lost =
      move && !(await Promise.all([move.from, move.to].map((path) => lstat(path).catch(() => null)))).some(Boolean);
    await this.store.update((draft) => {
      const removed = findAccount(draft, accountId);
      if (!removed) throw new Error("That account no longer exists.");
      if (lost) delete draft.moves[accountId];
      if (this.moving.has(accountId) || draft.moves[accountId])
        throw new Error(`${removed.label}'s folder is being moved. Its card shows when the move is done.`);
      if (removed.home !== home) throw new Error(`${removed.label}'s folder just moved. Try removing it again.`);
      const sessions = Object.entries(draft.sessions).filter(([, session]) => session.accountId === accountId);
      if (!portable) {
        // The agent scan used the earlier registry. A new session or pin needs a fresh scan.
        const opened = sessions.some(([id, session]) => {
          const before = state.sessions[id];
          return before?.accountId !== accountId || before.openedAt !== session.openedAt;
        });
        const pinned = Object.entries(draft.bindings).some(
          ([id, binding]) => binding.accountId === accountId && state.bindings[id]?.accountId !== accountId,
        );
        if (opened || pinned)
          throw new Error(`An agent just opened or switched to ${removed.label}. Try removing it again.`);
      }
      const archivedSet = new Set(archived);
      affected = sessions.map(([agentId]) => agentId).filter((agentId) => !archivedSet.has(agentId));
      const peer = subscriptionLoginPeer(draft, removed);
      if (peer?.kind === "main" && peer.signedIn && peer.disabled && peer.pausedFor === removed.id) {
        peer.disabled = false;
        preferSubscriptionLogin(draft, peer, removed, this.adapters[peer.family].portable);
      }
      const heir = removed.pendingReset && sameSubscription(draft, removed).find((slot) => !slot.pendingReset);
      if (heir) heir.pendingReset = removed.pendingReset;
      draft.accounts = draft.accounts.filter((entry) => entry.id !== accountId);
      for (const entry of draft.accounts) {
        if (entry.pausedFor !== accountId || holdsApiKey(entry)) continue;
        delete entry.pausedFor;
        entry.disabled = false;
      }
      resumeKeyLogins(draft, removed.family);
      // A hidden CLI login comes back once nothing is left to stand in for it.
      const cli = mainAccount(draft, removed.family);
      if (cli && draft.pausedCliLogins?.includes(cli.id) && !this.replacement(draft, cli)) {
        cli.disabled = false;
        draft.pausedCliLogins = draft.pausedCliLogins.filter((id) => id !== cli.id);
      }
      if (account.home && (!kept || signsOut)) {
        draft.cleanup[account.home] = {
          family: account.family,
          accountId,
          why: "removed",
          at: new Date().toISOString(),
          ...(signsOut ? { signOutOnly: true } : {}),
        };
      }
      for (const [agentId, binding] of Object.entries(draft.bindings)) {
        const back = binding.unproven;
        // A thread moved here that no turn showed it can be read on goes back to where it can.
        if (binding.accountId === accountId && back && findAccount(draft, back.fromAccountId))
          applyThreadPin(draft, agentId, { binding: back.previousBinding, members: back.members });
        else if (binding.accountId === accountId) delete draft.bindings[agentId];
        else if (back?.fromAccountId === accountId) delete binding.unproven;
        else if (back?.ranOn === accountId) delete back.ranOn;
      }
      dropNextPick(draft, account);
      this.pauseCliLogins(draft);
      // The CLI login is the default again, or the account in use instead of it.
      if (draft.defaults[account.family] === accountId)
        draft.defaults[account.family] = (cli?.disabled && stoodInBy(draft, cli)?.id) || null;
      heirId = planHeir(draft, removed);
    });
    this.egressProbes.delete(accountId);
    this.egressCheckedAt.delete(accountId);
    this.egress.delete(accountId);
    // A sign-in into it that's still going would otherwise add it back when it finishes.
    for (const login of this.logins.values()) {
      if (login.accountId === accountId && !login.finishedAt) await this.cancelLogin(login.id);
    }
    this.clearReadings(accountId);
    this.identitySeq.delete(accountId);
    this.identityChecks.delete(accountId);
    this.identityCheckedAt.delete(accountId);
    this.activeAt.delete(accountId);
    this.routedAt.delete(accountId);
    this.moved.delete(accountId);
    this.staying.delete(accountId);
    this.moveNotes.delete(accountId);
    this.placements.delete(accountId);
    await this.apiUsage
      .forget(accountId, heirId)
      .catch((error: unknown) => log(`could not forget ${account.label}'s token counts`, error));
    if (account.home && kept) {
      const what = signsOut
        ? "it's signed out once nothing runs on it, and its files and script stay"
        : "its files and script stay";
      console.log(
        logLine(
          `[Paseo Subscriptions] removed ${account.label} from Paseo Subscriptions only: ${shownPath(account.home)} isn't a folder Paseo Subscriptions made in ${shownPath(homesDir())}; ${what}`,
        ),
      );
    }
    // Its script is released rather than deleted when its home stays (see writeLaunchers).
    await this.refreshLaunchers(account.home && !kept ? [account.home] : []).catch((error: unknown) =>
      log("could not write the shell launchers", error),
    );
    // Idle agents move now and busy ones after their turn. The home is signed out and deleted by the
    // cleanup pass only once nothing runs on it any more.
    const summary = emptySummary();
    const moves = await this.answerBy(
      replyBy,
      this.reconcile(paseo, "removed", affected, new Map([[account.id, account.label]]), { summary }),
      summary,
    );
    void this.cleanUpHomes(paseo).catch((error: unknown) => log("cleanup failed", error));
    return { affected: affected.length, moves, archived: archived.length };
  }

  // ------------------------------------------------------------------ Azure OpenAI accounts

  /**
   * Makes the home of an account being added with `make`, which fills it and registers the account
   * (taking the home off the cleanup list), and returns the account's ID: its home's folder name. The
   * home is on that list until then, so one left half made goes even after a restart.
   */
  private async withNewHome(family: Family, make: (id: string, home: string) => Promise<void>): Promise<string> {
    const id = `${family}-${this.mintedId()}`;
    const home = join(homesDir(), id);
    this.creatingHomes.add(home);
    try {
      await this.store.update((draft) => {
        draft.cleanup[home] = { family, accountId: id, why: "unfinished", at: new Date().toISOString() };
      });
      await make(id, home);
      return id;
    } catch (error) {
      const removed = await removeHome(home).catch((failure: unknown) => {
        log(`could not delete the half-made home ${shownPath(home)}; the cleanup pass tries again`, failure);
        return false;
      });
      if (removed)
        await this.store
          .update((draft) => void delete draft.cleanup[home])
          .catch((failure: unknown) =>
            log(`could not clear ${shownPath(home)} from the cleanup list; it stays there for a later pass`, failure),
          );
      throw error;
    } finally {
      this.creatingHomes.delete(home);
    }
  }

  /**
   * Adds an Azure OpenAI account under ChatGPT (Codex): an endpoint and an API key, checked against
   * the endpoint first. A refused key (401/403) isn't saved; when the endpoint can't be reached the
   * account is saved anyway and `warning` says so. The key goes only to the home's `azure.json`, and
   * the account is marked `provider: "azure"`.
   */
  async addAzureAccount(input: {
    label: string;
    endpoint: string;
    key: string;
  }): Promise<{ accountId: string; warning: string | null }> {
    const endpoint = normalizeAzureEndpoint(input.endpoint);
    const key = input.key.trim();
    if (!key) throw new Error("Enter the API key.");
    const identity = azureIdentity(endpoint, key);
    const takenBy = (label: string) => `That key and endpoint are already added as “${label}”.`;
    refuseTwin(await this.store.read(), "codex", identity, takenBy);
    const check = await checkAzureKey(endpoint, key);
    if (!check.ok && check.fatal) throw new Error(check.message);

    const id = await this.withNewHome("codex", async (id, home) => {
      await writeAzureAccount(home, { endpoint, key, prices: {} });
      await this.adapters.codex.prepareHome(home);
      await this.accountSettings.run(() =>
        this.store.update((draft) => {
          refuseTwin(draft, "codex", identity, takenBy);
          const account = newAccount({ id, family: "codex", kind: "managed", home, auth: "api", provider: "azure" });
          account.label = nfc(input.label.trim());
          account.autoLabel = false;
          account.identity = identity;
          account.plan = "Azure OpenAI";
          draft.accounts.push(account);
          delete draft.cleanup[home];
        }),
      );
    });
    console.log(
      logLine(
        `[Paseo Subscriptions] added Azure OpenAI account ${input.label.trim()} (${new URL(endpoint).host})${check.ok ? "" : "; its key couldn't be checked"}`,
      ),
    );
    return { accountId: id, warning: check.ok ? null : `Saved, but the key couldn't be checked: ${check.message}` };
  }

  /**
   * Changes an Azure account's endpoint, key (empty keeps it) or price table. A new key or endpoint is
   * checked as when adding one; a kept key only goes to a new endpoint when it's typed again.
   */
  async updateAzureAccount(
    accountId: string,
    input: { endpoint?: string; key?: string; prices?: Record<string, ApiPrice> },
  ): Promise<{ warning: string | null }> {
    return this.onAccount(accountId, async (account) => {
      if (!account?.home) throw new Error("That account no longer exists.");
      if (!isAzureAccount(account)) throw new Error(`${account.label} isn't an Azure OpenAI account.`);
      const home = account.home;
      const current = await readAzureAccount(home);
      const endpoint = input.endpoint?.trim() ? normalizeAzureEndpoint(input.endpoint) : current.endpoint;
      const typed = input.key?.trim() || null;
      if (!typed && endpoint !== current.endpoint)
        throw new Error("Enter the key again to use it with a different endpoint.");
      const key = typed ?? current.key;
      const changed = typed !== null || endpoint !== current.endpoint;
      const identity = azureIdentity(endpoint, key);
      const refuseDuplicate = (state: StoredState) =>
        refuseTwin(
          state,
          "codex",
          identity,
          (label) => `That key and endpoint are already added as “${label}”.`,
          accountId,
        );
      let warning: string | null = null;
      if (changed) {
        refuseDuplicate(await this.store.read());
        const check = await checkAzureKey(endpoint, key);
        if (!check.ok && check.fatal) throw new Error(check.message);
        if (!check.ok) warning = `Saved, but the key couldn't be checked: ${check.message}`;
      }
      await this.accountSettings.run(async () => {
        // Asked again with the lock held: another account may have been given this key during the check.
        if (changed) refuseDuplicate(await this.store.read());
        if (!(await this.stillHas(account)())) throw new Error("That account no longer exists.");
        // So may this one: its other settings stay as they are now, and a key checked with older ones isn't saved.
        const latest = await readAzureAccount(home);
        const same = latest.key === current.key && latest.endpoint === current.endpoint;
        if (changed && !same) throw new Error(changedMeanwhile(account.label));
        await writeAzureAccount(home, {
          ...(changed ? { endpoint, key } : { endpoint: latest.endpoint, key: latest.key }),
          prices: input.prices ? trimPrices(input.prices) : latest.prices,
        });
        if (!same) return;
        await this.store.update((draft) => {
          const target = findAccount(draft, accountId);
          if (!target) return;
          // Another key's or endpoint's limits aren't this one's.
          if (target.identity !== identity) liftLimits(target);
          target.identity = identity;
          // A new key or endpoint clears an earlier refusal.
          if (changed) {
            target.signedIn = true;
            target.apiError = null;
          }
        });
      });
      console.log(
        logLine(
          `[Paseo Subscriptions] updated ${account.label}'s Azure settings (endpoint ${endpoint}, key …${keyHint(key)})`,
        ),
      );
      await this.adapters.codex
        .prepareHome(home)
        .catch((error: unknown) => log(`could not refresh the home of ${account.label}`, error));
      return { warning };
    });
  }

  /**
   * Counts the tokens an agent's turn on an Azure account used, from its Codex thread's rollout file
   * (the last `token_count` event's running total, minus what was counted before). Codex writes it
   * as the turn goes, so this waits a moment after the turn ends. A turn whose file can't be found, or
   * that completed without a count in it, is noted as uncounted, so the card says its totals are short.
   */
  private async countAzureTurn(
    paseo: PaseoApi,
    agentId: string,
    accountId: string,
    outcome: TurnEnded["outcome"]["kind"],
    turnKey: string,
  ): Promise<void> {
    await delay(1_500);
    const account = await this.accountForUsage(accountId);
    if (!account) return;
    const agent = await this.turnSession(paseo, agentId);
    let found = false;
    for (const threadId of agent.ids) {
      const { home } = account;
      const path = (home ? await findRollout(threadId, join(home, "sessions")) : null) ?? (await findRollout(threadId));
      if (!path) continue;
      found = true;
      const reading = await readRollout(path);
      if (!reading) continue;
      if (!(await this.accountForUsage(accountId))) return;
      await this.apiUsage.countThread(accountId, threadId, reading, agent.model ?? "unknown");
      return;
    }
    // A first turn refused or stopped before any answer used no tokens.
    if (found && outcome !== "completed") return;
    await this.noteUncounted(accountId, agentId, turnKey);
  }

  /** What to look an agent's session file up by, and the model it runs. */
  private async turnSession(paseo: PaseoApi, agentId: string): Promise<{ ids: Set<string>; model: string | null }> {
    const agent = await snapshot(paseo, agentId).catch((error: unknown) => {
      // The turn is then noted as uncounted: say why, or a host outage reads as a missing count.
      log(`could not read ${agentId} to count its turn's tokens`, error);
      return undefined;
    });
    const ids = [agent?.persistence?.nativeHandle, agent?.persistence?.sessionId].filter((id) => !!id);
    return { ids: new Set(ids as string[]), model: agent?.model ?? null };
  }

  /** Notes a turn without a token count, so the card says its totals are short. */
  private async noteUncounted(accountId: string, agentId: string, turnKey: string): Promise<void> {
    if (!(await this.accountForUsage(accountId)) || !(await this.apiUsage.noteUncounted(accountId, turnKey))) return;
    console.log(
      logLine(`[Paseo Subscriptions] found no token count for ${agentId}'s last turn, so its tokens aren't counted`),
    );
  }

  // ------------------------------------------------------------------ AWS Bedrock accounts

  /**
   * The region the host's own AWS setup names, to fill in the Bedrock form. Only the form asks, when it
   * opens: on a host that isn't an EC2 instance the metadata service never answers, so this is never
   * looked up at startup or for the state view (see `detectHostRegion`).
   */
  async detectBedrockRegion(): Promise<{ region: string | null; source: RegionSource | null }> {
    return this.aws.detectRegion().catch(() => ({ region: null, source: null }));
  }

  /**
   * Adds an AWS Bedrock account under Claude: a region, where its AWS credentials come from (the host's
   * own default chain, a named profile, or an access key kept in its home), and optional model
   * overrides. The credentials are checked first (see `checkBedrock`): refused ones aren't saved, and
   * `warning` says when they couldn't be checked. Secrets go only to the home's `bedrock.json`, and
   * the account is marked `provider: "bedrock"`.
   */
  async addBedrockAccount(
    input: BedrockInput & { label: string; shareSessions?: boolean },
  ): Promise<{ accountId: string; warning: string | null }> {
    const account = bedrockFromInput(input, null);
    const identity = bedrockIdentity(account);
    const takenBy = (label: string) => `Those AWS credentials in ${account.region} are already added as “${label}”.`;
    refuseTwin(await this.store.read(), "claude", identity, takenBy);
    const check = await this.aws.check(account);
    if (!check.ok && check.fatal) throw new Error(check.message);

    const id = await this.withNewHome("claude", async (id, home) => {
      await writeBedrockAccount(home, account);
      await this.adapters.claude.prepareHome(home);
      if (input.shareSessions) await this.adapters.claude.shareSessions?.(home, true);
      await this.accountSettings.run(() =>
        this.store.update((draft) => {
          refuseTwin(draft, "claude", identity, takenBy);
          const stored = newAccount({ id, family: "claude", kind: "managed", home, auth: "api", provider: "bedrock" });
          stored.label = nfc(input.label.trim());
          stored.autoLabel = false;
          stored.identity = identity;
          stored.plan = "AWS Bedrock";
          draft.accounts.push(stored);
          delete draft.cleanup[home];
        }),
      );
    });
    console.log(
      logLine(
        `[Paseo Subscriptions] added AWS Bedrock account ${input.label.trim()} (${account.region}, ${account.source} credentials)${check.ok ? "" : "; its credentials couldn't be checked"}`,
      ),
    );
    return { accountId: id, warning: check.ok ? null : `Saved, but ${lowerFirst(check.message)}` };
  }

  /**
   * Changes a Bedrock account's region, credentials (an access key's secret left empty keeps it, for
   * the same key ID), model overrides or price table. Changed credentials or region are checked as when
   * adding, and its `settings.json` is remade at once. Saving a refused account checks it even when
   * nothing changed, since credentials outside Paseo Subscriptions may work again (after an
   * `aws sso login`, say); a change to its prices alone doesn't.
   */
  async updateBedrockAccount(
    accountId: string,
    input: Partial<BedrockInput> & { prices?: Record<string, ApiPrice> },
  ): Promise<{ warning: string | null }> {
    return this.onAccount(accountId, async (stored) => {
      if (!stored?.home) throw new Error("That account no longer exists.");
      if (!isBedrockAccount(stored)) throw new Error(`${stored.label} isn't an AWS Bedrock account.`);
      const home = stored.home;
      const current = await readBedrockAccount(home);
      const source = input.source ?? current.source;
      const account = bedrockFromInput(
        {
          region: input.region ?? current.region,
          source,
          profile: input.profile ?? current.profile ?? undefined,
          // The stored key ID is only shown by its hint, so an empty one keeps it.
          accessKeyId:
            input.accessKeyId?.trim() || (current.source === "keys" ? (current.accessKeyId ?? undefined) : undefined),
          secretAccessKey: input.secretAccessKey,
          sessionToken: input.sessionToken,
          models: input.models ?? current.models,
        },
        current,
      );
      if (input.prices) account.prices = trimPrices(input.prices);
      const identity = bedrockIdentity(account);
      const credentialsChanged =
        identity !== stored.identity ||
        identity !== bedrockIdentity(current) ||
        account.secretAccessKey !== current.secretAccessKey ||
        account.sessionToken !== current.sessionToken;
      const modelsChanged = !isDeepStrictEqual(account.models, current.models);
      const retried = !stored.signedIn && (modelsChanged || isDeepStrictEqual(account.prices, current.prices));
      const refuseDuplicate = (state: StoredState) =>
        refuseTwin(
          state,
          "claude",
          identity,
          (label) => `Those AWS credentials in ${account.region} are already added as “${label}”.`,
          accountId,
        );
      let warning: string | null = null;
      if (credentialsChanged || retried) {
        refuseDuplicate(await this.store.read());
        const check = await this.aws.check(account);
        if (!check.ok && check.fatal) throw new Error(check.message);
        if (!check.ok) warning = `Saved, but ${lowerFirst(check.message)}`;
      }
      const settingsChanged = credentialsChanged || retried || modelsChanged;
      await this.accountSettings.run(async () => {
        // Asked again with the lock held: another account may have been given these during the check.
        if (credentialsChanged) refuseDuplicate(await this.store.read());
        if (!(await this.stillHas(stored)())) throw new Error("That account no longer exists.");
        // As for Azure: what wasn't typed stays as it is now, and credentials checked with older ones aren't saved.
        const latest = await readBedrockAccount(home);
        const same = isDeepStrictEqual(bedrockCredentials(latest), bedrockCredentials(current));
        if ((credentialsChanged || retried) && !same) throw new Error(changedMeanwhile(stored.label));
        await writeBedrockAccount(home, {
          ...(same ? account : latest),
          models: input.models ? account.models : latest.models,
          prices: input.prices ? account.prices : latest.prices,
        });
        forgetSyncs();
        if (!settingsChanged || !same) return;
        await this.store.update((draft) => {
          const target = findAccount(draft, accountId);
          if (!target) return;
          // Another key's or region's limits aren't this one's.
          if (target.identity !== identity) liftLimits(target);
          target.identity = identity;
          // New or rechecked credentials, a new region or new models clear an earlier refusal.
          target.signedIn = true;
          target.apiError = null;
        });
      });
      if (!settingsChanged) return { warning };
      console.log(
        logLine(
          `[Paseo Subscriptions] updated ${stored.label}'s Bedrock settings (region ${account.region}, source ${account.source})`,
        ),
      );
      // Its settings.json follows bedrock.json (see bedrockSettings): remade now, not at the next sync.
      await prepareClaudeHome(home, true, this.stillHas(stored)).catch((error: unknown) =>
        log(`could not refresh the home of ${stored.label}`, error),
      );
      return { warning };
    });
  }

  /**
   * Counts the tokens an agent's turn on a Bedrock account used, its subagents' included, from its
   * Claude Code session files (shared by every Claude home): the assistant messages written since the
   * turn started, each counted once, since a Claude conversation can move between accounts and its
   * earlier messages may have run elsewhere. Claude Code writes the file as the turn goes, so this waits
   * a moment after the turn ends. A turn whose file can't be found is noted as uncounted, so the card
   * says its totals are short.
   */
  private async countBedrockTurn(
    paseo: PaseoApi,
    agentId: string,
    accountId: string,
    startedAt: number,
    turnKey: string,
  ): Promise<void> {
    await delay(1_500);
    const account = await this.accountForUsage(accountId);
    if (!account) return;
    const { ids } = await this.turnSession(paseo, agentId);
    for (const sessionId of ids) {
      const { home } = account;
      const path =
        (home ? await findClaudeSession(sessionId, join(home, "projects")) : null) ??
        (await findClaudeSession(sessionId));
      if (!path) continue;
      const messages = await readClaudeSessionAndSubagents(path, startedAt);
      if (!(await this.accountForUsage(accountId))) return;
      await this.apiUsage.countMessages(accountId, sessionId, messages);
      return;
    }
    await this.noteUncounted(accountId, agentId, turnKey);
  }

  private async accountForUsage(accountId: string): Promise<StoredAccount | undefined> {
    const state = await this.store.read();
    return this.stopped ? undefined : findAccount(state, accountId);
  }

  // ------------------------------------------------------------------ homes, launchers and proxies

  /**
   * Whether `account` still has the home it had, asked with its home's lock held before anything is
   * written to it: a home whose account was removed or moved meanwhile, or that a move on record is
   * taking it away from, is never written to (or made again, empty, beside the folder that moved).
   */
  private stillHas(account: StoredAccount): () => Promise<boolean> {
    return async () => {
      const state = await this.store.read();
      if (state.moves[account.id]?.from === account.home) return false;
      const current = findAccount(state, account.id);
      return current !== undefined && current.home === account.home;
    };
  }

  /**
   * Where an account's home is right now. A move of it that's saved is followed (the registry read
   * may be from before it); one that isn't yet is left to give way to whatever asked.
   */
  private homeNow(account: StoredAccount): string | null {
    const run = this.moving.get(account.id);
    if (run?.committed && account.home === run.from) return run.to;
    const done = this.moved.get(account.id);
    if (done && account.home === done.from) return done.to;
    return account.home;
  }

  /**
   * Runs `work` on an account as it is now (see `homeNow`), counting it as a call on that home so
   * no move of it is saved under it (see `moveAccountHome`). Never waits for a move.
   */
  private async onAccount<T>(accountId: string, work: (account: StoredAccount | undefined) => Promise<T>): Promise<T> {
    const stored = findAccount(await this.store.read(), accountId);
    const home = stored ? this.homeNow(stored) : null;
    const account = stored && home !== stored.home ? { ...stored, home } : stored;
    if (home) this.homeCalls.set(home, (this.homeCalls.get(home) ?? 0) + 1);
    try {
      return await work(account);
    } finally {
      if (home) {
        const left = (this.homeCalls.get(home) ?? 1) - 1;
        if (left > 0) this.homeCalls.set(home, left);
        else this.homeCalls.delete(home);
      }
    }
  }

  /**
   * Added accounts of `kind`, which each get a `<kind>-<account>.sh` script. An AWS Bedrock account
   * gets none: its credentials (an access key's secret) reach its sessions in their environment, which
   * a script would have to read from bedrock.json, so a terminal would run on whatever AWS credentials
   * the shell has instead.
   */
  private launcherAccounts(state: StoredState, kind: LauncherKind = "claude"): LauncherAccount[] {
    return state.accounts.flatMap((account) =>
      account.family === kind &&
      account.kind === "managed" &&
      account.home &&
      !account.vertex &&
      !isBedrockAccount(account)
        ? [{ id: account.id, label: account.label, home: account.home }]
        : [],
    );
  }

  migrateClaudeLaunchers(): Promise<void> {
    return this.launcherLock.run(async () => {
      const directory = paseoBin();
      if (!directory) throw new Error("ZEROSUB_LAUNCHER_DIR controls the script folder.");
      const state = await this.store.read();
      if (state.claudeLaunchers) return;
      const accounts = this.launcherAccounts(state);
      if (!accounts.length) throw new Error("No Claude scripts to migrate.");
      const moved = new Map(Object.values(state.moves).map((move) => [resolve(move.from), move.to]));
      const names = await writeLaunchers(accounts, launcherDir(), [], moved);
      await writeLaunchers(accounts, directory, [], moved, "claude", names);
      await this.store.update((draft) => {
        draft.claudeLaunchers = "both";
      });
      this.launcherFiles = new Map([...(this.launcherFiles ?? []), ...names]);
    });
  }

  /**
   * Rewrites the account scripts when the accounts or their names changed. A removed account's
   * script goes when its home does (`leaving`, or gone); one whose home stays is released to the user.
   * Each kind only touches its own scripts; Pi's are written only where Pi accounts are kept
   * outside `homes/` (the real adapter, not test doubles).
   */
  private refreshLaunchers(leaving: readonly string[] = [], required?: LauncherKind): Promise<void> {
    return this.launcherLock.run(async () => {
      const state = await this.store.read();
      const moved = new Map(Object.values(state.moves).map((move) => [resolve(move.from), move.to]));
      const files = new Map<string, string>();
      const bin = state.claudeLaunchers && paseoBin();
      const kinds: [LauncherKind, string][] = [["claude", bin || launcherDir()]];
      if (this.adapters.pi.homesInUse) kinds.push(["pi", piLauncherDir()]);
      let failure: unknown;
      for (const [kind, directory] of kinds) {
        const accounts = this.launcherAccounts(state, kind);
        try {
          const legacyNames =
            kind === "claude" && bin && state.claudeLaunchers === "both"
              ? await writeLaunchers(accounts, launcherDir(), leaving, moved)
              : undefined;
          const written = await writeLaunchers(accounts, directory, leaving, moved, kind, legacyNames);
          for (const [accountId, name] of written) files.set(accountId, name);
        } catch (error) {
          if (kind === required) failure = error;
          // Keep the last known names and continue with the other kind if a folder is unavailable.
          log(`could not write the ${kind === "claude" ? "Claude" : "Pi"} account scripts in ${directory}`, error);
          for (const account of accounts) {
            const name = this.launcherFiles?.get(account.id);
            if (name !== undefined) files.set(account.id, name);
          }
        }
      }
      this.launcherFiles = files;
      if (failure !== undefined) throw failure;
    });
  }

  /**
   * Sets an account's proxy; an empty value clears it. Processes started afterward use it. The CLI
   * login's is kept in the user's own settings when they set one (Pi's in Pi's settings, Claude's
   * in `~/.claude/settings.json`), changed there only when asked to here.
   */
  async setProxy(accountId: string, input: string): Promise<string | null> {
    const { account, proxy, kept } = await this.accountSettings.run(() =>
      this.onAccount(accountId, async (account) => {
        if (!account) throw new Error("That account no longer exists.");
        const adapter = this.adapters[account.family];
        if (account.vertex) throw new Error("Vertex AI uses the host network.");
        const main = account.kind === "main";
        if (!adapter.setProxy || !(main || (account.kind === "managed" && account.home)))
          throw new Error("A proxy can only be set for Claude, Pi and Antigravity gateway accounts.");
        const proxy = input.trim() ? normalizeProxy(input) : null;
        const kept = main ? await adapter.proxyState?.(null).catch(() => null) : null;
        // Refused, as for a managed API account below: read as "no proxy to compare against", an
        // unreadable main proxy state would skip the clear-text checks of the accounts that follow it
        // and let a key cross the new proxy over plain http://.
        if (main && proxy && adapter.proxyState && kept === null)
          throw new Error(
            "The CLI login's proxy settings couldn't be read, so its proxy couldn't be checked. Try again once they're readable.",
          );
        if (main && account.family === "pi" && proxy && proxy !== kept?.own)
          await this.refuseClearTextFollowers(account.family);
        // Added Claude accounts follow the proxy in the CLI login's settings.json (`file`), not one the
        // plugin keeps for the CLI login alone.
        if (main && adapter.clearTextProxy && proxy && proxy !== kept?.own && kept?.file)
          await this.refuseClaudeFollowers(account.family, proxy);
        const clearTextProxy = adapter.clearTextProxy?.bind(adapter);
        // A Bedrock account keeps no key of this kind, and AWS is only reached over https://.
        const holdsKey = !main && account.auth === "api" && !isBedrockAccount(account) && clearTextProxy !== undefined;
        const keyed = holdsKey ? await adapter.api?.(account.home).catch(() => null) : null;
        // An unreadable API account can't show that its key wouldn't cross a new proxy, so it's refused.
        if (holdsKey && keyed === null && adapter.api)
          throw new Error(
            `${account.label}'s settings couldn't be read, so its proxy couldn't be checked. Try again once they're readable.`,
          );
        const ownState = keyed
          ? await adapter.proxyState?.(account.home).catch((error: unknown) => {
              log(`could not read ${account.label}'s proxy settings while setting its proxy`, error);
              return undefined;
            })
          : null;
        if (keyed && adapter.proxyState && ownState === undefined)
          throw new Error(
            `${account.label}'s settings couldn't be read, so its proxy couldn't be checked. Try again once they're readable.`,
          );
        const before = keyed && ownState ? ownState.own : null;
        // As with a new base URL, a key is never sent somewhere new: over plain http:// a proxy reads it.
        if (keyed && proxy && proxy !== before && sentInTheClear(keyed.baseUrl)) {
          throw new Error(
            "This account sends its key over plain http://, which a proxy can read. To use a new proxy, remove the account and add it again with its key and the proxy, or switch to an https:// base URL.",
          );
        }
        // Check the resulting settings before writing: without its own proxy it would fall back to the
        // inherited one, which must never read an API key over plain http:// even briefly.
        if (clearTextProxy && keyed && !proxy && before && account.home) {
          const through = await clearTextProxy(account.home, keyed.baseUrl, null);
          if (through) {
            throw new Error(
              `This account sends its key over plain http://, and without its own proxy it would go through ${maskProxy(through)}, which could read it. Switch to an https:// base URL first, or keep this proxy.`,
            );
          }
        }
        await adapter.setProxy(main ? null : account.home, proxy, this.stillHas(account));
        return { account, proxy, kept };
      }),
    );
    console.log(logLine(`[Paseo Subscriptions] set ${account.label}'s proxy to ${proxy ? maskProxy(proxy) : "none"}`));
    void this.checkEgress(account).catch((error: unknown) => log(`egress check for ${account.label} failed`, error));
    if (account.kind === "main" && account.family === "pi") await this.followMainSettings(account.family);
    // Added accounts without proxies inherit the CLI login's proxy from main's settings.
    else if (account.kind === "main" && kept?.file)
      void this.followMainSettings(account.family).catch((error: unknown) =>
        log(`could not follow the CLI login's settings for ${account.family}`, error),
      );
    return proxy ? maskProxy(proxy) : null;
  }

  /** Refuses sharing a new account's sessions folder where the family has no such choice. */
  private canShareSessions(family: Family, share: boolean): void {
    if (share && !this.adapters[family].shareSessions)
      throw new Error("Sessions can only be shared for Claude accounts.");
  }

  /**
   * Shares an added Claude account's sessions folder with the CLI's own, or gives it its own again
   * (see `shareClaudeSessions`). Says whether it's shared now.
   */
  async setSessionsShared(accountId: string, shared: boolean): Promise<boolean> {
    return this.onAccount(accountId, async (account) => {
      if (!account) throw new Error("That account no longer exists.");
      const adapter = this.adapters[account.family];
      if (
        account.vertex ||
        !adapter.shareSessions ||
        !adapter.sessionsShared ||
        account.kind !== "managed" ||
        !account.home
      ) {
        throw new Error("Sessions can only be shared for added Claude accounts.");
      }
      await adapter.shareSessions(account.home, shared, this.stillHas(account));
      return adapter.sessionsShared(account.home);
    });
  }

  /**
   * A new proxy on the CLI login is also every added account's without one of its own, so it's
   * refused while one of those sends its key over plain http:// through it: to this machine too,
   * unless the no-proxy list keeps it direct. Paseo Subscriptions gives Paseo's agents this machine's addresses
   * as direct, but the proxy also reaches the account as `httpProxy` in its settings, which Pi
   * applies without that list wherever the variables are missing (see `crossesInheritedProxy`).
   */
  private async refuseClearTextFollowers(family: Family): Promise<void> {
    for (const account of accountsOf(await this.store.read(), family)) {
      if (account.vertex) continue;
      const home = this.homeNow(account);
      if (account.kind !== "managed" || !home) continue;
      // Read as for an agent: while its folder is being moved its settings can't be read, and an
      // account read as having no key or proxy would pass unchecked.
      const { key, baseUrl, proxy } = await readPiAccountForAgents(home).catch((error: unknown) => {
        throw new Error(
          `${account.label}'s settings can't be read (${describe(error)}). If its folder is being moved, try again in a moment.`,
        );
      });
      if (proxy) continue;
      if (key && crossesInheritedProxy(baseUrl)) {
        throw new Error(
          `${account.label} has no proxy of its own and sends its key over plain http:// to ${baseUrl}, so this proxy could read it. Give ${account.label} its key again with an https:// base URL, or a proxy of its own, first.`,
        );
      }
    }
  }

  /**
   * Refuses an API account whose key would cross a proxy it only inherits (the daemon's, or the CLI
   * login's) as plain http:// (see `FamilyAdapter.clearTextProxy`).
   */
  private async refuseClearText(adapter: FamilyAdapter, home: string, baseUrl: string | null): Promise<void> {
    const through = await adapter.clearTextProxy?.(home, baseUrl);
    if (!through) return;
    throw new Error(
      `${baseUrl} is plain http://, and the account would go through ${maskProxy(through)}, which could read its key. Use an https:// base URL, keep the gateway direct with NO_PROXY, or add it with a proxy of its own you trust.`,
    );
  }

  /**
   * As `refuseClearTextFollowers`, for Claude: a new proxy in the CLI login's settings.json is every added
   * account's without one of its own, so it's refused while one of those API accounts would send its key
   * through it over plain http://, unless its no-proxy list keeps the gateway direct.
   */
  private async refuseClaudeFollowers(family: Family, proxy: string): Promise<void> {
    const adapter = this.adapters[family];
    if (!adapter.clearTextProxy) return;
    for (const account of accountsOf(await this.store.read(), family)) {
      if (account.vertex || isBedrockAccount(account)) continue;
      const home = this.homeNow(account);
      if (account.kind !== "managed" || account.auth !== "api" || !home) continue;
      // An unreadable account can't show that it has its own proxy or no plain-http:// key, so the
      // CLI login's new proxy is refused until its settings can be read.
      const own = (await adapter.proxyState?.(home).catch(() => null))?.own;
      if (own === undefined)
        throw new Error(
          `${account.label}'s settings couldn't be read, so its proxy couldn't be checked. Try again once they're readable.`,
        );
      if (own) continue;
      const api = await adapter.api?.(home).catch(() => null);
      if (api === null && adapter.api)
        throw new Error(
          `${account.label}'s settings couldn't be read, so its proxy couldn't be checked. Try again once they're readable.`,
        );
      if (api && (await adapter.clearTextProxy(home, api.baseUrl, proxy))) {
        throw new Error(
          `${account.label} has no proxy of its own and sends its key over plain http:// to ${api.baseUrl}, so this proxy could read it. Give ${account.label} an https:// base URL, or a proxy of its own, first.`,
        );
      }
    }
  }

  /**
   * Remakes the added homes' files from the CLI login's, which just changed (its proxy goes to every
   * added account without one of its own), and checks where those accounts' requests come from now.
   */
  private async followMainSettings(family: Family): Promise<void> {
    const adapter = this.adapters[family];
    for (const account of accountsOf(await this.store.read(), family)) {
      if (account.vertex || account.kind !== "managed" || !account.home || this.moving.has(account.id)) continue;
      await adapter
        .prepareHome(account.home, this.stillHas(account))
        .catch((error: unknown) => log(`could not refresh the home of ${account.label}`, error));
      const proxy = await adapter.proxyState?.(account.home).catch(() => null);
      if (proxy?.own === null)
        void this.checkEgress(account).catch((error: unknown) =>
          log(`egress check for ${account.label} failed`, error),
        );
    }
  }

  /**
   * Checks where an account's requests come from; a failed check keeps the last address it saw.
   * The CLI logins are checked too, as their proxies can be set here; Pi's only while a proxy is set
   * on it, and not while its `models.json` sends Anthropic's requests somewhere else (see
   * `PiAdapter.egress`).
   */
  private async checkEgress(account: StoredAccount): Promise<void> {
    const adapter = this.adapters[account.family];
    const egress = adapter.egress?.bind(adapter);
    if (this.stopped || !egress || account.vertex || !account.signedIn) return;
    // Paseo Subscriptions checks Pi's CLI login too: its proxy reaches its agents (see `PiAdapter.env`).
    if (account.kind === "main" ? account.family !== "claude" && account.family !== "pi" : !account.home) return;
    const { id } = account;
    const probe = Symbol();
    this.egressProbes.set(id, probe);
    const now = Date.now();
    this.egressCheckedAt.set(id, now);
    const checkedAt = new Date(now).toISOString();
    try {
      const seen = await this.onAccount(id, async (current) =>
        current?.signedIn && (current.home || current.kind === "main") ? egress(current.home) : null,
      );
      if (this.stopped || this.egressProbes.get(id) !== probe) return;
      if (seen) this.egress.set(id, { ...seen, checkedAt, error: null });
      else this.egress.delete(id);
    } catch (error) {
      // The account card keeps the last address it saw and says why, so the caller (often a
      // fire-and-forget call) need not handle this failure itself.
      if (this.stopped || this.egressProbes.get(id) !== probe) return;
      const last = this.egress.get(id);
      this.egress.set(id, {
        ip: last?.ip ?? null,
        country: last?.country ?? null,
        checkedAt: last?.checkedAt ?? null,
        error: describe(error),
      });
    } finally {
      if (this.egressProbes.get(id) === probe) this.egressProbes.delete(id);
    }
  }

  /**
   * Adds an API-key account: a Claude or Pi one (an Anthropic API key, optionally sent to another
   * base URL, with an optional proxy), or a ChatGPT one (an OpenAI API key, always to OpenAI's API).
   * Set up in `homes/`, then moved to where the family's accounts are kept (see `placeHomes`).
   */
  async addApiAccount(
    input: ApiAccountInput & {
      label: string;
      key: string;
      proxy?: string;
      family?: "claude" | "codex" | "pi" | "antigravity";
      shareSessions?: boolean;
    },
  ): Promise<string> {
    // Without a kind the account is Pi's, which only takes an Anthropic API key; Claude's always says which.
    const family = input.family ?? (input.keyKind ? "claude" : "pi");
    const keyKind = input.keyKind ?? "api_key";
    const adapter = this.adapters[family];
    if (!adapter.setApi) throw new Error("API accounts aren't supported here.");
    if (family !== "claude" && keyKind !== "api_key")
      throw new Error(`${FAMILY_LABEL[family]} accounts use an API key, not an auth token.`);
    this.canShareSessions(family, input.shareSessions === true);
    const baseUrl = apiBaseUrl(family, input.baseUrl);
    const proxy = input.proxy?.trim() ? normalizeProxy(input.proxy) : null;
    if (proxy && !adapter.setProxy)
      throw new Error(`${FAMILY_LABEL[family]} accounts can't have a proxy of their own.`);
    const key = input.key.trim();
    if (!key) throw new Error(family === "pi" ? "Enter the API key." : "Enter the API key or token.");
    const identity = apiIdentity(family, baseUrl, keyDigest(key));
    const takenBy = (label: string) => `That key is already added as “${label}”.`;
    refuseTwin(await this.store.read(), family, identity, takenBy);
    const id = await this.withNewHome(family, async (id, home) => {
      // An Antigravity proxy is kept beside the gateway settings, so they go first.
      if (proxy && family !== "antigravity") await adapter.setProxy?.(home, proxy);
      await adapter.setApi?.(home, { ...trafficSwitches(input), keyKind, key, baseUrl });
      if (proxy && family === "antigravity") await adapter.setProxy?.(home, proxy);
      await adapter.prepareHome(home);
      if (input.shareSessions) await adapter.shareSessions?.(home, true);
      await this.accountSettings.run(async () => {
        // A proxy typed in along with the key is the user's to trust; one the account would only inherit isn't.
        if (!proxy) await this.refuseClearText(adapter, home, baseUrl);
        await this.store.update((draft) => {
          // A concurrent add may have saved the same key.
          refuseTwin(draft, family, identity, takenBy);
          const account = newAccount({ id, family, kind: "managed", home, auth: "api" });
          account.label = nfc(input.label.trim());
          account.autoLabel = false;
          account.identity = identity;
          draft.accounts.push(account);
          delete draft.cleanup[home];
        });
      });
    });
    console.log(
      logLine(
        `[Paseo Subscriptions] added ${FAMILY_LABEL[family]} API account ${input.label.trim()} (key …${keyHint(key)})`,
      ),
    );
    await this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
    const added = findAccount(await this.store.read(), id);
    if (added)
      void this.checkEgress(added).catch((error: unknown) => log(`egress check for ${added.label} failed`, error));
    return id;
  }

  /** Changes an API account's key (empty keeps it), base URL or traffic switches; Pi's own login's too, when asked to here. */
  async updateApiAccount(accountId: string, input: ApiAccountInput & { key?: string }): Promise<void> {
    const mainFamily = await this.accountSettings.run(() =>
      this.onAccount(accountId, async (account) => {
        if (!account) throw new Error("That account no longer exists.");
        const adapter = this.adapters[account.family];
        if (account.vertex) throw new Error("Use Vertex AI settings to change the service account.");
        const key = input.key?.trim() || null;
        const baseUrl = apiBaseUrl(account.family, input.baseUrl);
        const updated = logLine(
          `[Paseo Subscriptions] updated ${account.label}'s API settings${key ? ` (key …${keyHint(key)})` : ""}${baseUrl ? ` (base URL ${baseUrl})` : ""}`,
        );
        // Pi's own login keeps its key in Pi's own files, which the adapter changes in place.
        if (account.kind === "main" && adapter.mainApi && adapter.setApi) {
          await adapter.setApi(null, { ...trafficSwitches(input), keyKind: "api_key", key, baseUrl });
          console.log(updated);
          return account.family;
        }
        if (isAzureAccount(account))
          throw new Error(`${account.label} is an Azure OpenAI account: change its key from its own settings.`);
        if (isBedrockAccount(account))
          throw new Error(`${account.label} is an AWS Bedrock account: change its credentials from its own settings.`);
        if (account.auth !== "api" || !account.home || !adapter.setApi)
          throw new Error(`${account.label} signs in with a subscription, not an API key.`);
        // A kept key stays on its base URL (the adapter refuses to move it), so its identity holds.
        const identity = key ? apiIdentity(account.family, baseUrl, keyDigest(key)) : null;
        if (identity)
          refuseTwin(
            await this.store.read(),
            account.family,
            identity,
            (label) => `That key is already added as “${label}”.`,
            account.id,
          );
        // Refused: without knowing the account's own proxy, the inherited-proxy check below could
        // pass while plain http:// still carries the key through that proxy.
        const ownProxy = (await adapter.proxyState?.(account.home).catch(() => null))?.own;
        if (adapter.proxyState && ownProxy === undefined)
          throw new Error(
            `${account.label}'s settings couldn't be read, so its proxy couldn't be checked. Try again once they're readable.`,
          );
        if (!ownProxy) await this.refuseClearText(adapter, account.home, baseUrl);
        const keyKind = input.keyKind ?? (await adapter.api?.(account.home))?.keyKind ?? "api_key";
        await adapter.setApi(
          account.home,
          { ...trafficSwitches(input), keyKind, key, baseUrl },
          this.stillHas(account),
        );
        console.log(updated);
        await this.store.update((draft) => {
          const target = findAccount(draft, accountId);
          if (!target) return;
          if (identity) {
            // Another key's limits aren't this one's.
            if (!sameApiIdentity(target.identity, identity)) liftLimits(target);
            target.identity = identity;
          }
          // A new key is worth trying again even if the old one had been refused. A Pi account's key is
          // only marked refused by Anthropic, so a new base URL alone doesn't clear that; a Claude one's
          // refusal may be the endpoint's, so saving its settings again tries it again.
          if (key || account.family !== "pi") target.signedIn = true;
        });
        return undefined;
      }),
    );
    if (mainFamily) await this.followMainSettings(mainFamily);
    const account = findAccount(await this.store.read(), accountId);
    if (account)
      void this.checkEgress(account).catch((error: unknown) => log(`egress check for ${account.label} failed`, error));
  }

  /**
   * Adds a folder Claude Code is signed in with already (with a subscription) as an account: one the
   * user set up, or one Paseo Subscriptions kept when its account was removed. The folder stays put,
   * unless it's in the plugin's `homes/` or a folder picked before, which it moves out of like any
   * account's (see `placeHomes`); removing the account later only takes it out of Paseo Subscriptions, as for
   * any folder outside `homes/`. Refused, saying why, for a folder `chooseImportedHome` turns down,
   * one not signed in with a Claude subscription, or one signed in as an account here already.
   * Returns the new account's ID.
   */
  async importAccount(input: string): Promise<string> {
    const home = await chooseImportedHome(input, (await this.store.read()).accounts);
    const shown = shownPath(home);
    if ([...this.logins.values()].some((login) => login.home === home && !login.finishedAt))
      throw new Error(`${shown} is being signed in right now.`);
    // A removed AWS Bedrock account's home, waiting in `homes/` to be deleted: it isn't signed in to a
    // subscription, and its sessions would run on Bedrock under a subscription account's name.
    if (isBedrockHome(home))
      throw new Error(
        `${shown} is an AWS Bedrock account's folder, not one signed in with a Claude subscription. Add it again with “AWS Bedrock” instead.`,
      );
    const identity = await this.adapters.claude.identity(home, { livePlan: true }).catch((error: unknown) => {
      throw new Error(`Paseo Subscriptions couldn't tell whether ${shown} is signed in: ${describe(error)}`);
    });
    if (!identity.signedIn) {
      throw new Error(
        `Claude Code isn't signed in with ${shown}. Sign in there first (CLAUDE_CONFIG_DIR=${shown} claude, then /login), using the same path, or add the account with a Claude subscription sign-in instead.`,
      );
    }
    if (!identity.identity || identity.plan === "API key")
      throw new Error(
        `${shown} uses an API key or token, not a Claude subscription. Add it with “API key or token” instead.`,
      );
    const conflict = await claudeCliCredentialConflict(home);
    const state = await this.store.update((draft) => {
      if (draft.accounts.some((entry) => entry.home && samePath(entry.home, home)))
        throw new Error(`${shown} is already added.`);
      const cli = mainAccount(draft, "claude");
      if (
        conflict === "shared" ||
        (conflict === "indirect" && cli?.auth === "subscription" && sameAccountIdentity("claude", cli, identity))
      ) {
        throw new Error(
          `${shown} shares the Claude CLI login's credentials. Use Add account\u00a0→ Claude sign-in for a separate sign-in.`,
        );
      }
      const duplicate = managedLoginDuplicate(draft, "claude", identity);
      if (duplicate) throw new Error(`${identity.email ?? shown} is already added as “${duplicate.label}”.`);
      // A folder of the plugin's gets its ID back: a managed account's ID matches its folder's name there.
      const name = basename(home);
      const id =
        inHomesDir(home) && /^claude-[0-9a-f]{12}$/.test(name) && !findAccount(draft, name)
          ? name
          : `claude-${this.mintedId()}`;
      const account = newAccount({ id, family: "claude", kind: "managed", home });
      draft.accounts.push(account);
      applyIdentity(account, identity, draft);
      enforceSubscriptionLoginPair(draft, account, this.adapters.claude.portable);
      // A removed account's folder that's back isn't cleaned up after all.
      keepHome(draft, home);
    });
    const added = state.accounts.find((account) => account.home === home);
    if (!added) throw new Error(`Could not find the imported account in ${shown}.`);
    this.identityCheckedAt.set(added.id, Date.now());
    this.noteBilling(added.id, identity);
    console.log(logLine(`[Paseo Subscriptions] added ${shownPath(home)}, signed in already, as ${added.label}`));
    await this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
    void this.refreshUsage(added.id, true).catch((error: unknown) =>
      log(`usage refresh for ${added.label} failed`, error),
    );
    return added.id;
  }

  /**
   * Adds back a Pi account from its folder, which Paseo Subscriptions set up and kept when the account was
   * removed (outside `homes/`, removing one only unregisters it): its key, base URL and proxy are
   * still in its `zerosub.json`. The folder stays put, unless it's in `homes/` or a folder
   * picked before, which it moves out of like any account's. Its name is the folder's.
   */
  async importPiAccount(input: string): Promise<string> {
    const { added, home } = await this.accountSettings.run(async () => {
      const home = await chooseImportedPiHome(input, (await this.store.read()).accounts);
      const shown = shownPath(home);
      const { key, baseUrl, proxy } = await readPiAccount(home);
      if (!key)
        throw new Error(`${shown} has no API key in its zerosub.json. Add a new account with its API key instead.`);
      // As for a new proxy on the CLI login (see `refuseClearTextFollowers`): without its own proxy it
      // would go through the one it inherits, which could read a key sent over plain http://, to this
      // machine too (`inherited` is null where the no-proxy list keeps the base URL direct).
      if (!proxy && plainHttp(baseUrl)) {
        const inherited = (await this.adapters.pi.proxyState?.(home))?.inherited;
        if (inherited) {
          throw new Error(
            `${shown} sends its key over plain http:// to ${baseUrl} and has no proxy of its own, so it would go through ${maskProxy(inherited.proxy)} (${inherited.from}), which could read it. Add it as a new account with its key instead.`,
          );
        }
      }
      const identity = apiIdentity("pi", baseUrl, keyDigest(key));
      const state = await this.store.update((draft) => {
        if (draft.accounts.some((entry) => entry.home && samePath(entry.home, home)))
          throw new Error(`${shown} is already added.`);
        const duplicate = accountsOf(draft, "pi").find((entry) => sameApiIdentity(entry.identity, identity));
        if (duplicate) throw new Error(`That key is already added as “${duplicate.label}”.`);
        const name = basename(home);
        const id =
          inHomesDir(home) && /^pi-[0-9a-f]{12}$/.test(name) && !findAccount(draft, name)
            ? name
            : `pi-${this.mintedId()}`;
        const account = newAccount({ id, family: "pi", kind: "managed", home, auth: "api" });
        account.label = capText(name, 40);
        account.autoLabel = false;
        account.identity = identity;
        draft.accounts.push(account);
        // A folder in `homes/` waiting to be cleaned up is an account's again.
        keepHome(draft, home);
      });
      const added = state.accounts.find((account) => account.home === home);
      if (!added) throw new Error(`Could not find the imported account in ${shown}.`);
      return { added, home };
    });
    await this.adapters.pi
      .prepareHome(home, this.stillHas(added))
      .catch((error: unknown) => log(`could not refresh the home of ${added.label}`, error));
    console.log(logLine(`[Paseo Subscriptions] added the Pi account in ${shownPath(home)} back as ${added.label}`));
    await this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
    void this.checkEgress(added).catch((error: unknown) => log(`egress check for ${added.label} failed`, error));
    return added.id;
  }

  /**
   * Changes the folder `family`'s added accounts' homes are kept in (empty: the default,
   * `~/.claude-config` or `~/.pi-config`). New accounts go there, and the accounts in the folder it
   * replaces, or still in the plugin's `homes/`, move there one at a time as nothing runs on them (see
   * `placeHomes`). Returns the folder as shown, and how many accounts are due to move.
   */
  async setHomesDir(input: string, family: PlacedFamily): Promise<{ dir: string; moving: number }> {
    const key = HOMES_KEY[family];
    const chosen = await chooseHomesDir(input, (await this.store.read()).accounts, family);
    const updated = await this.store.update((draft) => {
      const previous = resolve(homesDirFor(family, draft[key]));
      const from = new Set(draft[key].from.map((folder) => resolve(folder)));
      from.add(previous);
      from.delete(resolve(homesDirFor(family, { dir: chosen, from: [] })));
      draft[key] = { dir: chosen, from: [...from] };
    });
    this.moveNotes.clear();
    const dir = homesDirFor(family, updated[key]);
    console.log(
      logLine(`[Paseo Subscriptions] added ${FAMILY_LABEL[family]} accounts' homes are kept in ${shownPath(dir)} now`),
    );
    void this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    const moving = (await this.dueMoves(updated)).filter(
      (account) => account.family === family && this.staying.get(account.id)?.home !== account.home,
    );
    return { dir: shownPath(dir), moving: moving.length };
  }

  setClaudeHomesDir(input: string): Promise<{ dir: string; moving: number }> {
    return this.setHomesDir(input, "claude");
  }

  setPiHomesDir(input: string): Promise<{ dir: string; moving: number }> {
    return this.setHomesDir(input, "pi");
  }

  /**
   * Moves added Claude and Pi accounts' homes to the folder they're kept in (see `homesDirFor`): a
   * new account's from the plugin's `homes/`, where it was set up, and every account's from a
   * folder picked before. Moves cut short (the plugin stopped halfway) are finished first. Each home
   * moves only while nothing runs on it (see `moveAccountHome`); one in use waits for a later pass,
   * and the app says why. Only families whose adapter can tell what runs on a home take part. One
   * pass at a time; a call during one gets that one.
   */
  placeHomes(): Promise<void> {
    this.placing ??= this.placePass().finally(() => {
      this.placing = null;
    });
    return this.placing;
  }

  /**
   * Completes recorded moves not active in this process (interrupted by stop) before syncing homes or
   * routing, which would recreate old dirs or open agents without sign-in. Routing skips moves already
   * saved at destination.
   */
  private async finishRecordedMoves(beforeRouting = false): Promise<void> {
    const state = await this.store.read();
    // Moves of different accounts are independent (each takes its own account's lock in
    // `finishOne`); finishing them one at a time made startup sum one move per account.
    await Promise.all(
      Object.entries(state.moves)
        .filter(
          ([accountId, move]) =>
            !this.moving.has(accountId) && !(beforeRouting && findAccount(state, accountId)?.home !== move.from),
        )
        .map(([accountId, move]) =>
          this.finishOne(accountId, move).catch((error: unknown) => {
            this.moveNotes.set(accountId, { waiting: null, error: describe(error) });
            log(`could not finish moving ${move.from} to ${move.to}`, error);
          }),
        ),
    );
  }

  /** `finishMove`, once at a time per account: the pass, routing and the move itself may all ask. */
  private finishOne(accountId: string, move: Move): Promise<void> {
    let finishing = this.finishing.get(accountId);
    if (!finishing) {
      finishing = this.finishMove(accountId, move).finally(() => this.finishing.delete(accountId));
      this.finishing.set(accountId, finishing);
    }
    return finishing;
  }

  private async placePass(): Promise<void> {
    await this.finishRecordedMoves();
    const state = await this.store.read();
    const due = await this.dueMoves(state);
    for (const accountId of this.moveNotes.keys()) {
      if (!due.some((account) => account.id === accountId) && !state.moves[accountId]) this.moveNotes.delete(accountId);
    }
    for (const accountId of this.staying.keys()) {
      if (!due.some((account) => account.id === accountId)) this.staying.delete(accountId);
    }
    if (due.length === 0) return this.forgetEmptiedFolders(state);
    // Skip immovable homes, even scans, until recheck (see `whyStays`). The checks are independent
    // per account; doing them one at a time made every pass sum one wait per due home.
    const movable: typeof due = (
      await Promise.all(
        due.map(async (account) =>
          this.staying.get(account.id)?.home !== account.home || !(await this.whyStays(account)) ? account : null,
        ),
      )
    ).filter((account): account is (typeof due)[number] => account !== null);
    const inUse = new Set<string>();
    const unknown = new Set<string>();
    // Each family's scan reads every process environment; the families' scans are independent.
    await Promise.all(
      PLACED.map(async (family) => {
        const homes = movable.filter((account) => account.family === family).map((account) => account.home);
        if (homes.length === 0) return;
        try {
          const adapter = this.adapters[family];
          if (!adapter.homesInUse) throw new Error(`${PROVIDER_NAME[family]} cannot check which homes are in use`);
          for (const home of await adapter.homesInUse(homes)) inUse.add(home);
        } catch (error) {
          for (const account of movable.filter((entry) => entry.family === family)) {
            unknown.add(account.id);
            this.moveNotes.set(account.id, {
              waiting: null,
              error: `Paseo Subscriptions couldn't tell whether anything runs on it: ${describe(error)}`,
            });
          }
        }
      }),
    );
    const taken = new Set(state.accounts.flatMap((account) => (account.home ? [resolve(account.home)] : [])));
    let moved = false;
    for (const account of movable) {
      if (this.stopped) break;
      if (unknown.has(account.id)) continue;
      const family = account.family as PlacedFamily;
      const waiting = this.moveBlocker(account, inUse);
      if (waiting) {
        this.moveNotes.set(account.id, { waiting, error: null });
        continue;
      }
      // Asked once nothing else holds it back: a home that has to stay where it is would only fail again.
      if (await this.whyStays(account)) {
        this.moveNotes.delete(account.id);
        continue;
      }
      let to: string;
      try {
        to = await placeFor(account, homesDirFor(family, state[HOMES_KEY[family]]), taken);
      } catch (error) {
        this.moveNotes.set(account.id, { waiting: null, error: describe(error) });
        log(`could not find where to move the home of ${account.label}`, error);
        continue;
      }
      taken.add(resolve(to));
      try {
        if (await this.moveAccountHome(account, to)) moved = true;
      } catch (error) {
        this.moveNotes.set(account.id, { waiting: null, error: describe(error) });
        log(`could not move the home of ${account.label} to ${shownPath(to)}`, error);
      }
    }
    if (moved)
      await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
  }

  /**
   * Added Claude and Pi accounts whose homes are due to move: a folder of their own (a link stays
   * where it points) in the plugin's `homes/` or a folder picked before, and no move of theirs under way.
   * Only families whose adapter can tell what runs on a home (the real ones; not test doubles).
   */
  private async dueMoves(state: StoredState): Promise<Array<StoredAccount & { home: string }>> {
    const candidates: Array<StoredAccount & { home: string }> = [];
    for (const family of PLACED) {
      if (!this.adapters[family].homesInUse) continue;
      const homes = state[HOMES_KEY[family]];
      const dir = resolve(homesDirFor(family, homes));
      const sources = new Set([homesDir(), ...homes.from].map((folder) => resolve(folder)));
      for (const account of accountsOf(state, family)) {
        const home = account.home;
        if (account.kind !== "managed" || !home || state.moves[account.id]) continue;
        // An AWS Bedrock account's home stays in `homes/`: removing it then deletes its bedrock.json
        // (an access key's secret) with it, rather than leaving it in a folder of the user's.
        if (account.vertex || isBedrockAccount(account)) continue;
        const folder = dirname(resolve(home));
        if (folder === dir || !sources.has(folder)) continue;
        candidates.push({ ...account, home });
      }
    }
    // The lstats are independent; doing them one at a time made every tick pay their sum.
    const checked = await Promise.all(
      candidates.map(async (account) =>
        (await lstat(account.home).catch(() => null))?.isDirectory() ? account : null,
      ),
    );
    return checked.filter((account): account is StoredAccount & { home: string } => account !== null);
  }

  /** Why an account's home can't move just now, or null if it can. */
  private moveBlocker(account: StoredAccount & { home: string }, inUse: ReadonlySet<string>): string | null {
    const { home } = account;
    if ([...this.logins.values()].some((login) => login.home === home && (!login.finishedAt || login.saving)))
      return "it's being signed in";
    if (this.creatingHomes.has(home)) return "it's being set up";
    if (inUse.has(home))
      return `${PROVIDER_NAME[account.family]} runs on it (an agent or a terminal); it moves once that stops`;
    if ((this.homeCalls.get(home) ?? 0) > 0) return "Paseo Subscriptions is working on it";
    if (withinTtl(this.routedAt.get(account.id) ?? 0, Date.now(), ROUTED_SETTLE_MS))
      return "an agent has just started on it";
    return null;
  }

  /**
   * Why an account's home has to stay where it is (see `FamilyAdapter.homeStays`), or null if it
   * can move. Once it stays, it's asked again only after `HOME_STAYS_MS`, and moves once the answer
   * changes. When asking fails, the move is tried, and says what went wrong.
   */
  private async whyStays(account: StoredAccount & { home: string }): Promise<string | null> {
    const known = this.staying.get(account.id);
    if (known?.home === account.home && withinTtl(known.at, Date.now(), HOME_STAYS_MS)) return known.why;
    const why = (await this.adapters[account.family].homeStays?.(account.home).catch(() => null)) ?? null;
    if (!why) {
      this.staying.delete(account.id);
      return null;
    }
    if (known?.home !== account.home || known.why !== why)
      console.log(
        logLine(`[Paseo Subscriptions] the home of ${account.label} stays in ${shownPath(account.home)}: ${why}`),
      );
    this.staying.set(account.id, { home: account.home, why, at: Date.now() });
    return why;
  }

  /**
   * Moves an account's home to `to`, once nothing runs on it. Nothing waits for the move: a session
   * routed to the home, or a call of the plugin's on it, while the folder is being moved makes the move
   * give way (the folder goes back, and it's tried at a later pass), and once the move is saved
   * they're given the new folder (see `homeNow`). The move is recorded first (`moves`), so one
   * cut short is finished or undone at the next pass (see `finishMove`). What the CLI keeps for the
   * home outside its folder (Claude's Keychain entry) is copied before the folder moves, and the
   * copy goes again when the move gives way. False when it had to wait after all.
   */
  private async moveAccountHome(account: StoredAccount & { home: string }, to: string): Promise<boolean> {
    const adapter = this.adapters[account.family];
    const from = account.home;
    const homesInUse = adapter.homesInUse?.bind(adapter);
    if (!homesInUse) throw new Error(`${PROVIDER_NAME[account.family]} cannot check which homes are in use`);
    const waiting = this.moveBlocker(account, await homesInUse([from]));
    if (waiting) {
      this.moveNotes.set(account.id, { waiting, error: null });
      return false;
    }
    const startedAt = Date.now();
    const move: Move = { from, to, at: new Date(startedAt).toISOString(), family: account.family };
    const run: HomeMove = { from, to, committed: false };
    this.moving.set(account.id, run);
    try {
      let reserved = false;
      await this.store.update((draft) => {
        if (findAccount(draft, account.id)?.home !== from || draft.moves[account.id]) return;
        draft.moves[account.id] = move;
        reserved = true;
      });
      if (!reserved) return false;
      let copied = false;
      try {
        await adapter.copyCredentials?.(from, to);
        copied = true;
        await moveHome(from, to, async () => {
          // Checked again once the folder is there: anything that started on it meanwhile keeps it.
          const started = (await homesInUse([from])).has(from)
            ? `${PROVIDER_NAME[account.family]} started on it (an agent or a terminal); it moves once that stops`
            : [...this.logins.values()].some((login) => login.home === from && !login.finishedAt)
              ? "it's being signed in"
              : (this.homeCalls.get(from) ?? 0) > 0
                ? "Paseo Subscriptions is working on it"
                : (this.routedAt.get(account.id) ?? 0) >= startedAt
                  ? "an agent has just started on it"
                  : null;
          if (started) throw new MoveGaveWay(started);
          run.committed = true;
          try {
            await this.store.update((draft) => {
              const target = findAccount(draft, account.id);
              if (target?.home !== from)
                throw new Error(`${account.label} was removed or changed while its home was moving`);
              target.home = to;
            });
          } catch (error) {
            run.committed = false;
            throw error;
          }
        });
      } catch (error) {
        // Still where it was: the copy of its sign-in goes, and so does the record. Otherwise the
        // record stays, for `finishMove` to sort out.
        const back = (await lstat(from).catch(() => null))?.isDirectory() && !(await lstat(to).catch(() => null));
        if (back) {
          if (copied)
            await adapter
              .dropCopiedCredentials?.(from, to)
              .catch((failure: unknown) =>
                log(`could not remove the copy of ${account.label}'s sign-in for ${to}`, failure),
              );
          await this.store
            .update((draft) => void delete draft.moves[account.id])
            .catch((failure: unknown) =>
              log(`could not clear ${account.label}'s interrupted move record; finishMove sorts it out`, failure),
            );
        }
        if (!(error instanceof MoveGaveWay)) throw error;
        this.moveNotes.set(account.id, { waiting: error.message, error: null });
        return false;
      }
      this.moved.set(account.id, { from, to });
    } finally {
      this.moving.delete(account.id);
    }
    await this.finishOne(account.id, move);
    return true;
  }

  /**
   * Completes a recorded home move:
   * - Before folder moved: drop copied sign-in and retry.
   * - After move, before save: (re)copy sign-in and save new home.
   * - Both folders exist pre-save: finish only if just the new one holds credentials
   *   (`FamilyAdapter.holdsAccount`; the old was recreated after the move), leaving the old alone.
   * - Otherwise, or if neither exists: leave unchanged and tell the user, never asking to delete the
   *   folder that holds the account.
   * - Post-save: delete old Keychain entry if new home holds sign-in, log any leftover old folder,
   *   and rewrite the launcher script before clearing the move record.
   */
  private async finishMove(accountId: string, move: Move): Promise<void> {
    const forget = () => this.store.update((draft) => void delete draft.moves[accountId]);
    let account = findAccount(await this.store.read(), accountId);
    // Records of earlier versions have no family: the account says whose home it is.
    const family = move.family ?? account?.family;
    const adapter = family ? this.adapters[family] : undefined;
    const folder = async (path: string) => (await lstat(path).catch(() => null))?.isDirectory() === true;
    const [atFrom, atTo] = [await folder(move.from), await folder(move.to)];
    if (account?.home === move.from) {
      if (atFrom && !atTo) {
        await adapter?.dropCopiedCredentials?.(move.from, move.to);
        await forget();
        return;
      }
      const holds = async (path: string) => (adapter?.holdsAccount ? adapter.holdsAccount(path) : false);
      const [holdsFrom, holdsTo] = atFrom && atTo ? [await holds(move.from), await holds(move.to)] : [false, false];
      if (atFrom && atTo && holdsTo && !holdsFrom) {
        console.log(
          logLine(
            `[Paseo Subscriptions] ${shownPath(move.from)} was made again while ${account.label} moved to ${shownPath(move.to)}, which holds its sign-in or key; finishing the move and leaving ${shownPath(move.from)} alone (delete it yourself)`,
          ),
        );
      } else if (atFrom || !atTo) {
        throw new Error(
          !atFrom
            ? `Paseo Subscriptions stopped while moving ${shownPath(move.from)} to ${shownPath(move.to)}, and neither is there now. Put one of them back, or remove ${account.label}.`
            : holdsFrom
              ? `Paseo Subscriptions stopped while copying ${shownPath(move.from)} to ${shownPath(move.to)} on another disk, and both are there now. The account still uses ${shownPath(move.from)}: delete ${shownPath(move.to)}, and the move starts again at Paseo Subscriptions' next check.`
              : `Both ${shownPath(move.from)} and ${shownPath(move.to)} are there, and neither holds ${account.label}'s sign-in or key. Delete the one you don't need, and the move is finished or started again at Paseo Subscriptions' next check. Then sign it in again, or give it its key again, from its card.`,
        );
      }
      await adapter?.copyCredentials?.(move.from, move.to);
      await this.store.update((draft) => {
        const target = findAccount(draft, accountId);
        if (target?.home === move.from) target.home = move.to;
      });
      account = findAccount(await this.store.read(), accountId);
    }
    if (account?.home === move.to) {
      // Leave the move on record until its scripts point to the new home.
      if (account.family === "claude" || account.family === "pi") await this.refreshLaunchers([], account.family);
      if (adapter?.dropOldCredentials && !(await adapter.dropOldCredentials(move.from, move.to))) {
        console.log(
          logLine(
            `[Paseo Subscriptions] kept the sign-in saved for ${shownPath(move.from)}: ${shownPath(move.to)} has none of its own`,
          ),
        );
      }
    }
    await forget();
    this.moveNotes.delete(accountId);
    if (account?.home === move.to && atFrom) {
      console.log(
        logLine(
          `[Paseo Subscriptions] ${shownPath(move.from)} is still there after ${account.label} moved to ${shownPath(move.to)}; it's an old copy, left alone (delete it yourself)`,
        ),
      );
    }
    if (account?.home === move.to)
      console.log(
        logLine(
          `[Paseo Subscriptions] moved the home of ${account.label} from ${shownPath(move.from)} to ${shownPath(move.to)}`,
        ),
      );
  }

  /** Stops moving accounts out of folders picked before once none of theirs is left there. */
  private async forgetEmptiedFolders(state: StoredState): Promise<void> {
    const used = (folder: string) =>
      state.accounts.some((account) => account.home && dirname(resolve(account.home)) === resolve(folder)) ||
      Object.values(state.moves).some((move) => dirname(resolve(move.from)) === resolve(folder));
    if (PLACED.every((family) => state[HOMES_KEY[family]].from.every(used))) return;
    await this.store.update((draft) => {
      for (const family of PLACED) draft[HOMES_KEY[family]].from = draft[HOMES_KEY[family]].from.filter(used);
    });
  }

  // ------------------------------------------------------------------ RPC: sign-in

  startLogin(
    family: Family,
    method: LoginMethod,
    accountId?: string,
    proxy?: string,
    shareSessions?: boolean,
    scope?: string,
  ): Promise<LoginView> {
    return this.loginLocks.run(family, () => this.beginLogin(family, method, accountId, proxy, shareSessions, scope));
  }

  private async beginLogin(
    family: Family,
    method: LoginMethod,
    accountId?: string,
    proxyInput?: string,
    shareSessions?: boolean,
    scope?: string,
  ): Promise<LoginView> {
    if (this.stopped) throw new Error("The plugin stopped before sign-in could start.");
    // Pi's added accounts are API keys, and its own login signs in inside Pi.
    if (family === "pi")
      throw new Error(
        "Pi accounts use an Anthropic API key: add one with Add account, or change its key from its card. Sign Pi's own login in with /login inside Pi.",
      );
    let availability = this.availability.get(family);
    if (!availability?.ok) {
      await this.ensureFamily(family);
      availability = this.availability.get(family);
    }
    if (!availability?.ok) throw new Error(`${PROVIDER_NAME[family]} isn't installed on the daemon machine.`);
    // One flow per provider at a time (Codex's browser sign-in uses a fixed local port).
    for (const login of this.logins.values()) {
      if (login.family === family && !login.finishedAt) await this.cancelLogin(login.id);
    }
    const state = await this.store.read();
    if (this.stopped) throw new Error("The plugin stopped before sign-in could start.");
    const existing = accountId ? findAccount(state, accountId) : undefined;
    if (accountId && (!existing || existing.family !== family)) throw new Error("That account no longer exists.");
    if (existing && isBedrockAccount(existing))
      throw new Error(`${existing.label} uses AWS credentials. Change them from its card instead.`);
    if (existing?.auth === "api")
      throw new Error(`${existing.label} uses an API key. Change the key from its card instead.`);
    const main = scope === undefined ? null : resolve(scope);
    if (main !== null) {
      if (family !== "claude" || !existing)
        throw new Error("Only an existing Claude account signs in for a provider's own config folder.");
      if (!existing.identity)
        throw new Error(
          `Paseo Subscriptions doesn't know who ${existing.label} is signed in as yet. Refresh it, then try again.`,
        );
      if (!(claudeMainDirs() ?? []).includes(main))
        throw new Error(
          `No Claude provider routed by Paseo Subscriptions uses ${shownPath(main)} as its config folder.`,
        );
    }
    // The CLI would sign in into the folder the account is leaving, and the sign-in go with it.
    if (existing && (this.moving.has(existing.id) || state.moves[existing.id])) {
      throw new Error(
        `${existing.label}'s folder is being moved. Sign it in again once that's done (its card says when).`,
      );
    }
    // A new account's proxy is in place before the CLI starts, so the sign-in itself goes through it.
    const proxy = !existing && proxyInput?.trim() ? normalizeProxy(proxyInput) : null;
    if (proxy && !this.adapters[family].setProxy)
      throw new Error(`A proxy can't be set for ${FAMILY_LABEL[family]} accounts yet.`);
    // Only a new account's sessions folder is chosen here; an existing one keeps what it has.
    const share = !existing && shareSessions === true;
    this.canShareSessions(family, share);

    const id = this.mintedId();
    const home =
      main !== null && existing
        ? await this.prepareMainHome(main, existing, this.homeNow(existing))
        : existing
          ? existing.home
          : join(homesDir(), `${family}-${id}`);
    const session: LoginSession = {
      id,
      family,
      accountId: existing?.id ?? null,
      home,
      handle: null,
      finishedAt: null,
      saving: false,
      ...(main !== null ? { scope: main } : {}),
      view: {
        id,
        family,
        method,
        accountId: existing?.id ?? null,
        ...(main !== null ? { scope: main } : {}),
        step: "starting",
        url: null,
        codeUrl: null,
        userCode: null,
        message: null,
        startedAt: new Date().toISOString(),
      },
    };
    this.logins.set(id, session);
    try {
      if (!existing && home) {
        // On the cleanup list until the account is saved, so an abandoned sign-in is cleaned up even
        // after a restart. While this run tracks the sign-in, cleanup leaves it alone.
        await this.store.update((draft) => {
          draft.cleanup[home] = {
            family,
            accountId: `${family}-${id}`,
            why: "unfinished",
            at: new Date().toISOString(),
          };
        });
      }
      if (home && proxy) await this.adapters[family].setProxy?.(home, proxy);
      if (home && main === null)
        await this.adapters[family].prepareHome(home, existing ? this.stillHas(existing) : undefined);
      // Shared before the CLI starts, as the proxy is; an abandoned sign-in's home goes with its link.
      if (home && share) await this.adapters[family].shareSessions?.(home, true);
      if (session.finishedAt) return session.view;
      const handle = await this.adapters[family].login(home, method, existing?.identity);
      if (session.finishedAt) {
        handle.cancel();
        return session.view;
      }
      session.handle = handle;
      const sync = () => {
        if (!session.finishedAt) session.view = { ...session.view, ...handle.progress };
      };
      handle.onProgress(sync);
      sync();
      void handle.finished
        .then((result) => this.finishLogin(session, result))
        .catch((error: unknown) => {
          log(`sign-in for ${session.family} failed unexpectedly`, error);
          this.failLogin(session, `Sign-in didn't finish for ${FAMILY_LABEL[session.family]}: ${describe(error)}`);
        });
    } catch (error) {
      log(`sign-in setup for ${session.family} failed`, error);
      this.failLogin(session, `Sign-in couldn't start for ${FAMILY_LABEL[session.family]}: ${describe(error)}`);
    }
    return session.view;
  }

  async submitCode(loginId: string, code: string): Promise<LoginView> {
    const session = this.logins.get(loginId);
    if (!session) throw new Error("That sign-in is no longer available.");
    if (session.finishedAt) throw new Error("That sign-in is no longer available.");
    if (!session.handle) throw new Error("This sign-in has expired. Start again.");
    await session.handle.submitCode(code);
    return session.view;
  }

  async cancelLogin(loginId: string): Promise<LoginView | null> {
    const session = this.logins.get(loginId);
    if (!session) throw new Error("That sign-in is no longer available.");
    if (session.finishedAt) throw new Error("That sign-in is no longer available.");
    session.finishedAt = Date.now();
    session.handle?.cancel();
    session.view = { ...session.view, step: "canceled", message: "Sign-in was canceled." };
    this.scheduleCleanup();
    return session.view;
  }

  private async finishLogin(session: LoginSession, result: { ok: boolean; message: string | null }): Promise<void> {
    if (session.finishedAt) return;
    if (!result.ok) return this.failLogin(session, result.message ?? "Sign-in did not finish.");
    session.view = { ...session.view, step: "verifying", message: null };
    const adapter = this.adapters[session.family];
    const read = await adapter.identity(session.home, { livePlan: true }).catch((error: unknown) => {
      log(`could not verify the ${session.family} sign-in`, error);
      return null;
    });
    if (session.finishedAt) {
      // Canceled while verifying, with the new login already in the home: see whose it is.
      if (session.scope) await this.checkScopeSignIns(session.scope, await this.store.read());
      else if (session.accountId) await this.refreshIdentity(session.accountId);
      return;
    }
    if (!read?.signedIn) {
      if (session.scope && session.home) await adapter.logout(session.home).catch(() => undefined);
      return this.failLogin(
        session,
        "Sign-in finished, but Paseo Subscriptions couldn't confirm the account is signed in. Try again.",
      );
    }

    const state = await this.store.read();
    const existing = findAccount(state, session.accountId);
    if (session.accountId && !existing) return this.failLogin(session, REMOVED_WHILE_SIGNING_IN);
    if (session.scope && existing) return this.finishScopeLogin(session, existing, read);
    // A key without its workspace matches every account of that email: here it's the one signing in again.
    const identity =
      existing && withoutWorkspace(read.identity) && sameAccountIdentity(session.family, existing, read)
        ? { ...read, identity: existing.identity }
        : read;
    /** Signs the refused login out of the home, which leaves an account signing in again signed out. */
    const refuseLogin = async (): Promise<void> => {
      const { home } = session;
      if (!home) return;
      try {
        await adapter.logout(home);
      } catch (error) {
        // An account's next identity check finds the login isn't its own.
        log("could not sign the refused login out", error);
        return;
      }
      if (!existing) return;
      await this.store.update((draft) => {
        const target = findAccount(draft, existing.id);
        if (target?.home !== home) return;
        target.signedIn = false;
        dropNextPick(draft, target);
        replaceSignedOut(draft, target, adapter.portable);
      });
    };
    if (existing?.kind === "managed" && isOtherLogin(existing, identity)) {
      // Signing an account back in must not silently turn it into a different login.
      await refuseLogin();
      const expected = existing.email ?? existing.label;
      return this.failLogin(
        session,
        identity.email
          ? `You signed in as ${identity.email}, but this is ${expected}. Sign in as ${expected}, or use Add account for the other one.`
          : session.family === "codex"
            ? `Couldn't tell which workspace member signed in, because Codex didn't return an email. Sign in again as ${expected}.`
            : `Couldn't verify that this sign-in belongs to ${expected}. Sign in using the original ${FAMILY_LABEL[session.family]} account, or use Add account for a different login.`,
      );
    }
    const refreshCli = session.family === "antigravity" && existing?.kind !== "main";
    if (refreshCli) await this.refreshIdentity(MAIN_ACCOUNT_ID.antigravity);
    const duplicate =
      existing?.kind === "main"
        ? undefined
        : managedLoginDuplicate(
            refreshCli ? await this.store.read() : state,
            session.family,
            identity,
            session.accountId,
          );
    if (duplicate) {
      // One known to be the account's own stays signed in.
      if (!existing?.identity) await refuseLogin();
      return this.failLogin(
        session,
        `${identity.email ?? "That account"} is already added as “${duplicate.label}”. Sign in with a different account.`,
      );
    }
    if (session.finishedAt) return;
    session.finishedAt = Date.now(); // Claim completion before writing, so a late cancel can't race it.

    let accountId = session.accountId;
    let removed = false;
    let handedOver = false;
    let heirId: string | undefined;
    const changedPlans: string[] = [];
    session.saving = true;
    try {
      await this.store.update((draft) => {
        let account = findAccount(draft, accountId);
        if (!account && accountId) {
          // Removed while signing back in: it stays removed (see `remove`).
          removed = true;
          return;
        }
        if (account?.kind !== "main" && managedLoginDuplicate(draft, session.family, identity, accountId)) {
          throw new Error(`${identity.email ?? "That account"} was already added while you were signing in.`);
        }
        if (!account) {
          // A managed account's ID matches its home's folder name, as its cleanup entry does.
          accountId = `${session.family}-${session.id}`;
          account = newAccount({ id: accountId, family: session.family, kind: "managed", home: session.home });
          draft.accounts.push(account);
          if (session.home) delete draft.cleanup[session.home];
        }
        // Renewing an active login does not reset its quota.
        if (!account.signedIn) liftLimits(account);
        this.identitySeq.delete(account.id);
        heirId = planHeir(draft, account);
        handedOver = applyIdentity(account, identity, draft, changedPlans);
        const { portable } = this.adapters[account.family];
        enforceSubscriptionLoginPair(draft, account, portable);
        replaceSignedOut(draft, account, portable);
      });
    } catch (error) {
      // A new account's home is then cleaned up as an unfinished sign-in, like any that failed.
      log("could not save the account just signed in", error);
      session.view = {
        ...session.view,
        step: "failed",
        message: `Signed in, but Paseo Subscriptions couldn't save the account: ${describe(error)}`,
      };
      this.scheduleCleanup();
      return;
    } finally {
      session.saving = false;
    }
    if (removed) {
      session.view = { ...session.view, step: "failed", message: REMOVED_WHILE_SIGNING_IN };
      this.scheduleCleanup();
      return;
    }
    if (accountId) this.identityCheckedAt.set(accountId, Date.now());
    if (accountId && handedOver) this.forgetReading(accountId, heirId);
    else if (accountId && !this.usageRetryAt.get(accountId)?.provider) this.usageRetryAt.delete(accountId);
    this.invalidatePlans(changedPlans);
    if (accountId) this.noteBilling(accountId, identity);
    console.log(logLine(`[Paseo Subscriptions] ${session.accountId ? "signed in to" : "added"} ${accountId}`));
    session.accountId = accountId;
    // A new account's script is there by the time the app says it's added; its home then moves out
    // of `homes/` to where accounts are kept.
    await this.refreshLaunchers().catch((error: unknown) => log("could not write the shell launchers", error));
    session.view = { ...session.view, step: "done", accountId, message: null };
    void this.placeHomes().catch((error: unknown) => log("moving accounts' homes failed", error));
    if (accountId)
      void this.refreshUsage(accountId, true).catch((error: unknown) =>
        log(`usage refresh for ${accountId} failed`, error),
      );
  }

  private async finishScopeLogin(session: LoginSession, account: StoredAccount, identity: Identity): Promise<void> {
    if (session.finishedAt) return;
    const adapter = this.adapters.claude;
    if (!identity.identity || !sameAccountIdentity("claude", account, identity)) {
      if (session.home) await adapter.logout(session.home).catch(() => undefined);
      const expected = account.email ?? account.label;
      return this.failLogin(
        session,
        `You signed in as ${identity.email ?? "another account"}, but this is ${expected}. Sign in as ${expected}.`,
      );
    }
    if (session.finishedAt) return;
    session.finishedAt = Date.now();
    if (session.scope) await this.checkScopeSignIns(session.scope, await this.store.read());
    session.view = { ...session.view, step: "done", message: null };
    console.log(logLine(`[Paseo Subscriptions] ${account.label} signed in for ${session.scope}`));
  }

  private failLogin(session: LoginSession, message: string): void {
    if (session.finishedAt) return;
    session.finishedAt = Date.now();
    session.handle?.cancel();
    session.view = { ...session.view, step: "failed", message };
    this.scheduleCleanup();
  }
}

// -------------------------------------------------------------------- helpers

function changedMeanwhile(label: string): string {
  return `${label}'s settings were changed while these were being saved. Check them and try again.`;
}

/** A Bedrock account's settings without the ones that don't take part in signing in. */
function bedrockCredentials({ models: _models, prices: _prices, ...credentials }: BedrockAccount) {
  return credentials;
}

/** What the add and edit forms send for a Bedrock account. */
interface BedrockInput {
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
function bedrockFromInput(input: BedrockInput, current: BedrockAccount | null): BedrockAccount {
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
function apiView(api: ApiSummary | null | undefined): AccountView["api"] {
  return api ? ApiSummarySchema.parse(api) : null;
}

/** An API account's fields as the app sends them. */
type ApiAccountInput = Partial<TrafficSwitches> & { keyKind?: ApiKeyKind; baseUrl?: string };

/** The traffic switches in `input`, each off unless it's on. */
function trafficSwitches(input: Partial<TrafficSwitches>): TrafficSwitches {
  return {
    disableTelemetry: input.disableTelemetry === true,
    disableErrorReporting: input.disableErrorReporting === true,
    disableNonessentialTraffic: input.disableNonessentialTraffic === true,
  };
}

function joinDetails(...details: Array<string | null>): string | null {
  const text = details.filter((detail): detail is string => !!detail).join(" ");
  return text || null;
}

/** What to do when Claude Code finds the agent's model missing in a Bedrock account's region. */
function bedrockModelNote(label: string, model: string): string {
  return `Bedrock in ${label}'s region doesn't offer ${model}, which Claude Code picked for this agent's model. Claude Code's built-in Bedrock defaults for the opus, sonnet and haiku aliases can be older than a region offers: set the Opus, Sonnet and Haiku models in ${label}'s Bedrock settings (an inference profile your AWS account has, such as global.anthropic.claude-sonnet-5-5), or pick another model for this agent. ${label} stays usable for other models.`;
}

/** The timeline's word on work that moved onto a paid API account by itself (with `paidApiFallback` on; see `isPaidStandIn`). */
function paidFallbackNote(account: StoredAccount): string {
  if (isBedrockAccount(account)) {
    return `Every Claude subscription account is out, so this runs on ${account.label}: AWS Bedrock, a paid API billed per token. It moves back to a Claude account once one has room.`;
  }
  if (isAzureAccount(account)) {
    return `Every ChatGPT subscription account is out, so this runs on ${account.label}: Azure OpenAI, a paid API billed per token. New agents go back to a ChatGPT account once one has room.`;
  }
  if (account.family === "codex") {
    return `Every ChatGPT subscription account is out, so this runs on ${account.label}: an OpenAI API key, billed per use. New agents go back to a ChatGPT account once one has room.`;
  }
  return `Every Claude subscription account is out, so this runs on ${account.label}: an API key, billed per use. It moves back to a Claude account once one has room.`;
}

/**
 * What tells an API key's account from another: where the key goes, and a short hash of the key.
 * A Claude or Pi key with a blank base URL, or Anthropic's, goes to `anthropic`; a ChatGPT one
 * always goes to OpenAI's API (`OPENAI_API_IDENTITY`).
 */
function apiIdentity(family: Family, baseUrl: string | null, digest: string): string {
  if (family === "codex") return `${OPENAI_API_IDENTITY}|${digest}`;
  return `api|${baseUrl === null || baseUrl === ANTHROPIC_API ? "anthropic" : baseUrl}|${digest}`;
}

/** Whether `identity`, as an account was saved with, is `wanted`: one saved with Anthropic's API typed out is the same as one without. */
function sameApiIdentity(identity: string | null, wanted: string): boolean {
  return identity !== null && identity.replace(`api|${ANTHROPIC_API}|`, "api|anthropic|") === wanted;
}

/** An API account's base URL as typed: required (and https:// unless loopback) for an Antigravity gateway. */
function apiBaseUrl(family: Family, input: string | undefined): string | null {
  if (family === "antigravity") return normalizeAntigravityGatewayUrl(input);
  return input?.trim() ? normalizeBaseUrl(input) : null;
}

function keyDigest(key: string): string {
  // Hash the NFC spelling: the same key pasted in NFD is the same account, not a duplicate.
  return createHash("sha256").update(key.normalize("NFC")).digest("hex").slice(0, 16);
}

async function assertVertexIdentity(account: StoredAccount) {
  const settings = account.vertex;
  if (!settings) throw new Error("Missing Vertex AI settings.");
  const file = await readVertexFile(settings.credentialsPath);
  if (account.identity !== `vertex|${keyDigest(file.email)}|${settings.project}|${settings.region}`)
    throw new Error("The service account file changed. Verify it again in Vertex AI settings.");
}

function isVertexModel(model: string) {
  return /^google-vertex(?:-anthropic)?\//.test(model);
}

/** Takes a home that's an account's again off the cleanup list, however its path was written. */
function keepHome(state: StoredState, home: string): void {
  for (const folder of Object.keys(state.cleanup)) if (resolve(folder) === resolve(home)) delete state.cleanup[folder];
}

function newAccount(
  fields: Pick<StoredAccount, "id" | "family" | "kind" | "home"> & Partial<Pick<StoredAccount, "auth" | "provider">>,
): StoredAccount {
  return {
    auth: "subscription",
    ...fields,
    label: "",
    autoLabel: true,
    email: null,
    plan: null,
    organization: null,
    identity: null,
    signedIn: true,
    disabled: false,
    limitedUntil: null,
    limitKind: null,
    limitedAt: null,
    modelLimits: {},
    createdAt: new Date().toISOString(),
  };
}

function accountLimitEnd(
  until: string | null,
  ceiling: UsageWindow | undefined,
  modelReset?: string | null,
): string | null {
  if (ceiling?.resetsAt === null || modelReset === null) return null;
  const reset = ceiling?.resetsAt;
  const end = reset && (!until || Date.parse(reset) > Date.parse(until)) ? reset : until;
  return modelReset && (!end || Date.parse(modelReset) > Date.parse(end)) ? modelReset : end;
}

function limitEnd(
  account: StoredAccount | undefined,
  model: string | null | undefined,
  now: number,
  usage: Usage | undefined,
): string | null {
  if (!account) return null;
  return accountLimitEnd(
    isLimited(account, now) ? account.limitedUntil : null,
    quotaCeilingHit(account, usage, now),
    modelQuotaLimit(account, now, model, usage)?.until,
  );
}

type Limit = Pick<StoredAccount, "limitedUntil" | "limitKind" | "limitedAt" | "limitSource">;

/** Lifts the limit on the whole account; the limits of single models stay. */
function liftLimit(account: StoredAccount): void {
  account.limitedUntil = null;
  account.limitKind = null;
  account.limitedAt = null;
  delete account.limitSource;
}

function liftLimits(account: StoredAccount): void {
  liftLimit(account);
  account.modelLimits = {};
}

/** Refuses an API account whose key and endpoint (or AWS credentials and region) another one has. */
function refuseTwin(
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
function trimPrices(prices: Record<string, ApiPrice>): Record<string, ApiPrice> {
  return Object.fromEntries(
    Object.entries(prices).flatMap(([model, price]) => (model.trim() ? [[model.trim(), price] as const] : [])),
  );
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
function managedLoginDuplicate(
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

function subscriptionLoginPeer(state: StoredState, account: StoredAccount): StoredAccount | undefined {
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
function preferSubscriptionLogin(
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
function isOtherLogin(account: StoredAccount, identity: Identity): boolean {
  return identity.signedIn && isOtherIdentity(account.family, account, identity);
}

/**
 * Applies what a check of a login read. A CLI login that now shares an added account's subscription is
 * paused for it, as is one whose partner is back from an API key; two that already shared one stay as
 * the user has them, except ChatGPT's.
 */
function applyCheckedIdentity(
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
function replaceSignedOut(state: StoredState, account: StoredAccount, portable: boolean): void {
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
function resumeKeyLogins(state: StoredState, family: Family): void {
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
function resumePartners(state: StoredState, account: StoredAccount): void {
  for (const partner of accountsOf(state, account.family)) {
    if (partner.pausedFor === account.id && !holdsApiKey(partner)) copyMaximums(partner, account);
  }
  endPauses(state, account, (partner) => partner.pausedFor === account.id);
}

/** Says when the CLI login's account was replaced by a different one, which drops what the slot knew of the old one's limit. */
function applyIdentity(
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

function enforceSubscriptionLoginPair(state: StoredState, account: StoredAccount, portable: boolean): void {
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

type AgentSnapshot = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

function toAgentInfo(agent: AgentSnapshot): AgentInfo {
  const { metadata } = agent;
  return {
    id: agent.id,
    provider: agent.provider,
    workspaceId: agent.workspaceId ?? null,
    status: agent.status,
    inTurn: Boolean(agent.activeTurn),
    hasPendingTurn: Boolean(agent.activeTurn || agent.nextTurnPending || agent.pendingPermissions?.length),
    archived: Boolean(agent.archivedAt),
    hasHistory: Boolean(agent.lastUserMessageAt),
    title: agent.title ?? null,
    parentId: agent.labels?.[PARENT_LABEL]?.trim() || null,
    asking: (agent.pendingPermissions?.length ?? 0) > 0,
    lastMessageAt: Date.parse(agent.lastUserMessageAt ?? "") || 0,
    updatedAt: Date.parse(agent.updatedAt) || 0,
    backgroundWork: backgroundWorkCount(agent),
    waitingOn: (agent as { waitingOn?: number | null }).waitingOn ?? 0,
    named: metadata?.[AGENT_METADATA_KEY] === agent.id,
    model: agent.model ?? agent.runtimeInfo?.model ?? null,
    managedFast: metadata?.[CODEX_FAST_METADATA_KEY] === true,
  };
}

/** The agent, or null once Paseo says it doesn't know it. A lookup that fails throws. */
async function lookUpAgent(paseo: PaseoApi, agentId: string): Promise<AgentInfo | null> {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  return agent ? toAgentInfo(agent) : null;
}

/** The agent, or null if it's gone or can't be looked up: for callers that then leave it alone. */
async function agentInfo(paseo: PaseoApi, agentId: string): Promise<AgentInfo | null> {
  return lookUpAgent(paseo, agentId).catch(() => null);
}

/** The agent; null once Paseo says it has no such agent or it's a hidden helper; undefined while Paseo can't say. */
async function findAgent(paseo: PaseoApi, agentId: string): Promise<AgentInfo | null | undefined> {
  const agent = await paseo.agents
    .ref(agentId)
    .refresh()
    .then(
      (result) => result?.agent ?? null,
      () => undefined,
    );
  if (agent === undefined) return undefined;
  return agent && !(agent as { internal?: boolean }).internal ? toAgentInfo(agent) : null;
}

function unchecked(error: unknown): ReopenResult {
  return {
    outcome: "failed",
    error: `Paseo couldn't say what the agent is doing (${describe(error)})`,
    timedOut: false,
    unchecked: true,
  };
}

const MAX_PAGES = 100;

const INCOMPLETE_AGENTS = "Paseo returned an incomplete agent list. Check the host before retrying.";

/** Open tabs that carry on `source`'s work, itself or through another tab, archived or not. Last used first. */
async function continuationTabs(paseo: PaseoApi, source: string): Promise<AgentInfo[]> {
  const tabs = new Map<string, { info: AgentInfo; from: string }>();
  const complete = await scanAgents(paseo, { includeArchived: true, includeBackground: true }, (agent) => {
    const from = continuedFrom(agent.labels);
    if (from) tabs.set(agent.id, { info: toAgentInfo(agent), from });
  });
  if (!complete) throw new Error(INCOMPLETE_AGENTS);
  // A Set visits what's added to it on the way.
  const work = new Set([source]);
  for (const id of work) for (const [tab, { from }] of tabs) if (from === id) work.add(tab);
  return [...tabs.values()]
    .flatMap(({ info }) => (info.id !== source && work.has(info.id) && !info.archived ? [info] : []))
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
}

async function matchingAgents(paseo: PaseoApi, matches: (agent: AgentSnapshot) => boolean): Promise<AgentInfo[]> {
  const agents: AgentInfo[] = [];
  const complete = await scanAgents(paseo, { includeBackground: true }, (agent) => {
    if (matches(agent)) agents.push(toAgentInfo(agent));
  });
  if (!complete) throw new Error(INCOMPLETE_AGENTS);
  return agents;
}

async function scanAgents(
  paseo: PaseoApi,
  filter: { includeArchived?: boolean; includeBackground?: boolean } | undefined,
  visit: (agent: AgentSnapshot) => void,
): Promise<boolean> {
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await paseo.agents.list({
      ...(filter ? { filter } : {}),
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent } of result.entries) visit(agent);
    if (!result.pageInfo.hasMore) return true;
    const next = result.pageInfo.nextCursor;
    if (!next || next === cursor) return false;
    cursor = next;
  }
  return false;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Whether `task` settles within `ms`. A rejection then is the caller's to read from `task`. */
async function settles(task: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, ms));
  });
  try {
    return await Promise.race([
      task.then(
        () => true,
        () => true,
      ),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** What a reload that didn't work means for the agent, for its timeline note. */
function failureDetail(result: { error: string; timedOut: boolean; unchecked?: boolean }): string {
  if (result.unchecked) return `It wasn't reloaded, since ${result.error.replace(/\.$/, "")}. It moves on a later try.`;
  return result.timedOut
    ? "Paseo didn't confirm the reload in time, so it may have moved already."
    : `Reloading it didn't work: ${result.error.replace(/\.$/, "")}.`;
}

export function describe(error: unknown): string {
  return logLine(error instanceof Error ? error.message : String(error));
}

/** One log line, personal data out: emails/identity keys, home usernames, proxy credentials and secret-shaped values removed, newlines collapsed. Labels can be a full email, so callers redact the whole line, not only error text. */
export function logLine(text: string): string {
  return maskProxyInText(describeError(text.replace(/[\r\n]+/g, " "), homedir()));
}

function log(message: string, error: unknown): void {
  console.error(logLine(`[Paseo Subscriptions] ${message}`), describe(error));
}
