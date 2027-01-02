import type { AdmittedRunContext } from "../../agents/admitted-run-context.js";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "../../agents/embedded-agent-messaging.types.js";
import type { AgentDeliveryEvidence } from "../../agents/embedded-agent-runner/delivery-evidence.js";
import type {
  EmbeddedAgentRunMeta,
  EmbeddedAgentRunPayload,
} from "../../agents/embedded-agent-runner/result.types.js";
import type { FailoverReason } from "../../agents/failover/signal.js";
import type { ModelRef } from "../../agents/model-ref-shared.js";
import type { ReplyDeliveryState } from "../../agents/reply-completion.types.js";
import type { RequesterOrigin } from "../../agents/requester-origin.js";
import type { ResolvedToolPromptFinalizer } from "../../agents/resolved-tool-prompt.types.js";
import type { SessionEntryCreationOperation } from "../../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import type { SessionPendingInputRow } from "../../config/sessions/session-pending-input.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  CronAgentExecutionPhaseUpdate,
  CronJobExecutionResult,
  CronRunOutcome,
  CronRunTelemetry,
  CronStoredJob,
} from "../../cron/types.js";
import type { AgentEventPayload } from "../../infra/agent-events.js";
import type { ExecRequestOwner } from "../../infra/exec-request-context.js";
import type {
  SourceDeliveryOutcome,
  SourceDeliveryPlan,
} from "../../infra/outbound/source-delivery-plan.types.js";
import type { SystemEvent } from "../../infra/system-events.js";
import type { MediaFact } from "../../media/media-facts.js";
import type { ReplyRunLane } from "../../process/lanes.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { ReplyOperationObservation } from "../../sessions/reply-operation-state.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import type { SubagentCompletion } from "../../shared/subagent-completion.js";
import type { ToolGrant } from "../../shared/tool-grant.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { NormalizeReplySkipReason } from "./normalize-reply-skip-reason.js";

export type SessionEventOutcome = {
  status: "completed" | "failed" | "cancelled";
  executionStarted: boolean;
  previouslyCommitted?: true;
  delivered: boolean;
  answered?: boolean;
  conversationResultCommitted?: true;
  summary?: string;
  nextCheckMs?: number;
  sourceDeliveryOutcome?: SourceDeliveryOutcome;
  automationResult?: CronRunTelemetry &
    Pick<
      CronRunOutcome,
      | "hadPotentialSideEffects"
      | "replyDisposition"
      | "diagnostics"
      | "result"
      | "checks"
      | "errorClassification"
      | "failureNotificationDetail"
      | "rateLimitResetAt"
      | "terminalAuthRecovery"
    >;
  terminalOutcome?: AgentRunTerminalOutcome;
  interruptedByRestart?: boolean;
  error?: string;
  errorReason?: FailoverReason;
  retryable?: boolean;
  deliveryAttempted?: boolean;
  deliveryAmbiguous?: boolean;
  deliveryError?: string;
  deliverySuppressionReason?: NormalizeReplySkipReason;
  admissionDeferred?: boolean;
  admissionDeferredReason?: CronRunOutcome["admissionDeferredReason"];
};
export type SessionEventReceipt = {
  id: string;
  cancel: () => boolean;
  accepted: Promise<{ ok: true } | { ok: false; error: string; cause?: Error }>;
  settled: Promise<SessionEventOutcome>;
};

export type SessionEventTarget = {
  requiredQueuedStartScope?: "operator.write";
  capturedEmptyDefaultMain?: true;
  privateParentCompletion?: true;
  assertCurrent?: () => void;
  deliver?: boolean;
  sessionId: string;
  storePath?: string;
  lifecycleRevision?: string;
  generation: string;
  deliveryContext?: DeliveryContext;
  chatType?: SessionEntry["chatType"];
  groupChannel?: string;
  settings?: Readonly<Pick<SessionEntry, "permissionMode" | "toolOverrides">> | undefined;
  toolsAllow?: ToolGrant;
  agentId?: string;
  sessionKey?: string;
  retainedScriptWake?: { jobId: string; jobRevision: string };
};

export type ScriptWakeOrigin = {
  kind: "script-wake";
  jobId: string;
  jobRevision: string;
  policy: string;
  gatewayAccessGrant?: import("../../plugins/gateway-access-policy.types.js").GatewayAccessGrantRef;
};

type RestartProgressTarget = {
  channel: string;
  to: string;
  accountId?: string;
  threadId?: string | number;
  isCurrent: () => boolean;
};

export type ExecExitDelivery = Readonly<{
  visibility: "parent" | "private";
  reportRoute?: string;
}>;

export type SessionEventOptions = {
  visibleGatewayOwners?: readonly ReadonlySet<object>[];
  agentId: string;
  sessionKey: string;
  source:
    | "exec"
    | "node"
    | "task"
    | "hook"
    | "restart"
    | "session"
    | "session_state"
    | "device"
    | "plugin"
    | "tool_handoff"
    | "cron"
    | "cron_failure_repair";
  contextKey?: string;
  sourceTurnId?: string;
  internalPluginId?: string;
  sourceRunId?: string;
  sharedRuns?: boolean;
  resumesRunId?: string;
  timeoutOverrideSeconds?: number;
  subagentCompletions?: readonly SubagentCompletion[];
  media?: readonly MediaFact[];
  execResultStored?: boolean;
  execDelivery?: ExecExitDelivery;
  /** Shown once instead of an error, or when the turn ends without any answer. */
  unansweredText?: string;
  completedToolCall?: InputProvenance["completedToolCall"];
  mcpTask?: true;
  turnTainted?: true;
  handoffLane?: ReplyRunLane;
  deliveryContext?: DeliveryContext;
  /** Conversation scope the producer verified, read by channel group tool policy. */
  groupSpace?: string;
  groupParentId?: string;
  groupChannel?: string;
  groupPolicyChannel?: string;
  restartReplyToId?: string;
  restartTraceparent?: string;
  restartProgress?: {
    startTyping?: (
      params: RestartProgressTarget & { agentId: string; runId: string },
    ) => () => void;
    sendNotice?: (
      params: RestartProgressTarget & {
        replyToId?: string;
        text: string;
        idempotencyKey: `main-session-restart-recovery:${string}`;
      },
    ) => Promise<unknown>;
  };
  memoryImport?: import("../../agents/knowledge-scribe-scope.js").MemoryScribeSelection;
  abortSignal?: AbortSignal;
  expectedTarget?: SessionEventTarget;
  createIfMissing?: true;
  assertAcceptanceCurrent?: () => void;
  /** The cut-off turn this one goes on with, under the same run ID. */
  continuesRunId?: string;
  onAdopted?: (runId?: string) => void | Promise<void>;
  onCompleted?: (result: AgentDeliveryEvidence) => void;
  occurrences?: readonly SystemEvent[];
  scheduledAutomation?: ScheduledSessionAutomation;
  preserveOccurrenceOnRejection?: true;
  deliver?: boolean;
  suppressErrorDelivery?: true;
  replyExpectation?: "optional" | "allow-silence" | "required";
  /** The turn's final reply reaches nobody and leaves the history. */
  privateCompletion?: true;
  assertCurrent?: () => void;
  recoverScriptWake?: {
    row: SessionPendingInputRow;
    origin: ScriptWakeOrigin;
    converted: boolean;
  };
  recoverQueuedInput?: SessionPendingInputRow;
  recoveredInputProvenance?: InputProvenance;
  isInputPaused?: () => boolean;
};

export type SessionEventSourcePolicy = Readonly<
  Pick<SessionEventTarget, "toolsAllow" | "settings"> & {
    sender?: Omit<RequesterOrigin, "sessionKey">;
    /** The run had its full tools, so whoever asked may add to the turn that reads its result. */
    requesterMayJoin?: true;
    /** The chat whose tool rules the run had, if it shares its session with others. */
    runtimePolicySessionKey?: string;
  }
>;

export type ScheduledSessionAutomation = {
  /** Read once at turn admission, after any wait for the destination. */
  readOwnerReadOnly?: () => Promise<boolean>;
  ownerReadOnly?: true;
  job: CronStoredJob;
  occurrence: import("../../cron/scheduled-occurrence.js").ScheduledOccurrence;
  modelFallbackPolicy?: {
    useSubagentFallbacks: boolean;
    inheritDefaultFallbacksForAgentStringModel: boolean;
    sessionModelOverrideSource?: "auto" | "user";
  };
  admissionSource: NonNullable<AdmittedRunContext["admissionSource"]>;
  executionIdentity?: import("../../cron/service/state.js").CronExecutionIdentityAdmission;
  deliveryAttemptFence?:
    | import("../../cron/delivery-attempt-fence.js").CronCompletionDeliveryFence
    | null;
  assertCurrent: () => void;
  prepare?: () => Promise<void>;
  preparePrompt?: (cfg: OpenClawConfig) => Promise<string>;
  bindSessionCreation?: (operation: SessionEntryCreationOperation) => () => void;
  providerRunSlot?: import("../../cron/service/timer-execution-timeout.js").CronProviderRunSlot;
  beforeModelRun?: (provider: string) => boolean;
  beforeStart?: (
    operation?: ReplyOperationObservation,
  ) => boolean | NonNullable<CronRunOutcome["admissionDeferredReason"]>;
  waitForIdle?: (signal?: AbortSignal, operation?: ReplyOperationObservation) => Promise<void>;
  onStarted?: (source?: "cli") => void;
  onLaneWait?: (info: { waiting: boolean }) => void;
  onExecutionStarted?: (info: {
    runId: string;
    sessionId?: string;
    sessionKey: string;
    provider?: string;
    model?: string;
    isFallback?: boolean;
  }) => void;
  onExecutionPhase?: (info: CronAgentExecutionPhaseUpdate) => void;
  onPotentialSideEffects?: () => void;
  onReplyCommitted?: (result: CronJobExecutionResult) => void;
  beforeDeliver?: () => Promise<void>;
  assertDeliveryCurrent?: () => void;
  sourceDelivery?: SourceDeliveryPlan;
  readReplyRoute?: () => DeliveryContext | undefined;
  /** Creating conversation that receives the result when it is not the run session. */
  resultConversation?: { sessionKey: string };
  finalizePromptForResolvedTools?: ResolvedToolPromptFinalizer;
};

export type SessionEventExecution = {
  isInputPaused?: () => boolean;
  handoffLane?: ReplyRunLane;
  execCompletion?: true;
  suppressErrorNotice?: boolean;
  privateParentCompletion?: true;
  privateCompletion?: true;
  replyOnExit?: true;
  execSourceRunId?: string;
  resumesRunId?: string;
  subagentCompletions?: readonly SubagentCompletion[];
  requiredQueuedStartScope?: SessionEventTarget["requiredQueuedStartScope"];
  scheduledOrigin?: true;
  producingRunModel?: ModelRef;
  requesterOrigin?: RequesterOrigin;
  turnSender?: SessionEventSourcePolicy["sender"];
  mcpRequesterProfileId?: string;
  requesterSteerEligible?: true;
  pinnedWidgetAuthoring?: true;
  onDelivered?: () => Promise<void>;
  prepareInput?: (
    recorder: UserTurnTranscriptRecorder,
    sourceSignal?: AbortSignal,
  ) => Promise<void>;
  execRequestOwners?: readonly ExecRequestOwner[];
  deliver?: false;
  restartRequester?: { replyToId?: string };
  restartTraceparent?: string;
  assertCurrent?: () => void;
  bindSessionCreation?: (operation: SessionEntryCreationOperation) => () => void;
  beforeStart?: () => Promise<void>;
  beforeScheduledStart?: (runId: string) => Promise<void>;
  onCliLaunch?: () => void;
  onFailed?: (error: unknown) => void;
  onSuppressed?: (
    reason: "send-policy" | "room-event" | "silent" | "message-tool-only" | "aborted",
  ) => void;
  onStarted: (runId: string) => void;
  onTerminalEvent?: (event: Omit<AgentEventPayload, "seq" | "ts">) => void;
  onTerminal: (
    runId: string,
    outcome: "completed" | "failed" | "aborted",
    deliveryEvidence?: {
      didDeliverSourceReplyViaMessageTool?: boolean;
      messagingToolSourceReplyPayloads?: MessagingToolSourceReplyPayload[];
      sourceReplyDelivered?: true;
      sourceReplyDeliveryState?: ReplyDeliveryState;
      didSendViaMessagingTool?: boolean;
      messagingToolSentTargets?: MessagingToolSend[];
      meta?: EmbeddedAgentRunMeta;
      payloads?: EmbeddedAgentRunPayload[];
      resolved?: { provider: string; model: string };
      failureCause?: unknown;
    },
  ) => void | Promise<void>;
};
