import type { SqliteWalHealth } from "../../infra/sqlite-wal-checkpoint.js";
import type {
  SessionEntrySummary,
  SessionTranscriptVisibleMessageDeltaLimits,
  TranscriptEvent,
  TranscriptMessageAppendResult,
} from "./session-accessor.types.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";
export type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
export type {
  DeletedAgentSessionEntryPurgeParams,
  DeleteSessionEntryLifecycleParams,
  DeleteSessionEntryLifecycleResult,
  ResetSessionEntryLifecycleParams,
  ResetSessionEntryLifecycleResult,
  SessionEntryLifecycleMutationResult,
  SessionEntryLifecycleRemoval,
  SessionEntryLifecycleUpsert,
  SessionLifecycleArchivedTranscript,
  SessionLifecycleArtifactCleanupParams,
  SessionLifecycleArtifactCleanupResult,
} from "./session-accessor.lifecycle-types.js";

export type TranscriptWriteSnapshot<T> = {
  result: T;
  lifecycleRevision?: string;
  before: SessionTranscriptContextVersion;
  after: SessionTranscriptContextVersion;
};

export type TranscriptMessageWriteSnapshot<TMessage> = TranscriptWriteSnapshot<
  TranscriptMessageAppendResult<TMessage> | undefined
> & {
  visibleTail: { entryId: string | null; generation: string | null };
};

export type TranscriptEventAppendResult =
  | { appended: false }
  | { appended: true; effectiveParentId?: string | null };

export type VisibleMessageDeltaReadOptions = SessionTranscriptVisibleMessageDeltaLimits & {
  projection?: "touched-files";
};

export type TranscriptEventReadOptions = {
  beforeEventSeq?: number;
  afterEventSeq?: number;
  projection?: "reset-boundary" | "reset-navigation" | "reset-tail";
  maxEventBytes?: number;
};

export type CacheTtlProjectionPrefix = Readonly<{
  anchorIds: readonly string[];
  entries: readonly Readonly<Record<string, unknown>>[];
}>;

/** A superseded system-prompt checkpoint the bounded read left out; `event` carries navigation only. */
type SkippedPromptCheckpoint = Readonly<{
  rawSeq: number;
  event: TranscriptEvent;
}>;

export type SessionTranscriptBoundedActiveContext = {
  activeLeafEntryId: string | null;
  version: SessionTranscriptContextVersion;
  opaqueParents: Map<string, string | null>;
  parents: Map<string, string | null>;
  /** Ranges follow the active branch. Side appends need a slot map back to events, including the header. */
  firstKeptEventIndexes?: readonly number[];
  firstKeptRanges: Map<string, { startIndex: number; endIndex: number; truncated?: true }>;
  persistedSuffixStartSeq: number;
  boundaryCount: number;
  events: TranscriptEvent[];
  cacheTtlProjectionPrefixes?: readonly CacheTtlProjectionPrefix[];
  serializedBytes: number;
  totalEvents: number;
  transcriptMutationAt: number | null;
  truncated: boolean;
  omittedAfterBoundary?: true;
  /** The read omitted nothing except `skippedPromptCheckpoints`. */
  completeActivePath?: true;
  requiresFullFork?: true;
  skippedPromptCheckpoints?: readonly SkippedPromptCheckpoint[];
};

export type CanonicalSessionValidationResult = {
  validatedRows: number;
  certifiedRows: number;
  hasMore: boolean;
  oversizedRows: number;
};

export type SqliteSessionReclamationDiagnostics = {
  kind?:
    | "archive-publish-prepare"
    | "archive-publish-record"
    | "entry"
    | "lifecycle-artifacts"
    | "lifecycle-projection-plan"
    | "lifecycle-projection-commit"
    | "history-eviction"
    | "historical-generation"
    | "maintenance-plan"
    | "maintenance-finalize"
    | "maintenance-statistics"
    | "maintenance-age"
    | "cold-batch"
    | "cold-maintain"
    | "cold-detach"
    | "cold-sweep"
    | "cold-restore";
  workerThreadId?: number;
};

export type SqliteSessionReclamationAdmissionDiagnostics = {
  admissionId: number;
  releaseCause?: "preliminary-release" | "worker-release" | "worker-exit";
};

export type SqliteSessionDatabaseAdmissionDiagnostics = {
  admissionMode?: "cached" | "async";
  admissionMs?: number;
};

export type SqliteSessionArtifactPreparationDiagnostics =
  SqliteSessionDatabaseAdmissionDiagnostics & {
    nodeInventoryMs?: number;
    referencePlanningMs?: number;
    orphanPlanningMs?: number;
    markerScanMs?: number;
    nodeRows?: number;
    windowRows?: number;
    referenceIds?: number;
    selectedEntries?: number;
    markerWindows?: number;
    markerRows?: number;
    deletePlans?: number;
    completed?: boolean;
  };

export type SqliteSessionArchivePruningDiagnostics = {
  highWaterBytes?: number;
  trigger: "initial" | "after-eviction" | "final";
  checkpointCalls?: number;
  checkpointIncomplete?: number;
  checkpoint?: SqliteWalHealth;
  totalBytesBefore?: number;
  totalBytesAfter?: number;
  walBytesBefore?: number;
  walBytesAfter?: number;
  checkpointMs?: number;
  checkpointMaxMs?: number;
  vacuumMs?: number;
  vacuumPasses?: number;
  vacuumPagesRequested?: number;
  queryMs?: number;
  rowDeletionMs?: number;
  fileRemovalMs?: number;
  removedFiles?: number;
  missingFiles?: number;
  failedRemovals?: number;
  measurementMs?: number;
  measurements?: number;
  legacyInventoryMs?: number;
  completed?: boolean;
};

export type SqliteSessionWriteDiagnostics = SqliteSessionReclamationDiagnostics & {
  artifactPreparation?: SqliteSessionArtifactPreparationDiagnostics;
  reclamationAdmission?: SqliteSessionReclamationAdmissionDiagnostics;
  caller?: Error;
};

export type SessionTranscriptInstance = SessionEntrySummary & {
  agentId: string;
  sessionId: string;
  acpOwned: boolean;
  provenanceKnown: boolean;
  updatedAtMs: number;
  sourceMetadata: {
    createdAt: number;
    channel: string | null;
    accountId: string | null;
    chatType: NonNullable<SessionEntry["chatType"]> | null;
    hookExternalContentSource: NonNullable<SessionEntry["hookExternalContentSource"]> | null;
  };
};

export type SessionTranscriptInstanceListOptions = {
  includeAllWindows?: boolean;
  sessionId?: string;
  sessionIds?: readonly string[];
};

export type TranscriptEventAppendOptions = {
  appendIntent?: "active-branch";
  beforeCommitInTransaction?: () => void;
  expectedMutationAt?: number | null;
};

export type { TranscriptAppendRefusal } from "./session-transcript-writer-claim-error.js";

export type {
  ForkSessionEntryFromParentTargetParams,
  ForkSessionEntryFromParentTargetResult,
  ForkSessionFromParentTranscriptParams,
  ForkSessionFromParentTranscriptResult,
  SessionParentForkDecision,
  SessionTranscriptRawDeltaLimits,
  SessionTranscriptRawDeltaResult,
  SessionTranscriptVisibleMessageDeltaLimits,
  SessionTranscriptVisibleMessageDeltaResult,
  TranscriptEvent,
} from "./session-accessor.types.js";

export type LatestTranscriptAssistantMessage = {
  id?: string;
  message: unknown;
};

export type {
  ExactSessionEntry,
  LatestTranscriptAssistantText,
  SessionAccessScope,
  SessionEntryPatchOptions,
  SessionEntryReplacementSnapshot,
  SessionEntryReplacementUpdate,
  SessionEntrySummary,
  SessionEntryTargetPatchScope,
  SessionTranscriptAccessScope,
  SessionTranscriptEventRow,
  SessionTranscriptReadScope,
  SessionTranscriptStats,
  SessionTranscriptTurnMessageAppend,
  SessionTranscriptTurnWriteContext,
  SessionTranscriptWriteScope,
  TranscriptMessageAppendOptions,
  TranscriptMessageAppendResult,
  TranscriptUpdatePayload,
} from "./session-accessor.types.js";
