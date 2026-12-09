import type { SchemaContract } from "../../../packages/gateway-protocol/src/schema-contract.js";
import type { SessionBranch } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import type { AssistantMessage } from "../../llm/types.js";
import type {
  InternalSessionTranscriptUpdate,
  SessionTranscriptUpdate,
} from "../../sessions/transcript-events.js";
import type { AgentDatabaseRequestExecutionSource } from "../../state/openclaw-agent-execution-admission-contract.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import type {
  SessionTranscriptTurnMutation,
  SessionTranscriptTurnMutationResult,
} from "./goals-operations.types.js";
import type { SessionLifecycleStoreTarget } from "./session-accessor.lifecycle-types.js";
import type { SessionEntryCreationOperation } from "./session-accessor.sqlite-entry-cache.types.js";
import type { SessionCreationOperation } from "./session-creation-operation.js";
import type { SessionEntryCommitContext } from "./session-entry-commit-context.js";
import type { SessionOwnerAssignment } from "./session-entry-provenance.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import type { SessionEntryProjection } from "./session-entry-snapshot-values.js";
import type {
  PreparedSessionMentionInvitation,
  SessionMentionInvitation,
} from "./session-sharing-authority.types.js";
import type { SessionSourceAssertion } from "./session-source-authority.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import type {
  SessionLifecycleRevisionExpectation,
  SessionTranscriptTurnExpectedState,
  SessionTranscriptTurnLifecyclePatch,
} from "./session-transcript-turn-lifecycle.types.js";
import type { ResolvedSessionMaintenanceConfig } from "./store-maintenance.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

/**
 * Session access API for callers that need entries or transcripts without
 * depending on the persisted store layout. Callers provide stable session
 * identity, and this module resolves the current entry/transcript target while
 * preserving canonical-key, transcript-linking, and update-notification rules.
 *
 * This accessor is the permanent storage-neutral domain boundary for
 * session/transcript runtime access. Legacy JSON import remains doctor-only.
 */
export type SessionAccessScope = {
  /** Agent owner used when the session key does not already encode one. */
  agentId?: string;
  /**
   * Set false only for internal read-only hot paths that will not retain or
   * mutate the returned entry.
   */
  clone?: boolean;
  /** Configured default owner for fixed-store SQLite target derivation. */
  defaultAgentId?: string;
  /** Environment override used when resolving agent-scoped store paths in tests/tools. */
  env?: NodeJS.ProcessEnv;
  /** Set false for metadata-only reads that do not need hydrated prompt refs. */
  hydrateSkillPromptRefs?: boolean;
  /** Use latest when the caller must bypass any in-process metadata snapshot. */
  readConsistency?: "latest";
  /** Canonical or alias session key for the entry being read or written. */
  sessionKey: string;
  /** Explicit store path for callers that already resolved the owning store. */
  storePath?: string;
};

export type LogicalSessionAccessScope = {
  /** Prepared agent owner for unscoped keys; must agree with agent-scoped keys. */
  agentId?: string;
  /** Runtime config whose session store rules define the logical session owner. */
  cfg: OpenClawConfig;
  /** Environment override used when resolving configured/discovered agent stores. */
  env?: NodeJS.ProcessEnv;
  /** Canonical or alias session key for the logical entry being read or written. */
  sessionKey: string;
};

export type SessionEntryReadScope = SessionAccessScope & {
  /** Select only required saved snapshots; list omits all of them before decoding. */
  projection?: SessionEntryProjection;
};

export type SessionEntryReadOnlyWorkerScope = SessionEntryReadScope & {
  agentId: string;
  databaseAgentId: string;
  storePath: string;
  env: NodeJS.ProcessEnv;
};

export type SessionEntryListScope = Partial<
  Omit<SessionEntryReadScope, "sessionKey" | "projection">
> & {
  projection?: "full" | "list";
  /** Retain the physical source assertion independently of this synchronous read. */
  captureSource?: (assertCurrent: () => void) => void;
  /** Select exact persisted keys after validating the complete listing snapshot. */
  sessionKeys?: readonly string[];
  /** Set false for readers that do not consume derived participant identities or counts. */
  includeParticipants?: boolean;
  /** Page full cron-run entries for exact deletion guards without hydrating the store. */
  cronRetention?: { afterSessionKey?: string; limit: number };
  /** Validate the complete listing, retaining full expired cron rows only for this logical owner. */
  expiredCronRuns?: { agentId: string; updatedBefore: number };
};

export type ResolvedSessionEntryAccessTarget = {
  /** Agent owner inferred from the canonical session key. */
  agentId: string;
  /** Canonical session key returned to callers even when an alias row won. */
  canonicalKey: string;
  /** Freshest matching entry, if any. */
  entry?: SessionEntry;
  /** Original caller-supplied key after trimming. */
  requestedKey: string;
  /** Persisted key for the selected row. */
  storeKey: string;
};

export type ResolvedSessionEntryStoreTarget = ResolvedSessionEntryAccessTarget & {
  storePath: string;
};

/** Temporary opt-in; remove the selector after internal callers use qualified identities. */
export type QualifiedSessionEntryAccessTarget = ResolvedSessionEntryStoreTarget & {
  keyFormat: "agent-qualified";
  /** The admitted physical database is distinct from the logical agent namespace. */
  readSource?: CapturedSessionEntryReadSource;
  /** Exact selected key and any conflicting spelling checked by the writer snapshot. */
  storeKeys: readonly string[];
};

export type SessionEntryCandidateAccessScope = {
  /** Agent owner whose session store is searched. */
  agentId: string;
  /** Ordered session keys to test inside the resolved store. */
  candidateKeys: readonly string[];
  /** Runtime config whose session store rule selects the backend target. */
  cfg: OpenClawConfig;
  /** Environment override used when resolving agent-scoped store paths in tests/tools. */
  env?: NodeJS.ProcessEnv;
  /** Optional synthesized entry returned only when no candidate exists. */
  fallback?: {
    entry: SessionEntry;
    sessionKey: string;
  };
};

export type ResolvedSessionEntryCandidateTarget = {
  /** Agent owner whose session store produced this result. */
  agentId: string;
  /** Candidate key that selected the result, or the fallback key. */
  candidateKey: string;
  /** Fresh owned session metadata, or a clone of the synthesized fallback. */
  entry: SessionEntry;
  /** False only for synthesized fallback entries that have not been written. */
  persisted: boolean;
  /** Persisted key selected by the backend, or the fallback key. */
  sessionKey: string;
};

export type ResolvedSessionEntryUpdateContext = Omit<ResolvedSessionEntryAccessTarget, "entry"> & {
  /** Mutable entry inside the storage operation. */
  entry: SessionEntry;
};

export type ResolvedSessionEntryUpdateResult<T> =
  | {
      canonicalKey: string;
      found: false;
    }
  | {
      canonicalKey: string;
      found: true;
      result: T;
    };

export type SessionTranscriptAccessScope = Omit<SessionAccessScope, "sessionKey"> & {
  /** Deprecated transcript locator from older file-backed call sites. */
  sessionFile?: string;
  /** Runtime session id used to resolve the transcript identity. */
  sessionId: string;
  /** Required when resolving through session metadata; optional for legacy locators. */
  sessionKey?: string;
  /** Channel thread suffix used when deriving topic transcript paths. */
  threadId?: string | number;
};

export type SessionTranscriptRuntimeScope = SessionTranscriptAccessScope & {
  sessionKey: string;
};

export type SessionTranscriptReadScope = Omit<SessionTranscriptRuntimeScope, "sessionKey"> & {
  /** Canonical key when the caller has a session-store identity for this read. */
  sessionKey?: string;
  /** Entry already loaded by hot callers; avoids rereading the session store. */
  sessionEntry?: Partial<Pick<SessionEntry, "sessionId">>;
  /** Byte budget enforced via SQL before parsing transcript event rows. */
  maxEventBytes?: number;
};

export interface SessionTranscriptReadTarget {
  agentId?: string;
  sessionId: string;
  sessionKey?: string;
  storePath: string;
}

export type SessionTranscriptWriteScope = Omit<SessionTranscriptAccessScope, "sessionId"> & {
  /** Optional for appenders that resolve it from the session entry. */
  sessionId?: string;
  /** Optional run-owned fence checked inside the transcript write transaction. */
  expectedWriterRunId?: string;
  /** Optional lifecycle fence paired with sessionId for run-owned writes. */
  expectedLifecycleRevision?: string;
  /** Exact owner facts, including absent fields, checked inside the write transaction. */
  expectedOwner?: Pick<SessionEntry, "lifecycleRevision" | "activeWriterRunId">;
};

export type SessionEntrySummary = {
  /** Persisted key for the entry. */
  sessionKey: string;
  /** Entry value cloned from the backing store unless the caller requested borrowed reads. */
  entry: SessionEntry;
};

/** Session entry read by the exact persisted session key, without alias resolution. */
export type ExactSessionEntry = SessionEntrySummary;

/** Raw transcript record for non-message events; message records use appendTranscriptMessage. */
export type TranscriptEvent = unknown;

export type SessionTranscriptStats = {
  eventCount: number;
  lastMutationAtMs?: number;
  lastObservedMutationAtMs?: number;
  maxSeq: number;
  sizeBytes: number;
};

export type SessionTranscriptEventRow = {
  event: TranscriptEvent;
  seq: number;
};

/** Count, byte, and continuation bounds for one raw transcript page. */
export type SessionTranscriptRawDeltaLimits = {
  /** Opaque cursor returned by a prior page or reset result. */
  cursor?: string;
  /** Maximum serialized JSONL bytes returned by this page. */
  maxBytes?: number;
  /** Maximum number of events returned by this page. */
  maxEvents?: number;
};

type SessionTranscriptDeltaResult<TEvent, TResetReason extends string> =
  | {
      kind: "page";
      /** Cursor positioned after the last returned event. */
      cursor: string;
      /** Ordered transcript events selected for this page. */
      events: TEvent[];
      /** True when another event remains after this page. */
      hasMore: boolean;
      /** First unread event size when it cannot fit under maxBytes. */
      requiredBytes?: number;
      /** Stored JSONL bytes represented by events. */
      serializedBytes: number;
    }
  | {
      kind: "reset";
      /** Fresh bootstrap cursor for the current generation. */
      cursor: string;
      /** Stable discontinuity that invalidated the supplied cursor. */
      reason: TResetReason;
    }
  | { kind: "missing" };

/** Generation-aware outcome for one bounded raw transcript read. */
export type SessionTranscriptRawDeltaResult = SessionTranscriptDeltaResult<
  SessionTranscriptEventRow,
  "generation_mismatch" | "invalid_cursor" | "scope_mismatch"
>;

/** Count, byte, and continuation bounds for one visible-message page. */
export type SessionTranscriptVisibleMessageDeltaLimits = {
  /** Opaque continuation cursor; store and return it unchanged. */
  cursor?: string;
  /** Maximum serialized JSONL bytes returned by this page. */
  maxBytes?: number;
  /** Maximum number of visible messages returned by this page. */
  maxMessages?: number;
  /**
   * Where fresh cursors begin: on a cursor-less read and in `reset` results.
   * `"transcript"` (default) starts at the first active-path message;
   * `"reset-window"` starts at the latest reset's retained tail.
   */
  start?: "transcript" | "reset-window";
};

/** One active-path message row selected from the materialized projection. */
export type SessionTranscriptVisibleMessageEventRow = SessionTranscriptEventRow & {
  /** Raw transcript sequence used only by the opaque continuation cursor. */
  eventSeq: number;
  /** Parent id after active-branch normalization; null for the visible root. */
  parentId: string | null;
};

/** Generation-aware outcome for one bounded visible-message read. */
export type SessionTranscriptVisibleMessageDeltaResult = SessionTranscriptDeltaResult<
  SessionTranscriptVisibleMessageEventRow,
  | "anchor_missing"
  | "anchor_moved"
  | "generation_mismatch"
  | "invalid_cursor"
  | "scope_mismatch"
  /** Reset-window cursors only: a newer same-session reset closed the drained window. */
  | "session_reset"
>;

export type TranscriptMessageAppendOptions<TMessage> = {
  /** Detached preparation; fresh commit compares the exact transcript version before insertion. */
  preparation?: {
    prepareMessage?: (message: TMessage) => Promise<TMessage | undefined>;
    /** Owner-prepared row predicates and live lifecycle authority; opaque SQL callbacks are unsupported. */
    source?: SessionSourceAssertion;
  };
  /** Exact read snapshot required for a fresh insertion; replay keeps its original receipt. */
  expectedTranscript?: SessionTranscriptContextVersion;
  /** Rebase a stale explicit parent when the current tail still descends from it. */
  appendIntent?: "active-branch";
  /** Runtime config used for transcript header metadata. */
  config?: OpenClawConfig;
  /** Working directory recorded in a newly created transcript header. */
  cwd?: string;
  /** How duplicate message idempotency keys are detected before append. */
  idempotencyLookup?: "scan" | "scan-assistant" | "caller-checked";
  /** Reject the append when the transcript changed since the caller loaded it. */
  expectedMutationAt?: number | null;
  /** Provider/channel message payload to persist. */
  message: TMessage;
  /** Testable timestamp override for the generated transcript entry. */
  now?: number;
  /** Existing transcript event id owned by a caller with its own session tree. */
  eventId?: string;
  /** Existing parent id owned by a caller with its own session tree. */
  parentId?: string | null;
  /** @deprecated Use preparation.prepareMessage. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  prepareMessageAfterIdempotencyCheck?: (message: TMessage) => TMessage | undefined;
  /** @deprecated Use preparation.source. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  beforeFreshMessageCommit?: () => void;
  /** Allow append without parent-link migration for large legacy linear transcripts. */
  useRawWhenLinear?: boolean;
};

export type TranscriptMessageAppendResult<TMessage> = {
  /** False when idempotency lookup found an existing transcript message. */
  appended: boolean;
  /** Prepared message payload as persisted or replayed from the transcript. */
  message: TMessage;
  /** Existing or newly generated transcript message id. */
  messageId: string;
  /** Parent id actually used by the durable transcript append. */
  effectiveParentId?: string | null;
  /** Authoritative immutable identity issued by the append transaction. */
  anchor?: TranscriptEntryAnchor;
};

/** Transcript update fields supplied by callers; the target is resolved here. */
export type TranscriptUpdatePayload = Partial<SessionTranscriptUpdate> &
  Pick<InternalSessionTranscriptUpdate, "lifecycleRevision" | "assistantItemIds">;

export type LatestTranscriptAssistantText = {
  id?: string;
  text: string;
  timestamp?: number;
  openclawDelivery?: AssistantMessage["openclawDelivery"];
};

export type SessionTranscriptWriteLockAccessorContext = {
  publishUpdate: (update?: TranscriptUpdatePayload) => Promise<void>;
  appendMessage: <TMessage>(
    options: LockedTranscriptMessageAppendOptions<TMessage>,
  ) => Promise<TranscriptMessageAppendResult<TMessage> | undefined>;
  /** Appends with commit-time idempotency and returns the committed visible sequence. */
  appendMessageWithMessageSequence: <TMessage>(
    options: LockedTranscriptMessageAppendOptions<TMessage>,
  ) => Promise<{
    /** Unfenced imports omit ownership and retain canonical-history refresh. */
    lifecycleRevision?: string;
    messageSeq?: number;
    result: TranscriptMessageAppendResult<TMessage> | undefined;
  }>;
  /** Reads bounded indexed facts for supplied transcript mirror identities. */
  readMessageFacts: (params: {
    idempotencyKeys: readonly string[];
    /** Limit identities to the current active branch; default includes abandoned branches. */
    activeBranchOnly?: boolean;
    sourceRunId?: string;
  }) => Promise<{
    anchorsByIdempotencyKey: Map<string, TranscriptEntryAnchor>;
    existingIdempotencyKeys: Set<string>;
    messagesByIdempotencyKey: Map<string, unknown>;
    sourceEvents?: TranscriptEvent[];
  }>;
  readEvents: () => Promise<TranscriptEvent[]>;
  replaceEvents: (events: readonly TranscriptEvent[]) => Promise<void>;
};

export type LockedTranscriptMessageAppendOptions<TMessage> = Omit<
  TranscriptMessageAppendOptions<TMessage>,
  "prepareMessageAfterIdempotencyCheck"
> & {
  /** @deprecated Use preparation.prepareMessage. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  prepareMessageAfterIdempotencyCheck?: (message: TMessage) => TMessage | undefined;
  /** Awaited after duplicate detection; undefined suppresses a fresh append. */
  prepareMessageAfterIdempotencyCheckAsync?: (message: TMessage) => Promise<TMessage | undefined>;
};

export type SessionTranscriptTurnUpdateMode = "inline" | "file-only" | "none";

export type SessionTranscriptTurnMessageAppend = TranscriptMessageAppendOptions<unknown> & {
  /** Internal worker effect; public transcript append options never carry invitation authority. */
  mentionInvitation?: SessionMentionInvitation;
  /** Audited preparation runs once on the host against worker-read idempotency facts. */
  workerPreparation?: Pick<
    TranscriptMessageAppendOptions<unknown>,
    "prepareMessageAfterIdempotencyCheck" | "beforeFreshMessageCommit"
  > & {
    prepareMentionInvitation?: (message: unknown) => PreparedSessionMentionInvitation | undefined;
    /** Requires expectedSessionId and one message without transaction predicates; awaited after duplicate detection. */
    prepareMessageAfterIdempotencyCheckAsync?: (message: unknown) => Promise<unknown>;
  };
  predicate?:
    | { kind: "latest-assistant-differs"; runId: string; text: string }
    | { kind: "active-entry"; entryId: string; errorMessage: string };
  /**
   * Runs inside the session writer queue before the SQLite transaction begins.
   * The commit phase revalidates session ownership and database idempotency
   * after asynchronous predicate work finishes.
   */
  shouldAppend?: (context: SessionTranscriptTurnWriteContext) => Promise<boolean> | boolean;
  /**
   * Rechecks authority after the write transaction begins. Read the newest assistant
   * only when the predicate needs it, synchronously within this callback.
   * Direct synchronous writers bypass the process queue, so prepared facts can be stale.
   */
  shouldAppendInTransaction?: (readLatestAssistantMessage: () => unknown) => boolean;
};

export type SessionTranscriptTurnWriteContext = Partial<SessionTranscriptRuntimeTarget>;

export type SessionTranscriptTurnPersistOptions = {
  /** Retained caller authority, with no same-database reads inside worker grants. */
  assertCurrent?: () => void;
  acceptedResultGuard?: { expectedWriterRunId: string | null; errorMessage: string };
  /** Runtime config used for lock settings and header metadata. */
  config?: OpenClawConfig;
  /** Working directory recorded in a newly created transcript header. */
  cwd?: string;
  /**
   * Rejects the turn when the persisted session key no longer points at this
   * runtime session id. SQLite evaluates this guard inside the same queued
   * write as the transcript append and metadata touch.
   */
  expectedSessionId?: string;
  /** Creates this entry with the turn only if the logical session is still absent. */
  initialSessionEntry?: SessionEntry;
  /** Rejects the turn when lifecycle ownership changed without rotating the session id. */
  expectedLifecycleRevision?: SessionLifecycleRevisionExpectation;
  /** Rejects the turn when another admitted run owns transcript writes. */
  expectedWriterRunId?: SessionTranscriptTurnExpectedState["expectedWriterRunId"];
  /** Rejects the turn unless the persisted row still has this exact lifecycle owner state. */
  expectedSessionState?: SessionTranscriptTurnExpectedState;
  /** Lifecycle metadata committed when the guarded turn inserts or idempotently matches a message. */
  sessionLifecyclePatch?: SessionTranscriptTurnLifecyclePatch;
  /** Closed mutation committed with the admitted turn, never as a separate client write. */
  sessionTurnMutation?: SessionTranscriptTurnMutation;
  /** Message rows to append under one transcript write lock. */
  messages: readonly SessionTranscriptTurnMessageAppend[];
  /** Exact run provenance persisted on output rows and emitted on terminal assistant updates. */
  runId?: string;
  /**
   * Accept appended or matched messages synchronously after guarded SQLite commit.
   * Explicit completion work is joined before owner drain or transcript publication.
   * The canonical result preserves replay bytes. Throws cannot roll back committed rows.
   */
  onMessageCommitted?: (
    result: TranscriptMessageAppendResult<unknown>,
    acceptCompletion: (complete: () => Promise<void>) => void,
    /** Exact guarded-turn postimage; absent for legacy, unguarded single-message writes. */
    turn?: Pick<SessionTranscriptTurnPersistResult, "sessionEntry" | "sessionTurnMutationResult">,
  ) => void;
  /** Publish each appended message inline, one file-only invalidation, or nothing. */
  updateMode?: SessionTranscriptTurnUpdateMode;
  /** Emit file-only updates even when every candidate message was skipped. */
  publishWhen?: "always" | "when-appended";
  /**
   * Touch updatedAt/sessionFile metadata after appending.
   * SQLite implementation note: transcript row append(s) plus this session
   * metadata touch should be one SQLite write transaction; publish happens
   * after that transaction commits.
   */
  touchSessionEntry?: boolean;
};

export interface SessionTranscriptTurnPersistResult {
  predicateSkipped?: boolean;
  sessionTurnMutationResult?: SessionTranscriptTurnMutationResult;
  messages: TranscriptMessageAppendResult<unknown>[];
  rejectedReason?: "session-rebound";
  sessionEntry: SessionEntry | undefined;
}

export interface SessionTranscriptRuntimeTarget {
  agentId: string;
  sessionId: string;
  sessionKey: string;
  storePath: string;
}

export type ResolvedSessionTranscriptRuntimeTarget = SessionTranscriptRuntimeTarget & {
  selectedSessionId?: string | null;
  selectedLifecycleRevision?: SessionLifecycleRevisionExpectation;
};

export type SessionTranscriptManualTrimResult =
  | {
      compacted: false;
      reason: "no transcript";
    }
  | {
      compacted: false;
      kept: number;
    }
  | {
      compacted: true;
      kept: number;
    };

export type SessionTranscriptManualTrimPreflightResult =
  | Extract<SessionTranscriptManualTrimResult, { compacted: false }>
  | {
      compacted: true;
    };

export type SessionEntryUpdateOptions = {
  /** Let this write satisfy a legacy updatedAt=0 pending reset without rotating lifecycle identity. */
  consumePendingReset?: boolean;
  /** Skip prune/cap/rotation maintenance for specialized internal updates. */
  skipMaintenance?: boolean;
  /** Let the writer cache retain the updated object without cloning. */
  takeCacheOwnership?: boolean;
  /** Throw when best-effort store recovery cannot confirm the requested write. */
  requireWriteSuccess?: boolean;
};

export type SessionAbortTargetCutoff = {
  messageSid?: string;
  timestamp?: number;
};

export type SessionAbortTargetContext = {
  entry: SessionEntry;
  sessionKey: string;
};

export type SessionAbortTargetIdentity = SessionAbortTargetContext & {
  sessionId?: string;
  /** Physical store selected by the session reader, when an entry was found. */
  storePath?: string;
};

export type SessionAbortTargetResult = SessionAbortTargetIdentity & {
  persisted: boolean;
  persistenceError?: string;
};

export type ReplySessionInitializationSnapshot = {
  currentEntry?: SessionEntry;
  readEntry: (sessionKey: string) => SessionEntry | undefined;
  revision: string;
};

export type ReplySessionInitializationCommitContext = Omit<
  ReplySessionInitializationSnapshot,
  "revision"
> & {
  sessionEntry: SessionEntry;
};

export type ReplySessionInitializationCommitResult =
  | {
      ok: true;
      sessionEntry: SessionEntry;
      sessionStoreView: Record<string, SessionEntry>;
    }
  | {
      ok: false;
      currentEntry?: SessionEntry;
      reason: "stale-snapshot";
      revision: string;
    };

export type SessionEntryPatchOptions = SessionEntryUpdateOptions & {
  /** Synchronous final ownership check executed inside the commit transaction. */
  assertCommitAllowed?: () => void;
  /** Internal review owner authorization; ordinary patches preserve the current pause. */
  providerReviewMutation?: boolean;
  /** Entry to synthesize when a patch operation is allowed to create. */
  fallbackEntry?: SessionEntry;
  /** Fully resolved maintenance settings when the caller already has config loaded. */
  maintenanceConfig?: ResolvedSessionMaintenanceConfig;
  /** Keep the previous updatedAt value when the patch should not count as activity. */
  preserveActivity?: boolean;
  /** Replace the whole entry instead of merging the returned patch. */
  replaceEntry?: boolean;
};

export type SessionEntryPatchContext = {
  /** Present when the patched entry already existed before fallback synthesis. */
  existingEntry?: SessionEntry;
};

/** Persisted row returned after alias normalization. */
export type SessionEntryPatchResult = SessionEntrySummary;

export type SessionEntryTargetPatchScope = {
  env?: NodeJS.ProcessEnv;
  /** An existing read target fixes the physical owner without registry reselection. */
  readSource?: CapturedSessionEntryReadSource;
  /** Agent owner used when resolving custom/shared legacy store paths. */
  agentId?: string;
  storePath: string;
  /** Canonical key plus aliases that identify the logical entry. */
  target: SessionLifecycleStoreTarget;
};

/** Detached candidate row; changes persist only when returned as a replacement. */
export type SessionEntryReplacementSnapshot = SessionEntrySummary & {
  /** Only explicitly requested by the internal Archive patch planner, outside entry metadata. */
  archiveUndoMarker?: string;
};

/** Full row to replace in the transaction; missing keys are ignored. */
export type SessionEntryReplacement = SessionEntrySummary;

export type SessionEntryReplacementUpdate<T> = {
  /** Caller-owned result returned after replacements are persisted. */
  result: T;
  /** Exact rows to replace inside the storage transaction. */
  replacements?: Iterable<SessionEntryReplacement>;
};

/** Decision made before inheriting parent context into a child session. */
export type SessionParentForkDecision =
  | {
      status: "fork";
      maxTokens: number;
      parentTokens?: number;
    }
  | {
      status: "skip";
      reason: "parent-too-large";
      maxTokens: number;
      parentTokens: number;
      message: string;
    };

/** SQLite transcript identity created for a child fork. */
export type ParentForkedSessionTranscript = {
  sessionFile: string;
  sessionId: string;
};

export type ForkSessionFromParentTranscriptResult =
  | {
      status: "created";
      transcript: ParentForkedSessionTranscript;
    }
  | {
      status: "too-large";
      decision: Extract<SessionParentForkDecision, { status: "skip" }>;
    }
  | { status: "missing-parent" }
  | { status: "failed" };

export type ForkSessionFromParentTranscriptParams = {
  agentId?: string;
  /** Synchronous authority check run inside each transcript commit transaction. */
  commitGuard?: () => void;
  parentEntry: SessionEntry;
  parentSessionKey: string;
  sessionKey: string;
  storePath: string;
  /** Optional stable boundary used when the parent may still be appending. */
  forkFrom?: "last-completed";
  /** Enforce the parent-fork context cap against the selected source. */
  enforceTokenLimit?: boolean;
  /** Resolved child-model capacity; omission preserves the legacy safety cap. */
  maxTokens?: number;
  /** Stable target identity for lifecycle-owned hidden or resumable sessions. */
  targetSessionId?: string;
  /** Cross-agent forks land the child transcript in the target agent's store. */
  targetStorePath?: string;
};

export type ForkSessionEntryFromParentTargetResult =
  | {
      status: "forked";
      fork: ParentForkedSessionTranscript;
      parentEntry: SessionEntry;
      sessionEntry: SessionEntry;
      decision: Extract<SessionParentForkDecision, { status: "fork" }>;
    }
  | {
      status: "skipped";
      reason: "existing-entry" | "decision-skip";
      parentEntry?: SessionEntry;
      sessionEntry: SessionEntry;
      decision?: SessionParentForkDecision;
    }
  | { status: "missing-entry" }
  | { status: "missing-parent" }
  | { status: "failed" };

export type ForkSessionEntryFromParentTargetParams = {
  agentId?: string;
  commitGuard?: () => void;
  fallbackEntry?: SessionEntry;
  parentTarget: SessionLifecycleStoreTarget;
  sessionTarget: SessionLifecycleStoreTarget;
  storePath: string;
};

export type SessionMessageCutMutationResult =
  | {
      status: "created";
      key: string;
      entry: SessionEntry;
      editorText?: string;
      editorAttachments?: Array<{ mimeType: string; data: string; fileName?: string }>;
      editorMediaRefs?: Array<{ path: string; contentType: string; fileName?: string }>;
    }
  | { status: "missing-session" }
  | { status: "missing-entry" }
  | { status: "not-user-message" }
  | { status: "not-latest-reset" }
  | { status: "missing-reset-history" }
  | { status: "off-active-path" }
  | { status: "unsupported-storage" }
  | { status: "failed" };

export type SessionMessageCutMutationParams = {
  agentId?: string;
  /** Rewind before the latest active reset instead of before a user message. */
  undoReset?: boolean;
  /** Synchronous authority check run inside the transcript commit transaction. */
  commitGuard?: () => void;
  creation?: {
    via: import("./session-entry-provenance.js").SessionCreatedVia;
    actor?: import("./session-entry-provenance.js").SessionCreatedActor;
    sandbox?: "required";
  };
  entryId: string;
  env?: NodeJS.ProcessEnv;
  sessionKey: string;
  sessionStoreKey?: string;
  storePath?: string;
  targetKey?: string;
  /** Canonical local workspace prepared by the fork lifecycle before transcript commit. */
  forkWorkspace?: Pick<
    SessionEntry,
    "projectId" | "spawnedCwd" | "spawnedWorkspaceDir" | "sessionRoot"
  >;
  /** Distinct repository owner prepared by the fork lifecycle before transcript commit. */
  repositoryWorkspaceId?: string;
};

export type SessionBranchSummary = SchemaContract<SessionBranch>;

export type SessionBranchListResult =
  | { status: "ok"; branches: SessionBranchSummary[] }
  | { status: "missing-session" }
  | { status: "unsupported-storage" }
  | { status: "failed" };

export type SessionBranchListParams = Pick<
  SessionMessageCutMutationParams,
  "agentId" | "env" | "sessionKey" | "sessionStoreKey" | "storePath"
> & { signal?: AbortSignal };

export type SessionBranchSwitchMutationResult =
  | {
      status: "created";
      key: string;
      entry: SessionEntry;
    }
  | { status: "missing-session" }
  | { status: "missing-entry" }
  | { status: "not-branch-tip" }
  | { status: "already-active" }
  | { status: "unsupported-storage" }
  | { status: "failed" };

export type SessionBranchSwitchMutationParams = Omit<
  SessionMessageCutMutationParams,
  "entryId" | "targetKey"
> & {
  leafEntryId: string;
};

export type SessionEntryCreateWithTranscriptContext = {
  /** Current entry under the requested key before creation, if any. */
  existingEntry?: SessionEntry;
  /** Exact normalized target from the same snapshot, distinct from an alias-resolved entry. */
  targetEntry?: SessionEntry;
  /** Requested label's detached occupancy; excludes the exact normalized target only. */
  labelInUse: boolean;
};

export type SessionEntryCreateWithTranscriptResult<TError = string> =
  | { ok: true; entry: SessionEntry; sessionFile: string }
  | { ok: false; error: TError; phase: "entry" }
  | { ok: false; error: string; phase: "transcript" };

export type SessionEntryCreateWithTranscriptPrepareResult<TError = string> =
  | { ok: true; entry: SessionEntry; transcriptEvents?: readonly TranscriptEvent[] }
  | { ok: false; error: TError };

export type { SessionEntryCommitContext } from "./session-entry-commit-context.js";

export type SessionEntryCreationPhase =
  | "snapshot"
  | "entry"
  | "transcript"
  | "writerAdmission"
  | "commit"
  | "publication";

export type SessionEntryCreateWithTranscriptOptions = {
  /** Opt in to storage-certified rejection outcomes for an external creation claim. */
  certifyNotCommitted?: true;
  creationOperation?: SessionCreationOperation;
  /** Explicit label claim, checked again inside the final write transaction. */
  label?: string;
  onPhase?: (phase: SessionEntryCreationPhase) => void;
  /** Bind retained target facts to this creator's own placeholder publication. */
  bindCreation?: (operation: SessionEntryCreationOperation) => void;
  /** Follow the selected creator execution's own database registration receipts. */
  followRegistration?: AgentDatabaseRequestExecutionSource["onRegistryChange"];
  /** Protect the newly created row from maintenance during its initial write. */
  activeSessionKey?: string;
  /** Working directory stored in the initial transcript header. */
  cwd?: string;
  /** SQLite commits are authoritative; retained for the shared caller contract. */
  requireWriteSuccess?: boolean;
  /** Synchronous caller-authority guard checked by the storage owner before commits. */
  commitGuard?: () => void;
  /** Retain source authority around each final writer, after asynchronous preparation. */
  withCommit?: <T>(run: (assertSourceCurrent: () => void) => Promise<T>) => Promise<T>;
  /** Non-throwing notification after the entry's outer COMMIT, before publication or cleanup. */
  onLifecycleCommitted?: (entry: SessionEntry) => void;
  /** Best-effort bookkeeping after publication, still under the original writer. */
  afterCommitted?: (entry: SessionEntry, context: SessionEntryCommitContext) => Promise<void>;
  /** Resolves a trusted owner after entry projection; the assignment commits with a new entry. */
  resolveOwnerAssignment?: () => SessionOwnerAssignment | undefined;
};

export type SessionPatchProjectionSnapshot = { store: Readonly<Record<string, SessionEntry>> };

export type SessionPatchProjectionTarget = {
  candidateKeys?: readonly string[];
  primaryKey: string;
};

export type SessionPatchProjectionContext = SessionPatchProjectionSnapshot &
  SessionPatchProjectionTarget & {
    existingEntry?: SessionEntry;
    isLabelInUse: (label: string) => boolean;
  };

export type SessionPatchProjectionFailure = { ok: false };

export type SessionPatchProjectionResult<TFailure extends SessionPatchProjectionFailure> =
  | { ok: true; entry: SessionEntry }
  | TFailure;

export type {
  DeleteSessionEntryLifecycleParams,
  DeleteSessionEntryLifecycleResult,
  ResetSessionEntryLifecycleParams,
  ResetSessionEntryLifecycleResult,
  SessionLifecycleArchivedTranscript,
  SessionLifecycleArtifactCleanupParams,
  SessionLifecycleArtifactCleanupResult,
  SessionLifecycleStoreTarget,
  DeletedAgentSessionEntryPurgeParams,
  SessionEntryLifecycleMutationResult,
  SessionEntryLifecycleRemoval,
  SessionEntryLifecycleUpsert,
} from "./session-accessor.lifecycle-types.js";
