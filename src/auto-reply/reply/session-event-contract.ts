/** Host-owned event admission and settlement contracts; no live reply/Gateway imports. */
import type {
  AdmittedRunContext,
  AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import type { MessagingToolSend } from "../../agents/embedded-agent-messaging.types.js";
import type {
  EmbeddedAgentRunMeta,
  EmbeddedAgentRunPayload,
} from "../../agents/embedded-agent-runner/result.types.js";
import type { FailoverReason } from "../../agents/failover/signal.js";
import type { ModelRef } from "../../agents/model-ref-shared.js";
import type { ResolvedToolPromptFinalizer } from "../../agents/resolved-tool-prompt.types.js";
import type { SessionEntryCreationOperation } from "../../config/sessions/session-accessor.sqlite-entry-cache.types.js";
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
import type { EndedCronRunContinuation } from "../../infra/agent-run-registry.automation.js";
import type { ExecRequestOwner } from "../../infra/exec-request-context.js";
import type {
  SourceDeliveryOutcome,
  SourceDeliveryPlan,
} from "../../infra/outbound/source-delivery-plan.types.js";
import type { SystemEvent } from "../../infra/system-events.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { ReplyOperationObservation } from "../../sessions/reply-operation-state.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { NormalizeReplySkipReason } from "./normalize-reply-skip-reason.js";

export type SessionEventOutcome = {
  status: "completed" | "failed" | "cancelled";
  executionStarted: boolean;
  /** This input was committed earlier; not a model-completion or external-delivery receipt. */
  previouslyCommitted?: true;
  delivered: boolean;
  /** The settled answer was committed by the existing conversation-result writer. */
  conversationResultCommitted?: true;
  summary?: string;
  nextCheckMs?: number;
  sourceDeliveryOutcome?: SourceDeliveryOutcome;
  automationResult?: CronRunTelemetry &
    Pick<
      CronRunOutcome,
      | "replyDisposition"
      | "diagnostics"
      | "result"
      | "errorClassification"
      | "failureNotificationDetail"
      | "rateLimitResetAt"
    >;
  /** Recorded by the turn owner before delivery/cleanup can flatten its cause. */
  terminalOutcome?: AgentRunTerminalOutcome;
  /** Recorded controller restart outcome, before the error is flattened. */
  interruptedByRestart?: boolean;
  error?: string;
  /** Structured provider cause from the selected, settled runtime attempt. */
  errorReason?: FailoverReason;
  /** Admission policy decides whether a durable producer may retry this refusal. */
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
  /** Resolves after ordinary turn adoption or committed follow-up queue admission. */
  accepted: Promise<{ ok: true } | { ok: false; error: string; cause?: Error }>;
  settled: Promise<SessionEventOutcome>;
};

export type SessionEventTarget = {
  /** A queued manual wake must still meet its creating RPC's grant at the fresh start. */
  requiredQueuedStartScope?: "operator.write";
  capturedEmptyDefaultMain?: true;
  /** Host-captured producer authority, never a structural plugin input. */
  assertCurrent?: () => void;
  /** Captured internal-only completion policy for a retained producer. */
  deliver?: boolean;
  sessionId: string;
  storePath?: string;
  lifecycleRevision?: string;
  generation: string;
  deliveryContext?: DeliveryContext;
  chatType?: SessionEntry["chatType"];
  settings?: Readonly<Pick<SessionEntry, "permissionMode" | "toolOverrides">> | undefined;
  toolsAllow?: string[];
  agentId?: string;
  sessionKey?: string;
};

export type SessionEventOptions = {
  agentId: string;
  sessionKey: string;
  source:
    | "exec"
    | "node"
    | "task"
    | "hook"
    | "restart"
    | "session"
    // Watcher reconciliation is model-only input, unlike generic system-event wakes.
    | "session_state"
    | "device"
    | "plugin"
    // A yielded tool's result resuming its own conversation; hidden from chat display.
    | "tool_handoff"
    | "cron"
    // The scheduler's repair request for a failing job, or the repair turn of a job notice
    // already posted to the chat; hidden from chat display.
    | "cron_failure_repair";
  contextKey?: string;
  /**
   * Replace a pending occurrence with the same contextKey+route instead of
   * appending. Streaming producers (e.g. the ACP parent relay's `:progress`
   * updates) use this so each context occupies at most one queue slot and a
   * long-running child cannot saturate the shared per-session queue. Requires
   * `contextKey`; the MAX_EVENTS cap for new keys is unchanged.
   */
  replace?: boolean;
  /** Stable identity for durable host producers across restart handoffs. */
  sourceTurnId?: string;
  /** Run that started the producer's work; a provenance fact for this turn, never authority. */
  sourceRunId?: string;
  execResultStored?: boolean;
  completedToolCall?: InputProvenance["completedToolCall"];
  deliveryContext?: DeliveryContext;
  /** Host-owned original reply anchor paired with an interrupted request's saved route. */
  restartReplyToId?: string;
  memoryImport?: import("../../agents/knowledge-scribe-scope.js").MemoryScribeSelection;
  abortSignal?: AbortSignal;
  expectedTarget?: SessionEventTarget;
  /** Authorized fresh work may create an absent session; captured completions may not. */
  createIfMissing?: true;
  /** Submitting invocation custody lasts through acceptance only. */
  assertAcceptanceCurrent?: () => void;
  /** Durable producer commits its attempt only after normal turn adoption. */
  onAdopted?: () => void | Promise<void>;
  /** Transfer exact queued occurrences into one ordinary turn without duplicating them. */
  occurrences?: readonly SystemEvent[];
  scheduledAutomation?: ScheduledSessionAutomation;
  /** Failed promotion retains an existing passive occurrence until ordinary adoption begins. */
  preserveOccurrenceOnRejection?: true;
  /** An explicitly silent source records its result without transport delivery. */
  deliver?: boolean;
  /** Host-owned: runtime error payloads stay in the transcript, out of chat delivery. */
  suppressErrorDelivery?: true;
  /** Host-owned: the producer's prompt permits NO_REPLY; input provenance never selects it. */
  replyExpectation?: "optional";
  /** Host-issued private continuation for one exact ended cron run session (stored goal wait). */
  endedCronRunContinuation?: EndedCronRunContinuation;
  /** Host producer remains live through admission, execution and delivery. */
  assertCurrent?: () => void;
};

export type SessionEventSourcePolicy = Readonly<
  Pick<SessionEventTarget, "toolsAllow" | "settings">
>;

/** Cron-owned snapshot and live occurrence fence shared with ordinary reply admission. */
export type ScheduledSessionAutomation = {
  job: CronStoredJob;
  /** The occurrence the cron service admitted; the turn's run admission mints from it. */
  occurrence: import("../../cron/scheduled-occurrence.js").ScheduledOccurrence;
  /** Selected with this admission's config and session; never persisted on the job. */
  modelFallbackPolicy?: {
    useSubagentFallbacks: boolean;
    inheritDefaultFallbacksForAgentStringModel: boolean;
    /** Stored provenance when the turn uses the session's model selection. */
    sessionModelOverrideSource?: "auto" | "user";
  };
  operatorAuthority?: AdmittedRunOperatorAuthority;
  /** Restore the saved requester before an unstarted occurrence is admitted again. */
  readmitOperator?: (
    signal: AbortSignal,
  ) => Promise<Pick<ScheduledSessionAutomation, "operatorAuthority">>;
  admissionSource: NonNullable<AdmittedRunContext["admissionSource"]>;
  executionIdentity?: import("../../cron/service/state.js").CronExecutionIdentityAdmission;
  deliveryAttemptFence?:
    | import("../../cron/delivery-attempt-fence.js").CronCompletionDeliveryFence
    | null;
  assertCurrent: () => void;
  /** Refresh durable occurrence authority before admission or an asynchronous effect. */
  prepare?: () => Promise<void>;
  /** Rebuild source wrapping with the config selected for each admission attempt. */
  preparePrompt?: (cfg: OpenClawConfig) => Promise<string>;
  /** Selected absent notices share the receiver's exact ordinary creation operation. */
  bindSessionCreation?: (operation: SessionEntryCreationOperation) => () => void;
  providerRunSlot?: import("../../cron/service/timer-execution-timeout.js").CronProviderRunSlot;
  /** Return false to yield the unstarted event to its owner's run-slot wait. */
  beforeModelRun?: (provider: string) => boolean;
  beforeStart?: (
    operation?: ReplyOperationObservation,
  ) => boolean | NonNullable<CronRunOutcome["admissionDeferredReason"]>;
  /** Retain an on-exit occurrence until existing foreground work settles. */
  waitForIdle?: (signal?: AbortSignal, operation?: ReplyOperationObservation) => Promise<void>;
  onStarted?: () => void;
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
  onReplyCommitted?: (result: CronJobExecutionResult) => void;
  beforeDeliver?: () => Promise<void>;
  assertDeliveryCurrent?: () => void;
  sourceDelivery?: SourceDeliveryPlan;
  /** Creating conversation that receives the result when it is not the run session. */
  resultConversation?: { sessionKey: string };
  finalizePromptForResolvedTools?: ResolvedToolPromptFinalizer;
};

/** Producer callbacks stay bound to the queued occurrence, not a later dispatcher. */
export type SessionEventExecution = {
  execSourceRunId?: string;
  requiredQueuedStartScope?: SessionEventTarget["requiredQueuedStartScope"];
  /** Live completion originated in a scheduled run; never confers its authority. */
  scheduledOrigin?: true;
  /** The producing run's model; replaces only the agent default for this turn. */
  producingRunModel?: ModelRef;
  /** Admitted restart continuations can pin without an inline renderer. */
  pinnedWidgetAuthoring?: true;
  /** Admit the prepared input to the occurrence's durable custody before queueing. */
  prepareInput?: (
    recorder: UserTurnTranscriptRecorder,
    sourceSignal?: AbortSignal,
  ) => Promise<void>;
  /** Original command custody survives process eviction and deferred reply execution. */
  execRequestOwners?: readonly ExecRequestOwner[];
  /** Background producers inherit this turn's automatic-delivery restriction. */
  deliver?: false;
  /**
   * Set only on a restart continuation admitted on the interrupted requester's saved route,
   * with that request's reply anchor; its shell calls may keep the route for a later restart.
   */
  restartRequester?: { replyToId?: string };
  /** Captured producer and current session policy remain authoritative at final tool I/O. */
  assertCurrent?: () => void;
  /** Bind the original absent target to the normal session writer before its first commit. */
  bindSessionCreation?: (operation: SessionEntryCreationOperation) => () => void;
  beforeStart?: () => Promise<void>;
  /** Scheduled source admission precedes native preparation and lifecycle start. */
  beforeScheduledStart?: (runId: string) => Promise<void>;
  onFailed?: (error: unknown) => void;
  onSuppressed?: (
    reason: "send-policy" | "room-event" | "silent" | "message-tool-only" | "aborted",
  ) => void;
  onStarted: (runId: string) => void;
  /** Final runtime event, after fallback selection and terminal overrides. */
  onTerminalEvent?: (event: Omit<AgentEventPayload, "seq" | "ts">) => void;
  onTerminal: (
    runId: string,
    outcome: "completed" | "failed" | "aborted",
    deliveryEvidence?: {
      didSendViaMessagingTool?: boolean;
      messagingToolSentTargets?: MessagingToolSend[];
      meta?: EmbeddedAgentRunMeta;
      payloads?: EmbeddedAgentRunPayload[];
      resolved?: { provider: string; model: string };
      /** The reply owner's recorded failure; an optional reply may present no failure text. */
      failureCause?: unknown;
    },
  ) => void | Promise<void>;
};
