import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CodexFastZoneSchema } from "../../shared/codex-fast-date";
import {
  AccountKindSchema,
  ApiProviderSchema,
  AuthKindSchema,
  type BackupSummary,
  BrowserProfileSchema,
  ExcludedModelsSchema,
  type Family,
  FamilySchema,
  SelectionReasonSchema,
  VertexPathSchema,
  VertexSchema,
} from "../../shared/model";
import { isRecord } from "../../shared/record";
import { mergeCursorAccounts } from "./cursor-merge";
import {
  copyFileSecret,
  fileVersion,
  listDirectoryNames,
  Mutex,
  parseJson,
  pruneToNewest,
  readRecoverableJson,
  readText,
  snapshotsToKeep,
  timestampStamp,
  writeTextAtomic,
} from "./json-file";
import { shownPath, statePath } from "./paths";
import { describeError } from "./redact";

export const StoredAccountSchema = z
  .object({
    id: z.string(),
    family: FamilySchema,
    label: z.string(),
    /** The label was generated from the email and may be replaced when the identity is learned. */
    autoLabel: z.boolean().default(true),
    kind: AccountKindSchema,
    /** How it signs in. `api` accounts (added Pi accounts) are only used when chosen, never by automatic routing. */
    auth: AuthKindSchema.default("subscription"),
    /**
     * The paid API an `api` account stands in for a subscription on (an Azure OpenAI account's
     * `azure`, an AWS Bedrock account's `bedrock`), set when it's added. Missing for every other
     * account, API-key ones included.
     */
    provider: ApiProviderSchema.optional(),
    vertex: VertexSchema.extend({ credentialsPath: VertexPathSchema }).optional(),
    /** Credential home (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`). `null` for the CLI login. */
    home: z.string().nullable(),
    email: z.string().nullable().default(null),
    plan: z.string().nullable().default(null),
    /** Even a confirmed absence of a plan outranks stale local credentials. */
    planVerified: z.boolean().optional(),
    organization: z.string().nullable().default(null),
    /** Stable identity for duplicate account detection. */
    identity: z.string().nullable().default(null),
    signedIn: z.boolean().default(true),
    /** User-disabled. Keeps sign-in but receives no routed work. */
    disabled: z.boolean().default(false),
    /** The paired login that paused this one. A manual disable has no partner. */
    pausedFor: z.string().optional(),
    limitedUntil: z.string().nullable().default(null),
    /** A Cursor account that became a Grok account and has not signed in to Grok yet (see `mergeCursorAccounts`). */
    mergedFromCursor: z.literal(true).optional(),
    /** Limit type for `limitedUntil`. Usage readings clear only `window` limits. */
    limitKind: z.enum(["window", "budget"]).nullable().default(null),
    /** When the current limit was recorded. */
    limitedAt: z.string().nullable().default(null),
    /**
     * What reported the current limit: a turn's limit notice, or a usage reading. Missing for limits
     * saved by earlier versions, which count as a turn's.
     */
    limitSource: z.enum(["turn", "reading"]).optional(),
    /** Provider refusal shown on an Azure or Bedrock account's card while signed out. */
    apiError: z.string().nullable().optional(),
    /**
     * When a banked reset was last spent on this account. Persisted so a restart within the
     * reset grace still dedups a repeated spend instead of spending a second credit.
     */
    lastResetAt: z.string().optional(),
    /**
     * A reset claim without a definitive reply yet, kept so a retry (even after a restart)
     * reuses the same dedup id instead of spending a second credit. Cleared on a definitive reply.
     */
    pendingReset: z
      .object({ key: z.string(), claimId: z.string(), at: z.string() })
      .transform((claim) =>
        claim.key && claim.claimId && Number.isFinite(Date.parse(claim.at)) ? claim : { key: "", claimId: "", at: "" },
      )
      .optional(),
    /**
     * Limits of one model's own window ("Weekly · Fable"), keyed by the lowercase scope name. They keep
     * agents on that model off the account; the account itself stays usable for every other model.
     */
    modelLimits: z
      .record(z.string(), z.object({ until: z.string(), at: z.string(), source: z.enum(["turn", "reading"]) }))
      .default({}),
    excludedModels: ExcludedModelsSchema.optional(),
    quotaCeilings: z.record(z.string(), z.number().int().min(1).max(99)).optional(),
    /**
     * The user's order for this account among its family's: when routing picks an account by itself, one
     * with room and a lower number goes first, whatever the others have left. Unnumbered accounts come after.
     */
    priority: z.number().int().min(1).max(9).optional(),
    weight: z.number().int().min(1).max(9).optional(),
    /** Last calendar day (in `codexFastZone`, else UTC) on which Fast may be enabled on this login. */
    codexFastUntil: z.iso.date().optional(),
    /**
     * Named zone the date was picked in; a fixed offset freezes across DST, so it is not stored.
     * The transform below drops an unusable stored value (an older client's offset, a zone this
     * runtime no longer knows) rather than failing the whole registry load: the date then reads
     * as UTC, the pre-zone meaning.
     */
    codexFastZone: z.string().trim().min(1).max(80).optional(),
    /** Optional isolated in-app browser profile metadata (experimental). */
    browserProfile: BrowserProfileSchema.optional(),
    createdAt: z.string(),
  })
  .transform(({ lastResetAt, pendingReset, codexFastZone, modelLimits, limitSource, ...account }) => {
    const valid = (at: string | null | undefined): at is string => Boolean(at) && Number.isFinite(Date.parse(at ?? ""));
    // The limit fields go together: without a readable `limitedUntil` there is no limit, and an unreadable
    // `limitedAt` goes with its source, leaving the limit as one with no recorded time.
    const limited = valid(account.limitedUntil);
    const limitedAt = limited && valid(account.limitedAt) ? account.limitedAt : null;
    return {
      ...account,
      limitedUntil: limited ? account.limitedUntil : null,
      limitKind: limited ? account.limitKind : null,
      limitedAt,
      ...(limitSource && limited && limitedAt === account.limitedAt && { limitSource }),
      modelLimits: Object.fromEntries(
        Object.entries(modelLimits).filter(([, limit]) => valid(limit.until) && valid(limit.at)),
      ),
      ...(valid(lastResetAt) && { lastResetAt }),
      ...(pendingReset?.key && pendingReset.claimId && { pendingReset }),
      ...(codexFastZone && CodexFastZoneSchema.safeParse(codexFastZone).success && { codexFastZone }),
    };
  });
export type StoredAccount = z.infer<typeof StoredAccountSchema>;

const PlainBindingSchema = z.object({
  accountId: z.string(),
  /**
   * `user`: chosen in the UI. `auto`: moved after a limit, or kept on its account when the default
   * changed. `balance`: spread at creation.
   * `thread`: a conversation that can't change accounts, pinned where it started.
   */
  source: z.enum(["user", "auto", "balance", "thread"]),
  at: z.string(),
  selectionReason: SelectionReasonSchema.optional(),
  /**
   * Paseo Subscriptions bound the agent to a paid stand-in by itself (a fork while every subscription was out, or
   * kept there when the default changed), so it isn't the agent's own route: routing lets go of it once
   * a subscription account can take the agent, even after `paidApiFallback` is turned off and a Claude
   * key no longer counts as a stand-in (see `chooseAccount` and `Service.leavesPaid`).
   */
  standIn: z.literal(true).optional(),
  /**
   * Keep the agent on this account even while it's at its limit (it runs on the account's extra
   * usage, say): routing doesn't swap it, and a limit doesn't move it or carry it on elsewhere. Only
   * set by `subscriptions.agents.account` with `allowLimited`; signed-out and disabled accounts still swap.
   */
  allowLimited: z.literal(true).optional(),
  /** Another account couldn't read this Codex thread: it carries on elsewhere in a new tab, never in its own. */
  newTabOnly: z.literal(true).optional(),
});

/** What a continuation says of an agent in it, to put back with its binding. */
const ConversationMemberPinSchema = z.object({
  chainId: z.string(),
  accountId: z.string(),
  identity: z.string().nullable(),
  email: z.string().nullable(),
});
export type ConversationMemberPin = z.infer<typeof ConversationMemberPinSchema>;

const BindingSchema = PlainBindingSchema.extend({
  /**
   * The account a Codex thread was moved off in the same tab, until a completed turn shows that the
   * binding's account can read the thread: when it can't, the thread goes back and a new tab opens.
   */
  unproven: z
    .object({
      reason: z.enum(["manual", "limit"]),
      fromAccountId: z.string(),
      previousBinding: PlainBindingSchema,
      members: z.array(ConversationMemberPinSchema),
      /** The account the thread's last session ran on: the binding's once the move has landed. */
      ranOn: z.string().optional(),
    })
    .optional(),
});
export type Binding = z.infer<typeof BindingSchema>;

const LiveSessionSchema = z.object({
  accountId: z.string(),
  family: FamilySchema,
  openedAt: z.string(),
  /** Ignore late quota reports after the same profile switches Vertex projects. */
  vertexIdentity: z.string().optional(),
  /**
   * Opened on a paid stand-in only because every subscription account was out (`paidApiFallback`),
   * not because the agent routes there. Kept with the session, so the agent still leaves it once a
   * subscription account has room after the setting is turned off (see `Service.leavesPaid`).
   */
  standIn: z.literal(true).optional(),
});
export type LiveSession = z.infer<typeof LiveSessionSchema>;

const TimelineMarkSchema = z.object({ epoch: z.string(), seq: z.number().int().nonnegative() });
export type TimelineMark = z.infer<typeof TimelineMarkSchema>;

/** An OpenCode fork of one source agent: where the work continues and how much of the source it has. */
const OpenCodeForkSchema = z.object({
  /** The OpenCode agent carrying the source's work. */
  forkAgentId: z.string(),
  /** How much of the source the fork has already received. */
  seen: TimelineMarkSchema.optional(),
  /**
   * Written before a create or a send. An uncertain dispatch must never start a second fork or send
   * a second copy: retry it exactly, or reconcile its receipt. Only IDs, marks, digests and the
   * create configuration are stored; no transcript text or credentials.
   */
  pending: z
    .object({
      stage: z.enum(["creating", "sending"]),
      targetId: z.string(),
      messageId: z.string(),
      seen: TimelineMarkSchema,
      /** The exact create configuration (`provider` is Paseo's `provider/model` string). */
      config: z
        .object({
          provider: z.string(),
          modeId: z.string(),
          thinkingOptionId: z.string().optional(),
          /**
           * Original request identity and location, checked against the created target before its
           * handoff is sent. A create that never landed is built again from current settings.
           */
          workspaceId: z.string().nullable().optional(),
          cwd: z.string().nullable().optional(),
          parentId: z.string().nullable().optional(),
          title: z.string().optional(),
          /**
           * The exact generic reason the first prompt gave for this fork, frozen with it: a retry
           * must rebuild the same prompt, whatever trigger the retry itself came from. Missing on
           * reservations saved by earlier versions, which then stay uncertain, not guess.
           */
          why: z.string().optional(),
        })
        .optional(),
      /** SHA-256 of the exact sent text, so a receipt survives a provider reload. */
      sentDigest: z.string().optional(),
      /**
       * The create was seen to fail. Paseo keeps a failed request under its idempotency key, so a
       * retry with another request needs new IDs. Without it, the outcome is unknown and only the
       * reserved request may be sent again.
       */
      createFailed: z.boolean().optional(),
      /** The create's key can never land: Paseo lost that create mid-run, or holds another request under the key. */
      createOutcomeUnknown: z.boolean().optional(),
    })
    .optional(),
});
export type OpenCodeFork = z.infer<typeof OpenCodeForkSchema>;

/**
 * Set when recovery lost a source's OpenCode fork record (key: the source agent ID), or every
 * source's (key `*`, when the registry couldn't be read at all). Until that source has a record
 * again, nothing is sent or forked for it automatically; a manual fork asks once (`told`) first.
 * The next OpenCode fork settles `*`: each source with an OpenCode continuation gets its own hold,
 * and `*` goes.
 */
const OpenCodeHoldSchema = z.object({ at: z.string(), told: z.boolean().optional() });
export const ALL_SOURCES = "*";

const ContinuationMemberSchema = z.object({
  accountId: z.string(),
  identity: z.string().nullable(),
  email: z.string().nullable(),
  /** Timeline ranges already known by this tab; no conversation text is stored here. */
  seen: z.record(z.string(), TimelineMarkSchema).default({}),
  /** Reserved/created without a handoff; not a source of task history yet. */
  unstarted: z.boolean().optional(),
});
const ContinuationChainSchema = z.object({
  activeAgentId: z.string(),
  members: z.record(z.string(), ContinuationMemberSchema),
  /** A full fallback that replaces history from deleted/moved tabs. */
  baselineMessageId: z.string().optional(),
  /** Written before dispatch. An uncertain dispatch must never start a second turn. */
  pending: z
    .object({
      agentId: z.string(),
      messageId: z.string(),
      seen: z.record(z.string(), TimelineMarkSchema),
      stage: z.enum(["creating", "sending"]).default("sending"),
      replaceHistory: z.array(z.string()).optional(),
      /** The agent a new tab is created under. A retried creation must repeat its first request. */
      parent: z.string().optional(),
    })
    .optional(),
});
export type ContinuationChain = z.infer<typeof ContinuationChainSchema>;

/** A one-time choice: the next new agent of this family starts on this account (until it expires). */
const NextAgentPickSchema = z.object({
  accountId: z.string(),
  // Expiry gates the pick (`Date.parse(pick.until) > now`); an unparseable one would read as
  // already spent everywhere yet stay stored, unlike a model limit, which load drops.
  until: z.string().refine((until) => Number.isFinite(Date.parse(until)), "unparseable pick expiry"),
});
export type NextAgentPick = z.infer<typeof NextAgentPickSchema>;

/** A home to sign out and delete once nothing runs on it any more. */
const CleanupSchema = z.object({
  family: FamilySchema,
  /** The account it was (or was going to be) the home of; its agents' sessions name this ID. */
  accountId: z.string(),
  /** `removed`: the user removed the account. `unfinished`: a new account whose sign-in hasn't been saved yet. */
  why: z.enum(["removed", "unfinished"]),
  at: z.string(),
  /**
   * Only sign it out: the home of a removed account the user asked to sign out, kept outside
   * the plugin's `homes/`, so its folder is theirs and stays.
   */
  signOutOnly: z.boolean().optional(),
  /** Isolated browser profile directory allocated for an unfinished sign-in. */
  browserProfileDir: z.string().optional(),
});
export type Cleanup = z.infer<typeof CleanupSchema>;

/**
 * Where a family's added accounts' homes are kept: `dir` (null for the default, beside their
 * scripts), and folders picked before whose accounts still move to it.
 */
const HomesSchema = z.object({
  dir: z.string().nullable().default(null),
  from: z.array(z.string()).default([]),
});
export type Homes = z.infer<typeof HomesSchema>;

/**
 * A home being moved, written before anything moves, so a move cut short is finished from here.
 * `family`: whose home it is (missing in records of earlier versions; the account says whose).
 */
const MoveSchema = z.object({ from: z.string(), to: z.string(), at: z.string(), family: FamilySchema.optional() });
export type Move = z.infer<typeof MoveSchema>;

export const StoredStateSchema = z
  .object({
    version: z.literal(1).default(1),
    accounts: z.array(StoredAccountSchema).default([]),
    // Absent when off. Restore only the CLI logins disabled by this switch.
    pausedCliLogins: z.array(z.string()).optional(),
    defaults: z
      .object({
        claude: z.string().nullable().default(null),
        codex: z.string().nullable().default(null),
        pi: z.string().nullable().default(null),
        // Families added later than Pi may be absent (none chosen), so registries and fixtures written before them load as they are.
        grok: z.string().nullable().optional(),
        antigravity: z.string().nullable().optional(),
        muse: z.string().nullable().optional(),
      })
      .default({ claude: null, codex: null, pi: null }),
    /** Per-agent overrides of the default account. */
    bindings: z.record(z.string(), BindingSchema).default({}),
    /** Which account each agent's live provider session was opened with. */
    sessions: z.record(z.string(), LiveSessionSchema).default({}),
    continuations: z.record(z.string(), ContinuationChainSchema).default({}),
    /** Per-source OpenCode fork records. OpenCode is an agent program, not an account provider. */
    opencodeForks: z.record(z.string(), OpenCodeForkSchema).default({}),
    opencodeHolds: z.record(z.string(), OpenCodeHoldSchema).default({}),
    /**
     * Homes to clean up, by path. Only these are ever signed out or deleted: a home missing from
     * `accounts` may just be missing from a damaged or hand-edited registry.
     */
    cleanup: z.record(z.string(), CleanupSchema).default({}),
    nextAgent: z
      .object({
        claude: NextAgentPickSchema.nullable().default(null),
        codex: NextAgentPickSchema.nullable().default(null),
        pi: NextAgentPickSchema.nullable().default(null),
        grok: NextAgentPickSchema.nullable().optional(),
        antigravity: NextAgentPickSchema.nullable().optional(),
        muse: NextAgentPickSchema.nullable().optional(),
      })
      .default({ claude: null, codex: null, pi: null }),
    /** Where added Pi accounts' homes are kept: `dir` (null: `~/.pi-config`), and folders picked before whose accounts still move to it. */
    piHomes: HomesSchema.default({ dir: null, from: [] }),
    claudeLaunchers: z.enum(["paseo", "both"]).optional(),
    /** Where added Claude accounts' homes are kept, as for Pi's (`dir` null: `~/.claude-config`). */
    claudeHomes: HomesSchema.default({ dir: null, from: [] }),
    /** Homes being moved, by account (see `Service.placeHomes`). */
    moves: z.record(z.string(), MoveSchema).default({}),
  })
  .superRefine((state, ctx) => {
    const ids = new Set<string>();
    const homes = new Set<string>();
    const browserProfiles = new Set<string>();
    state.accounts.forEach((account, index) => {
      // An empty id is no id: `findAccount` answers undefined for it, so the account would be
      // registered yet unreachable by every lookup that names it.
      if (!account.id) ctx.addIssue({ code: "custom", path: ["accounts", index, "id"], message: "empty account id" });
      if (ids.has(account.id))
        ctx.addIssue({ code: "custom", path: ["accounts", index, "id"], message: "duplicate account id" });
      ids.add(account.id);
      if (account.home !== null) {
        if (homes.has(account.home))
          ctx.addIssue({ code: "custom", path: ["accounts", index, "home"], message: "duplicate account home" });
        homes.add(account.home);
      }
      const profileDir = account.browserProfile?.profileDir;
      if (profileDir) {
        if (browserProfiles.has(profileDir))
          ctx.addIssue({
            code: "custom",
            path: ["accounts", index, "browserProfile", "profileDir"],
            message: "duplicate browser profile directory",
          });
        browserProfiles.add(profileDir);
      }
    });
    // `pausedCliLogins` is a set of account ids (see `pauseCliLogins`): no repeats.
    const paused = new Set<string>();
    for (const id of state.pausedCliLogins ?? []) {
      if (paused.has(id))
        ctx.addIssue({ code: "custom", path: ["pausedCliLogins"], message: "duplicate paused account id" });
      paused.add(id);
    }
    // Referential integrity for references cleared by `Service.remove` in the same write (orphans
    // in defaults/picks/pausedCliLogins/moves break routing). Sessions/bindings may outlive removed
    // accounts until cleanup (`findAccount` fallback); `cleanup`/`continuations` retain gone IDs
    // intentionally.
    const unknown = (accountId: string | null | undefined) =>
      accountId !== null && accountId !== undefined && !ids.has(accountId);
    // Defaults/picks must match their family (avoids stale `isDefault` flags in views).
    const byId = new Map(state.accounts.map((account) => [account.id, account]));
    const wrongFamily = (family: string, accountId: string | null | undefined) =>
      !!accountId && byId.get(accountId)?.family !== family;
    for (const [family, chosen] of Object.entries(state.defaults))
      if (unknown(chosen))
        ctx.addIssue({ code: "custom", path: ["defaults", family], message: "default names an unknown account" });
      else if (wrongFamily(family, chosen))
        ctx.addIssue({
          code: "custom",
          path: ["defaults", family],
          message: "default names an account of another family",
        });
    for (const [family, pick] of Object.entries(state.nextAgent))
      if (unknown(pick?.accountId))
        ctx.addIssue({
          code: "custom",
          path: ["nextAgent", family, "accountId"],
          message: "pick names an unknown account",
        });
      else if (wrongFamily(family, pick?.accountId))
        ctx.addIssue({
          code: "custom",
          path: ["nextAgent", family, "accountId"],
          message: "pick names an account of another family",
        });
    for (const id of state.pausedCliLogins ?? [])
      if (unknown(id))
        ctx.addIssue({ code: "custom", path: ["pausedCliLogins"], message: "paused entry names an unknown account" });
    for (const accountId of Object.keys(state.moves))
      if (unknown(accountId))
        ctx.addIssue({ code: "custom", path: ["moves", accountId], message: "move names an unknown account" });
    // `pausedFor` marks the peer this login is paused for (see `preferSubscriptionLogin`); `remove`
    // clears it in the same write as the account, so a dangling value is an orphan too. A peer is
    // of the same family by construction, so one of another family can never be the pairing.
    state.accounts.forEach((account, index) => {
      if (
        unknown(account.pausedFor) ||
        account.pausedFor === account.id ||
        (account.pausedFor !== undefined && byId.get(account.pausedFor)?.family !== account.family)
      )
        ctx.addIssue({
          code: "custom",
          path: ["accounts", index, "pausedFor"],
          message: "pausedFor names an unknown account",
        });
    });
  });
export type StoredState = z.infer<typeof StoredStateSchema>;

export const MAIN_ACCOUNT_ID: Record<Family, string> = {
  claude: "claude-main",
  codex: "codex-main",
  pi: "pi-main",
  grok: "grok-main",
  antigravity: "antigravity-main",
  muse: "muse-main",
};

export function emptyState(): StoredState {
  return StoredStateSchema.parse({});
}

/**
 * Keeps every valid entry, so one bad record (say, after a downgrade) can't wipe
 * the accounts and every Codex thread's pin. Reports whether anything had to be dropped.
 */
export function salvageState(saved: unknown): { state: StoredState; dropped: boolean } {
  const raw = mergeCursorAccounts(saved).raw;
  const whole = StoredStateSchema.safeParse(raw);
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const keep = <T>(schema: z.ZodType<T>, value: unknown): T | undefined => {
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  };
  // First account wins a duplicated id or home: later twins would shadow it in every lookup by id or home.
  const accounts: StoredAccount[] = [];
  const seenIds = new Set<string>();
  const seenHomes = new Set<string>();
  const seenBrowserProfiles = new Set<string>();
  for (const entry of Array.isArray(source.accounts) ? source.accounts : []) {
    const parsed = keep(StoredAccountSchema, entry);
    // An empty id is no id: the whole-file schema rejects it and `findAccount` answers
    // undefined for it, so such an account is dropped rather than kept unreachable.
    if (!parsed?.id || seenIds.has(parsed.id) || (parsed.home !== null && seenHomes.has(parsed.home))) continue;
    seenIds.add(parsed.id);
    if (parsed.home !== null) seenHomes.add(parsed.home);
    if (parsed.browserProfile?.profileDir) {
      if (seenBrowserProfiles.has(parsed.browserProfile.profileDir)) delete parsed.browserProfile;
      else seenBrowserProfiles.add(parsed.browserProfile.profileDir);
    }
    accounts.push(parsed);
  }
  const records = <T>(schema: z.ZodType<T>, value: unknown): Record<string, T> => {
    const result: Record<string, T> = {};
    if (!value || typeof value !== "object") return result;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const parsed = keep(schema, entry);
      if (parsed !== undefined) result[key] = parsed;
    }
    return result;
  };
  // Per-family salvage: one bad field (say `grok: 7`) must not wipe the valid defaults beside it.
  const defaultsShape = StoredStateSchema.shape.defaults.unwrap().shape;
  const rawDefaults =
    source.defaults && typeof source.defaults === "object" ? (source.defaults as Record<string, unknown>) : {};
  const defaults = {
    claude: keep(defaultsShape.claude, rawDefaults.claude) ?? null,
    codex: keep(defaultsShape.codex, rawDefaults.codex) ?? null,
    pi: keep(defaultsShape.pi, rawDefaults.pi) ?? null,
    ...(Object.hasOwn(rawDefaults, "grok") ? { grok: keep(defaultsShape.grok, rawDefaults.grok) ?? null } : {}),
    ...(Object.hasOwn(rawDefaults, "antigravity")
      ? { antigravity: keep(defaultsShape.antigravity, rawDefaults.antigravity) ?? null }
      : {}),
  };
  // References to accounts that weren't kept are dropped, not carried as orphans routing can follow
  // to nothing: a binding/session/default/pick naming a missing account, a paused entry for one,
  // a move recorded for one. `cleanup` keeps its accountId on purpose (it names the removed
  // account whose home still has to go), and continuations keep theirs (a chain's members stay
  // meaningful after the account they ran on was removed).
  const known = new Set(accounts.map((entry) => entry.id));
  // A default or pick of another family can never be followed (see the schema check on load):
  // drop it like an unknown one, or `isDefault` would still name it.
  const familyOf = new Map(accounts.map((entry) => [entry.id, entry.family]));
  const knownFor = (family: string, accountId: string | null | undefined) =>
    accountId === null || accountId === undefined || (known.has(accountId) && familyOf.get(accountId) === family);
  const knownOnly = <T>(entries: Record<string, T>, accountIdOf: (entry: T) => string): Record<string, T> => {
    const keptEntries: Record<string, T> = {};
    for (const [key, entry] of Object.entries(entries)) if (known.has(accountIdOf(entry))) keptEntries[key] = entry;
    return keptEntries;
  };
  const bindings = knownOnly(records(BindingSchema, source.bindings), (entry) => entry.accountId);
  for (const binding of Object.values(bindings)) {
    const move = binding.unproven;
    if (move && !(known.has(move.fromAccountId) && known.has(move.previousBinding.accountId))) delete binding.unproven;
    if (move?.ranOn && !known.has(move.ranOn)) delete move.ranOn;
  }
  const sessions = knownOnly(records(LiveSessionSchema, source.sessions), (entry) => entry.accountId);
  // Moves are keyed by account id, so the key itself is the reference.
  const moves: Record<string, Move> = {};
  for (const [key, entry] of Object.entries(records(MoveSchema, source.moves))) if (known.has(key)) moves[key] = entry;
  const pausedCliLogins = keep(StoredStateSchema.shape.pausedCliLogins, source.pausedCliLogins);
  // A pausedFor naming an account that wasn't kept (or this account itself, or one of another
  // family) goes with it: `remove` clears the same reference when the pairing account is removed.
  for (const entry of accounts)
    if (entry.pausedFor && (entry.pausedFor === entry.id || !knownFor(entry.family, entry.pausedFor))) {
      delete entry.pausedFor;
      entry.disabled = false;
    }
  const nextDefaults = { ...defaults };
  for (const family of Object.keys(nextDefaults) as Array<keyof typeof nextDefaults>) {
    const chosen = nextDefaults[family];
    if (!knownFor(family, chosen)) nextDefaults[family] = null;
  }
  const salvaged: StoredState = {
    version: 1,
    accounts,
    pausedCliLogins:
      pausedCliLogins === undefined ? undefined : [...new Set(pausedCliLogins.filter((id) => known.has(id)))],
    defaults: nextDefaults,
    bindings,
    sessions,
    continuations: records(ContinuationChainSchema, source.continuations),
    opencodeForks: records(OpenCodeForkSchema, source.opencodeForks),
    opencodeHolds: records(OpenCodeHoldSchema, source.opencodeHolds),
    cleanup: records(CleanupSchema, source.cleanup),
    // Each family's valid pick survives; a broken one becomes null, later families stay absent when absent.
    // A pick naming an account that wasn't kept becomes null too (see `known` above).
    nextAgent: (() => {
      const picks =
        source.nextAgent && typeof source.nextAgent === "object" ? (source.nextAgent as Record<string, unknown>) : {};
      const pick = (family: string) => {
        const parsed = NextAgentPickSchema.nullable().safeParse(picks[family]).data ?? null;
        return parsed && !knownFor(family, parsed.accountId) ? null : parsed;
      };
      return {
        claude: pick("claude"),
        codex: pick("codex"),
        pi: pick("pi"),
        ...(Object.hasOwn(picks, "grok") ? { grok: pick("grok") } : {}),
        ...(Object.hasOwn(picks, "antigravity") ? { antigravity: pick("antigravity") } : {}),
      };
    })(),
    piHomes: keep(HomesSchema, source.piHomes ?? {}) ?? { dir: null, from: [] },
    claudeLaunchers: keep(StoredStateSchema.shape.claudeLaunchers, source.claudeLaunchers) ?? undefined,
    claudeHomes: keep(HomesSchema, source.claudeHomes ?? {}) ?? { dir: null, from: [] },
    moves,
  };
  if (!whole.success) return { state: salvaged, dropped: true };
  // Whole file parsed, so every part is valid; only references to unkept accounts can still be orphans.
  const kept = whole.data;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const dropped =
    !same(kept.pausedCliLogins, salvaged.pausedCliLogins) ||
    !same(kept.defaults, salvaged.defaults) ||
    !same(kept.bindings, salvaged.bindings) ||
    !same(kept.sessions, salvaged.sessions) ||
    !same(kept.nextAgent, salvaged.nextAgent) ||
    !same(kept.moves, salvaged.moves);
  return { state: dropped ? salvaged : kept, dropped };
}

/**
 * Which snapshots of the registry are kept: the last few writes, which a damaged registry is
 * restored from, then the last one of each recent hour and day, to undo a mistake noticed later.
 * Buckets are prefixes of the snapshot's name (`state-2026-10-28T09-15-02-123Z.json`).
 */
const SNAPSHOT_NAME = /^state-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/;
/** Damaged registries kept aside (`state.json.bad-<time>`): only the newest few are retained. */
const BAD_COPIES_KEPT = 5;

export function snapshotName(at: Date): string {
  return `state-${timestampStamp(at)}.json`;
}

/** The snapshots rotation keeps, out of `names`; at most the sum of the tiers' counts. */
export function stateSnapshotsToKeep(names: readonly string[]): Set<string> {
  return snapshotsToKeep(names, "state-".length);
}

/**
 * The registry: small, read on every session open, written atomically. Every write also leaves a
 * snapshot in `backups/` beside it, which a damaged or missing registry is restored from.
 */
export class StateStore {
  private cached: StoredState | null = null;
  /** The last observed file text, including `undefined` when the file was missing. */
  private cachedText: string | undefined;
  /** `fileVersion` of the text in `cachedText`; unchanged version skips the full re-read below. */
  private cachedVersion: string | null = null;
  private readonly mutex = new Mutex();
  private readonly backups: string;

  /**
   * `now` is the store's clock: `Date.now` in production, a pinned/virtual instant in tests and
   * simulations. It stamps every persisted recovery/snapshot/bad-copy name below, so one pinned
   * clock (with the single seeded `nextId`) replays a run byte-for-byte instead of leaking
   * wall-clock time into the registry contents or the files it leaves.
   */
  constructor(
    private readonly path: string = statePath(),
    private readonly now: () => number = () => Date.now(),
  ) {
    this.backups = join(dirname(path), "backups");
  }

  /** Wait for pending registry writes without loading or changing state. */
  drain(): Promise<void> {
    return this.mutex.run(async () => {});
  }

  async read(): Promise<StoredState> {
    if (this.cached) return this.cached;
    return this.mutex.run(async () => {
      this.cached ??= await this.load();
      return this.cached;
    });
  }

  /**
   * Reloads the registry when the file changed since this instance last read or wrote it, so a
   * write applies to the current file rather than a stale cache. The comparison is against the
   * text this instance last saw, not a re-read alone: only a difference means someone else wrote.
   * A missing file is not an external edit (the cached version is refreshed and the write
   * recreates it), but any other read failure stops the write: writing from the stale cache could
   * overwrite a file this instance could not read, whose external edit it therefore never saw.
   */
  private async refreshIfChangedExternally(): Promise<void> {
    const version = await fileVersion(this.path);
    if (version !== null && version === this.cachedVersion) return;
    const text = await readText(this.path).catch((error: unknown) => {
      throw new Error(`${this.path} couldn't be read; refusing to overwrite it from the cache`, { cause: error });
    });
    if (text === undefined || text === this.cachedText) {
      this.cachedVersion = version;
      return;
    }
    if (!text?.trim()) return;
    let raw: unknown;
    try {
      raw = mergeCursorAccounts(parseJson(text, this.path)).raw;
    } catch {
      // Another program changed the file and it no longer parses. Writing from the stale cache
      // would destroy the only copy of what is there (`load` keeps one aside, this doesn't), so
      // refuse: the next cold load salvages or restores it.
      throw new Error(`${this.path} changed externally and isn't valid JSON; refusing to overwrite it`, {
        cause: new Error(`${this.path} isn't valid JSON`),
      });
    }
    const whole = StoredStateSchema.safeParse(raw);
    if (!whole.success)
      throw new Error(`${this.path} changed externally and doesn't validate; refusing to overwrite it`);
    this.cached = whole.data;
    this.cachedText = text;
    this.cachedVersion = version;
  }

  /** Applies `change` to a copy and persists it. Returns the new state. */
  update(change: (draft: StoredState) => void): Promise<StoredState> {
    return this.mutex.run(async () => {
      if (this.cached) await this.refreshIfChangedExternally();
      else this.cached = await this.load();
      const current = this.cached;
      const draft = structuredClone(current);
      await change(draft);
      if (isDeepStrictEqual(draft, current)) return current;
      const next = StoredStateSchema.parse(draft);
      const text = await this.write(next);
      this.cached = next;
      this.cachedText = text;
      // An external replacement can land while the snapshot is being written.
      this.cachedVersion = null;
      return next;
    });
  }

  private async write(state: StoredState): Promise<string> {
    const text = `${JSON.stringify(state, null, 2)}\n`;
    await writeTextAtomic(this.path, text);
    // The registry itself is saved; a snapshot that can't be written only costs a backup.
    await this.snapshot(text).catch((error: unknown) =>
      console.error("[Paseo Subscriptions] could not back up the state file", describeError(error)),
    );
    return text;
  }

  private async snapshot(text: string): Promise<void> {
    // Synced with the registry write: a crash after ack must not leave the only undo unsynced.
    await writeTextAtomic(join(this.backups, snapshotName(new Date(this.now()))), text);
    const names = await this.snapshotNames();
    const keep = stateSnapshotsToKeep(names);
    // Pruning is independent per file; removing them one at a time made a write sum one wait per stale snapshot.
    await Promise.all(
      names.filter((name) => !keep.has(name)).map((name) => rm(join(this.backups, name), { force: true })),
    );
  }

  private async snapshotNames(): Promise<string[]> {
    return (await listDirectoryNames(this.backups)).filter((name) => SNAPSHOT_NAME.test(name));
  }

  /** Lists up to 20 newest valid registry snapshots with label diffs against current state (no secrets/emails). */
  async listBackups(limit = 20): Promise<BackupSummary[]> {
    const current = await this.read();
    const currentIds = new Map(current.accounts.map((account) => [account.id, account.label]));
    const names = (await this.snapshotNames()).sort().reverse().slice(0, limit);
    const out: BackupSummary[] = [];
    for (const name of names) {
      const path = join(this.backups, name);
      const raw = mergeCursorAccounts(await readRecoverableJson(path)).raw;
      if (raw === undefined) continue;
      const parsed = StoredStateSchema.safeParse(raw);
      if (!parsed.success) continue;
      const snap = parsed.data;
      const snapIds = new Set(snap.accounts.map((account) => account.id));
      const addedLabels = snap.accounts
        .filter((account) => !currentIds.has(account.id))
        .map((account) => account.label);
      const removedLabels = [...currentIds.entries()].filter(([id]) => !snapIds.has(id)).map(([, label]) => label);
      const stamp = name.slice("state-".length, -".json".length);
      const iso = stamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z");
      out.push({
        name,
        at: Number.isFinite(Date.parse(iso)) ? iso : null,
        accountCount: snap.accounts.length,
        labels: snap.accounts.map((account) => account.label),
        addedLabels,
        removedLabels,
      });
    }
    return out;
  }

  /**
   * Restores user-level registry fields from a validated snapshot after backing up the current state
   * atomically. Runtime state (sessions, cleanup journal, home moves, continuation/fork handoffs,
   * reset claims, and home locations) is preserved from the current registry.
   */
  restoreBackup(name: string, beforeWrite?: (current: StoredState) => void): Promise<StoredState> {
    if (!SNAPSHOT_NAME.test(name)) return Promise.reject(new Error("Invalid backup snapshot name."));
    return this.mutex.run(async () => {
      if (this.cached) await this.refreshIfChangedExternally();
      else this.cached = await this.load();
      const current = this.cached;
      if (Object.keys(current.moves).length > 0) {
        throw new Error("Wait for active home moves to finish before restoring a backup.");
      }
      beforeWrite?.(current);
      const path = join(this.backups, name);
      const raw = mergeCursorAccounts(await readRecoverableJson(path)).raw;
      if (raw === undefined) throw new Error(`Backup ${name} could not be read.`);
      const parsed = StoredStateSchema.safeParse(raw);
      if (!parsed.success) throw new Error(`Backup ${name} is not a valid registry snapshot.`);
      const merged = mergeRestoredState(current, parsed.data);
      const validated = StoredStateSchema.safeParse(merged);
      if (!validated.success) {
        throw new Error(`Backup ${name} could not be merged cleanly with current runtime state.`);
      }
      // Back up current state before overwriting so a restore is always reversible.
      const before = `${JSON.stringify(current, null, 2)}\n`;
      await this.snapshot(before).catch(() => undefined);
      const text = await this.write(validated.data);
      this.cached = validated.data;
      this.cachedText = text;
      this.cachedVersion = null;
      return validated.data;
    });
  }

  /**
   * The newest snapshot that validates whole. Without one (a downgrade, say), the one that keeps the most
   * accounts, the newest of those.
   */
  private async newestSnapshot(): Promise<{ path: string; raw: unknown; whole: StoredState | null } | null> {
    let parseable: { path: string; raw: unknown; whole: null } | null = null;
    let best: { path: string; raw: unknown; salvaged: StoredState } | null = null;
    for (const name of (await this.snapshotNames()).sort().reverse()) {
      const path = join(this.backups, name);
      const raw = mergeCursorAccounts(await readRecoverableJson(path)).raw;
      if (raw === undefined) continue;
      const whole = StoredStateSchema.safeParse(raw);
      if (whole.success) return { path, raw, whole: whole.data };
      parseable ??= { path, raw, whole: null };
      const salvaged = salvageState(raw).state;
      if (!best || salvaged.accounts.length > best.salvaged.accounts.length) best = { path, raw, salvaged };
    }
    if (best && best.salvaged.accounts.length > 0) return { path: best.path, raw: best.raw, whole: null };
    return parseable;
  }

  /**
   * A registry that is missing, empty, not JSON, or has records that don't validate is replaced by
   * the newest snapshot, and a damaged file kept aside, not carrying on with fewer accounts
   * or none. Throws on a transient read error so nothing overwrites a file that couldn't be read.
   */
  private async load(): Promise<StoredState> {
    this.cachedVersion = await fileVersion(this.path);
    const text = await readText(this.path);
    this.cachedText = text;
    let raw: unknown;
    let parsed: unknown;
    if (text?.trim()) {
      try {
        parsed = parseJson(text, this.path);
        const merged = mergeCursorAccounts(parsed);
        raw = merged.raw;
        for (const line of merged.report) console.log(`[Paseo Subscriptions] ${line}`);
      } catch {
        // Recovered below.
      }
    }
    if (raw !== undefined && text !== undefined) {
      const whole = StoredStateSchema.safeParse(raw);
      if (whole.success) {
        // Saved at once, so the old Cursor homes' cleanup entries are on disk before anything acts on them.
        if (raw !== parsed) await this.saveLoaded(whole.data);
        return whole.data;
      }
    }
    const snapshot = await this.newestSnapshot();
    if (text === undefined && !snapshot) return { ...emptyState(), claudeLaunchers: "paseo" };
    const problem =
      text === undefined ? "missing" : !text.trim() ? "empty" : raw === undefined ? "not valid JSON" : "partly invalid";
    const kept = text === undefined ? null : await this.keepAside();
    let state: StoredState;
    let outcome: string;
    if (snapshot?.whole) {
      state = snapshot.whole;
      outcome = `restored it from ${snapshot.path}`;
    } else if (raw !== undefined) {
      // No snapshot yet, or the newest one doesn't validate either, so another version wrote them
      // (say, before a downgrade): the file is the newest record, and its valid entries are kept.
      state = salvageState(raw).state;
      outcome = "continued with the records that were still valid";
    } else if (snapshot) {
      state = salvageState(snapshot.raw).state;
      outcome = `continued with the records of ${snapshot.path} that were still valid`;
    } else {
      state = emptyState();
      outcome = "continued with an empty registry, as there is no backup";
    }
    // OpenCode fork records are the registry's own journal of what was sent. A snapshot can lag the
    // file (it's written second, and its failure is tolerated), so its records are never restored:
    // only the file's valid ones stay, and every record that was lost becomes a hold.
    Object.assign(state, recoveredForks(raw, new Date(this.now()).toISOString()));
    console.error(
      describeError(
        `[Paseo Subscriptions] ${shownPath(this.path)} was ${problem}${kept ? `; kept it as ${shownPath(kept)}` : ""}; ${outcome}`,
      ),
    );
    await this.saveLoaded(state);
    return state;
  }

  private async saveLoaded(state: StoredState): Promise<void> {
    const savedText = await this.write(state).catch((error: unknown) => {
      console.error("[Paseo Subscriptions] could not save the recovered state file", describeError(error));
      return null;
    });
    if (savedText !== null) {
      this.cachedText = savedText;
      this.cachedVersion = null;
    }
  }

  /** Copies a damaged registry aside before it's replaced, so a hand edit isn't lost. */
  private async keepAside(): Promise<string> {
    const copy = `${this.path}.bad-${this.now()}`;
    await copyFileSecret(this.path, copy);
    await this.pruneKeptAsides();
    return copy;
  }

  /** Keeps only the newest kept-aside copies, so a repeatedly damaged registry can't fill the disk. */
  private async pruneKeptAsides(): Promise<void> {
    const directory = dirname(this.path);
    const names = (await listDirectoryNames(directory))
      .filter((name) => name.startsWith(`${basename(this.path)}.bad-`))
      .sort();
    await pruneToNewest(directory, names, BAD_COPIES_KEPT);
  }
}

/**
 * The file's own valid fork records and holds, plus a fresh hold for each record or hold that
 * couldn't be kept. A lost record is a new event, so an earlier acknowledgement doesn't carry over;
 * a list that can't be read at all holds every source.
 */
function recoveredForks(raw: unknown, at: string): Pick<StoredState, "opencodeForks" | "opencodeHolds"> {
  const all = { opencodeForks: {}, opencodeHolds: { [ALL_SOURCES]: { at } } };
  if (!isRecord(raw)) return all;
  const { opencodeForks, opencodeHolds } = salvageState(raw).state;
  for (const list of [raw.opencodeForks, raw.opencodeHolds]) {
    if (list !== undefined && !isRecord(list))
      return { opencodeForks, opencodeHolds: { ...opencodeHolds, ...all.opencodeHolds } };
  }
  const forks = (raw.opencodeForks ?? {}) as Record<string, unknown>;
  const holds = (raw.opencodeHolds ?? {}) as Record<string, unknown>;
  for (const source of Object.keys(forks)) if (!opencodeForks[source]) opencodeHolds[source] = { at };
  for (const source of Object.keys(holds)) if (!opencodeHolds[source]) opencodeHolds[source] = { at };
  return { opencodeForks, opencodeHolds };
}

export function findAccount(state: StoredState, accountId: string | null | undefined): StoredAccount | undefined {
  return accountId ? state.accounts.find((account) => account.id === accountId) : undefined;
}

export function accountsOf(state: StoredState, family: Family): StoredAccount[] {
  return state.accounts.filter((account) => account.family === family);
}

/** Only an explicit default may put a paid account ahead of the CLI login or a subscription. */
export function defaultAccount(state: StoredState, family: Family): StoredAccount | undefined {
  const chosen = findAccount(state, state.defaults[family]);
  if (chosen && chosen.family === family) return chosen;
  let first: StoredAccount | undefined;
  for (const account of state.accounts) {
    if (account.family !== family) continue;
    if (account.kind === "main") return account;
    if (account.auth !== "api") first ??= account;
  }
  return first;
}

/** The CLI's own login for a family, if registered. */
export function mainAccount(state: StoredState, family: Family): StoredAccount | undefined {
  return findAccount(state, MAIN_ACCOUNT_ID[family]);
}

function laterIso(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/**
 * Merges user-level fields from `snapshot` with live runtime state from `current`.
 * Never imports `cleanup` or stale `pendingReset` claims from the snapshot, and preserves current
 * sessions, journals (`moves`, `continuations`, `opencodeForks`, `opencodeHolds`, unproven
 * bindings), active reset claims, and home locations.
 */
function mergeRestoredState(current: StoredState, snapshot: StoredState): StoredState {
  const currentById = new Map(current.accounts.map((account) => [account.id, account]));
  const currentByIdentity = new Map<string, StoredAccount>();
  for (const account of current.accounts) {
    if (account.identity) currentByIdentity.set(`${account.family}\0${account.identity}`, account);
  }
  const accounts = snapshot.accounts.map((snap) => {
    const live =
      currentById.get(snap.id) ??
      (snap.identity ? currentByIdentity.get(`${snap.family}\0${snap.identity}`) : undefined);
    const { pendingReset: _droppedSnapReset, lastResetAt: snapLastResetAt, ...snapBase } = snap;
    const lastResetAt = laterIso(live?.lastResetAt, snapLastResetAt);
    const pendingReset = live?.pendingReset;
    return {
      ...snapBase,
      home: live?.id === snap.id ? live.home : snap.home,
      ...(lastResetAt ? { lastResetAt } : {}),
      ...(pendingReset ? { pendingReset } : {}),
    };
  });
  const ownedHomes = new Set(accounts.flatMap((account) => (account.home ? [account.home] : [])));
  const cleanup: Record<string, Cleanup> = {};
  for (const [home, entry] of Object.entries(current.cleanup)) {
    if (!ownedHomes.has(home)) cleanup[home] = entry;
  }
  const bindings: Record<string, Binding> = { ...snapshot.bindings };
  for (const [agentId, binding] of Object.entries(current.bindings)) {
    if (binding.unproven) bindings[agentId] = binding;
  }
  return {
    version: 1,
    accounts,
    ...(snapshot.pausedCliLogins !== undefined ? { pausedCliLogins: snapshot.pausedCliLogins } : {}),
    defaults: snapshot.defaults,
    bindings,
    sessions: current.sessions,
    continuations: current.continuations,
    opencodeForks: current.opencodeForks,
    opencodeHolds: current.opencodeHolds,
    cleanup,
    nextAgent: snapshot.nextAgent,
    piHomes: current.piHomes,
    ...(snapshot.claudeLaunchers !== undefined ? { claudeLaunchers: snapshot.claudeLaunchers } : {}),
    claudeHomes: current.claudeHomes,
    moves: current.moves,
  };
}
