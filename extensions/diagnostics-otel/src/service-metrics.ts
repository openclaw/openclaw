import type { Meter } from "@opentelemetry/api";
import {
  AGENT_DURATION_MS_BUCKETS,
  CONTEXT_TOKENS_BUCKETS,
  GEN_AI_OPERATION_DURATION_BUCKETS,
  GEN_AI_TOKEN_USAGE_BUCKETS,
} from "./service-constants.js";

const DEFAULT_METRIC_NAME_PREFIX = "openclaw.";
type SessionRowSelectionBaseline = {
  selections: Map<string, { calls: number; rows: number }>;
  resets: number;
};
const sessionRowSelectionBaselines = new WeakMap<Meter, Map<string, SessionRowSelectionBaseline>>();
const auditHealthBaselines = new WeakMap<Meter, Map<string, Map<string, number>>>();

export function createDiagnosticsMetrics(
  meter: Meter,
  metricNamePrefix = DEFAULT_METRIC_NAME_PREFIX,
) {
  let meterBaselines = sessionRowSelectionBaselines.get(meter);
  if (!meterBaselines) {
    sessionRowSelectionBaselines.set(meter, (meterBaselines = new Map()));
  }
  let sessionRowSelectionBaseline = meterBaselines.get(metricNamePrefix);
  if (!sessionRowSelectionBaseline) {
    sessionRowSelectionBaseline = { selections: new Map(), resets: 0 };
    meterBaselines.set(metricNamePrefix, sessionRowSelectionBaseline);
  }
  let auditMeterBaselines = auditHealthBaselines.get(meter);
  if (!auditMeterBaselines) {
    auditHealthBaselines.set(meter, (auditMeterBaselines = new Map()));
  }
  let auditHealthBaseline = auditMeterBaselines.get(metricNamePrefix);
  if (!auditHealthBaseline) {
    auditHealthBaseline = new Map();
    auditMeterBaselines.set(metricNamePrefix, auditHealthBaseline);
  }
  const createGauge = (name: string, description: string, unit = "1") =>
    meter.createGauge(`${metricNamePrefix}${name}`, { unit, description });
  const createCounter = (name: string, description: string, unit = "1") =>
    meter.createCounter(`${metricNamePrefix}${name}`, { unit, description });
  const createHistogram = (
    name: string,
    description: string,
    unit = "ms",
    explicitBucketBoundaries?: number[],
  ) =>
    meter.createHistogram(`${metricNamePrefix}${name}`, {
      unit,
      description,
      ...(explicitBucketBoundaries ? { advice: { explicitBucketBoundaries } } : {}),
    });
  const createDurationHistogram = (name: string, description: string) =>
    createHistogram(name, description, "ms", AGENT_DURATION_MS_BUCKETS);

  return {
    auditHealthBaseline,
    auditWriterRowsCounter: createCounter(
      "audit.writer.rows",
      "Process audit writer row units by queue disposition; not persisted or lost database rows",
    ),
    auditWriterRetriesCounter: createCounter(
      "audit.writer.retries",
      "Audit writer backoff schedules, including maintenance",
    ),
    auditWriterUnknownOutcomesCounter: createCounter(
      "audit.writer.unknown_outcomes",
      "Audit worker attempts with an unknown outcome; not lost records",
    ),
    auditWriterMaintenanceErrorsCounter: createCounter(
      "audit.writer.maintenance_errors",
      "Reported audit maintenance errors",
    ),
    auditWritersGauge: createGauge("audit.writers", "Current audit writers in this process"),
    auditWriterPendingRequestsGauge: createGauge(
      "audit.writer.pending_requests",
      "Audit writer requests awaiting a terminal disposition, including in-flight work",
    ),
    auditWriterPendingRowsGauge: createGauge(
      "audit.writer.pending_rows",
      "Audit writer row units awaiting a terminal disposition, including in-flight work",
    ),
    auditWriterInFlightRowsGauge: createGauge(
      "audit.writer.in_flight_rows",
      "Audit row units in a worker operation awaiting its result",
    ),
    auditWriterRetryingGauge: createGauge(
      "audit.writer.retrying",
      "Audit writers waiting for retry backoff",
    ),
    auditBufferedRunStartsGauge: createGauge(
      "audit.buffered_run_starts",
      "Buffered run starts not yet accepted by the audit writer",
    ),
    auditPendingRunTerminalsGauge: createGauge(
      "audit.pending_run_terminals",
      "Run terminals awaiting audit outcome settlement",
    ),
    auditWriterOldestPendingGauge: createGauge(
      "audit.writer.oldest_pending_ms",
      "Oldest unresolved audit queue admission age; not database persistence latency",
      "ms",
    ),
    auditOldestBufferedStartGauge: createGauge(
      "audit.oldest_buffered_start_ms",
      "Oldest buffered run start age; a long-running run is not necessarily an audit failure",
      "ms",
    ),
    sessionRowSelectionBaseline,
    sessionsListBaselineRetirementsCounter: createCounter(
      "sessions.list.baseline_retirements",
      "Session list baseline retirement events by cause, not rows or views retired",
    ),
    sessionsListBaseMissesCounter: createCounter(
      "sessions.list.base_misses",
      "Successful full sidebar responses with a supplied base, by miss reason",
    ),
    gcDurationHistogram: createDurationHistogram(
      "gc.duration_ms",
      "Elapsed garbage collection duration for the hosting JavaScript isolate",
    ),
    gatewayEventLoopDelayMaxHistogram: createDurationHistogram(
      "gateway.event_loop.delay_max_ms",
      "Maximum event-loop delay per completed Gateway observation window",
    ),
    gatewayEventLoopObservedCounter: createCounter(
      "gateway.event_loop.observed_ms",
      "Elapsed time covered by completed Gateway event-loop observation windows",
      "ms",
    ),
    gatewayRpcRequestsCounter: createCounter(
      "gateway.rpc.requests",
      "Authenticated Gateway WebSocket requests received",
    ),
    gatewayWsSessionEventFramesCounter: createCounter(
      "gateway.ws.session_event_frames",
      "Outbound session event frames by reason and exact message subscription per socket",
    ),
    gatewayWsSessionEventBytesCounter: createCounter(
      "gateway.ws.session_event_bytes",
      "Encoded outbound session event bytes by reason and exact message subscription per socket",
      "By",
    ),
    gatewayWsPresenceFramesCounter: createCounter(
      "gateway.ws.presence_frames",
      "Outbound presence frames accepted by the sender per socket, by delivery mode",
    ),
    gatewayWsPresenceBytesCounter: createCounter(
      "gateway.ws.presence_bytes",
      "Encoded outbound presence bytes before framing or compression per socket, by delivery mode",
      "By",
    ),
    gatewayWsEventsCounter: createCounter(
      "gateway.ws.events",
      "Outbound Gateway WebSocket event frames accepted by the sender per socket",
    ),
    gatewayWsEventBytesCounter: createCounter(
      "gateway.ws.event_bytes",
      "Encoded outbound Gateway WebSocket event bytes before framing or compression per socket",
      "By",
    ),
    gatewayWsEventWireBytesCounter: createCounter(
      "gateway.ws.event_wire_bytes",
      "Outbound Gateway WebSocket payload bytes after compression per socket, excluding framing",
      "By",
    ),
    gatewayWsEventFrameBytesCounter: createCounter(
      "gateway.ws.event_frame_bytes",
      "Cumulative counts of accepted raw Gateway event frames by byte-size upper bound",
    ),
    gatewayWsOperatorConnectionsGauge: meter.createGauge(
      `${metricNamePrefix}gateway.ws.operator_connections`,
      { unit: "1", description: "Connected authenticated Gateway operator WebSockets" },
    ),
    sessionsListRetainedViewsGauge: meter.createGauge(
      `${metricNamePrefix}sessions.list.retained_views`,
      { unit: "1", description: "Retained session-list views across all publications" },
    ),
    sessionsListRetainedRefsGauge: meter.createGauge(
      `${metricNamePrefix}sessions.list.retained_refs`,
      {
        unit: "1",
        description: "Row references and selection entries retained by session-list views",
      },
    ),
    sessionsListRetainedBytesGauge: meter.createGauge(
      `${metricNamePrefix}sessions.list.retained_bytes`,
      { unit: "By", description: "Estimated memory retained by session-list views" },
    ),
    sessionProjectionOwnersGauge: meter.createGauge(
      `${metricNamePrefix}session_projection_owners`,
      { unit: "1", description: "Live resident session-row projections" },
    ),
    sessionProjectionRowsRetainedEntriesGauge: meter.createGauge(
      `${metricNamePrefix}session_projection_rows_retained_entries`,
      { unit: "1", description: "Resident entries in session-row projection maps" },
    ),
    sessionProjectionRowsRetainedBytesGauge: meter.createGauge(
      `${metricNamePrefix}session_projection_rows_retained_bytes`,
      {
        unit: "By",
        description:
          "Bounded estimate of data reachable from resident session-row maps; excludes closure and native storage",
      },
    ),
    sessionProjectionRowsEstimateTruncatedGauge: meter.createGauge(
      `${metricNamePrefix}session_projection_rows_estimate_truncated`,
      {
        unit: "1",
        description:
          "Projections whose retained-data estimate reached a bound or unsupported value",
      },
    ),
    sessionEventRowsRetainedEntriesGauge: meter.createGauge(
      `${metricNamePrefix}session_event_rows_retained_entries`,
      {
        unit: "1",
        description: "Session-event field-hash vectors retained across all connections",
      },
    ),
    sessionEventRowsResetCounter: createCounter(
      "session_event_rows_reset",
      "Retained session-event wire baselines retired by cause",
    ),
    sessionEventRowsRetainedBytesGauge: meter.createGauge(
      `${metricNamePrefix}session_event_rows_retained_bytes`,
      { unit: "By", description: "Estimated memory retained by session-event field-hash vectors" },
    ),
    gatewayRpcOutcomesCounter: createCounter(
      "gateway.rpc.outcomes",
      "Gateway RPC observations by phase and outcome",
    ),
    gatewayRpcFirstResponseHistogram: createDurationHistogram(
      "gateway.rpc.first_response_ms",
      "Elapsed time until the first Gateway RPC response is sent",
    ),
    gatewayRpcHandlerHistogram: createDurationHistogram(
      "gateway.rpc.handler_ms",
      "Gateway RPC handler duration until return or throw",
    ),
    gatewayRpcAdmissionHistogram: createDurationHistogram(
      "gateway.rpc.admission_ms",
      "Elapsed time from Gateway RPC receipt until handler invocation",
    ),
    gatewayRpcQueueWaitHistogram: createDurationHistogram(
      "gateway.rpc.queue_wait_ms",
      "Gateway operator start queue or worker frame queue wait",
    ),
    tokensCounter: createCounter("tokens", "Token usage by type"),
    genAiTokenUsageHistogram: meter.createHistogram("gen_ai.client.token.usage", {
      unit: "{token}",
      description: "Number of input and output tokens used by GenAI client operations",
      advice: {
        explicitBucketBoundaries: GEN_AI_TOKEN_USAGE_BUCKETS,
      },
    }),
    genAiOperationDurationHistogram: meter.createHistogram("gen_ai.client.operation.duration", {
      unit: "s",
      description: "GenAI client operation duration",
      advice: {
        explicitBucketBoundaries: GEN_AI_OPERATION_DURATION_BUCKETS,
      },
    }),
    costCounter: createCounter("cost.usd", "Estimated model cost (USD)"),
    durationHistogram: createDurationHistogram("run.duration_ms", "Agent run duration"),
    harnessDurationHistogram: createDurationHistogram(
      "harness.duration_ms",
      "Agent harness lifecycle duration",
    ),
    contextHistogram: createHistogram(
      "context.tokens",
      "Context window size and usage",
      "1",
      CONTEXT_TOKENS_BUCKETS,
    ),
    webhookReceivedCounter: createCounter("webhook.received", "Webhook requests received"),
    webhookErrorCounter: createCounter("webhook.error", "Webhook processing errors"),
    webhookDurationHistogram: createHistogram("webhook.duration_ms", "Webhook processing duration"),
    messageQueuedCounter: createCounter("message.queued", "Messages queued for processing"),
    messageReceivedCounter: createCounter("message.received", "Inbound messages received"),
    messageDispatchStartedCounter: createCounter(
      "message.dispatch.started",
      "Inbound message dispatch attempts started",
    ),
    messageDispatchCompletedCounter: createCounter(
      "message.dispatch.completed",
      "Inbound message dispatch attempts completed",
    ),
    messageDispatchDurationHistogram: createHistogram(
      "message.dispatch.duration_ms",
      "Inbound message dispatch duration",
    ),
    messageProcessedCounter: createCounter("message.processed", "Messages processed by outcome"),
    messageDurationHistogram: createDurationHistogram(
      "message.duration_ms",
      "Message processing duration",
    ),
    messageDeliveryStartedCounter: createCounter(
      "message.delivery.started",
      "Outbound message delivery attempts started",
    ),
    messageDeliveryDurationHistogram: createHistogram(
      "message.delivery.duration_ms",
      "Outbound message delivery duration",
    ),
    queueDepthHistogram: createHistogram("queue.depth", "Queue depth on enqueue/dequeue", "1"),
    queueWaitHistogram: createHistogram("queue.wait_ms", "Queue wait time before execution"),
    laneEnqueueCounter: createCounter("queue.lane.enqueue", "Command queue lane enqueue events"),
    laneDequeueCounter: createCounter("queue.lane.dequeue", "Command queue lane dequeue events"),
    sessionStateCounter: createCounter("session.state", "Session state transitions"),
    sessionTurnCreatedCounter: createCounter("session.turn.created", "Agent session turns created"),
    sessionStuckCounter: createCounter("session.stuck", "Sessions stuck in processing"),
    sessionStuckAgeHistogram: createHistogram("session.stuck_age_ms", "Age of stuck sessions"),
    sessionRecoveryRequestedCounter: createCounter(
      "session.recovery.requested",
      "Session recovery attempts requested",
    ),
    sessionRecoveryCompletedCounter: createCounter(
      "session.recovery.completed",
      "Session recovery attempts completed",
    ),
    sessionRecoveryAgeHistogram: createHistogram(
      "session.recovery.age_ms",
      "Age of sessions selected for recovery",
    ),
    talkEventCounter: createCounter("talk.event", "Talk events emitted by type"),
    talkEventDurationHistogram: createHistogram(
      "talk.event.duration_ms",
      "Talk event duration when reported",
    ),
    talkAudioBytesHistogram: createHistogram(
      "talk.audio.bytes",
      "Talk audio frame byte lengths",
      "By",
    ),
    runAttemptCounter: createCounter("run.attempt", "Run attempts"),
    toolLoopCounter: createCounter("tool.loop", "Detected repetitive tool-call loop events"),
    skillUsedCounter: createCounter("skill.used", "Skills used by agent runs"),
    modelCallDurationHistogram: createHistogram("model_call.duration_ms", "Model call duration"),
    modelCallRequestBytesHistogram: createHistogram(
      "model_call.request_bytes",
      "UTF-8 byte size of sanitized model request payloads",
      "By",
    ),
    modelCallResponseBytesHistogram: createHistogram(
      "model_call.response_bytes",
      "UTF-8 byte size of bounded streamed model response payloads",
      "By",
    ),
    modelCallTimeToFirstByteHistogram: createHistogram(
      "model_call.time_to_first_byte_ms",
      "Elapsed time before the first streamed model response event",
    ),
    modelFailoverCounter: createCounter(
      "model.failover",
      "Model failovers by source, destination, lane, and reason",
    ),
    toolExecutionDurationHistogram: createHistogram(
      "tool.execution.duration_ms",
      "Tool execution duration",
    ),
    toolExecutionBlockedCounter: createCounter(
      "tool.execution.blocked",
      "Tool executions blocked by policy or sandbox diagnostics",
    ),
    execProcessDurationHistogram: createHistogram("exec.duration_ms", "Exec process duration"),
    memoryRssHistogram: createHistogram(
      "memory.rss_bytes",
      "Resident set size reported by diagnostic memory samples",
      "By",
    ),
    memoryHeapUsedHistogram: createHistogram(
      "memory.heap_used_bytes",
      "Heap used bytes reported by diagnostic memory samples",
      "By",
    ),
    memoryHeapTotalHistogram: createHistogram(
      "memory.heap_total_bytes",
      "Heap total bytes reported by diagnostic memory samples",
      "By",
    ),
    memoryExternalHistogram: createHistogram(
      "memory.external_bytes",
      "External memory bytes reported by diagnostic memory samples",
      "By",
    ),
    memoryArrayBuffersHistogram: createHistogram(
      "memory.array_buffers_bytes",
      "ArrayBuffer bytes reported by diagnostic memory samples",
      "By",
    ),
    memoryPressureCounter: createCounter("memory.pressure", "Diagnostic memory pressure events"),
    sessionRowSelectionsCounter: createCounter(
      "session.row.selections",
      "Successful resident session-row selections by query shape and enclosing task",
    ),
    sessionRowSelectionRowsCounter: createCounter(
      "session.row.selection.rows",
      "Resident session rows selected before federation and visibility filtering",
    ),
    sessionRowSelectionResetsCounter: createCounter(
      "session.row.selection.resets",
      "Broad session-row selection invalidations, including topology replacement and disposal",
    ),
    asyncQueueDroppedCounter: createCounter(
      "diagnostic.async_queue.dropped",
      "Async diagnostic queue drops by dropped event class",
    ),
    payloadLargeCounter: createCounter(
      "payload.large",
      "Oversized payload diagnostics by surface and action",
    ),
    payloadLargeBytesHistogram: createHistogram(
      "payload.large_bytes",
      "Oversized payload byte sizes by surface and action",
      "By",
    ),
    livenessWarningCounter: createCounter("liveness.warning", "Diagnostic liveness warning events"),
    livenessEventLoopDelayP99Histogram: createHistogram(
      "liveness.event_loop_delay_p99_ms",
      "P99 event-loop delay reported by diagnostic liveness warnings",
    ),
    livenessEventLoopDelayMaxHistogram: createHistogram(
      "liveness.event_loop_delay_max_ms",
      "Maximum event-loop delay reported by diagnostic liveness warnings",
    ),
    livenessEventLoopUtilizationHistogram: createHistogram(
      "liveness.event_loop_utilization",
      "Event-loop utilization reported by diagnostic liveness warnings",
      "1",
    ),
    livenessCpuCoreRatioHistogram: createHistogram(
      "liveness.cpu_core_ratio",
      "Whole-process CPU usage in core equivalents, including worker and native threads; can exceed 1.",
      "1",
    ),
    telemetryExporterCounter: createCounter(
      "telemetry.exporter.events",
      "Diagnostic telemetry exporter lifecycle and failure events",
    ),
  };
}

export type DiagnosticsMetrics = ReturnType<typeof createDiagnosticsMetrics>;
