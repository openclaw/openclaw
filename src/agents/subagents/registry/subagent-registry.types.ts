import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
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
  recoveredAfterReadback?: boolean;
  sessionEffects?: SubagentSessionEffects;
  completionSnapshot?: { resultText: string | null; capturedAt: number };
  terminalReply?: AgentRunTerminalReplySnapshot;
  executedModel?: ProviderModelRef;
  restartResult?: "confirmed" | "unconfirmed";
  settleYielded?: true;
  parentTakeover?: true;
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
};

type SwarmCollectorCompletion = NonNullable<SubagentRunReadRecord["collectorCompletion"]> & {
  structured?: unknown;
  schemaError?: string;
  executedModel?: ProviderModelRef;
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
  childSessionIdentity?: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
  taskCreatedAt?: number;
  requesterTurnRunId?: string;
  requesterTurnYielded?: true;
  waitForMessage?: true;
  recovery?:
    | "checkpoint"
    | "undispatched"
    | "resuming"
    | "retryable"
    | "retrying"
    | "exhausted"
    | "takeover";
  recoveryReceipts?: readonly (readonly [
    runId: string,
    generation: number,
    createdAt: number,
    action: "resume" | "retry",
    admission: "accepted" | "rejected" | "unconfirmed",
  ])[];
  recoveryAttempt?: {
    runId: string;
    createdAt: number;
    generation: number;
    successorRunId: string;
    action: "resume" | "retry";
    admission?: "accepted" | "rejected";
  };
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
  suppressAnnounceReason?: "steer-restart" | "killed";
  killReconciliation?: SubagentKillReconciliationState;
  killIntent?: SubagentKillIntent;
  suppressCompletionDelivery?: boolean;
  expectsCompletionMessage?: boolean;
  completionTarget?: "parent";
  completionRequesterSessionId?: string;
  completionRequesterLifecycleRevision?: string;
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

export type SubagentAdmissionRejection = (error: string) => Promise<void>;
