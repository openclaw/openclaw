import { randomUUID } from "node:crypto";
import { formatErrorStackWithMessage } from "@openclaw/normalization-core/error-coercion";
import type { ExecProcessFailureKind } from "../agents/bash-tools.exec-output.js";
import type { EmbeddedAgentExecutionPhaseInfo } from "../agents/embedded-agent-runner/execution-phase.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { pluginInstanceInvocation } from "../plugins/plugin-instance-invocation.js";
import { AsyncContext } from "../shared/async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { registerListener } from "../shared/listeners.js";
import type { TalkBrain, TalkEventType, TalkMode, TalkTransport } from "../talk/talk-events.js";
import { isAbortError } from "./abort-signal.js";
import type { DatabaseEngineId } from "./database-engine/types.js";
import type { DiagnosticAuditHealthFields } from "./diagnostic-audit-types.js";
import {
  hasInternalDiagnosticEventInterest,
  isInternalDiagnosticEventInterested,
  resetInternalDiagnosticEventListenerPresence,
  setInternalDiagnosticEventListenerCounts,
  type InternalDiagnosticEventInterest,
  updateInternalDiagnosticEventInterest,
} from "./diagnostic-event-listener-presence.js";
import {
  ASYNC_DIAGNOSTIC_EVENT_NAMES,
  PRIORITY_ASYNC_DIAGNOSTIC_EVENT_NAMES,
  PUBLIC_EXCLUDED_DIAGNOSTIC_EVENT_NAMES,
} from "./diagnostic-event-queue-policy.js";
import {
  type DiagnosticBaseEvent,
  type DiagnosticEventMetadata,
  captureQueuedDiagnosticEvent,
  enrichDiagnosticEvent,
  cloneDiagnosticValueForListener,
  createDiagnosticValueForListeners,
} from "./diagnostic-event-snapshot.js";
import type {
  DiagnosticModelCallCompletedEvent,
  DiagnosticModelCallErrorEvent,
  DiagnosticModelCallStartedEvent,
  DiagnosticModelResponseObservedEvent,
} from "./diagnostic-model-call-types.js";
import {
  consumeCoreModelRequestLifecycleDiagnosticEvent,
  CORE_MODEL_REQUEST_LIFECYCLE_METADATA_KEY,
  type CoreModelRequestLifecycleProvenance,
} from "./diagnostic-model-request-provenance.js";
import type { DiagnosticModelUsageFields } from "./diagnostic-model-usage-types.js";
import { isTrustedOtelDiagnosticListener } from "./diagnostic-otel-listener-provenance.js";
import { consumeHostPluginUsageDiagnosticEvent } from "./diagnostic-plugin-usage-provenance.js";
import type {
  DiagnosticMemoryUsage,
  DiagnosticChildProcessSpawnFields,
  DiagnosticMemoryPressureFields,
  DiagnosticAsyncQueueDroppedFields,
  DiagnosticRuntimeMeasurementFields,
  DiagnosticWorkerRequestFields,
  PostgresStatementBatch,
  PostgresWorkerTiming,
} from "./diagnostic-process-types.js";
import type { DiagnosticGatewayFields } from "./diagnostic-rpc-types.js";
import type {
  DiagnosticAgentCommentaryFields,
  DiagnosticRunScopeFields,
} from "./diagnostic-run-types.js";
import {
  consumeCoreSemanticRunProgressDiagnosticEvent,
  CORE_SEMANTIC_RUN_PROGRESS_METADATA_KEY,
  type CoreSemanticRunProgressProvenance,
} from "./diagnostic-semantic-run-progress-provenance.js";
import {
  consumeToolExecutionLivenessDiagnosticEvent,
  TOOL_EXECUTION_LIVENESS_METADATA_KEY,
  type DiagnosticToolExecutionLiveness,
} from "./diagnostic-tool-execution-liveness.js";
import {
  createDiagnosticTraceContext,
  createDiagnosticTraceContextFromActiveScope,
  getActiveDiagnosticTraceContext,
  getDiagnosticTraceParent,
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "./diagnostic-trace-context.js";
import {
  diagnosticTraceHandoff,
  isLocalDiagnosticSpan,
  withDiagnosticParent,
} from "./diagnostic-trace-origin.js";
import {
  getActivePropagatedDiagnosticTraceContext,
  hasDiagnosticTracePropagationConsumer,
  noteCronAttemptTrace,
  noteDashboardHarnessTrace,
  prepareDiagnosticTracePropagation,
  resetDiagnosticTracePropagationForTest,
  shouldPrepareDiagnosticTracePropagation,
} from "./diagnostic-trace-propagation.js";
import { recordDiagnosticModelUsageTimeline } from "./diagnostics-timeline.js";
import {
  MAX_DIAGNOSTIC_WORKER_SLOTS,
  normalizeDiagnosticWorkerScript,
} from "./worker-diagnostic-script.js";

export { isInternalDiagnosticEventMetadata } from "./diagnostic-event-snapshot.js";
export type { DiagnosticEventMetadata } from "./diagnostic-event-snapshot.js";

export type { DiagnosticMemoryUsage } from "./diagnostic-process-types.js";

export type DiagnosticSessionState = "idle" | "processing" | "waiting";

type DiagnosticSessionEvent = DiagnosticBaseEvent &
  Pick<DiagnosticRunScopeFields, "sessionKey" | "sessionId">;

type DiagnosticUsageEvent = DiagnosticSessionEvent & DiagnosticModelUsageFields;

export type DiagnosticFailoverEvent = DiagnosticSessionEvent & {
  type: "model.failover";
  lane?: string;
  fromProvider?: string;
  fromModel?: string;
  toProvider?: string;
  toModel?: string;
  reason: string;
  cascadeDepth?: number;
  suspended?: boolean;
};

type DiagnosticSecurityEventActor = {
  kind: "operator" | "node" | "agent" | "plugin" | "channel_sender" | "system";
  idHash?: string;
  deviceIdHash?: string;
  channel?: string;
  role?: string;
  scopes?: string[];
};

type DiagnosticSecurityEventTarget = {
  kind:
    | "gateway"
    | "device"
    | "node"
    | "tool"
    | "plugin"
    | "secret_ref"
    | "channel"
    | "config"
    | "session";
  idHash?: string;
  name?: string;
  owner?: string;
};

type DiagnosticSecurityEventPolicy = {
  id?: string;
  decision?: "allow" | "deny" | "ask" | "auto" | "full" | "not_applicable";
  reason?: string;
};

type DiagnosticSecurityEventControl = {
  id?: string;
  family?: "auth" | "authorization" | "approval" | "sandbox" | "secret" | "supply_chain";
};

type DiagnosticSecurityEvent = DiagnosticBaseEvent & {
  type: "security.event";
  eventId: string;
  category:
    | "auth"
    | "approval"
    | "tool"
    | "plugin"
    | "secret"
    | "channel"
    | "config"
    | "audit"
    | "telemetry";
  action: string;
  outcome: "success" | "failure" | "denied" | "error";
  severity: "info" | "low" | "medium" | "high" | "critical";
  actor?: DiagnosticSecurityEventActor;
  target?: DiagnosticSecurityEventTarget;
  policy?: DiagnosticSecurityEventPolicy;
  control?: DiagnosticSecurityEventControl;
  reason?: string;
  attributes?: Record<string, string | number | boolean>;
};

export type DiagnosticSecurityEventInput = Omit<
  DiagnosticSecurityEvent,
  "eventId" | "seq" | "ts" | "type"
> & {
  eventId?: string;
};

type DiagnosticWebhookReceivedEvent = DiagnosticBaseEvent & {
  type: "webhook.received";
  channel: string;
  updateType?: string;
  chatId?: number | string;
};

type DiagnosticWebhookProcessedEvent = DiagnosticBaseEvent & {
  type: "webhook.processed";
  channel: string;
  updateType?: string;
  chatId?: number | string;
  durationMs?: number;
};

type DiagnosticWebhookErrorEvent = DiagnosticBaseEvent & {
  type: "webhook.error";
  channel: string;
  updateType?: string;
  chatId?: number | string;
  error: string;
};

type DiagnosticMessageQueuedEvent = DiagnosticSessionEvent & {
  type: "message.queued";
  channel?: string;
  source: string;
  queueDepth?: number;
};

type DiagnosticMessageReceivedEvent = DiagnosticSessionEvent & {
  type: "message.received";
  channel?: string;
  messageId?: number | string;
  chatId?: number | string;
  source: string;
};

type DiagnosticMessageDispatchStartedEvent = DiagnosticSessionEvent & {
  type: "message.dispatch.started";
  channel?: string;
  source: string;
};

type DiagnosticMessageDispatchCompletedEvent = DiagnosticSessionEvent & {
  type: "message.dispatch.completed";
  channel?: string;
  source: string;
  durationMs: number;
  outcome: "completed" | "skipped" | "error";
  reason?: string;
  error?: string;
};

type DiagnosticMessageProcessedEvent = DiagnosticSessionEvent & {
  type: "message.processed";
  channel: string;
  messageId?: number | string;
  chatId?: number | string;
  agentId?: string;
  durationMs?: number;
  outcome: "completed" | "skipped" | "error";
  reason?: string;
  error?: string;
};

export type DiagnosticMessageDeliveryKind = "text" | "media" | "edit" | "reaction" | "other";

type DiagnosticMessageDeliveryBaseEvent = DiagnosticBaseEvent & {
  channel: string;
  sessionKey?: string;
  deliveryKind: DiagnosticMessageDeliveryKind;
};

type DiagnosticMessageDeliveryStartedEvent = DiagnosticMessageDeliveryBaseEvent & {
  type: "message.delivery.started";
};

type DiagnosticMessageDeliveryCompletedEvent = DiagnosticMessageDeliveryBaseEvent & {
  type: "message.delivery.completed";
  durationMs: number;
  resultCount: number;
};

type DiagnosticMessageDeliveryErrorEvent = DiagnosticMessageDeliveryBaseEvent & {
  type: "message.delivery.error";
  durationMs: number;
  errorCategory: string;
};

type DiagnosticTalkEvent = DiagnosticBaseEvent & {
  type: "talk.event";
  sessionId?: string;
  turnId?: string;
  captureId?: string;
  talkEventType: TalkEventType;
  mode: TalkMode;
  transport: TalkTransport;
  brain: TalkBrain;
  provider?: string;
  final?: boolean;
  durationMs?: number;
  byteLength?: number;
};

type DiagnosticSessionStateEvent = DiagnosticSessionEvent & {
  type: "session.state";
  prevState?: DiagnosticSessionState;
  state: DiagnosticSessionState;
  reason?: string;
  queueDepth?: number;
};

export type DiagnosticSessionActiveWorkKind = "embedded_run" | "model_call" | "tool_call";

type DiagnosticSessionAttentionClassification =
  | "long_running"
  | "blocked_tool_call"
  | "stalled_agent_run"
  | "stale_session_state";

type DiagnosticSessionAttentionBaseEvent = DiagnosticSessionEvent & {
  state: DiagnosticSessionState;
  ageMs: number;
  queueDepth?: number;
  reason?: string;
  classification: DiagnosticSessionAttentionClassification;
  activeWorkKind?: DiagnosticSessionActiveWorkKind;
  lastProgressAgeMs?: number;
  lastProgressReason?: string;
  activeToolName?: string;
  activeToolCallId?: string;
  activeToolAgeMs?: number;
  repeatedRequestNoProgressAgeMs?: number;
  terminalProgressStale?: boolean;
};

type DiagnosticSessionLongRunningEvent = DiagnosticSessionAttentionBaseEvent & {
  type: "session.long_running";
  classification: "long_running";
};

type DiagnosticSessionStalledEvent = DiagnosticSessionAttentionBaseEvent & {
  type: "session.stalled";
  classification: "blocked_tool_call" | "stalled_agent_run";
};

type DiagnosticSessionStuckEvent = DiagnosticSessionAttentionBaseEvent & {
  type: "session.stuck";
  classification: "stale_session_state";
};

type DiagnosticSessionRecoveryStatus = "aborted" | "released" | "skipped" | "noop" | "failed";

type DiagnosticSessionRecoveryBaseEvent = DiagnosticSessionEvent & {
  state: DiagnosticSessionState;
  stateGeneration?: number;
  ageMs: number;
  queueDepth?: number;
  reason?: string;
  activeWorkKind?: DiagnosticSessionActiveWorkKind;
  allowActiveAbort?: boolean;
};

type DiagnosticSessionRecoveryRequestedEvent = DiagnosticSessionRecoveryBaseEvent & {
  type: "session.recovery.requested";
};

type DiagnosticSessionRecoveryCompletedEvent = DiagnosticSessionRecoveryBaseEvent & {
  type: "session.recovery.completed";
  status: DiagnosticSessionRecoveryStatus;
  action: string;
  outcomeReason?: string;
  released?: number;
  stale?: boolean;
};

type DiagnosticSessionTurnCreatedEvent = DiagnosticSessionEvent & {
  type: "session.turn.created";
  runId: string;
  agentId?: string;
  channel?: string;
  trigger: "user" | "event" | "heartbeat";
};

type DiagnosticLaneEnqueueEvent = DiagnosticBaseEvent & {
  type: "queue.lane.enqueue";
  lane: string;
  queueSize: number;
};

type DiagnosticLaneDequeueEvent = DiagnosticBaseEvent & {
  type: "queue.lane.dequeue";
  lane: string;
  queueSize: number;
  waitMs: number;
};

type DiagnosticRunAttemptEvent = DiagnosticSessionEvent & {
  type: "run.attempt";
  runId: string;
  attempt: number;
};

type DiagnosticRunProgressEvent = DiagnosticSessionEvent & {
  type: "run.progress";
  runId?: string;
  reason: string;
};

type DiagnosticRunExecutionPhaseEvent = DiagnosticBaseEvent &
  EmbeddedAgentExecutionPhaseInfo & {
    type: "run.execution_phase";
    sessionKey?: string;
    sessionId: string;
    runId: string;
  };

type DiagnosticHeartbeatEvent = DiagnosticBaseEvent & {
  type: "diagnostic.heartbeat";
  webhooks: {
    received: number;
    processed: number;
    errors: number;
  };
  active: number;
  waiting: number;
  queued: number;
};

export type DiagnosticLivenessWarningReason = "event_loop_delay" | "event_loop_utilization" | "cpu";

export type DiagnosticPhaseDetails = Record<string, string | number | boolean>;

export type DiagnosticPhaseSnapshot = {
  name: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  cpuUserMs?: number;
  cpuSystemMs?: number;
  cpuTotalMs?: number;
  cpuCoreRatio?: number;
  details?: DiagnosticPhaseDetails;
};

type DiagnosticLivenessWarningEvent = DiagnosticBaseEvent & {
  type: "diagnostic.liveness.warning";
  reasons: DiagnosticLivenessWarningReason[];
  intervalMs: number;
  degradedSinceMs?: number;
  eventLoopDelayP99Ms?: number;
  eventLoopDelayMaxMs?: number;
  eventLoopUtilization?: number;
  cpuUserMs?: number;
  cpuSystemMs?: number;
  cpuTotalMs?: number;
  cpuCoreRatio?: number;
  active: number;
  waiting: number;
  queued: number;
  phase?: string;
  recentPhases?: DiagnosticPhaseSnapshot[];
  activeWorkLabels?: string[];
  waitingWorkLabels?: string[];
  queuedWorkLabels?: string[];
};

type DiagnosticPhaseCompletedEvent = DiagnosticBaseEvent &
  DiagnosticPhaseSnapshot & {
    type: "diagnostic.phase.completed";
  };

export type DiagnosticToolLoopEvent = DiagnosticSessionEvent & {
  type: "tool.loop";
  agentId?: string;
  toolName: string;
  level: "warning" | "critical";
  action: "warn" | "block";
  detector: "tool_repeat";
  count: number;
  message: string;
  pairedToolName?: string;
};

export type DiagnosticToolParamsSummary =
  | { kind: "object" }
  | { kind: "array"; length: number }
  | { kind: "string"; length: number }
  | { kind: "number" | "boolean" | "null" | "undefined" | "other" };

export type DiagnosticToolSource = "channel" | "core" | "mcp" | "plugin";
export type DiagnosticToolTerminalReason = "failed" | "cancelled" | "timed_out";

type DiagnosticToolExecutionBaseEvent = DiagnosticSessionEvent & {
  runId?: string;
  agentId?: string;
  sourceTimestampMs?: number;
  toolName: string;
  toolSource?: DiagnosticToolSource;
  toolOwner?: string;
  toolCallId?: string;
  paramsSummary?: DiagnosticToolParamsSummary;
  mutatingAction?: boolean;
};

type DiagnosticToolExecutionStartedEvent = DiagnosticToolExecutionBaseEvent & {
  type: "tool.execution.started";
};

type DiagnosticToolExecutionCompletedEvent = DiagnosticToolExecutionBaseEvent & {
  type: "tool.execution.completed";
  durationMs: number;
};

type DiagnosticToolExecutionErrorEvent = DiagnosticToolExecutionBaseEvent & {
  type: "tool.execution.error";
  durationMs: number;
  errorCategory: string;
  errorCode?: string;
  terminalReason?: DiagnosticToolTerminalReason;
};

type DiagnosticToolExecutionBlockedEvent = DiagnosticToolExecutionBaseEvent & {
  type: "tool.execution.blocked";
  deniedReason: string;
  reason: string;
};

export type DiagnosticSkillUsedEvent = DiagnosticSessionEvent & {
  type: "skill.used";
  runId?: string;
  agentId?: string;
  skillName: string;
  skillSource: "bundled" | "unknown" | "workspace";
  activation: "command" | "read";
  skillFingerprint?: string;
  toolName?: string;
  toolCallId?: string;
};

type DiagnosticExecProcessCompletedEvent = DiagnosticBaseEvent & {
  type: "exec.process.completed";
  sessionKey?: string;
  target: "host" | "sandbox";
  mode: "child" | "pty";
  outcome: "completed" | "failed";
  durationMs: number;
  commandLength: number;
  exitCode?: number;
  exitSignal?: string;
  timedOut?: boolean;
  failureKind?: ExecProcessFailureKind;
};

type DiagnosticExecApprovalFollowupSuppressedEvent = DiagnosticBaseEvent & {
  type: "exec.approval.followup_suppressed";
  approvalId: string;
  reason: "session_rebound";
  phase: "direct_delivery" | "gateway_preflight";
};

type DiagnosticRunBaseEvent = DiagnosticBaseEvent & DiagnosticRunScopeFields;

type DiagnosticRunStartedEvent = DiagnosticRunBaseEvent & {
  type: "run.started";
};

type DiagnosticRunCompletedEvent = DiagnosticRunBaseEvent & {
  type: "run.completed";
  durationMs: number;
  outcome: "completed" | "aborted" | "blocked" | "error";
  errorCategory?: string;
  blockedBy?: string;
};

type DiagnosticHarnessRunPhase = "prepare" | "start" | "send" | "resolve" | "cleanup";
export type DiagnosticHarnessRunOutcome = "completed" | "aborted" | "timed_out" | "error";

type DiagnosticHarnessRunBaseEvent = DiagnosticBaseEvent &
  DiagnosticRunScopeFields & {
    harnessId: string;
    pluginId?: string;
  };

export type DiagnosticHarnessRunStartedEvent = DiagnosticHarnessRunBaseEvent & {
  type: "harness.run.started";
};

type DiagnosticAgentCommentaryEvent = DiagnosticBaseEvent & DiagnosticAgentCommentaryFields;

type DiagnosticHarnessRunCompletedEvent = DiagnosticHarnessRunBaseEvent & {
  type: "harness.run.completed";
  durationMs: number;
  outcome: DiagnosticHarnessRunOutcome;
  errorCategory?: string;
  resultClassification?: "empty" | "reasoning-only" | "planning-only";
  yieldDetected?: boolean;
  itemLifecycle?: {
    startedCount: number;
    completedCount: number;
    activeCount: number;
  };
};

export type DiagnosticHarnessRunErrorEvent = DiagnosticHarnessRunBaseEvent & {
  type: "harness.run.error";
  durationMs: number;
  phase: DiagnosticHarnessRunPhase;
  errorCategory: string;
  cleanupFailed?: boolean;
};

type DiagnosticContextAssembledEvent = DiagnosticSessionEvent & {
  type: "context.assembled";
  runId: string;
  provider: string;
  model: string;
  channel?: string;
  trigger?: string;
  messageCount: number;
  historyTextChars: number;
  historyImageBlocks: number;
  maxMessageTextChars: number;
  systemPromptChars: number;
  promptChars: number;
  promptImages: number;
  contextTokenBudget?: number;
  reserveTokens?: number;
};

type DiagnosticMemorySampleEvent = DiagnosticBaseEvent & {
  type: "diagnostic.memory.sample";
  memory: DiagnosticMemoryUsage;
  uptimeMs?: number;
};

export type DiagnosticMemoryPressureEvent = DiagnosticBaseEvent & DiagnosticMemoryPressureFields;

type DiagnosticPayloadLargeEvent = DiagnosticBaseEvent & {
  type: "payload.large";
  surface: string;
  action: "rejected" | "truncated" | "chunked";
  bytes?: number;
  limitBytes?: number;
  count?: number;
  channel?: string;
  pluginId?: string;
  reason?: string;
};

type DiagnosticLogRecordEvent = DiagnosticBaseEvent & {
  type: "log.record";
  level: string;
  message: string;
  loggerName?: string;
  loggerParents?: string[];
  attributes?: Record<string, string | number | boolean>;
  code?: {
    line?: number;
    functionName?: string;
  };
};

type DiagnosticTelemetryExporterEvent = DiagnosticBaseEvent & {
  type: "telemetry.exporter";
  exporter: string;
  signal: "traces" | "metrics" | "logs";
  status: "started" | "failure" | "dropped";
  reason?:
    | "configured"
    | "emit_failed"
    | "handler_failed"
    | "queue_full"
    | "shutdown_failed"
    | "start_failed"
    | "unsupported_protocol";
  errorCategory?: string;
};

export type PublicDiagnosticEventPayload =
  | (DiagnosticBaseEvent & DiagnosticGatewayFields)
  | (DiagnosticBaseEvent & DiagnosticRuntimeMeasurementFields)
  | (DiagnosticBaseEvent & DiagnosticWorkerRequestFields)
  | DiagnosticUsageEvent
  | DiagnosticWebhookReceivedEvent
  | DiagnosticWebhookProcessedEvent
  | DiagnosticWebhookErrorEvent
  | DiagnosticMessageQueuedEvent
  | DiagnosticMessageReceivedEvent
  | DiagnosticMessageDispatchStartedEvent
  | DiagnosticMessageDispatchCompletedEvent
  | DiagnosticMessageProcessedEvent
  | DiagnosticMessageDeliveryStartedEvent
  | DiagnosticMessageDeliveryCompletedEvent
  | DiagnosticMessageDeliveryErrorEvent
  | DiagnosticTalkEvent
  | DiagnosticSessionStateEvent
  | DiagnosticSessionLongRunningEvent
  | DiagnosticSessionStalledEvent
  | DiagnosticSessionStuckEvent
  | DiagnosticSessionRecoveryRequestedEvent
  | DiagnosticSessionRecoveryCompletedEvent
  | DiagnosticSessionTurnCreatedEvent
  | DiagnosticLaneEnqueueEvent
  | DiagnosticLaneDequeueEvent
  | DiagnosticRunAttemptEvent
  | DiagnosticRunProgressEvent
  | DiagnosticRunExecutionPhaseEvent
  | DiagnosticHeartbeatEvent
  | DiagnosticLivenessWarningEvent
  | DiagnosticPhaseCompletedEvent
  | DiagnosticToolLoopEvent
  | DiagnosticToolExecutionStartedEvent
  | DiagnosticToolExecutionCompletedEvent
  | DiagnosticToolExecutionErrorEvent
  | DiagnosticToolExecutionBlockedEvent
  | DiagnosticSkillUsedEvent
  | DiagnosticExecProcessCompletedEvent
  | DiagnosticExecApprovalFollowupSuppressedEvent
  | DiagnosticRunStartedEvent
  | DiagnosticRunCompletedEvent
  | DiagnosticHarnessRunStartedEvent
  | DiagnosticAgentCommentaryEvent
  | DiagnosticHarnessRunCompletedEvent
  | DiagnosticHarnessRunErrorEvent
  | DiagnosticModelCallStartedEvent
  | DiagnosticModelCallCompletedEvent
  | DiagnosticModelCallErrorEvent
  | DiagnosticModelResponseObservedEvent
  | (DiagnosticBaseEvent & {
      type: "secret.egress";
      outcome: "forwarded" | "refused";
      substituted: boolean;
    })
  | (DiagnosticBaseEvent & {
      type: "tool.catalog";
      source: "builtin" | "client";
      mode: "code-mode" | "tool-search";
      toolCount: number;
    })
  | DiagnosticContextAssembledEvent
  | DiagnosticMemorySampleEvent
  | DiagnosticMemoryPressureEvent
  | (DiagnosticBaseEvent & DiagnosticChildProcessSpawnFields)
  | DiagnosticPayloadLargeEvent
  | DiagnosticLogRecordEvent
  | DiagnosticSecurityEvent
  | DiagnosticTelemetryExporterEvent
  | (DiagnosticBaseEvent & DiagnosticAsyncQueueDroppedFields)
  | DiagnosticFailoverEvent;

export type DiagnosticEventPayload =
  | PublicDiagnosticEventPayload
  | (DiagnosticBaseEvent & DiagnosticAuditHealthFields);

type DiagnosticNonSecurityEventPayload = Exclude<
  PublicDiagnosticEventPayload,
  DiagnosticSecurityEvent
>;

export type DiagnosticEventInput = DiagnosticNonSecurityEventPayload extends infer Event
  ? Event extends DiagnosticEventPayload
    ? Omit<Event, "seq" | "ts">
    : never
  : never;

type TrustedToolExecutionEventInput = Extract<
  DiagnosticEventInput,
  { type: TrustedToolExecutionEvent["type"] }
>;
type TrustedSkillUsedEventInput = Extract<DiagnosticEventInput, { type: "skill.used" }>;

type InternalDiagnosticEventInput = DiagnosticEventInput | DiagnosticAuditHealthFields;

type DiagnosticDispatchInput =
  | InternalDiagnosticEventInput
  | Omit<DiagnosticSecurityEvent, "seq" | "ts">;

type InternalDiagnosticEventMetadata = DiagnosticEventMetadata &
  Readonly<{
    [TOOL_EXECUTION_LIVENESS_METADATA_KEY]?: DiagnosticToolExecutionLiveness;
    [CORE_MODEL_REQUEST_LIFECYCLE_METADATA_KEY]?: CoreModelRequestLifecycleProvenance;
    [CORE_SEMANTIC_RUN_PROGRESS_METADATA_KEY]?: CoreSemanticRunProgressProvenance;
  }>;

export type DiagnosticModelCallContent = Readonly<{
  inputMessages?: unknown;
  outputMessages?: unknown;
  systemPrompt?: string;
  toolDefinitions?: unknown;
}>;

type DiagnosticToolCallContent = Readonly<{ toolInput?: unknown; toolOutput?: unknown }>;

type DiagnosticSkillUsagePrivateData = Readonly<{ skillFile: string }>;
type DiagnosticCronJob = Readonly<{ id: string; name?: string }>;
const cronRun = new AsyncContext<{
  ownsHarness: (runId: string) => boolean;
  messageSpanId?: string;
  job: DiagnosticCronJob;
}>(Symbol.for("openclaw.diagnostics.cronRun"));

export function runWithCronJobDiagnostics<T>(
  job: DiagnosticCronJob,
  ownsHarness: (runId: string) => boolean,
  run: () => T,
): T {
  return cronRun.run(
    {
      ownsHarness,
      messageSpanId: getActiveDiagnosticTraceContext()?.spanId,
      job: Object.freeze({ ...job }),
    },
    run,
  );
}

export type DiagnosticEventPrivateData = Readonly<{
  errorMessage?: string;
  modelServerAddress?: string;
  modelContent?: DiagnosticModelCallContent;
  skillUsage?: DiagnosticSkillUsagePrivateData;
  toolContent?: DiagnosticToolCallContent;
  messageContent?: { userPrompt?: string; finalResponse?: string };
  harnessContent?: { userPrompt?: string; finalResponse?: string };
  restartTraceparent?: string;
}>;

type QueuedSpanEnd = (outcome?: "skipped" | "error") => void;
type MessageTraceScope = {
  trace?: DiagnosticTraceContext;
  groupAbortSignal?: AbortSignal;
  processingStartedAtMs?: number;
  onDispatchEnd?: (end: QueuedSpanEnd) => void;
  onGroupEnd?: (end: () => void) => void;
};
const messageTraceScope = new AsyncContext<MessageTraceScope>(
  Symbol.for("openclaw.messageTraceScope"),
);

export function runWithMessageTraceScope<T>(
  hooks: Omit<MessageTraceScope, "trace">,
  run: () => T,
): T {
  if (!hasInternalDiagnosticEventInterest("message.queued")) {
    return run();
  }
  const trace = getActiveDiagnosticTraceContext();
  const outer = messageTraceScope.getStore();
  return messageTraceScope.run(
    { ...(outer?.trace === trace ? outer : undefined), trace, ...hooks },
    run,
  );
}

export async function runWithQueuedMessageTrace<T>(
  run: () => Promise<T>,
  signals?: { abortSignal?: AbortSignal; turnAdoptionLifecycle?: { abortSignal?: AbortSignal } },
  onGroupEnd?: MessageTraceScope["onGroupEnd"],
): Promise<T> {
  if (!hasInternalDiagnosticEventInterest("message.queued")) {
    return run();
  }
  using queued = new DisposableStack();
  const outer = messageTraceScope.getStore();
  let groupAbortSignal: AbortSignal | undefined;
  if (onGroupEnd) {
    groupAbortSignal =
      outer?.onGroupEnd === onGroupEnd ? outer.groupAbortSignal : signals?.abortSignal;
  } else if (outer?.trace === getActiveDiagnosticTraceContext()) {
    groupAbortSignal = outer?.groupAbortSignal;
  }
  let outcome: "skipped" | "error" | undefined;
  try {
    return await runWithMessageTraceScope(
      {
        ...(onGroupEnd ? { onGroupEnd, groupAbortSignal } : {}),
        onDispatchEnd: (end) =>
          queued.defer(() => {
            try {
              end(outcome);
            } catch {}
          }),
      },
      run,
    );
  } catch (error) {
    const cancelled =
      isAbortError(error) ||
      [signals?.abortSignal, signals?.turnAdoptionLifecycle?.abortSignal, groupAbortSignal].some(
        (signal) => signal?.aborted && signal.reason === error,
      );
    outcome = cancelled ? "skipped" : "error";
    throw error;
  }
}

export function runWithPreparedMessageTrace<T>(
  run: () => Promise<T>,
  signals?: { turnAdoptionLifecycle?: { abortSignal?: AbortSignal } },
): Promise<T> {
  const owner = messageTraceScope.getStore();
  const parent = getDiagnosticTraceParent();
  const group =
    owner?.onGroupEnd && owner.trace === getActiveDiagnosticTraceContext() ? owner : undefined;
  const trace =
    group && parent && group.trace === parent && !getActivePropagatedDiagnosticTraceContext()
      ? withDiagnosticParent(
          createDiagnosticTraceContext({ ...parent, spanId: undefined }),
          diagnosticTraceHandoff(parent)?.parent,
        )
      : createDiagnosticTraceContextFromActiveScope();
  return runWithDiagnosticTraceContext(trace, () =>
    runWithQueuedMessageTrace(run, signals, group?.onGroupEnd),
  );
}

export type DiagnosticExporterPrivateData = DiagnosticEventPrivateData &
  Readonly<{
    onDispatchEnd?: MessageTraceScope["onDispatchEnd"];
    onGroupEnd?: MessageTraceScope["onGroupEnd"];
    localDeliveryScope?: boolean;
    processingStartedAtMs?: number;
    cronJob?: DiagnosticCronJob;
    workerDatabase?: Readonly<{
      engine: DatabaseEngineId;
      failed?: true;
      postgresTiming?: PostgresWorkerTiming;
    }>;
    postgres?: PostgresStatementBatch & { traceparent: string; omitted?: true };
    retainPostgres?: () => () => void;
  }>;

type DiagnosticEventListener = (
  evt: PublicDiagnosticEventPayload,
  metadata: DiagnosticEventMetadata,
) => void;

type TrustedDiagnosticEventListener = (
  evt: PublicDiagnosticEventPayload,
  metadata: DiagnosticEventMetadata,
  privateData: DiagnosticEventPrivateData,
) => void;

type TrustedDiagnosticEventListenerOptions = Readonly<{
  includePrivateData?: boolean;
  onAuditHealth?: (
    event: DiagnosticBaseEvent & DiagnosticAuditHealthFields,
    metadata: DiagnosticEventMetadata,
  ) => void;
}>;
type TrustedDiagnosticEventInterest = InternalDiagnosticEventInterest<
  DiagnosticEventPayload["type"]
> &
  TrustedDiagnosticEventListenerOptions;

const EMPTY_DIAGNOSTIC_PRIVATE_DATA: DiagnosticExporterPrivateData = Object.freeze({});

export type TrustedToolExecutionEvent = Extract<
  DiagnosticEventPayload,
  {
    type:
      | "tool.execution.started"
      | "tool.execution.completed"
      | "tool.execution.error"
      | "tool.execution.blocked";
  }
>;

type TrustedToolExecutionEventListener = (event: TrustedToolExecutionEvent) => void;

const MAX_PENDING_POSTGRES_STATEMENTS = 8192;
type PostgresReservation = { retain: () => () => void; release: () => void };

function reservePostgres(budget: { used: number }, slots: number): PostgresReservation | undefined {
  if (budget.used + slots > MAX_PENDING_POSTGRES_STATEMENTS) {
    return undefined;
  }
  budget.used += slots;
  let references = 1;
  const release = () => {
    if (--references === 0) {
      budget.used -= slots;
    }
  };
  return {
    retain() {
      references++;
      return release;
    },
    release,
  };
}

type QueuedDiagnosticEvent = {
  event: DiagnosticEventPayload;
  metadata: DiagnosticEventMetadata;
  otelMetadata?: DiagnosticEventMetadata;
  cronJob?: DiagnosticCronJob;
  workerDatabase?: DiagnosticExporterPrivateData["workerDatabase"];
  privateData?: DiagnosticExporterPrivateData;
  hostPostgres?: true;
  postgresReservation?: PostgresReservation;
  hostPluginId?: string;
  trustedListenersOnly?: boolean;
  otelListenersOnly?: boolean;
};

type DiagnosticEventsGlobalState = {
  marker: symbol;
  enabled: boolean;
  seq: number;
  listeners: Map<
    DiagnosticEventListener,
    InternalDiagnosticEventInterest<DiagnosticEventPayload["type"]> | undefined
  >;
  trustedListeners: Map<TrustedDiagnosticEventListener, TrustedDiagnosticEventInterest | undefined>;
  toolExecutionListeners: Set<TrustedToolExecutionEventListener>;
  toolExecutionSeq: number;
  dispatchDepth: number;
  asyncQueue: QueuedDiagnosticEvent[];
  postgresBudget: { used: number };
  asyncDrainScheduled: boolean;
  asyncDroppedEvents: number;
  asyncDroppedTrustedEvents: number;
  asyncDroppedUntrustedEvents: number;
  asyncDroppedPriorityEvents: number;
};

const MAX_ASYNC_DIAGNOSTIC_EVENTS = 10_000;
const MAX_ASYNC_DIAGNOSTIC_EVENTS_PER_TURN = 100;
const DIAGNOSTIC_EVENTS_STATE_KEY = Symbol.for("openclaw.diagnosticEvents.state.v1");
const ASYNC_DIAGNOSTIC_EVENT_TYPES = new Set<DiagnosticEventPayload["type"]>(
  ASYNC_DIAGNOSTIC_EVENT_NAMES,
);
const PRIORITY_ASYNC_DIAGNOSTIC_EVENT_TYPES = new Set<DiagnosticEventPayload["type"]>(
  PRIORITY_ASYNC_DIAGNOSTIC_EVENT_NAMES,
);

const diagnosticEventsState = resolveGlobalSingleton<DiagnosticEventsGlobalState>(
  DIAGNOSTIC_EVENTS_STATE_KEY,
  () => ({
    marker: DIAGNOSTIC_EVENTS_STATE_KEY,
    enabled: true,
    seq: 0,
    listeners: new Map(),
    trustedListeners: new Map(),
    toolExecutionListeners: new Set<TrustedToolExecutionEventListener>(),
    toolExecutionSeq: 0,
    dispatchDepth: 0,
    asyncQueue: [],
    postgresBudget: { used: 0 },
    asyncDrainScheduled: false,
    asyncDroppedEvents: 0,
    asyncDroppedTrustedEvents: 0,
    asyncDroppedUntrustedEvents: 0,
    asyncDroppedPriorityEvents: 0,
  }),
);

export function isDiagnosticsEnabled(config?: OpenClawConfig): boolean {
  return config?.diagnostics?.enabled !== false;
}

export function setDiagnosticsEnabledForProcess(enabled: boolean): void {
  diagnosticEventsState.enabled = enabled;
}

export function areDiagnosticsEnabledForProcess(): boolean {
  return diagnosticEventsState.enabled;
}

function dispatchDiagnosticEvent(
  state: DiagnosticEventsGlobalState,
  enriched: DiagnosticEventPayload,
  metadata: DiagnosticEventMetadata,
  privateData?: DiagnosticExporterPrivateData,
  options: {
    cronJob?: DiagnosticCronJob;
    otelMetadata?: DiagnosticEventMetadata;
    hostPluginId?: string;
    workerDatabase?: DiagnosticExporterPrivateData["workerDatabase"];
    hostPostgres?: true;
    postgresReservation?: PostgresReservation;
    trustedListenersOnly?: boolean;
    otelListenersOnly?: boolean;
  } = {},
): void {
  if (state.dispatchDepth > 100) {
    console.error(
      `[diagnostic-events] recursion guard tripped at depth=${state.dispatchDepth}, dropping type=${enriched.type}`,
    );
    return;
  }

  state.dispatchDepth += 1;
  try {
    const eventForListener = createDiagnosticValueForListeners(enriched, true);
    const privateValues = privateData && createDiagnosticValueForListeners(privateData);
    if (!options.trustedListenersOnly && !options.otelListenersOnly) {
      for (const [listener, interest] of state.listeners) {
        if (!isInternalDiagnosticEventInterested(interest, enriched.type, metadata.trusted)) {
          continue;
        }
        try {
          const event = eventForListener();
          if (event.type !== "audit.health") {
            listener(event, metadata);
          }
        } catch (err) {
          const errorMessage =
            err instanceof Error ? formatErrorStackWithMessage(err) : String(err);
          console.error(
            `[diagnostic-events] listener error type=${enriched.type} seq=${enriched.seq}: ${errorMessage}`,
          );
        }
      }
    }
    for (const [listener, interest] of state.trustedListeners) {
      if (!isInternalDiagnosticEventInterested(interest, enriched.type, metadata.trusted)) {
        continue;
      }
      const otel = isTrustedOtelDiagnosticListener(listener);
      if (options.otelListenersOnly !== undefined && options.otelListenersOnly !== otel) {
        continue;
      }
      try {
        const event = eventForListener();
        if (event.type === "audit.health") {
          interest?.onAuditHealth?.(event, metadata);
          continue;
        }
        let privateValue = EMPTY_DIAGNOSTIC_PRIVATE_DATA;
        if (interest?.includePrivateData !== false) {
          privateValue = privateValues?.() ?? EMPTY_DIAGNOSTIC_PRIVATE_DATA;
          if (
            otel &&
            metadata.internal &&
            (event.type === "message.queued" ||
              event.type === "message.dispatch.started" ||
              event.type === "message.processed")
          ) {
            const owner = messageTraceScope.getStore();
            const scope = owner?.trace === enriched.trace ? owner : undefined;
            privateValue = Object.freeze({
              ...privateValue,
              processingStartedAtMs: scope?.processingStartedAtMs,
              onGroupEnd: scope?.onGroupEnd,
              onDispatchEnd: scope?.onDispatchEnd,
            });
          }
          if (
            otel &&
            (event.type === "message.delivery.completed" || event.type === "message.delivery.error")
          ) {
            privateValue = Object.freeze({
              ...privateValue,
              localDeliveryScope: isLocalDiagnosticSpan(enriched.trace),
            });
          }
          if (otel && options.postgresReservation && privateValue.postgres) {
            privateValue = Object.freeze({
              ...privateValue,
              retainPostgres: options.postgresReservation.retain,
            });
          } else if ((!otel || !options.hostPostgres) && Object.hasOwn(privateValue, "postgres")) {
            const other = { ...privateValue };
            delete other.postgres;
            privateValue = Object.freeze(other);
          }
          if (otel && (options.cronJob || Object.hasOwn(privateValue, "cronJob"))) {
            const attributed = { ...privateValue, cronJob: options.cronJob };
            if (!options.cronJob) {
              delete attributed.cronJob;
            }
            privateValue = Object.freeze(attributed);
          }
          if (otel && (options.workerDatabase || Object.hasOwn(privateValue, "workerDatabase"))) {
            const attributed = { ...privateValue, workerDatabase: options.workerDatabase };
            if (!options.workerDatabase) {
              delete attributed.workerDatabase;
            }
            privateValue = Object.freeze(attributed);
          }
          if (otel && (options.hostPluginId || Object.hasOwn(privateValue, "hostPluginId"))) {
            const attributed = { ...privateValue, hostPluginId: options.hostPluginId };
            if (!options.hostPluginId) {
              Reflect.deleteProperty(attributed, "hostPluginId");
            }
            privateValue = Object.freeze(attributed);
          }
        }
        listener(
          event,
          otel && options.otelMetadata ? options.otelMetadata : metadata,
          privateValue,
        );
      } catch (err) {
        const errorMessage = err instanceof Error ? formatErrorStackWithMessage(err) : String(err);
        console.error(
          `[diagnostic-events] trusted listener error type=${enriched.type} seq=${enriched.seq}: ${errorMessage}`,
        );
      }
    }
  } finally {
    state.dispatchDepth -= 1;
  }
}

function isPriorityAsyncDiagnosticEvent(entry: QueuedDiagnosticEvent): boolean {
  return entry.metadata.trusted && PRIORITY_ASYNC_DIAGNOSTIC_EVENT_TYPES.has(entry.event.type);
}

function noteAsyncDiagnosticDrop(
  state: DiagnosticEventsGlobalState,
  entry: QueuedDiagnosticEvent,
): void {
  entry.postgresReservation?.release();
  state.asyncDroppedEvents += 1;
  if (entry.metadata.trusted) {
    state.asyncDroppedTrustedEvents += 1;
  } else {
    state.asyncDroppedUntrustedEvents += 1;
  }
  if (isPriorityAsyncDiagnosticEvent(entry)) {
    state.asyncDroppedPriorityEvents += 1;
  }
}

function makeRoomForPriorityAsyncDiagnosticEvent(
  state: DiagnosticEventsGlobalState,
): QueuedDiagnosticEvent | undefined {
  const nonPriorityIndex = state.asyncQueue.findIndex(
    (entry) => !isPriorityAsyncDiagnosticEvent(entry),
  );
  if (nonPriorityIndex >= 0) {
    return state.asyncQueue.splice(nonPriorityIndex, 1)[0];
  }
  return state.asyncQueue.shift();
}

function scheduleAsyncDiagnosticDrain(state: DiagnosticEventsGlobalState): void {
  if (state.asyncDrainScheduled) {
    return;
  }
  state.asyncDrainScheduled = true;
  setImmediate(() => {
    state.asyncDrainScheduled = false;
    const batch = state.asyncQueue.splice(0, MAX_ASYNC_DIAGNOSTIC_EVENTS_PER_TURN);
    for (const entry of batch) {
      try {
        dispatchDiagnosticEvent(state, entry.event, entry.metadata, entry.privateData, entry);
      } finally {
        entry.postgresReservation?.release();
      }
    }
    if (state.asyncQueue.length > 0) {
      scheduleAsyncDiagnosticDrain(state);
      return;
    }
    dispatchAsyncDiagnosticDropSummary(state);
  });
}

function dispatchAsyncDiagnosticDropSummary(state: DiagnosticEventsGlobalState): void {
  if (state.asyncDroppedEvents <= 0) {
    return;
  }
  const droppedEvents = state.asyncDroppedEvents;
  const droppedTrustedEvents = state.asyncDroppedTrustedEvents;
  const droppedUntrustedEvents = state.asyncDroppedUntrustedEvents;
  const droppedPriorityEvents = state.asyncDroppedPriorityEvents;
  state.asyncDroppedEvents = 0;
  state.asyncDroppedTrustedEvents = 0;
  state.asyncDroppedUntrustedEvents = 0;
  state.asyncDroppedPriorityEvents = 0;
  const event = enrichDiagnosticEvent(state, {
    type: "diagnostic.async_queue.dropped",
    droppedEvents,
    ...(droppedTrustedEvents > 0 ? { droppedTrustedEvents } : {}),
    ...(droppedUntrustedEvents > 0 ? { droppedUntrustedEvents } : {}),
    ...(droppedPriorityEvents > 0 ? { droppedPriorityEvents } : {}),
    queueLength: state.asyncQueue.length,
    maxQueueLength: MAX_ASYNC_DIAGNOSTIC_EVENTS,
    drainBatchSize: MAX_ASYNC_DIAGNOSTIC_EVENTS_PER_TURN,
  });
  dispatchDiagnosticEvent(state, event, Object.freeze({ internal: true, trusted: false }));
}

export async function waitForDiagnosticEventsDrained(): Promise<void> {
  const state = diagnosticEventsState;
  const targetSeq = state.asyncQueue.at(-1)?.event.seq;
  if (targetSeq === undefined) {
    return;
  }
  while ((state.asyncQueue[0]?.event.seq ?? Number.POSITIVE_INFINITY) <= targetSeq) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

type EmitDiagnosticEventOptions = {
  toolExecutionLiveness?: DiagnosticToolExecutionLiveness;
  allowSecurityEvent?: boolean;
  coreModelRequestLifecycle?: CoreModelRequestLifecycleProvenance;
  coreSemanticRunProgress?: CoreSemanticRunProgressProvenance;
  hostPostgres?: DiagnosticExporterPrivateData["postgres"];
  workerDatabase?: DiagnosticExporterPrivateData["workerDatabase"];
  hostPluginId?: string;
  internal?: boolean;
  privateData?: DiagnosticEventPrivateData;
  trustedTraceContext?: boolean;
  queuedPhase?: true;
  otelListenersOnly?: boolean;
};

type IngressRunTraceListener = (runId: string, trace: DiagnosticTraceContext | undefined) => void;
const ingressRunTrace = new AsyncContext<IngressRunTraceListener>(
  Symbol.for("openclaw.diagnostics.ingressRunTrace"),
);

export function runWithIngressDiagnostics<T>(onTrace: IngressRunTraceListener, run: () => T): T {
  return ingressRunTrace.run(onTrace, run);
}

const subagentDiagnosticRun = new AsyncContext<{
  ownsRun: (runId: string) => boolean;
  completed?: DiagnosticTraceContext;
}>(Symbol.for("openclaw.diagnostics.subagentRun.v2"));

export function runWithSubagentDiagnostics<T>(
  ownsRun: (runId: string) => boolean,
  run: () => T,
): T {
  return subagentDiagnosticRun.run({ ownsRun }, run);
}

export function getCompletedSubagentRunTrace(runId: string): DiagnosticTraceContext | undefined {
  const scope = subagentDiagnosticRun.getStore();
  return scope?.completed && scope.ownsRun(runId) ? scope.completed : undefined;
}

function emitDiagnosticEventWithTrust(
  event: DiagnosticDispatchInput,
  trusted: boolean,
  options: EmitDiagnosticEventOptions = {},
) {
  const state = diagnosticEventsState;
  const capturedToolEvent =
    trusted && isToolExecutionEventInput(event)
      ? dispatchTrustedToolExecutionEvent(state, event)
      : undefined;
  if (!state.enabled) {
    return;
  }
  if (
    (event.type === "security.event" && options.allowSecurityEvent !== true) ||
    (event.type === "audit.health" && !options.internal)
  ) {
    return;
  }

  let subagentTrigger = false;
  if (
    trusted &&
    (event.type === "run.started" ||
      event.type === "run.completed" ||
      event.type === "harness.run.started" ||
      event.type === "harness.run.completed" ||
      event.type === "harness.run.error") &&
    event.runId
  ) {
    if (event.type === "run.started" || event.type === "run.completed") {
      ingressRunTrace.getStore()?.(
        event.runId,
        event.type === "run.completed" ? event.trace : undefined,
      );
    }
    const scope = subagentDiagnosticRun.getStore();
    if (scope?.ownsRun(event.runId)) {
      subagentTrigger = !event.trigger || event.trigger === "user";
      if (event.type === "run.started") {
        scope.completed = undefined;
      } else if (event.type === "run.completed") {
        scope.completed = event.trace ?? getActiveDiagnosticTraceContext();
      }
    }
  }
  const interested = hasInternalDiagnosticEventInterest(event.type, trusted);
  if (
    !interested &&
    !(trusted && !options.queuedPhase && hasDiagnosticTracePropagationConsumer())
  ) {
    state.seq += 1;
    return;
  }
  let enriched = enrichDiagnosticEvent(state, capturedToolEvent ?? event, !options.queuedPhase);
  if (subagentTrigger) {
    Object.assign(enriched, { trigger: "subagent" });
  }
  if (trusted && enriched.type === "diagnostic.gc") {
    switch (enriched.kind) {
      case "scavenge":
      case "mark_sweep_compact":
      case "incremental":
      case "weak_processing":
        break;
      default:
        enriched.kind = undefined;
    }
    switch (enriched.reason) {
      case "none":
      case "forced":
      case "synchronous_phantom_processing":
      case "all_available_garbage":
      case "all_external_memory":
      case "schedule_idle":
      case "construct_retained":
      case "other":
        break;
      default:
        enriched.reason = "other";
    }
    enriched.thread =
      enriched.thread === undefined || enriched.thread === "main"
        ? "main"
        : normalizeDiagnosticWorkerScript(enriched.thread);
    if (
      enriched.thread !== "code-mode-node.worker.js" ||
      typeof enriched.workerSlot !== "number" ||
      !Number.isInteger(enriched.workerSlot) ||
      enriched.workerSlot < 1 ||
      enriched.workerSlot > MAX_DIAGNOSTIC_WORKER_SLOTS
    ) {
      enriched.workerSlot = undefined;
    }
  }
  if (trusted && enriched.type === "harness.run.started") {
    noteDashboardHarnessTrace(enriched.runId, enriched.trace);
  }
  const { hostPluginId, internal = false, privateData } = options;
  let cronJob: DiagnosticCronJob | undefined;
  if (
    (trusted &&
      (enriched.type === "harness.run.started" ||
        enriched.type === "harness.run.completed" ||
        enriched.type === "harness.run.error")) ||
    (internal && enriched.type === "message.processed")
  ) {
    const owner = cronRun.getStore();
    if (
      owner &&
      (enriched.type === "message.processed"
        ? owner.messageSpanId && owner.messageSpanId === enriched.trace?.spanId
        : owner.ownsHarness(enriched.runId))
    ) {
      cronJob = owner.job;
      if (enriched.type === "harness.run.started") {
        noteCronAttemptTrace(enriched.trace, cronJob.id);
      }
    }
  }
  const trustedTraceContext = options.trustedTraceContext === true;
  const metadata: InternalDiagnosticEventMetadata = Object.freeze({
    ...(internal ? { internal: true } : {}),
    trusted,
    ...(options.toolExecutionLiveness
      ? { [TOOL_EXECUTION_LIVENESS_METADATA_KEY]: options.toolExecutionLiveness }
      : {}),
    ...(options.coreModelRequestLifecycle
      ? { [CORE_MODEL_REQUEST_LIFECYCLE_METADATA_KEY]: options.coreModelRequestLifecycle }
      : {}),
    ...(options.coreSemanticRunProgress
      ? { [CORE_SEMANTIC_RUN_PROGRESS_METADATA_KEY]: options.coreSemanticRunProgress }
      : {}),
    ...(trustedTraceContext ? { trustedTraceContext } : {}),
  });
  const prepareTracePropagation =
    trusted && !options.queuedPhase && shouldPrepareDiagnosticTracePropagation(enriched);
  const scope =
    capturedToolEvent && "trace" in event ? (event.trace ?? enriched.trace) : enriched.trace;
  const traceHandoff =
    scope && (trusted || internal || trustedTraceContext) && hasDiagnosticTracePropagationConsumer()
      ? diagnosticTraceHandoff(scope)
      : undefined;
  const otelMetadata = traceHandoff ? Object.freeze({ ...metadata, traceHandoff }) : undefined;

  const queued =
    interested && (options.queuedPhase || ASYNC_DIAGNOSTIC_EVENT_TYPES.has(enriched.type));
  if (queued) {
    if (state.asyncQueue.length >= MAX_ASYNC_DIAGNOSTIC_EVENTS) {
      if (!trusted || !PRIORITY_ASYNC_DIAGNOSTIC_EVENT_TYPES.has(enriched.type)) {
        noteAsyncDiagnosticDrop(state, { event: enriched, metadata, privateData, hostPluginId });
        return;
      }
      const droppedEntry = makeRoomForPriorityAsyncDiagnosticEvent(state);
      if (droppedEntry) {
        noteAsyncDiagnosticDrop(state, droppedEntry);
      }
    }
    const entry: QueuedDiagnosticEvent = {
      event: enriched,
      metadata,
      otelMetadata,
      cronJob,
      workerDatabase: options.workerDatabase,
      privateData,
      hostPluginId,
      otelListenersOnly: options.otelListenersOnly,
    };
    const postgres = options.hostPostgres;
    if (postgres) {
      const slots = Math.max(1, postgres.statements.length);
      const reservation = reservePostgres(state.postgresBudget, slots);
      entry.hostPostgres = true;
      entry.postgresReservation = reservation;
      entry.privateData = {
        postgres: reservation
          ? postgres
          : {
              traceparent: postgres.traceparent,
              failed: postgres.failed,
              bridgeMs: postgres.bridgeMs,
              roundTrips: postgres.roundTrips,
              statementMs: postgres.statementMs,
              dropped: postgres.dropped + postgres.statements.length,
              statements: [],
              omitted: true,
            },
      };
    }
    const captured = captureQueuedDiagnosticEvent(entry, state.trustedListeners.values());
    if (entry.postgresReservation && !entry.privateData) {
      entry.postgresReservation.release();
      entry.postgresReservation = undefined;
    }
    if (!captured) {
      entry.postgresReservation?.release();
      return;
    }
    enriched = entry.event;
    state.asyncQueue.push(entry);
  }

  if (prepareTracePropagation) {
    if (!queued) {
      enriched = cloneDiagnosticValueForListener(enriched, true);
    }
    prepareDiagnosticTracePropagation(
      cloneDiagnosticValueForListener(enriched),
      otelMetadata ?? metadata,
    );
  }
  if (queued) {
    scheduleAsyncDiagnosticDrain(state);
  } else if (interested) {
    dispatchDiagnosticEvent(state, enriched, metadata, privateData, {
      otelMetadata,
      hostPluginId,
      cronJob,
      otelListenersOnly: options.otelListenersOnly,
    });
  }
}

function isToolExecutionEventInput(
  event: DiagnosticDispatchInput,
): event is TrustedToolExecutionEventInput {
  return (
    event.type === "tool.execution.started" ||
    event.type === "tool.execution.completed" ||
    event.type === "tool.execution.error" ||
    event.type === "tool.execution.blocked"
  );
}

function dispatchTrustedToolExecutionEvent(
  state: DiagnosticEventsGlobalState,
  event: TrustedToolExecutionEventInput,
): TrustedToolExecutionEvent | undefined {
  state.toolExecutionSeq += 1;
  if (state.toolExecutionListeners.size === 0) {
    return undefined;
  }
  let enriched: TrustedToolExecutionEvent;
  try {
    enriched = cloneDiagnosticValueForListener(
      {
        ...event,
        seq: state.toolExecutionSeq,
        ts: Date.now(),
      },
      true,
    );
  } catch (error) {
    console.error(
      `[diagnostic-events] tool execution clone error type=${event.type}: ${String(error)}`,
    );
    return undefined;
  }
  const eventForListener = createDiagnosticValueForListeners(enriched);
  for (const listener of state.toolExecutionListeners) {
    try {
      listener(eventForListener());
    } catch (error) {
      console.error(
        `[diagnostic-events] tool execution listener error type=${enriched.type} seq=${enriched.seq}: ${String(error)}`,
      );
    }
  }
  return enriched;
}

export function emitDiagnosticEvent(event: DiagnosticEventInput) {
  emitDiagnosticEventWithTrust(event, false);
}

export function emitDiagnosticEventWithTrustedTraceContext(event: DiagnosticEventInput) {
  emitDiagnosticEventWithTrust(event, false, { trustedTraceContext: true });
}

export function emitCronCommandTrace(
  event: Extract<DiagnosticEventInput, { type: "exec.process.completed" }>,
) {
  emitDiagnosticEventWithTrust(event, false, { internal: true, otelListenersOnly: true });
}

export function emitInternalDiagnosticEvent(
  event: InternalDiagnosticEventInput,
  privateData?: DiagnosticEventPrivateData,
): void {
  emitDiagnosticEventWithTrust(event, false, { internal: true, privateData });
}

export function getInternalDiagnosticEventSequence(): number {
  return diagnosticEventsState.seq;
}

export function emitTrustedDiagnosticEvent(event: DiagnosticEventInput) {
  if (event.type === "model.usage") {
    recordDiagnosticModelUsageTimeline(event);
  }
  const toolExecutionLiveness = consumeToolExecutionLivenessDiagnosticEvent(event);
  const hostPluginId = consumeHostPluginUsageDiagnosticEvent(event);
  const coreSemanticRunProgress = consumeCoreSemanticRunProgressDiagnosticEvent(event);
  emitDiagnosticEventWithTrust(event, true, {
    ...(toolExecutionLiveness ? { toolExecutionLiveness } : {}),
    ...(hostPluginId ? { hostPluginId, internal: true } : {}),
    ...(coreSemanticRunProgress ? { coreSemanticRunProgress } : {}),
  });
}

export function emitWorkerRequestDiagnosticEvent(
  event: DiagnosticWorkerRequestFields,
  hostPostgres?: DiagnosticExporterPrivateData["postgres"],
  workerDatabase?: DiagnosticExporterPrivateData["workerDatabase"],
) {
  emitDiagnosticEventWithTrust(event, true, { hostPostgres, workerDatabase });
}

export function emitDiagnosticPhaseCompleted(
  phase: DiagnosticPhaseSnapshot,
  destination: "all" | "local" | DiagnosticTraceContext,
): void {
  const event = { type: "diagnostic.phase.completed" as const, ...phase };
  if (typeof destination === "string") {
    emitDiagnosticEventWithTrust(
      event,
      false,
      destination === "local" ? { otelListenersOnly: false } : {},
    );
  } else {
    emitDiagnosticEventWithTrust({ ...event, trace: destination }, true, {
      otelListenersOnly: true,
    });
  }
}

export function createQueuedDiagnosticPhaseEmitter() {
  const state = diagnosticEventsState;
  const interested = (traceInterval: boolean) => {
    if (!state.enabled) {
      return false;
    }
    for (const [listener, interest] of state.trustedListeners) {
      if (
        (!traceInterval || isTrustedOtelDiagnosticListener(listener)) &&
        isInternalDiagnosticEventInterested(interest, "diagnostic.phase.completed", true)
      ) {
        return true;
      }
    }
    return false;
  };
  if (!interested(false)) {
    return undefined;
  }
  const trace = getActiveDiagnosticTraceContext();
  return (phase: DiagnosticPhaseSnapshot, postgres?: DiagnosticExporterPrivateData["postgres"]) => {
    const traceInterval = phase.details?.interval === true;
    if (!interested(traceInterval)) {
      return;
    }
    emitDiagnosticEventWithTrust(
      {
        ...phase,
        type: "diagnostic.phase.completed",
        trace,
        details: phase.details,
      },
      true,
      {
        queuedPhase: true,
        ...(traceInterval ? { otelListenersOnly: true, hostPostgres: postgres } : {}),
      },
    );
  };
}

export function emitTrustedSkillUsedDiagnosticEvent(
  event: TrustedSkillUsedEventInput,
  privateData?: DiagnosticEventPrivateData,
) {
  const state = diagnosticEventsState;
  if (state.enabled) {
    emitDiagnosticEventWithTrust(event, true, { privateData });
    return;
  }
  const queued = {
    event: enrichDiagnosticEvent(state, event),
    metadata: Object.freeze({ trusted: true }),
    privateData,
    trustedListenersOnly: true,
  } satisfies QueuedDiagnosticEvent;
  if (state.asyncQueue.length >= MAX_ASYNC_DIAGNOSTIC_EVENTS) {
    noteAsyncDiagnosticDrop(state, queued);
    return;
  }
  if (!captureQueuedDiagnosticEvent(queued, state.trustedListeners.values())) {
    return;
  }
  state.asyncQueue.push(queued);
  scheduleAsyncDiagnosticDrain(state);
}

export function emitTrustedDiagnosticEventWithPrivateData(
  event: DiagnosticEventInput,
  privateData?: DiagnosticEventPrivateData,
) {
  const coreModelRequestLifecycle = consumeCoreModelRequestLifecycleDiagnosticEvent(event);
  let sanitized = privateData;
  if (
    privateData &&
    (Object.hasOwn(privateData, "cronJob") ||
      Object.hasOwn(privateData, "hostPluginId") ||
      Object.hasOwn(privateData, "postgres") ||
      Object.hasOwn(privateData, "workerDatabase"))
  ) {
    sanitized = { ...privateData };
    Reflect.deleteProperty(sanitized, "cronJob");
    Reflect.deleteProperty(sanitized, "hostPluginId");
    Reflect.deleteProperty(sanitized, "postgres");
    Reflect.deleteProperty(sanitized, "workerDatabase");
  }
  emitDiagnosticEventWithTrust(event, true, { coreModelRequestLifecycle, privateData: sanitized });
}

export function emitTrustedSecurityEvent(event: DiagnosticSecurityEventInput) {
  emitDiagnosticEventWithTrust(
    {
      type: "security.event",
      ...event,
      eventId: event.eventId ?? randomUUID(),
    },
    true,
    { allowSecurityEvent: true },
  );
}

export function emitFailoverEvent(event: Omit<DiagnosticFailoverEvent, "seq" | "ts" | "type">) {
  emitTrustedDiagnosticEvent({
    type: "model.failover",
    ...event,
  });
}

function ownDiagnosticSubscription(unsubscribe: () => void): () => void {
  const instance = pluginInstanceInvocation.getStore()?.instance;
  if (!instance) {
    return unsubscribe;
  }
  let cleanup: (() => void) | undefined = unsubscribe;
  let unregister: (() => void) | undefined;
  const release = () => {
    unregister?.();
    unregister = undefined;
    cleanup?.();
    cleanup = undefined;
  };
  try {
    unregister = instance.lifecycle.onDispose(release);
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

function registerDiagnosticEventListener<
  T,
  Interest extends InternalDiagnosticEventInterest<DiagnosticEventPayload["type"]>,
>(
  state: DiagnosticEventsGlobalState,
  listeners: Map<T, Interest | undefined>,
  listener: T,
  filter?: Interest,
): () => void {
  if (listeners.has(listener)) {
    updateInternalDiagnosticEventInterest(listeners.get(listener), -1);
  }
  listeners.set(listener, filter);
  updateInternalDiagnosticEventInterest(filter, 1);
  setInternalDiagnosticEventListenerCounts(state.listeners.size, state.trustedListeners.size);
  return ownDiagnosticSubscription(() => {
    const interest = listeners.get(listener);
    if (listeners.delete(listener)) {
      updateInternalDiagnosticEventInterest(interest, -1);
    }
    setInternalDiagnosticEventListenerCounts(state.listeners.size, state.trustedListeners.size);
  });
}

export function onInternalDiagnosticEvent(
  listener: DiagnosticEventListener,
  filter?: InternalDiagnosticEventInterest<PublicDiagnosticEventPayload["type"]>,
): () => void {
  const state = diagnosticEventsState;
  return registerDiagnosticEventListener(state, state.listeners, listener, {
    ...filter,
    exclude: [...(filter?.exclude ?? []), "audit.health"],
  });
}

export function onTrustedInternalDiagnosticEvent(
  listener: TrustedDiagnosticEventListener,
  filter?: InternalDiagnosticEventInterest<PublicDiagnosticEventPayload["type"]>,
  options?: Readonly<{ includePrivateData?: boolean }>,
): () => void {
  return registerDiagnosticExporterListener(listener, filter, {
    includePrivateData: options?.includePrivateData,
  });
}

export function registerDiagnosticExporterListener(
  listener: TrustedDiagnosticEventListener,
  filter?: InternalDiagnosticEventInterest<PublicDiagnosticEventPayload["type"]>,
  options?: TrustedDiagnosticEventListenerOptions,
): () => void {
  const state = diagnosticEventsState;
  const onAuditHealth =
    typeof options?.onAuditHealth === "function" ? options.onAuditHealth : undefined;
  return registerDiagnosticEventListener(state, state.trustedListeners, listener, {
    ...filter,
    include:
      onAuditHealth && filter?.include ? [...filter.include, "audit.health"] : filter?.include,
    exclude: onAuditHealth ? filter?.exclude : [...(filter?.exclude ?? []), "audit.health"],
    includePrivateData: options?.includePrivateData,
    onAuditHealth,
  });
}

export function onTrustedToolExecutionEvent(
  listener: TrustedToolExecutionEventListener,
): () => void {
  return ownDiagnosticSubscription(
    registerListener(diagnosticEventsState.toolExecutionListeners, listener),
  );
}

export function hasPendingInternalDiagnosticEvent(
  predicate: (event: PublicDiagnosticEventPayload, metadata: DiagnosticEventMetadata) => boolean,
): boolean {
  const state = diagnosticEventsState;
  for (const entry of state.asyncQueue) {
    if (entry.event.type === "audit.health") {
      continue;
    }
    let event: PublicDiagnosticEventPayload;
    try {
      event = cloneDiagnosticValueForListener(entry.event);
    } catch {
      continue;
    }
    if (predicate(event, entry.metadata)) {
      return true;
    }
  }
  return false;
}

export function onDiagnosticEvent(
  listener: (evt: PublicDiagnosticEventPayload) => void,
): () => void {
  const state = diagnosticEventsState;
  return registerDiagnosticEventListener(state, state.listeners, (event) => listener(event), {
    includeTrusted: [],
    exclude: PUBLIC_EXCLUDED_DIAGNOSTIC_EVENT_NAMES,
  });
}

export function resetDiagnosticEventsForTest(): void {
  const state = diagnosticEventsState;
  state.enabled = true;
  state.seq = 0;
  state.listeners.clear();
  state.trustedListeners.clear();
  resetInternalDiagnosticEventListenerPresence();
  state.toolExecutionListeners.clear();
  state.toolExecutionSeq = 0;
  state.dispatchDepth = 0;
  state.asyncQueue = [];
  state.postgresBudget = { used: 0 };
  state.asyncDrainScheduled = false;
  state.asyncDroppedEvents = 0;
  state.asyncDroppedTrustedEvents = 0;
  state.asyncDroppedUntrustedEvents = 0;
  state.asyncDroppedPriorityEvents = 0;
  resetDiagnosticTracePropagationForTest();
}
