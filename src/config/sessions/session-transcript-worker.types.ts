import type { Result } from "@openclaw/normalization-core/result";
import type { ProgressCard } from "../../../packages/gateway-protocol/src/index.js";
import type { BoardReadOperations } from "../../boards/sqlite-board-operations.js";
import type { PreparedSessionHistoryReadTarget } from "../../gateway/session-history-read.types.js";
import type { SessionPreviewItem, SessionTitleFields } from "../../gateway/session-utils.types.js";
import type { SessionMemoryTranscript } from "../../hooks/bundled/session-memory/capture.types.js";
import type { PostgresStatementBatch } from "../../infra/diagnostic-process-types.js";
import type { PostgresTrace } from "../../infra/diagnostic-trace-propagation.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import type { SkillCommandSpec } from "../../skills/types.js";
import type { AgentCreationClaimWitness } from "../../state/agent-creation-claim.js";
import type { OpenClawAgentDatabaseReadValidation } from "../../state/openclaw-agent-db-validation-cache.js";
import type { VoiceSessionMatch } from "../../talk/client-voice-session-store.js";
import type { SqliteTrajectoryRuntimeReadScope } from "../../trajectory/runtime-store.contract.js";
import type { TrajectoryEvent } from "../../trajectory/types.js";
import type {
  SessionActivitySummaryBatchInput,
  SessionActivitySummaryBatchResult,
} from "./activity-summary-source.types.js";
import type {
  SessionCleanupReadInput,
  SessionCleanupReadResult,
} from "./cleanup-service-read.types.js";
import type {
  CombinedSessionStoreTopologyRequest,
  CombinedSessionStoreTopologyResult,
} from "./combined-store.types.js";
import type {
  ConversationBindingsWorkerInput,
  ConversationBindingSnapshot,
} from "./conversation-binding-facts.types.js";
import type { ConversationDeliveryRecord } from "./conversation-delivery-store.types.js";
import type {
  ConversationRowsWorkerInput,
  ConversationRecord,
} from "./conversation-registry.types.js";
import type { ArchivedSessionEvictionBatch } from "./disk-budget.types.js";
import type {
  SessionPendingArchivesWorkerInput,
  SessionArchivePruningWorkerInput,
} from "./session-accessor.sqlite-archive-types.js";
import type {
  SessionBranchSummaryReadRequest,
  SessionBranchSummaryReadResult,
} from "./session-accessor.sqlite-branches.js";
import type {
  LatestTranscriptAssistantText,
  TranscriptAppendRefusal,
  TranscriptEvent,
  SessionTranscriptStats,
  SessionTranscriptRawDeltaResult,
  SessionTranscriptVisibleMessageDeltaResult,
} from "./session-accessor.sqlite-contract.js";
import type {
  ExactSessionEntryReadOnlyResult,
  SessionIdentityEvidenceIdentity,
  SessionIdentityEvidenceResult,
} from "./session-accessor.sqlite-entry-availability.js";
import type {
  LifecycleArtifactCleanupRequest,
  LifecycleArtifactCleanupWorkerResult,
} from "./session-accessor.sqlite-lifecycle-types.js";
import type { readSessionTranscriptModelContext } from "./session-accessor.sqlite-model-context.js";
import type { listSessionPendingInputReceipts } from "./session-accessor.sqlite-pending-input-receipts.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope-helpers.js";
import type { CustomMessageReport } from "./session-accessor.sqlite-transcript-reports.types.js";
import type { SessionTranscriptWatermark } from "./session-accessor.sqlite-transcript-watermark-read.js";
import type {
  SessionEntrySummary,
  SessionTranscriptReadScope,
  SessionTranscriptWriteScope,
} from "./session-accessor.types.js";
import type { CanonicalSessionReaderContinuation } from "./session-canonical-key.js";
import type {
  SessionPreparedCompactionInput,
  SessionPreparedCompactionValue,
  SessionPreparedCompactionWireValue,
} from "./session-compaction-prepared.types.js";
import type {
  SessionEntryListWorkerInput,
  SessionEntryListWorkerResult,
  SessionEntryReadWorkerInput,
  SessionEntryReadWorkerResult,
  SessionExactEntriesWorkerInput,
  SessionExactEntriesWorkerRequest,
  SessionExactEntriesWorkerResult,
  SessionRuntimeTargetWorkerInput,
  SessionRuntimeTargetWorkerResult,
} from "./session-entry-read.types.js";
import type { SessionArchivePruningSnapshot } from "./session-history-archive-pruning.types.js";
import type { SessionContextMessagesWorkerInput } from "./session-history-read.types.js";
import type {
  ChatHistoryDisplayRequest,
  ChatHistoryDisplayResult,
  SessionHistoryWorkerRequest,
  SessionHistoryWorkerResult,
  SessionHistoryDelta,
} from "./session-history-types.js";
import type { SessionMembershipFacts } from "./session-membership-facts.types.js";
import type {
  PendingInputHistoryWorkerInput,
  PendingInputHistorySnapshot,
  PendingInputOrphansWorkerInput,
  PendingInputOrphanTarget,
} from "./session-pending-input-history.types.js";
import type * as PendingInputSourceWorker from "./session-pending-input-source.types.js";
import type {
  SessionRetirementReadResult,
  SessionRetirementReadWorkerInput,
} from "./session-retirement-read.types.js";
import type {
  ContinuationRouteBlockWorkerInput,
  SessionRowAvailabilityWorkerInput,
  SessionRowFactsWorkerInput,
  SessionRowFactsWorkerResult,
  SessionRowPresenceWorkerInput,
} from "./session-row-facts.types.js";
import type {
  SessionMembersWorkerInput,
  SessionMembershipFactsWorkerInput,
  SessionSuggestionsWorkerInput,
  SessionReactionsWorkerInput,
  SessionReactionsWorkerResult,
} from "./session-sharing-read.types.js";
import type { SessionMembersSnapshot } from "./session-sharing-store.kernel.js";
import type { StoredSessionSuggestion } from "./session-sharing-store.types.js";
import type { ResolvedSqliteStoreTarget } from "./session-sqlite-target.js";
import type {
  SessionStoreProjectionWorkerInput,
  SessionStoreProjectionWorkerResult,
} from "./session-store-projection.types.js";
import type { SessionStoreReadCustody } from "./session-store-read-candidates.js";
import type {
  SessionStoreTargetPreparationRequest,
  SessionStoreTargetInventoryResult,
  SessionStoreTargetReadRequest,
  SessionStoreTargetReadResult,
} from "./session-store-target-inventory.js";
import type { SessionStoreTargetInventoryRequest } from "./session-store-target-routing.js";
import type {
  TranscriptActiveFactsBackfillCursor,
  TranscriptActiveFactsBackfillProbe,
  TranscriptActiveFactsBackfillSession,
} from "./session-transcript-active-facts-backfill.worker.js";
import type { SessionTranscriptAnchorFacts } from "./session-transcript-anchor-read.types.js";
import type {
  SessionTranscriptHydrationWorkerInput,
  SessionTranscriptCurrentTurnEntryWorkerInput,
  SessionTranscriptRecentActiveEventsWorkerInput,
  SessionTranscriptLatestActiveMessageWorkerInput,
  SessionTranscriptMaintenanceWorkerInput,
  SessionTranscriptHydrationReaders,
  SessionTranscriptHydrationWorkerValues,
} from "./session-transcript-hydration.types.js";
import type { TranscriptIndexScanPage } from "./session-transcript-index-maintenance.js";
import type {
  SessionColdMetadataWorkerInput,
  SessionColdMetadataWorkerResult,
  SessionColdStorageInventoryWorkerInput,
  SessionTranscriptInventoryWorkerInput,
  SessionTranscriptInventoryWorkerValues,
  SessionTranscriptInventoryReaders,
} from "./session-transcript-inventory.types.js";
import type { SessionTranscriptProjectionReceipt } from "./session-transcript-projection-facts.types.js";
import type { SessionTranscriptReplayGroup } from "./session-transcript-replay.types.js";
import type { SessionTranscriptSearchResult } from "./session-transcript-search.types.js";
import type { SessionTranscriptWorkerReadError } from "./session-transcript-worker-error.types.js";
import type {
  SessionSqliteTargetWorkerInput,
  SessionResetRecallWorkerInput,
  SessionEntriesWorkerInput,
  SessionEntryCurrentWorkerInput,
  SessionEntryCurrentWorkerResult,
  BoardSnapshotWorkerInput,
  BoardWidgetDocumentWorkerInput,
  SessionHistoricalEvictionCandidatesWorkerInput,
  SessionArchivedEvictionCandidatesWorkerInput,
  SessionTranscriptMatchWorkerInput,
  SessionTranscriptSearchWorkerInput,
  SessionProjectionScanWorkerInput,
  SessionProjectionStatusWorkerInput,
  SessionTranscriptAnchorsWorkerInput,
  SessionModelContextWorkerInput,
  SessionTranscriptWatermarkWorkerInput,
  SessionTranscriptStatsWorkerInput,
  SessionTranscriptMessagePresenceWorkerInput,
  SessionTranscriptDeltaWorkerInput,
  SessionTranscriptLatestAssistantWorkerInput,
  SessionMemoryCaptureWorkerInput,
  SessionProgressCardWorkerInput,
  VoiceSessionsWorkerInput,
} from "./session-transcript-worker-read.types.js";
import type {
  ConversationDeliveryWorkerInput,
  SessionPendingInputReceiptsWorkerInput,
} from "./session-transcript-worker-receipts.types.js";
import type {
  AgentToolUsageReadInput,
  AgentToolUsageImportReadInput,
  AgentToolUsageStatus,
  AgentToolUsageImportScan,
} from "./tool-usage.types.js";

export type {
  PreparedSessionTranscriptHydration,
  SessionTranscriptCurrentTurnEntryRead,
  SessionTranscriptCurrentTurnEntryRequest,
  SessionTranscriptHydrationWorkerResult,
} from "./session-transcript-hydration.types.js";

export type SessionTranscriptHistoryWorkerInput = {
  kind: "history-page";
  database: { agentId: string; path: string };
  request: SessionHistoryWorkerRequest;
  target: Omit<PreparedSessionHistoryReadTarget, "database">;
  admission?: UserTurnTranscriptAdmissionReceipt;
  /** Set only while the request is traced; the reply then carries `readAt`. */
  timed?: true;
  postgresTrace?: PostgresTrace;
};

export type SessionPreviewWorkerInput = {
  kind: "session-preview";
  database: { agentId: string; path: string };
  target: {
    agentId: string;
    sessionId: string;
    sessionKey?: string;
    entryValidationKey?: string;
  };
  env?: NodeJS.ProcessEnv;
  maxItems: number;
  maxChars: number;
  admission?: UserTurnTranscriptAdmissionReceipt;
};

type SessionTitleFieldsWorkerInput = {
  kind: "session-title-fields";
  database: { agentId: string; path: string };
  skillCommands?: SkillCommandSpec[];
  scope: SessionTranscriptReadScope;
  includeInterSession?: boolean;
  admission?: UserTurnTranscriptAdmissionReceipt;
};

type SessionSearchTitlesWorkerInput = {
  kind: "session-search-titles";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  sessions: readonly { sessionKey: string; sessionId: string }[];
};

type SessionActivitySummarySourceWorkerInput = SessionActivitySummaryBatchInput & {
  kind: "session-activity-summary-source";
  database: { agentId: string; path: string };
  admission?: UserTurnTranscriptAdmissionReceipt;
};

type SessionStoreSummaryWorkerInput = {
  kind: "session-store-summary";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  agentIds: readonly string[];
  recentLimit: number;
  continuation?: CanonicalSessionReaderContinuation;
};

export const MAX_SESSION_ROW_FACTS_KEYS = 512;

export type {
  SessionRowFactsWorkerInput,
  SessionRowFactsWorkerResult,
  SessionRowPresenceWorkerInput,
} from "./session-row-facts.types.js";

type SessionStoreTargetWorkerInput = {
  kind: "session-store-target";
  request: SessionStoreTargetReadRequest;
};

type SessionTargetInventoryWorkerInput = {
  kind: "session-target-inventory";
  request: SessionStoreTargetInventoryRequest;
};

type CombinedSessionStoreTopologyWorkerInput = {
  kind: "combined-store-topology";
  request: CombinedSessionStoreTopologyRequest;
};

type SessionIdentityEvidenceWorkerInput = {
  kind: "session-identity-evidence";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  identities: readonly SessionIdentityEvidenceIdentity[];
  continuation?: CanonicalSessionReaderContinuation;
};

type SessionBranchSummaryWorkerInput = {
  kind: "branch-summaries";
  database: SessionBranchSummaryReadRequest["database"];
  request: Omit<SessionBranchSummaryReadRequest, "database">;
};

type TrajectoryEventsWorkerInput = {
  kind: "trajectory-events";
  database: { agentId: string; path: string };
  scope: SqliteTrajectoryRuntimeReadScope;
};

export type SessionTranscriptReportReadInput = {
  kind: "transcript-report";
  resolved: Omit<ResolvedTranscriptScope, "env">;
  fence: Pick<
    SessionTranscriptWriteScope,
    "expectedLifecycleRevision" | "expectedWriterRunId" | "expectedOwner"
  >;
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  customTypes: readonly string[];
};

export type SessionTranscriptReportReadResult = Result<
  CustomMessageReport | undefined,
  TranscriptAppendRefusal
>;

export type SessionHistoryWorkerInput =
  | {
      kind: "transcript-facts-discover";
      database: { agentId: string; path: string };
      env: NodeJS.ProcessEnv;
    }
  | {
      kind: "transcript-facts-probe";
      database: { agentId: string; path: string };
      env: NodeJS.ProcessEnv;
      cursor: TranscriptActiveFactsBackfillCursor;
    }
  | AgentToolUsageReadInput
  | AgentToolUsageImportReadInput
  | SessionRetirementReadWorkerInput
  | {
      kind: "trajectory-log-source";
      database: { agentId: string; path: string };
      sessionId?: string;
      env: NodeJS.ProcessEnv;
    }
  | TrajectoryEventsWorkerInput
  | SessionCleanupReadInput
  | BoardSnapshotWorkerInput
  | BoardWidgetDocumentWorkerInput
  | SessionStoreProjectionWorkerInput
  | SessionBranchSummaryWorkerInput
  | { kind: "cli-process-history"; request: ChatHistoryDisplayRequest }
  | LifecycleArtifactCleanupRequest
  | {
      kind: "prewarm";
      database: { agentId: string; path: string };
      env: NodeJS.ProcessEnv;
    }
  | SessionHistoricalEvictionCandidatesWorkerInput
  | SessionArchivedEvictionCandidatesWorkerInput
  | SessionArchivePruningWorkerInput
  | SessionPendingArchivesWorkerInput
  | SessionTranscriptReportReadInput
  | SessionTranscriptInventoryWorkerInput
  | SessionColdMetadataWorkerInput
  | SessionColdStorageInventoryWorkerInput
  | {
      kind: "cold-store-idle";
      database: { agentId: string; path: string };
      env: NodeJS.ProcessEnv;
      beforeMs: number;
      cleanupIdleFingerprint?: string;
      deferIdlePageReclamation: boolean;
    }
  | {
      kind: "session-maintenance-usage";
      database: { agentId: string; path: string };
      env: NodeJS.ProcessEnv;
      storePath: string;
      measureDisk: boolean;
    }
  | SessionTranscriptHydrationWorkerInput
  | SessionPreparedCompactionInput
  | SessionTranscriptMaintenanceWorkerInput
  | SessionTranscriptCurrentTurnEntryWorkerInput
  | SessionTranscriptRecentActiveEventsWorkerInput
  | SessionTranscriptLatestActiveMessageWorkerInput
  | SessionTranscriptHistoryWorkerInput
  | SessionPreviewWorkerInput
  | SessionTitleFieldsWorkerInput
  | SessionSearchTitlesWorkerInput
  | SessionTranscriptWatermarkWorkerInput
  | SessionTranscriptStatsWorkerInput
  | SessionTranscriptMessagePresenceWorkerInput
  | SessionTranscriptDeltaWorkerInput
  | SessionTranscriptLatestAssistantWorkerInput
  | SessionMemoryCaptureWorkerInput
  | SessionTranscriptAnchorsWorkerInput
  | SessionActivitySummarySourceWorkerInput
  | SessionRowPresenceWorkerInput
  | SessionRowAvailabilityWorkerInput
  | ContinuationRouteBlockWorkerInput
  | SessionProjectionScanWorkerInput
  | SessionProjectionStatusWorkerInput
  | SessionMembersWorkerInput
  | SessionSuggestionsWorkerInput
  | SessionReactionsWorkerInput
  | SessionMembershipFactsWorkerInput
  | SessionProgressCardWorkerInput
  | PendingInputHistoryWorkerInput
  | SessionPendingInputReceiptsWorkerInput
  | PendingInputOrphansWorkerInput
  | PendingInputSourceWorker.Input
  | ConversationRowsWorkerInput
  | ConversationBindingsWorkerInput
  | ConversationDeliveryWorkerInput
  | SessionEntryListWorkerInput
  | SessionEntryReadWorkerInput
  | SessionRuntimeTargetWorkerInput
  | SessionEntryCurrentWorkerInput
  | SessionStoreSummaryWorkerInput
  | SessionExactEntriesWorkerInput
  | SessionRowFactsWorkerInput
  | { kind: "session-target-prepare"; request: SessionStoreTargetPreparationRequest }
  | SessionStoreTargetWorkerInput
  | SessionTargetInventoryWorkerInput
  | CombinedSessionStoreTopologyWorkerInput
  | SessionIdentityEvidenceWorkerInput
  | VoiceSessionsWorkerInput
  | SessionTranscriptSearchWorkerInput
  | SessionTranscriptMatchWorkerInput;

export type SessionTranscriptWorkerInput =
  | SessionSqliteTargetWorkerInput
  | SessionHistoryWorkerInput
  | SessionModelContextWorkerInput
  | SessionContextMessagesWorkerInput
  | SessionEntriesWorkerInput
  | SessionResetRecallWorkerInput;

export type SessionTranscriptWorkerRequest = SessionTranscriptWorkerInput &
  Pick<SessionTranscriptHistoryWorkerInput, "timed" | "postgresTrace"> & {
    creationClaim?: AgentCreationClaimWitness;
    validation?: OpenClawAgentDatabaseReadValidation;
    readCustody?: readonly SessionStoreReadCustody[];
    projectionReceipt?: SessionTranscriptProjectionReceipt;
  };

type SessionHistoryDatabaseWorkerInput = Extract<SessionHistoryWorkerInput, { database: unknown }>;

type PreparedHistoryInput<Input> = Input extends unknown ? Omit<Input, "database"> : never;
export type SessionHistoryWorkerRequestOptions = {
  timeoutMs?: number;
  pointRead?: true;
  diagnosticOperation?: SessionHistoryWorkerPreparedInput["kind"] | "restart-recovery";
  onReadTiming?: (timing: SessionHistoryReadTiming) => void;
};

export type SessionHistoryWorkerPreparedInput =
  PreparedHistoryInput<SessionHistoryDatabaseWorkerInput>;

export type SessionTranscriptWorkerValues = SessionTranscriptInventoryWorkerValues &
  SessionTranscriptHydrationWorkerValues & {
    "transcript-facts-discover": {
      kind: "transcript-facts-discover";
      result: { supported: boolean; sessions: TranscriptActiveFactsBackfillSession[] };
    };
    "transcript-facts-probe": {
      kind: "transcript-facts-probe";
      result: TranscriptActiveFactsBackfillProbe;
    };
    "compaction-preparation": SessionPreparedCompactionWireValue;
    "session-retirement-read": {
      kind: "session-retirement-read";
      result: SessionRetirementReadResult;
    };
    "trajectory-log-source": {
      kind: "trajectory-log-source";
      source: ReturnType<
        typeof import("../../trajectory/runtime-log-source.worker.js").readTrajectoryLogSource
      >;
    };
    "trajectory-events": { kind: "trajectory-events"; events: TrajectoryEvent[] };
    "session-cleanup": SessionCleanupReadResult;
    "transcript-raw-delta": {
      kind: "transcript-raw-delta";
      result: SessionTranscriptRawDeltaResult;
    };
    "transcript-visible-delta": {
      kind: "transcript-visible-delta";
      result: SessionTranscriptVisibleMessageDeltaResult;
    };
    "transcript-replay-groups": {
      kind: "transcript-replay-groups";
      result: SessionTranscriptReplayGroup[];
    };
    "transcript-latest-assistant": {
      kind: "transcript-latest-assistant";
      result: LatestTranscriptAssistantText | undefined;
    };
    "session-memory-capture": { kind: "session-memory-capture"; result: SessionMemoryTranscript };
    "board-snapshot": {
      kind: "board-snapshot";
      value: BoardReadOperations["boards.readSnapshot"]["output"];
    };
    "board-widget-document": {
      kind: "board-widget-document";
      value: BoardReadOperations["boards.readWidgetDocument"]["output"];
    };
    "cli-process-history": ChatHistoryDisplayResult;
    "conversation-rows": { kind: "conversation-rows"; rows: ConversationRecord[] };
    "conversation-bindings": {
      kind: "conversation-bindings";
      snapshot: ConversationBindingSnapshot;
    };
    "conversation-delivery": { kind: "conversation-delivery"; record?: ConversationDeliveryRecord };
    prewarm: { kind: "prewarm" };
    "session-pending-archives": { kind: "session-pending-archives"; pending: boolean };
    "lifecycle-artifact-plan": LifecycleArtifactCleanupWorkerResult;
    "historical-eviction-candidates": { kind: "historical-eviction-candidates" } & (
      | { sessionIds: string[] }
      | { batch: ArchivedSessionEvictionBatch }
    );
    "session-archive-pruning": {
      kind: "session-archive-pruning";
      result: SessionArchivePruningSnapshot;
    };
    "transcript-search": { kind: "transcript-search"; result: SessionTranscriptSearchResult };
    "transcript-match": {
      kind: "transcript-match";
      result: { event: TranscriptEvent } | undefined;
    };
    "cold-metadata": SessionColdMetadataWorkerResult;
    "cold-store-idle": { kind: "cold-store-idle"; idle: boolean };
    "cold-storage-inventory": {
      kind: "cold-storage-inventory";
      hotTranscripts: number;
      coldTranscripts: number;
      embeddedArchiveBytes: number;
      detachPreview?: { eligible: number; skipped: number };
    };
    "session-maintenance-usage": {
      kind: "session-maintenance-usage";
      unarchived: number;
      diskBytes?: number;
    };
    "sqlite-target": { target: ResolvedSqliteStoreTarget };
    "branch-summaries": { kind: "branch-summaries"; result: SessionBranchSummaryReadResult };
    "history-page": SessionHistoryWorkerResult;
    "session-preview": { kind: "session-preview"; items: SessionPreviewItem[] };
    "session-title-fields": { kind: "session-title-fields"; fields: SessionTitleFields };
    "session-search-titles": { kind: "session-search-titles"; titles: (string | undefined)[] };
    "transcript-watermark": { kind: "transcript-watermark"; watermark: SessionTranscriptWatermark };
    "transcript-report": { kind: "transcript-report"; result: SessionTranscriptReportReadResult };
    "transcript-stats": { kind: "transcript-stats"; stats: SessionTranscriptStats };
    "transcript-message-presence": { kind: "transcript-message-presence"; present: boolean };
    "transcript-anchors": { kind: "transcript-anchors"; facts: SessionTranscriptAnchorFacts };
    "session-activity-summary-source": {
      kind: "session-activity-summary-source";
      source: SessionActivitySummaryBatchResult;
    };
    "session-row-presence": boolean;
    "session-row-availability": {
      kind: "session-row-availability";
      result: ExactSessionEntryReadOnlyResult;
    };
    "continuation-route-block": {
      kind: "continuation-route-block";
      blocked: boolean | undefined;
    };
    "projection-scan": { kind: "projection-scan"; page: TranscriptIndexScanPage };
    "projection-status": boolean;
    "session-members": { kind: "session-members" } & SessionMembersSnapshot;
    "session-suggestions": { kind: "session-suggestions"; suggestions: StoredSessionSuggestion[] };
    "session-reactions": SessionReactionsWorkerResult;
    "session-membership-facts": SessionMembershipFacts;
    "session-progress-card": { kind: "session-progress-card"; card: ProgressCard | null };
    "session-pending-input-source": PendingInputSourceWorker.Value;
    "session-pending-input-history": {
      kind: "session-pending-input-history";
      snapshot: PendingInputHistorySnapshot;
    };
    "session-pending-input-orphans": {
      kind: "session-pending-input-orphans";
      targets: PendingInputOrphanTarget[];
    };
    "session-pending-input-receipts": {
      kind: "session-pending-input-receipts";
      receipts: ReturnType<typeof listSessionPendingInputReceipts>;
    };
    "session-entry-list": SessionEntryListWorkerResult;
    "session-store-projection": SessionStoreProjectionWorkerResult;
    "session-store-summary": {
      kind: "session-store-summary";
      summary: ReturnType<
        typeof import("./session-accessor.sqlite-summary.js").readSessionStoreSummaryReadOnly
      >;
    };
    "session-entry-read": SessionEntryReadWorkerResult;
    "session-runtime-target": SessionRuntimeTargetWorkerResult;
    "session-entry-current": SessionEntryCurrentWorkerResult;
    "session-exact-entries": SessionExactEntriesWorkerResult;
    "session-row-facts": SessionRowFactsWorkerResult;
    "session-store-target":
      | SessionStoreTargetReadResult
      | {
          kind: "session-store-target";
          readError: import("./session-transcript-worker-error.types.js").SessionTranscriptWorkerReadError;
        };
    "session-target-prepare": ReturnType<
      typeof import("./session-store-target-inventory.js").prepareSessionStoreTargetCandidates
    >;
    "session-target-inventory": SessionStoreTargetInventoryResult;
    "combined-store-topology": CombinedSessionStoreTopologyResult;
    "session-identity-evidence": {
      kind: "session-identity-evidence";
      evidence: SessionIdentityEvidenceResult[];
    };
    "agent-tool-usage": { kind: "agent-tool-usage"; status: AgentToolUsageStatus };
    "agent-tool-usage-import": { kind: "agent-tool-usage-import"; scan: AgentToolUsageImportScan };
    "voice-sessions": { kind: "voice-sessions"; matches: VoiceSessionMatch[] };
    "model-context": ReturnType<typeof readSessionTranscriptModelContext>;
    "context-messages": import("./session-history-read.types.js").SessionTranscriptContextSnapshot;
    "session-reset-recall": {
      cutoff: import("../../../packages/memory-host-sdk/src/host/session-reset-recall.js").SessionResetRecallCutoff;
    };
    "session-entries": { entries: [] };
  };

export type SessionTranscriptWorkerError =
  | SessionTranscriptWorkerReadError
  | { kind: "delta-visibility"; partial: SessionHistoryDelta };

/** When the worker started and finished a read, on the clock shared by all threads. */
export type SessionHistoryReadTiming = {
  startedAt: number;
  endedAt: number;
  postgres?: PostgresStatementBatch;
};

export type SessionTranscriptWorkerSuccess<Value> = {
  ok: true;
  value: Value;
  readAt?: SessionHistoryReadTiming;
  closedHistoryDatabase?: SessionTranscriptHistoryWorkerInput["database"];
};

export type SessionTranscriptWorkerReply<Kind extends keyof SessionTranscriptWorkerValues> =
  | SessionTranscriptWorkerSuccess<SessionTranscriptWorkerValues[Kind]>
  | {
      ok: false;
      error: SessionTranscriptWorkerError;
      readAt?: SessionHistoryReadTiming;
    };

type SessionHistoryReader<
  Kind extends SessionHistoryWorkerInput["kind"],
  Field extends keyof SessionTranscriptWorkerValues[Kind] | undefined = undefined,
> = (
  input: PreparedHistoryInput<Omit<Extract<SessionHistoryWorkerInput, { kind: Kind }>, "kind">>,
) => Promise<
  Field extends keyof SessionTranscriptWorkerValues[Kind]
    ? SessionTranscriptWorkerValues[Kind][Field]
    : SessionTranscriptWorkerValues[Kind]
>;

type CancellableSessionHistoryReader<
  Kind extends SessionHistoryWorkerInput["kind"],
  Field extends keyof SessionTranscriptWorkerValues[Kind] | undefined = undefined,
> = (
  input: Parameters<SessionHistoryReader<Kind, Field>>[0],
  signal?: AbortSignal,
) => ReturnType<SessionHistoryReader<Kind, Field>>;

export type SessionHistoryWorkerDatabase = SessionTranscriptInventoryReaders &
  SessionTranscriptHydrationReaders & {
    readPreparedCompaction: (
      input: Omit<SessionPreparedCompactionInput, "kind" | "database">,
      signal?: AbortSignal,
      options?: { timeoutMs?: number },
    ) => Promise<SessionPreparedCompactionValue>;
    readAgentToolUsage: SessionHistoryReader<"agent-tool-usage", "status">;
    discoverTranscriptFacts: CancellableSessionHistoryReader<"transcript-facts-discover", "result">;
    probeTranscriptFacts: CancellableSessionHistoryReader<"transcript-facts-probe", "result">;
    readAgentToolUsageImport: SessionHistoryReader<"agent-tool-usage-import", "scan">;
    readRetirement: CancellableSessionHistoryReader<"session-retirement-read", "result">;
    readTrajectoryLogSource: CancellableSessionHistoryReader<"trajectory-log-source", "source">;
    readTrajectoryEvents: CancellableSessionHistoryReader<"trajectory-events", "events">;
    readCleanup: SessionHistoryReader<"session-cleanup">;
    readRawDelta: CancellableSessionHistoryReader<"transcript-raw-delta", "result">;
    readVisibleDelta: CancellableSessionHistoryReader<"transcript-visible-delta", "result">;
    readReplayGroups: CancellableSessionHistoryReader<"transcript-replay-groups", "result">;
    readLatestAssistant: CancellableSessionHistoryReader<"transcript-latest-assistant", "result">;
    readSessionMemoryCapture: CancellableSessionHistoryReader<"session-memory-capture", "result">;
    readBoardSnapshot: SessionHistoryReader<"board-snapshot", "value">;
    readBoardWidgetDocument: SessionHistoryReader<"board-widget-document", "value">;
    readBranchSummaries: CancellableSessionHistoryReader<"branch-summaries", "result">;
    readMessagePresence: CancellableSessionHistoryReader<"transcript-message-presence", "present">;
    readAnchors: CancellableSessionHistoryReader<"transcript-anchors", "facts">;
    readConversations: SessionHistoryReader<"conversation-rows", "rows">;
    readConversationBindings: SessionHistoryReader<"conversation-bindings", "snapshot">;
    prewarm: (input: { env: NodeJS.ProcessEnv }) => Promise<void>;
    readPendingArchives: CancellableSessionHistoryReader<"session-pending-archives", "pending">;
    readLifecycleArtifactPlan: CancellableSessionHistoryReader<"lifecycle-artifact-plan">;
    findTranscriptEvent: (
      request: SessionTranscriptMatchWorkerInput["request"],
      signal?: AbortSignal,
    ) => Promise<SessionTranscriptWorkerValues["transcript-match"]["result"]>;
    readHistoricalEvictionCandidates: (
      input: Omit<SessionHistoricalEvictionCandidatesWorkerInput, "kind" | "database">,
    ) => Promise<string[]>;
    readArchivedEvictionCandidates: (
      input: Omit<SessionArchivedEvictionCandidatesWorkerInput, "kind" | "database">,
    ) => Promise<ArchivedSessionEvictionBatch>;
    readArchivePruning: CancellableSessionHistoryReader<"session-archive-pruning", "result">;
    readColdMetadata: CancellableSessionHistoryReader<"cold-metadata">;
    readRuntimeTarget: SessionHistoryReader<"session-runtime-target", "target">;
    readColdStorageInventory: SessionHistoryReader<"cold-storage-inventory">;
    isColdStoreIdle: CancellableSessionHistoryReader<"cold-store-idle", "idle">;
    readMaintenanceUsage: CancellableSessionHistoryReader<"session-maintenance-usage">;
    searchTranscripts: (
      params: SessionTranscriptSearchWorkerInput["params"],
      readIndexStatus: (signal: AbortSignal) => Promise<boolean>,
      filterCandidates?: import("./session-transcript-search.types.js").SessionTranscriptSearchFilter,
      onDispatch?: () => void,
    ) => Promise<SessionTranscriptSearchResult>;
    assertCurrent: () => void;
    run: (
      prepare: () => Omit<SessionTranscriptHistoryWorkerInput, "database">,
      inputBytes: number,
      onReadTiming?: (timing: SessionHistoryReadTiming) => void,
    ) => Promise<SessionHistoryWorkerResult>;
    readPreview: SessionHistoryReader<"session-preview", "items">;
    readTitleFields: SessionHistoryReader<"session-title-fields", "fields">;
    readSearchTitles: CancellableSessionHistoryReader<"session-search-titles", "titles">;
    readWatermark: SessionHistoryReader<"transcript-watermark", "watermark">;
    readLatestReport: SessionHistoryReader<"transcript-report", "result">;
    readStats: SessionHistoryReader<"transcript-stats", "stats">;
    readActivitySummarySource: SessionHistoryReader<"session-activity-summary-source", "source">;
    readEntryPresence: (scope: SessionRowPresenceWorkerInput["scope"]) => Promise<boolean>;
    readEntryAvailability: (
      scope: SessionRowAvailabilityWorkerInput["scope"],
    ) => Promise<ExactSessionEntryReadOnlyResult>;
    readContinuationRouteBlock: (
      scope: ContinuationRouteBlockWorkerInput["scope"],
    ) => Promise<boolean | undefined>;
    scanProjections: CancellableSessionHistoryReader<"projection-scan", "page">;
    readProjectionStatus: CancellableSessionHistoryReader<"projection-status">;
    readIdentityEvidence: CancellableSessionHistoryReader<"session-identity-evidence", "evidence">;
    readExactEntries: (
      input: SessionExactEntriesWorkerRequest,
      signal?: AbortSignal,
    ) => Promise<SessionExactEntriesWorkerResult>;
    readRowFacts: SessionHistoryReader<"session-row-facts">;
    readStoreProjection: (
      input: Omit<SessionStoreProjectionWorkerInput, "kind" | "database">,
      signal?: AbortSignal,
    ) => Promise<SessionStoreProjectionWorkerResult & { entries: SessionEntrySummary[] }>;
    readEntryPage: (
      scope: SessionEntryListWorkerInput["scope"],
      continuation?: CanonicalSessionReaderContinuation,
      expectedIdentity?: SessionEntryListWorkerInput["expectedIdentity"],
      ifRevision?: string,
      signal?: AbortSignal,
    ) => Promise<SessionEntryListWorkerResult>;
    readStoreSummary: SessionHistoryReader<"session-store-summary", "summary">;
    readEntryResult: (
      input: Parameters<SessionHistoryReader<"session-entry-read">>[0],
      signal?: AbortSignal,
    ) => Promise<
      Result<SessionEntryReadWorkerResult["entry"], unknown> &
        Pick<SessionEntryReadWorkerResult, "source" | "facts">
    >;
    readEntryCurrent: SessionHistoryReader<"session-entry-current", "entry">;
    readMembers: SessionHistoryReader<"session-members">;
    readSuggestions: SessionHistoryReader<"session-suggestions", "suggestions">;
    readReactions: SessionHistoryReader<"session-reactions", "reactions">;
    readMembershipFacts: SessionHistoryReader<"session-membership-facts">;
    readProgressCard: SessionHistoryReader<"session-progress-card", "card">;
    readConversationDelivery: SessionHistoryReader<"conversation-delivery", "record">;
    readPendingInputSource: PendingInputSourceWorker.Reader;
    readPendingInputHistory: (
      input: Omit<PendingInputHistoryWorkerInput, "database" | "kind">,
    ) => Promise<PendingInputHistorySnapshot>;
    readPendingInputOrphans: SessionHistoryReader<"session-pending-input-orphans", "targets">;
    readPendingInputReceipts: (
      input: Omit<SessionPendingInputReceiptsWorkerInput, "database" | "kind">,
    ) => Promise<ReturnType<typeof listSessionPendingInputReceipts>>;
    readVoiceSessions: SessionHistoryReader<"voice-sessions">;
  };
