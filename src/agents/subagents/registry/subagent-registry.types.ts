import type {
  SessionEntryCurrentCheck,
  SessionEntryCurrentFacts,
} from "../../../config/sessions/session-entry-current.types.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { SubagentEndReason } from "../../../context-engine/types.js";
import type { QueuedOperatorRecoverySource } from "../../../gateway/operator-run-recovery-source.codec.js";
import type { DeliveryContext } from "../../../utils/delivery-context.types.js";
import type { AgentRunTerminalReplySnapshot } from "../../agent-run-terminal-reply.types.js";
import type { OperationalRunInstanceRef } from "../../operational-run-instance.js";
import type { AgentRunSessionTarget } from "../../run-session-target.types.js";
import type { SpawnSubagentMode } from "../spawn/subagent-spawn.types.js";
import type { SubagentRunOutcome } from "../subagent-run-outcome.types.js";
import type { SubagentLifecycleEndedReason } from "./subagent-lifecycle-events.js";
import type {
  SubagentCompletionDeliveryState,
  SubagentRunReadRecord,
} from "./subagent-registry-read.types.js";

export type SubagentSessionEffects = {
  isCurrent(): Promise<boolean>;
  assertHostCurrent(): void;
  assertCurrentEntry(this: void, facts: SessionEntryCurrentFacts | undefined): void;
  nativeCheck?: SessionEntryCurrentCheck;
};

type SubagentRecoveryCurrent = {
  prepare(): Promise<boolean>;
  isHostCurrent(): boolean;
  onPublished?(entry: SubagentRunRecord): void;
};

export type SubagentCompletionRequest = {
  runId: string;
  expectedEntry?: SubagentRunRecord;
  endedAt?: number;
  outcome: SubagentRunOutcome;
  reason: SubagentLifecycleEndedReason;
  sendFarewell?: boolean;
  accountId?: string;
  triggerCleanup: boolean;
  startedAt?: number;
  suppressSessionEffects?: boolean;
  recoveryCurrent?: SubagentRecoveryCurrent;
  sessionEffects?: SubagentSessionEffects;
  completionSnapshot?: { resultText: string | null; capturedAt: number };
  terminalReply?: AgentRunTerminalReplySnapshot;
  restartResult?: "confirmed" | "unconfirmed";
  settleYielded?: true;
};

export type ContextEngineSubagentEndedParams = {
  childSessionKey: string;
  reason: SubagentEndReason;
  agentDir?: string;
  workspaceDir?: string;
};

type SubagentProgressOrigin = {
  channel?: string;
  accountId?: string;
  to?: string;
  threadId?: string | number;
  channelId?: string | number;
  messageId?: string | number;
};

type SubagentExecutionState = SubagentRunReadRecord["execution"] & {
  startedByPluginId?: string;
  lifecycleGeneration?: string;
  suppressSessionEffects?: true;
  acceptedAt?: number;
  transcriptTarget?: AgentRunSessionTarget;
};

export type SubagentCompletionState = {
  required: boolean;
  preserveTranscript?: true;
  reviewedFinal?: true;
  resultText?: string | null;
  capturedAt?: number;
  fallbackResultText?: string | null;
  fallbackCapturedAt?: number;
  terminalReply?: AgentRunTerminalReplySnapshot;
  /** Durable original child run usage frozen at terminal completion before any rewind can clear it. */
  usage?: { inputTokens: number; outputTokens: number };
  /** Durable marker that usage counters were absent at terminal completion; replay must hold unknown rather than reading later live counters. */
  usageAbsentAtTerminal?: true;
};

type SwarmCollectorCompletion = NonNullable<SubagentRunReadRecord["collectorCompletion"]> & {
  structured?: unknown;
  schemaError?: string;
  usage?: { inputTokens: number; outputTokens: number };
  reason?: "yielded_without_result";
};

export type SwarmStructuredOutputState = {
  structured?: unknown;
  schemaError?: string;
  invalidAttempts: number;
};

export type RequesterSettleWakeState = {
  pauseNotice?: { acknowledgment: string };
  status: "pending" | "dispatching";
  attemptCount: number;
  privateInput?: { runId: string; message: string; privateOnly?: false };
  nextAttemptAt?: number;
  batchRunIds?: string[];
  requesterYieldBatch?: true;
  requesterRunId?: string;
  afterRequesterYield?: true;
  yieldedFinalDeliverable?: true;
  rearmGeneration?: number;
  progressOperationId?: string;
  lastError?: string | null;
};

type SubagentKillReconciliationState = {
  killedAt: number;
  taskCancellationAccepted?: true;
  suppressTaskDelivery?: boolean;
  supersededAt?: number;
};

type SubagentKillIntent = {
  requestedAt: number;
  reason: string;
  lifecycleGeneration?: string;
  sessionId?: string;
  sessionLifecycleRevision?: string;
  suppressTaskDelivery?: boolean;
};

type SubagentAcceptedSpawnRollback = {
  gatewayRunId: string;
  requestedAt: number;
  reason: string;
  expectedSessionId?: string;
  expectedLifecycleRevision?: string;
  /** This custody introduced the row's completion-delivery suppression; release restores it. */
  suppressedCompletionDelivery?: true;
};

/** Native acceptance intent: armed in the registration write, disarmed by the final acceptance owner. */
type SubagentSpawnAcceptance = {
  gatewayRunId: string;
  expectedSessionId?: string;
  expectedLifecycleRevision?: string;
  armedAt: number;
};

/** Collector launch dispatched; cleared by the queued-to-running start transition. */
type SubagentLaunchDispatch = {
  idempotencyKey: string;
  dispatchedAt: number;
};

export type SubagentRunRecord = Omit<
  SubagentRunReadRecord,
  "execution" | "collectorCompletion" | "pendingResult"
> & {
  requiresCompletionAuthority?: true;
  nativePluginOwner?: {
    version: 1;
    pluginId: string;
    requesterProfileId: string;
    requestId: string;
  };
  subagentProfile?: {
    pluginId: string;
    id: string;
    instructionsFile: string;
    instructionsSha256: string;
  };
  childSessionIdentity?: Pick<
    SessionEntry,
    "sessionId" | "lifecycleRevision" | "continuationChainId"
  >;
  taskCreatedAt?: number;
  requesterTurnRunId?: string;
  requesterTurnYielded?: true;
  waitForMessage?: true;
  retireAfterSettle?: true;
  requesterOrigin?: DeliveryContext;
  requesterOperatorSource?: QueuedOperatorRecoverySource;
  progressOrigin?: SubagentProgressOrigin;
  requesterDisplayKey: string;
  task: string;
  taskName?: string;
  cleanup: "delete" | "keep";
  label?: string;
  agentDir?: string;
  workspaceDir?: string;
  spawnMode?: SpawnSubagentMode;
  archiveAtMs?: number;
  cleanupHandled?: boolean;
  /** Durable bracket-election retry obligation, independent of delivery diagnostics. */
  continuationElectionPending?: true;
  /**
   * Authoritative bracket-presence fact recorded at the write boundary:
   * `"absent"` = verified bracket-free; `"present"` = bracket confirmed;
   * `undefined` = unknown (treated conservatively, never `"bracket-free"`).
   */
  continuationBracketPresence?: "present" | "absent";
  /**
   * Durable tombstone stamped when this run's bracket election reached a durable custody
   * decision (elected/quarantined/staged/admitted), surviving the 7-day continuation_records prune.
   */
  continuationBracketResolvedAt?: number;
  continuationCustodyArmed?: boolean;
  /** Durable restart-safe scan timestamp so capped late-bracket scans advance across restarts. */
  continuationLateBracketScanAt?: number;
  suppressAnnounceReason?: "steer-restart" | "killed";
  /** Accepted child awaiting exact termination before failed spawn ownership can retire. */
  acceptedSpawnRollback?: SubagentAcceptedSpawnRollback;
  /** Accepted native child awaiting its final acceptance owner; restart fails it closed. */
  spawnAcceptance?: SubagentSpawnAcceptance;
  /** Dispatched collector launch awaiting its start transition; never relaunched. */
  launchDispatch?: SubagentLaunchDispatch;
  killReconciliation?: SubagentKillReconciliationState;
  killIntent?: SubagentKillIntent;
  suppressCompletionDelivery?: boolean;
  expectsCompletionMessage?: boolean;
  completionTarget?: "parent";
  completionRequesterSessionId?: string;
  completionRequesterLifecycleRevision?: string;
  /** Requester continuation chain recorded at spawn (`UNNAMED_ROOT_REQUESTER_CHAIN_ID` when provably unnamed root). */
  completionRequesterContinuationChainId?: string;
  wakeOnDescendantSettle?: boolean;
  execution: SubagentExecutionState;
  completion?: SubagentCompletionState;
  endedHookEmittedAt?: number;
  browserCleanupDispatchedAt?: number;
  deleteCleanupDispatchedAt?: number;
  requesterSettleWake?: RequesterSettleWakeState;
  watchdogStopped?: true;
  lateExecCompletion?: {
    runId: string;
    previousRunIds?: string[];
    pendingMessage?: string;
    turnTainted?: true;
    settled?: true;
  };
  attachmentId?: string;
  attachmentsDir?: string;
  attachmentsRootDir?: string;
  retainAttachmentsOnKeep?: boolean;
  /** Continuation: suppress channel echo for silent delegate returns. */
  silentAnnounce?: boolean;
  /** When true (with silentAnnounce), trigger a generation cycle after enrichment delivery. */
  wakeOnReturn?: boolean;
  /** Continuation: marks this run as a chain-hop that can consume pending delegates. */
  drainsContinuationDelegateQueue?: boolean;
  /** Continuation: return to one explicitly addressed session instead of the dispatcher. */
  continuationTargetSessionKey?: string;
  /** Continuation: byte-identical return fan-out to explicit sessions. */
  continuationTargetSessionKeys?: string[];
  /** Continuation: computed fan-out over the local session graph. */
  continuationFanoutMode?: "tree" | "all";
  /** Durable logical-mailbox authority captured before this run was accepted. */
  continuationRecipientAuthorityBinding?: import("../../../config/sessions/session-recipient-authority-types.js").ContinuationRecipientAuthorityBinding;
  /** Continuation: a session reset retained this run; its results wait for the successor proof. */
  continuationResetRetention?: import("./subagent-continuation-reset-active.js").ContinuationResetRetention;
  /** Continuation: producer span carrier available to child completion paths. */
  traceparent?: string;
  swarmWaitOwnerSessionKeys?: string[];
  swarmLaunchIdempotencyKey?: string;
  swarmLaunchRequestFingerprint?: string;
  swarmLaunchPending?: boolean;
  outputSchema?: Record<string, unknown>;
  structuredOutput?: SwarmStructuredOutputState;
  collectorLaunchCleanupPending?: boolean;
  contextEngineCleanupCompletedAt?: number;
  collectorCompletion?: SwarmCollectorCompletion;
};

export type SubagentRunMaintenanceRecord = Pick<
  SubagentRunRecord,
  | "runId"
  | "childSessionKey"
  | "childAgentId"
  | "requesterSessionKey"
  | "createdAt"
  | "cleanupCompletedAt"
  | "expectsCompletionMessage"
  | "killIntent"
  | "killReconciliation"
  | "continuationRecipientAuthorityBinding"
  | "continuationLineageMissing"
> & {
  execution: Pick<SubagentExecutionState, "status" | "endedAt">;
  requesterSettleWake?: Pick<RequesterSettleWakeState, "status">;
  lateExecCompletion?: Pick<NonNullable<SubagentRunRecord["lateExecCompletion"]>, "settled">;
  delivery?: Pick<SubagentCompletionDeliveryState, "status" | "suspendedAt">;
};

export type SubagentRegistrationScope = {
  readonly waitForClaim: () => Promise<void> | undefined;
  readonly waitForRetirementPublication: () => Promise<void> | undefined;
  readonly canLaunch: () => boolean;
  readonly canCleanupSession: () => boolean;
  readonly canAcceptLaunch: () => boolean;
  readonly canAbortAcceptedRun: () => boolean;
  readonly canRetireReservation: () => boolean;
  readonly settleFailedLaunch: (error: string) => Promise<void>;
};

export type RegisterSubagentRunOptions = {
  requesterRunInstance?: OperationalRunInstanceRef;
  acceptedRunReplay?: true;
  assertCurrent?: () => void;
  assertPublicationCurrent?: () => void;
  retainOwnership?: (scope: SubagentRegistrationScope) => void;
  retainAdmission?: (reject: SubagentAdmissionRejection) => void;
  admissionSessionEffects?: SubagentSessionEffects;
};

export type SubagentRegistrationIdentity = {
  runId: string;
  childSessionKey: string;
  generation: number;
  createdAt: number;
};

export type SubagentRegistrationOwnership =
  | { status: "new-row-committed"; attempted: SubagentRegistrationIdentity }
  | { status: "new-row-survived"; attempted: SubagentRegistrationIdentity }
  | { status: "no-new-row"; attempted: SubagentRegistrationIdentity }
  | {
      status: "predecessor-restored";
      attempted: SubagentRegistrationIdentity;
      predecessor: Pick<
        SubagentRunRecord,
        "runId" | "childSessionKey" | "generation" | "createdAt"
      >;
    }
  | { status: "unknown"; attempted: SubagentRegistrationIdentity };

export type SubagentAdmissionRejection = (error: string) => Promise<void>;
