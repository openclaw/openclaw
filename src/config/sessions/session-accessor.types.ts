import type { SchemaContract } from "../../../packages/gateway-protocol/src/schema-contract.js";
import type { SessionBranch } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import type { AssistantMessage } from "../../llm/types.js";
import type {
  InternalSessionTranscriptUpdate,
  SessionTranscriptUpdate,
} from "../../sessions/transcript-events.js";
import type { AgentDatabaseRequestExecutionSource } from "../../state/openclaw-agent-execution-admission-contract.js";
import type { OpenClawConfig } from "../types.openclaw.js";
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
import type { RecordingLeaf, TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type SessionAccessScope = {
  agentId?: string;
  clone?: boolean;
  defaultAgentId?: string;
  env?: NodeJS.ProcessEnv;
  hydrateSkillPromptRefs?: boolean;
  readConsistency?: "latest";
  sessionKey: string;
  storePath?: string;
};

export type LogicalSessionAccessScope = {
  agentId?: string;
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  sessionKey: string;
};

export type SessionEntryReadScope = SessionAccessScope & {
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
  captureSource?: (assertCurrent: () => void) => void;
  sessionKeys?: readonly string[];
  includeParticipants?: boolean;
  cronRetention?: { afterSessionKey?: string; limit: number };
  expiredCronRuns?: { agentId: string; updatedBefore: number };
};

export type ResolvedSessionEntryAccessTarget = {
  agentId: string;
  canonicalKey: string;
  entry?: SessionEntry;
  requestedKey: string;
  storeKey: string;
};

export type ResolvedSessionEntryStoreTarget = ResolvedSessionEntryAccessTarget & {
  storePath: string;
};

export type QualifiedSessionEntryAccessTarget = ResolvedSessionEntryStoreTarget & {
  keyFormat: "agent-qualified";
  readSource?: CapturedSessionEntryReadSource;
  storeKeys: readonly string[];
};

export type SessionEntryCandidateAccessScope = {
  agentId: string;
  candidateKeys: readonly string[];
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  fallback?: {
    entry: SessionEntry;
    sessionKey: string;
  };
};

export type ResolvedSessionEntryCandidateTarget = {
  agentId: string;
  candidateKey: string;
  entry: SessionEntry;
  persisted: boolean;
  sessionKey: string;
};

export type ResolvedSessionEntryUpdateContext = Omit<ResolvedSessionEntryAccessTarget, "entry"> & {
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
  sessionFile?: string;
  sessionId: string;
  sessionKey?: string;
  threadId?: string | number;
};

export type SessionTranscriptRuntimeScope = SessionTranscriptAccessScope & {
  sessionKey: string;
};

export type SessionTranscriptReadScope = Omit<SessionTranscriptRuntimeScope, "sessionKey"> & {
  sessionKey?: string;
  sessionEntry?: Partial<Pick<SessionEntry, "sessionId">>;
  maxEventBytes?: number;
};

export interface SessionTranscriptReadTarget {
  agentId?: string;
  sessionId: string;
  sessionKey?: string;
  storePath: string;
}

export type SessionTranscriptWriteScope = Omit<SessionTranscriptAccessScope, "sessionId"> & {
  sessionId?: string;
  expectedWriterRunId?: string;
  expectedLifecycleRevision?: string;
  expectedOwner?: Pick<SessionEntry, "lifecycleRevision" | "activeWriterRunId">;
};

export type SessionEntrySummary = {
  sessionKey: string;
  entry: SessionEntry;
};

export type ExactSessionEntry = SessionEntrySummary;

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

export type SessionTranscriptRawDeltaLimits = {
  cursor?: string;
  maxBytes?: number;
  maxEvents?: number;
};

type SessionTranscriptDeltaResult<TEvent, TResetReason extends string> =
  | {
      kind: "page";
      cursor: string;
      events: TEvent[];
      hasMore: boolean;
      requiredBytes?: number;
      serializedBytes: number;
    }
  | {
      kind: "reset";
      cursor: string;
      reason: TResetReason;
    }
  | { kind: "missing" };

export type SessionTranscriptRawDeltaResult = SessionTranscriptDeltaResult<
  SessionTranscriptEventRow,
  "generation_mismatch" | "invalid_cursor" | "scope_mismatch"
>;

export type SessionTranscriptVisibleMessageDeltaLimits = {
  cursor?: string;
  maxBytes?: number;
  maxMessages?: number;
  start?: "transcript" | "reset-window";
};

export type SessionTranscriptVisibleMessageEventRow = SessionTranscriptEventRow & {
  eventSeq: number;
  parentId: string | null;
};

export type SessionTranscriptVisibleMessageDeltaResult = SessionTranscriptDeltaResult<
  SessionTranscriptVisibleMessageEventRow,
  | "anchor_missing"
  | "anchor_moved"
  | "generation_mismatch"
  | "invalid_cursor"
  | "scope_mismatch"
  | "session_reset"
>;

export type TranscriptMessageAppendOptions<TMessage> = {
  preparation?: {
    prepareMessage?: (message: TMessage) => Promise<TMessage | undefined>;
    source?: SessionSourceAssertion;
  };
  expectedTranscript?: SessionTranscriptContextVersion;
  recordingLeaf?: RecordingLeaf;
  appendIntent?: "active-branch";
  config?: OpenClawConfig;
  cwd?: string;
  idempotencyLookup?: "scan" | "scan-assistant" | "caller-checked";
  expectedMutationAt?: number | null;
  message: TMessage;
  now?: number;
  eventId?: string;
  parentId?: string | null;
  /** @deprecated Use preparation.prepareMessage. Removal is pending until published plugins have migrated. */
  prepareMessageAfterIdempotencyCheck?: (message: TMessage) => TMessage | undefined;
  /** @deprecated Use preparation.source. Removal is pending until published plugins have migrated. */
  beforeFreshMessageCommit?: () => void;
  useRawWhenLinear?: boolean;
};

export type TranscriptMessageAppendResult<TMessage> = {
  appended: boolean;
  message: TMessage;
  messageId: string;
  effectiveParentId?: string | null;
  anchor?: TranscriptEntryAnchor;
};

export type TranscriptUpdatePayload = Partial<SessionTranscriptUpdate> &
  Pick<InternalSessionTranscriptUpdate, "lifecycleRevision" | "assistantItemIds" | "anchor">;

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
  appendMessageWithMessageSequence: <TMessage>(
    options: LockedTranscriptMessageAppendOptions<TMessage>,
  ) => Promise<{
    lifecycleRevision?: string;
    messageSeq?: number;
    result: TranscriptMessageAppendResult<TMessage> | undefined;
  }>;
  readMessageFacts: (params: {
    idempotencyKeys: readonly string[];
    maxMessageBytes?: number;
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
  /** @deprecated Use preparation.prepareMessage. Removal is pending until published plugins have migrated. */
  prepareMessageAfterIdempotencyCheck?: (message: TMessage) => TMessage | undefined;
  prepareMessageAfterIdempotencyCheckAsync?: (message: TMessage) => Promise<TMessage | undefined>;
};

export type SessionTranscriptTurnUpdateMode = "inline" | "file-only" | "none";

export type SessionTranscriptTurnMessageAppend = TranscriptMessageAppendOptions<unknown> & {
  mentionInvitation?: SessionMentionInvitation;
  workerPreparation?: Pick<
    TranscriptMessageAppendOptions<unknown>,
    "prepareMessageAfterIdempotencyCheck" | "beforeFreshMessageCommit"
  > & {
    prepareMentionInvitation?: (message: unknown) => PreparedSessionMentionInvitation | undefined;
    prepareMessageAfterIdempotencyCheckAsync?: (message: unknown) => Promise<unknown>;
  };
  predicate?:
    | { kind: "latest-assistant-differs"; runId: string; text: string }
    | { kind: "active-entry"; entryId: string; errorMessage: string }
    | { kind: "message-unsaved"; idempotencyKey: string };
  shouldAppend?: (context: SessionTranscriptTurnWriteContext) => Promise<boolean> | boolean;
  shouldAppendInTransaction?: (readLatestAssistantMessage: () => unknown) => boolean;
};

export type SessionTranscriptTurnWriteContext = Partial<SessionTranscriptRuntimeTarget>;

export type SessionTranscriptTurnPersistOptions = {
  assertCurrent?: () => void;
  acceptedResultGuard?: { expectedWriterRunId: string | null; errorMessage: string };
  config?: OpenClawConfig;
  cwd?: string;
  expectedSessionId?: string;
  initialSessionEntry?: SessionEntry;
  expectedLifecycleRevision?: SessionLifecycleRevisionExpectation;
  expectedRequestedRow?: {
    sessionKey: string;
    lifecycleRevision?: SessionLifecycleRevisionExpectation;
  };
  expectedWriterRunId?: SessionTranscriptTurnExpectedState["expectedWriterRunId"];
  expectedSessionState?: SessionTranscriptTurnExpectedState;
  sessionLifecyclePatch?: SessionTranscriptTurnLifecyclePatch;
  messages: readonly SessionTranscriptTurnMessageAppend[];
  /** Saves all messages or none. Requires expectedSessionId. */
  atomicGroup?: boolean;
  /** Lets this save share a transaction with other waiting chats. */
  groupCommit?: true;
  /** Live assistant stream items that the saved assistant text replaces on screen. */
  assistantItemIds?: readonly string[] | ((message: unknown) => readonly string[] | undefined);
  runId?: string;
  onMessageCommitted?: (
    result: TranscriptMessageAppendResult<unknown>,
    acceptCompletion: (complete: () => Promise<void>) => void,
    turn?: Pick<SessionTranscriptTurnPersistResult, "sessionEntry">,
  ) => void;
  updateMode?: SessionTranscriptTurnUpdateMode;
  publishWhen?: "always" | "when-appended";
  touchSessionEntry?: boolean;
};

export interface SessionTranscriptTurnPersistResult {
  predicateSkipped?: boolean;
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
  consumePendingReset?: boolean;
  skipMaintenance?: boolean;
  takeCacheOwnership?: boolean;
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
  assertCommitAllowed?: () => void;
  providerReviewMutation?: boolean;
  fallbackEntry?: SessionEntry;
  maintenanceConfig?: ResolvedSessionMaintenanceConfig;
  preserveActivity?: boolean;
  replaceEntry?: boolean;
};

export type SessionEntryPatchContext = {
  existingEntry?: SessionEntry;
};

export type SessionEntryPatchResult = SessionEntrySummary;

export type SessionEntryTargetPatchScope = {
  env?: NodeJS.ProcessEnv;
  readSource?: CapturedSessionEntryReadSource;
  agentId?: string;
  storePath: string;
  target: SessionLifecycleStoreTarget;
};

export type SessionEntryReplacementSnapshot = SessionEntrySummary & {
  diffBaselineJson?: string;
  archiveUndoMarker?: string;
};

export type SessionEntryReplacement = SessionEntrySummary;

export type SessionEntryReplacementUpdate<T> = {
  result: T;
  replacements?: Iterable<SessionEntryReplacement>;
};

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
  commitGuard?: () => void;
  parentEntry: SessionEntry;
  parentSessionKey: string;
  sessionKey: string;
  storePath: string;
  forkFrom?: "last-completed";
  contextOnly?: boolean;
  enforceTokenLimit?: boolean;
  maxTokens?: number;
  targetSessionId?: string;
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

export type SessionEditorMediaRef = {
  origin?: "file" | "paste";
  path: string;
  contentType: string;
  fileName?: string;
  nativeAudio?: true;
  recordingRevision?: string;
};

export type SessionMessageCutMutationResult =
  | {
      status: "created";
      key: string;
      entry: SessionEntry;
      editorText?: string;
      editorAttachments?: Array<{ mimeType: string; data: string; fileName?: string }>;
      editorAttachmentsIncomplete?: boolean;
      editorMediaRefs?: SessionEditorMediaRef[];
    }
  | { status: "missing-session" }
  | { status: "missing-entry" }
  | { status: "not-user-message" }
  | { status: "off-active-path" }
  | { status: "unsupported-storage" }
  | { status: "failed" };

export type SessionMessageCutMutationParams = {
  agentId?: string;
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
  forkWorkspace?: Pick<
    SessionEntry,
    "projectId" | "spawnedCwd" | "spawnedWorkspaceDir" | "sessionRoot"
  >;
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
  existingEntry?: SessionEntry;
  targetEntry?: SessionEntry;
  labelInUse: boolean;
};

export type SessionEntryCreateWithTranscriptResult<TError = string> =
  | { ok: true; entry: SessionEntry; sessionFile: string }
  | { ok: false; error: TError; phase: "entry" }
  | { ok: false; error: string; phase: "transcript" };

export type SessionEntryCreateWithTranscriptPrepareResult<TError = string> =
  | {
      ok: true;
      entry: SessionEntry;
      transcriptEvents?: readonly TranscriptEvent[];
      sharedFork?: import("./session-shared-fork-plan.js").SessionSharedForkIntent;
    }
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
  certifyNotCommitted?: true;
  creationOperation?: SessionCreationOperation;
  label?: string;
  onPhase?: (phase: SessionEntryCreationPhase) => void;
  bindCreation?: (operation: SessionEntryCreationOperation) => void;
  followRegistration?: AgentDatabaseRequestExecutionSource["onRegistryChange"];
  activeSessionKey?: string;
  cwd?: string;
  requireWriteSuccess?: boolean;
  commitGuard?: () => void;
  withCommit?: <T>(run: (assertSourceCurrent: () => void) => Promise<T>) => Promise<T>;
  onLifecycleCommitted?: (entry: SessionEntry) => void;
  afterCommitted?: (entry: SessionEntry, context: SessionEntryCommitContext) => Promise<void>;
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
