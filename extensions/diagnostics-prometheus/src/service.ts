import type { IncomingMessage, ServerResponse } from "node:http";
import {
  isDiagnosticsEnabled,
  normalizeDiagnosticValue,
  normalizeDiagnosticLane,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { getGatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import { asNonNegativeFiniteNumber as numericValue } from "openclaw/plugin-sdk/number-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type {
  DiagnosticEventMetadata,
  DiagnosticEventPayload,
  OpenClawPluginHttpRouteHandler,
  OpenClawPluginService,
  OpenClawPluginServiceContext,
} from "../api.js";
import { isInternalDiagnosticEventMetadata, redactSensitiveText } from "../api.js";
import { seconds, type LabelSet } from "./prometheus-format.js";
import {
  AGENT_DURATION_BUCKETS_SECONDS,
  createPrometheusMetricStore,
  type PrometheusMetricStore,
} from "./prometheus-metric-store.js";
import { recordAuditHealth } from "./service-audit.js";
import { createControlUiInteractionRecorder } from "./service-control-ui-interactions.js";
import {
  createGatewayWsMetricsRecorder,
  recordGatewayWsConnections,
} from "./service-gateway-ws.js";
import { recordMemorySample } from "./service-memory.js";
import { recordModelUsage } from "./service-model-usage.js";
import { recordOperationTimingEvent, reserveMainGcHistograms } from "./service-operation-timing.js";
import { recordSessionRetention } from "./service-retention.js";
import { recordSessionDiagnosticEvent } from "./service-sessions.js";
import { createWorkerRequestMetricsRecorder } from "./service-worker.js";

const UTILITY_PURPOSES = new Set([
  "session-activity-summary",
  "session-observer",
  "conversation-label",
  "composer-prediction",
  "progress-narration",
  "transcript-summary",
  "notification-summary",
]);

const BYTE_BUCKETS = [
  1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864, 268435456, 1073741824,
  4294967296, 17179869184,
];
const RATIO_BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 2, 4, 8, 16];

function safeErrorMessage(err: unknown): string {
  const message = err instanceof Error ? (err.message ?? err.name) : String(err);
  return truncateUtf16Safe(
    redactSensitiveText(message)
      .replaceAll("\u0000", " ")
      .replace(/[\r\n\t\u2028\u2029]/gu, " "),
    500,
  );
}

function webhookLabels(
  evt: Extract<
    DiagnosticEventPayload,
    { type: "webhook.received" | "webhook.processed" | "webhook.error" }
  >,
): LabelSet {
  return {
    channel: normalizeDiagnosticValue(evt.channel),
    webhook: normalizeDiagnosticValue(evt.updateType),
  };
}

function recordDiagnosticEvent(
  store: PrometheusMetricStore,
  evt: DiagnosticEventPayload,
  metadata: DiagnosticEventMetadata,
): void {
  if (!metadata.trusted && !isInternalDiagnosticEventMetadata(metadata)) {
    return;
  }

  switch (evt.type) {
    case "gateway.ws.connections":
      if (metadata.trusted) {
        recordGatewayWsConnections(store, evt.operators);
      }
      return;
    case "sessions.list.retention":
    case "sessions.projection.retention":
    case "sessions.event.retention":
    case "sessions.event.rows.reset":
      if (metadata.trusted) {
        recordSessionRetention(store, evt);
      }
      return;
    case "diagnostic.phase.completed":
    case "secret.egress":
    case "tool.catalog":
    case "queue.lane.enqueue":
    case "queue.lane.dequeue":
    case "gateway.rpc":
    case "sessions.list.baseline.retired":
    case "gateway.http.cancelled":
    case "diagnostic.gc":
    case "gateway.event_loop.sample":
    case "gateway.main_thread.stall":
      recordOperationTimingEvent(store, evt, metadata);
      return;
    case "model.usage":
      recordModelUsage(store, evt);
      return;
    case "run.completed": {
      const labels = {
        ...(evt.blockedBy ? { blocked_by: normalizeDiagnosticValue(evt.blockedBy) } : {}),
        channel: normalizeDiagnosticValue(evt.channel),
        model: normalizeDiagnosticValue(evt.model),
        outcome: normalizeDiagnosticValue(evt.outcome, "unknown"),
        provider: normalizeDiagnosticValue(evt.provider),
        trigger: normalizeDiagnosticValue(evt.trigger),
      };
      store.histogram(
        "openclaw_run_duration_seconds",
        "Agent run duration in seconds.",
        labels,
        seconds(evt.durationMs),
        AGENT_DURATION_BUCKETS_SECONDS,
      );
      store.counter("openclaw_run_completed_total", "Agent runs completed by outcome.", labels);
      return;
    }
    case "model.call.completed":
    case "model.call.error": {
      const labels = {
        api: normalizeDiagnosticValue(evt.api),
        error_category:
          evt.type === "model.call.error"
            ? normalizeDiagnosticValue(evt.errorCategory, "other")
            : "none",
        model: normalizeDiagnosticValue(evt.model),
        observation_unit: evt.observationUnit === "turn" ? "turn" : "request",
        outcome: evt.type === "model.call.error" ? "error" : "completed",
        provider: normalizeDiagnosticValue(evt.provider),
        ...(evt.purpose && UTILITY_PURPOSES.has(evt.purpose) ? { purpose: evt.purpose } : {}),
        transport: normalizeDiagnosticValue(evt.transport),
      };
      store.histogram(
        "openclaw_model_call_duration_seconds",
        "Model request or synthetic agent-turn duration in seconds.",
        labels,
        seconds(evt.durationMs),
        AGENT_DURATION_BUCKETS_SECONDS,
      );
      store.counter(
        "openclaw_model_call_total",
        "Model requests or synthetic agent turns completed by outcome.",
        labels,
      );
      return;
    }
    case "model.failover": {
      const labels = {
        from_model: normalizeDiagnosticValue(evt.fromModel),
        from_provider: normalizeDiagnosticValue(evt.fromProvider),
        lane: normalizeDiagnosticLane(evt.lane),
        reason: normalizeDiagnosticValue(evt.reason, "other"),
        suspended: evt.suspended === undefined ? "unknown" : String(evt.suspended),
        to_model: normalizeDiagnosticValue(evt.toModel),
        to_provider: normalizeDiagnosticValue(evt.toProvider),
      };
      store.counter(
        "openclaw_model_failover_total",
        "Model failovers by source, destination, lane, and reason.",
        labels,
      );
      return;
    }
    case "tool.execution.completed":
    case "tool.execution.error": {
      const labels = {
        error_category:
          evt.type === "tool.execution.error"
            ? normalizeDiagnosticValue(evt.errorCategory, "other")
            : "none",
        outcome: evt.type === "tool.execution.error" ? "error" : "completed",
        params_kind: normalizeDiagnosticValue(evt.paramsSummary?.kind),
        tool: normalizeDiagnosticValue(evt.toolName, "tool"),
        tool_owner: normalizeDiagnosticValue(evt.toolOwner, "none"),
        tool_source: normalizeDiagnosticValue(evt.toolSource, "core"),
      };
      store.histogram(
        "openclaw_tool_execution_duration_seconds",
        "Tool execution duration in seconds.",
        labels,
        seconds(evt.durationMs),
      );
      store.counter(
        "openclaw_tool_execution_total",
        "Tool executions completed by outcome.",
        labels,
      );
      return;
    }
    case "tool.execution.blocked": {
      const labels = {
        denied_reason: normalizeDiagnosticValue(evt.deniedReason, "other"),
        params_kind: normalizeDiagnosticValue(evt.paramsSummary?.kind),
        tool: normalizeDiagnosticValue(evt.toolName, "tool"),
        tool_owner: normalizeDiagnosticValue(evt.toolOwner, "none"),
        tool_source: normalizeDiagnosticValue(evt.toolSource, "core"),
      };
      store.counter(
        "openclaw_tool_execution_blocked_total",
        "Tool executions blocked by policy or sandbox diagnostics.",
        labels,
      );
      return;
    }
    case "skill.used": {
      const labels = {
        activation: normalizeDiagnosticValue(evt.activation, "unknown"),
        agent: normalizeDiagnosticValue(evt.agentId),
        skill: normalizeDiagnosticValue(evt.skillName, "skill"),
        source: normalizeDiagnosticValue(evt.skillSource),
      };
      store.counter("openclaw_skill_used_total", "Skills used by agent runs.", labels);
      return;
    }
    case "harness.run.completed":
    case "harness.run.error": {
      const labels = {
        channel: normalizeDiagnosticValue(evt.channel),
        error_category:
          evt.type === "harness.run.error" || evt.outcome === "error"
            ? normalizeDiagnosticValue(evt.errorCategory, "other")
            : "none",
        harness: normalizeDiagnosticValue(evt.harnessId),
        model: normalizeDiagnosticValue(evt.model),
        outcome: evt.type === "harness.run.error" ? "error" : normalizeDiagnosticValue(evt.outcome),
        phase: evt.type === "harness.run.error" ? normalizeDiagnosticValue(evt.phase) : "none",
        plugin: normalizeDiagnosticValue(evt.pluginId),
        provider: normalizeDiagnosticValue(evt.provider),
      };
      store.histogram(
        "openclaw_harness_run_duration_seconds",
        "Agent harness run duration in seconds.",
        labels,
        seconds(evt.durationMs),
        AGENT_DURATION_BUCKETS_SECONDS,
      );
      store.counter(
        "openclaw_harness_run_total",
        "Agent harness runs completed by outcome.",
        labels,
      );
      return;
    }
    case "message.processed": {
      const labels = {
        channel: normalizeDiagnosticValue(evt.channel),
        outcome: evt.outcome,
        reason: normalizeDiagnosticValue(evt.reason, "none"),
      };
      store.counter(
        "openclaw_message_processed_total",
        "Inbound messages processed by outcome.",
        labels,
      );
      store.histogram(
        "openclaw_message_processed_duration_seconds",
        "Inbound message processing duration in seconds.",
        labels,
        seconds(evt.durationMs),
      );
      return;
    }
    case "webhook.received":
      store.counter(
        "openclaw_webhook_received_total",
        "Webhook requests received by channel and update type.",
        webhookLabels(evt),
      );
      return;
    case "webhook.processed":
      store.histogram(
        "openclaw_webhook_duration_seconds",
        "Webhook processing duration in seconds.",
        webhookLabels(evt),
        seconds(evt.durationMs),
      );
      return;
    case "webhook.error":
      store.counter(
        "openclaw_webhook_error_total",
        "Webhook processing errors by channel and update type.",
        webhookLabels(evt),
      );
      return;
    case "message.delivery.started":
      store.counter(
        "openclaw_message_delivery_started_total",
        "Outbound message delivery attempts started.",
        {
          channel: normalizeDiagnosticValue(evt.channel),
          delivery_kind: normalizeDiagnosticValue(evt.deliveryKind, "other"),
        },
      );
      return;
    case "message.received":
      store.counter("openclaw_message_received_total", "Inbound messages received by channel.", {
        channel: normalizeDiagnosticValue(evt.channel),
        source: normalizeDiagnosticValue(evt.source),
      });
      return;
    case "message.dispatch.started":
      store.counter(
        "openclaw_message_dispatch_started_total",
        "Inbound message dispatch attempts started by channel.",
        {
          channel: normalizeDiagnosticValue(evt.channel),
          source: normalizeDiagnosticValue(evt.source),
        },
      );
      return;
    case "message.dispatch.completed": {
      const labels = {
        channel: normalizeDiagnosticValue(evt.channel),
        outcome: evt.outcome,
        reason: normalizeDiagnosticValue(evt.reason, "none"),
        source: normalizeDiagnosticValue(evt.source),
      };
      store.counter(
        "openclaw_message_dispatch_completed_total",
        "Inbound message dispatch attempts completed by outcome.",
        labels,
      );
      store.histogram(
        "openclaw_message_dispatch_duration_seconds",
        "Inbound message dispatch duration in seconds.",
        labels,
        seconds(evt.durationMs),
        AGENT_DURATION_BUCKETS_SECONDS,
      );
      return;
    }
    case "message.delivery.completed":
    case "message.delivery.error": {
      const labels = {
        channel: normalizeDiagnosticValue(evt.channel),
        delivery_kind: normalizeDiagnosticValue(evt.deliveryKind, "other"),
        error_category:
          evt.type === "message.delivery.error"
            ? normalizeDiagnosticValue(evt.errorCategory, "other")
            : "none",
        outcome: evt.type === "message.delivery.error" ? "error" : "completed",
      };
      store.counter(
        "openclaw_message_delivery_total",
        "Outbound message delivery attempts by outcome.",
        labels,
      );
      store.histogram(
        "openclaw_message_delivery_duration_seconds",
        "Outbound message delivery duration in seconds.",
        labels,
        seconds(evt.durationMs),
      );
      return;
    }
    case "talk.event": {
      const labels = {
        brain: normalizeDiagnosticValue(evt.brain),
        event_type: normalizeDiagnosticValue(evt.talkEventType),
        mode: normalizeDiagnosticValue(evt.mode),
        provider: normalizeDiagnosticValue(evt.provider),
        transport: normalizeDiagnosticValue(evt.transport),
      };
      store.counter("openclaw_talk_event_total", "Talk events emitted by type.", labels);
      store.histogram(
        "openclaw_talk_event_duration_seconds",
        "Talk event duration in seconds when reported.",
        labels,
        seconds(evt.durationMs),
      );
      store.histogram(
        "openclaw_talk_audio_bytes",
        "Talk audio frame byte lengths.",
        labels,
        numericValue(evt.byteLength),
        BYTE_BUCKETS,
      );
      return;
    }
    case "session.recovery.requested":
    case "session.recovery.completed":
      recordSessionDiagnosticEvent(store, evt);
      return;
    case "session.state":
    case "session.stuck":
    case "session.turn.created":
      recordSessionDiagnosticEvent(store, evt);
      return;
    case "diagnostic.child_process.spawn":
      store.counter(
        "openclaw_child_process_spawn_total",
        "Successful child launches through the shared spawn and exec owners.",
        {
          family: normalizeDiagnosticValue(evt.family),
          operation: normalizeDiagnosticValue(
            evt.operation ?? (evt.family === "git" ? "unknown" : "none"),
          ),
          transport: normalizeDiagnosticValue(evt.transport),
          thread: normalizeDiagnosticValue(evt.thread),
        },
        numericValue(evt.count) ?? 0,
      );
      return;
    case "diagnostic.memory.sample":
      recordMemorySample(store, evt.memory, BYTE_BUCKETS);
      return;
    case "diagnostic.memory.pressure":
      store.counter(
        "openclaw_memory_pressure_total",
        "Memory pressure events by level and reason.",
        {
          level: evt.level,
          reason: evt.reason,
        },
      );
      return;
    case "diagnostic.liveness.warning": {
      const labels = {
        reason: normalizeDiagnosticValue(evt.reasons.join(":"), "unknown"),
      };
      store.counter(
        "openclaw_liveness_warning_total",
        "Diagnostic liveness warning events.",
        labels,
      );
      for (const state of ["active", "waiting", "queued"] as const) {
        store.gauge(
          "openclaw_liveness_sessions",
          "Latest session counts reported with diagnostic liveness warnings.",
          { state },
          numericValue(evt[state]),
        );
      }
      store.histogram(
        "openclaw_liveness_event_loop_delay_p99_seconds",
        "P99 event-loop delay reported by diagnostic liveness warnings in seconds.",
        labels,
        seconds(evt.eventLoopDelayP99Ms),
      );
      store.histogram(
        "openclaw_liveness_event_loop_delay_max_seconds",
        "Maximum event-loop delay reported by diagnostic liveness warnings in seconds.",
        labels,
        seconds(evt.eventLoopDelayMaxMs),
      );
      store.histogram(
        "openclaw_liveness_event_loop_utilization_ratio",
        "Event-loop utilization reported by diagnostic liveness warnings.",
        labels,
        numericValue(evt.eventLoopUtilization),
        RATIO_BUCKETS,
      );
      store.histogram(
        "openclaw_liveness_cpu_core_ratio",
        "Whole-process CPU usage in core equivalents, including worker and native threads; can exceed 1.",
        labels,
        numericValue(evt.cpuCoreRatio),
        RATIO_BUCKETS,
      );
      return;
    }
    case "diagnostic.async_queue.dropped":
      for (const [dropClass, field] of [
        ["total", "droppedEvents"],
        ["trusted", "droppedTrustedEvents"],
        ["untrusted", "droppedUntrustedEvents"],
        ["priority", "droppedPriorityEvents"],
      ] as const) {
        if (field !== "droppedEvents" && evt[field] === undefined) {
          continue;
        }
        store.counter(
          "openclaw_diagnostic_async_queue_dropped_total",
          "Async diagnostic queue drops by dropped event class.",
          { drop_class: dropClass },
          numericValue(evt[field]),
        );
      }
      store.gauge(
        "openclaw_diagnostic_async_queue_length",
        "Latest async diagnostic queue length after a drop summary.",
        {},
        numericValue(evt.queueLength),
      );
      break;
    case "diagnostic.heartbeat":
      break;
    case "telemetry.exporter":
      store.counter("openclaw_telemetry_exporter_total", "Telemetry exporter lifecycle events.", {
        exporter: normalizeDiagnosticValue(evt.exporter),
        reason: normalizeDiagnosticValue(evt.reason, "none"),
        signal: evt.signal,
        status: evt.status,
      });
      return;
    case "payload.large": {
      const labels = {
        action: evt.action,
        channel: normalizeDiagnosticValue(evt.channel, "none"),
        plugin: normalizeDiagnosticValue(evt.pluginId, "none"),
        reason: normalizeDiagnosticValue(evt.reason, "none"),
        surface: normalizeDiagnosticValue(evt.surface, "unknown"),
      };
      store.counter(
        "openclaw_payload_large_total",
        "Oversized payload diagnostics by surface and action.",
        labels,
      );
      store.histogram(
        "openclaw_payload_large_bytes",
        "Oversized payload byte sizes by surface and action.",
        labels,
        numericValue(evt.bytes),
        BYTE_BUCKETS,
      );
    }
    default:
  }
}

const METRICS_READ_SCOPE = "operator.read";
const METRICS_READ_IMPLYING_SCOPES = [
  METRICS_READ_SCOPE,
  "operator.write",
  "operator.admin",
] as const;

function hasMetricsReadScope(): boolean {
  const runtimeScopes = getGatewayRequestAuthorityV1()?.scopes;
  const scopes = Array.isArray(runtimeScopes) ? runtimeScopes : [];
  return METRICS_READ_IMPLYING_SCOPES.some((scope) => scopes.includes(scope));
}

function createMetricsHandler(
  store: PrometheusMetricStore,
  beforeRender: () => void,
): OpenClawPluginHttpRouteHandler {
  return (req: IncomingMessage, res: ServerResponse) => {
    if (!hasMetricsReadScope()) {
      res.statusCode = 403;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(`missing scope: ${METRICS_READ_SCOPE}`);
      return true;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.setHeader("Allow", "GET, HEAD");
      res.end("Method Not Allowed");
      return true;
    }

    beforeRender();
    const body = store.render();
    res.statusCode = 200;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    res.setHeader("Content-Length", String(body.length));
    res.flushHeaders();
    res.end(req.method === "HEAD" ? undefined : body, (error?: Error | null) => {
      if (!error) {
        body.buffer.transfer(0);
      }
    });
    return true;
  };
}

type PrometheusExporterHealthUpdate = {
  signal: "metrics";
  transport: "prometheus-scrape";
  status: "started" | "dropped";
  reason?: "configured";
};
type TrustedExporterDiagnosticsBridge = Pick<
  NonNullable<OpenClawPluginServiceContext["internalDiagnostics"]>,
  | "emit"
  | "collectAgentCleanupMetrics"
  | "collectAgentRunRegistryMetrics"
  | "collectOutboundHttpBodyMetrics"
  | "readTurnObjectCensus"
> & {
  reportExporterHealth?: (update: PrometheusExporterHealthUpdate) => void;
};

export function createDiagnosticsPrometheusExporter() {
  let logger: OpenClawPluginServiceContext["logger"] | undefined;
  const store = createPrometheusMetricStore((family) => {
    logger?.warn(
      `diagnostics-prometheus: series budget reached for ${family}; new label sets are being dropped. See openclaw_prometheus_family_series_dropped_total.`,
    );
  });
  const recordInteractions = createControlUiInteractionRecorder(store);
  let acceptingInteractions = false;
  let subscriptions: Array<(() => void) | undefined> = [];
  let internalDiagnostics: TrustedExporterDiagnosticsBridge | undefined;
  let readTurnObjectCensus: TrustedExporterDiagnosticsBridge["readTurnObjectCensus"];
  let cleanup:
    | ReturnType<NonNullable<TrustedExporterDiagnosticsBridge["collectAgentCleanupMetrics"]>>
    | undefined;
  let registry:
    | ReturnType<NonNullable<TrustedExporterDiagnosticsBridge["collectAgentRunRegistryMetrics"]>>
    | undefined;
  let outboundHttp:
    | ReturnType<NonNullable<TrustedExporterDiagnosticsBridge["collectOutboundHttpBodyMetrics"]>>
    | undefined;
  const reportExporterStatus = (update: PrometheusExporterHealthUpdate) => {
    try {
      internalDiagnostics?.reportExporterHealth?.(update);
    } catch {}
    const { transport: _transport, ...event } = update;
    internalDiagnostics?.emit({
      type: "telemetry.exporter",
      exporter: "diagnostics-prometheus",
      ...event,
    });
  };

  const service = {
    id: "diagnostics-prometheus",
    start(ctx) {
      const subscribe = ctx.internalDiagnostics?.onEvent;
      if (!subscribe) {
        ctx.logger.error("diagnostics-prometheus: internal diagnostics capability unavailable");
        return;
      }
      logger = ctx.logger;
      reserveMainGcHistograms(store);
      const enabled = isDiagnosticsEnabled(ctx.config);
      acceptingInteractions = enabled;
      readTurnObjectCensus = enabled ? ctx.internalDiagnostics?.readTurnObjectCensus : undefined;
      cleanup = enabled ? ctx.internalDiagnostics?.collectAgentCleanupMetrics?.() : undefined;
      registry = enabled ? ctx.internalDiagnostics?.collectAgentRunRegistryMetrics?.() : undefined;
      outboundHttp = enabled
        ? ctx.internalDiagnostics?.collectOutboundHttpBodyMetrics?.()
        : undefined;
      const identity = enabled ? ctx.internalDiagnostics?.getRuntimeIdentity?.() : undefined;
      if (identity) {
        store.gauge(
          "openclaw_gateway_build_info",
          "Identity of the hosting process and its loaded build; not a health or exporter epoch.",
          {
            process_instance_id: identity.processInstanceId,
            ...(identity.buildId ? { build_id: identity.buildId } : {}),
          },
          1,
        );
      }
      subscriptions = [
        cleanup?.stop,
        registry?.stop,
        outboundHttp?.stop,
        ctx.internalDiagnostics?.onGatewayWorkMetrics?.((snapshot) => {
          if (!snapshot) {
            store.clearGauges("openclaw_sessions_active");
            store.clearGauges("openclaw_gateway_active_work");
            return;
          }
          for (const state of ["running", "queued"] as const) {
            store.gauge(
              "openclaw_sessions_active",
              "Current active sessions in the Gateway session roster by run state.",
              { state },
              snapshot.sessions[state],
            );
          }
          for (const kind of ["agentRuns", "chatRuns", "queuedTurns"] as const) {
            store.gauge(
              "openclaw_gateway_active_work",
              "Current Gateway work by owner; categories may overlap.",
              { kind },
              snapshot.work[kind],
            );
          }
        }),
        ctx.internalDiagnostics?.onGatewayWsMetrics?.(createGatewayWsMetricsRecorder(store)),
        ctx.internalDiagnostics?.onWorkerRequestMetrics?.(
          createWorkerRequestMetricsRecorder(store),
        ),
        ctx.internalDiagnostics?.onPluginMetrics?.({ record: store.plugin, retire: store.retire }),
        subscribe(
          (event, metadata) => {
            try {
              recordDiagnosticEvent(store, event, metadata);
            } catch (err) {
              ctx.logger.error(
                `diagnostics-prometheus: event handler failed (${event.type}): ${safeErrorMessage(err)}`,
              );
            }
          },
          {
            exclude: ["log.record", "worker.request", "gateway.ws.event"],
            includePromptStats: false,
            includeOutputTiming: false,
          },
          {
            includePrivateData: false,
            onAuditHealth: enabled
              ? (event, metadata) => {
                  if (isInternalDiagnosticEventMetadata(metadata)) {
                    recordAuditHealth(store, event);
                  }
                }
              : undefined,
          },
        ),
      ];
      internalDiagnostics = ctx.internalDiagnostics;
      reportExporterStatus({
        signal: "metrics",
        transport: "prometheus-scrape",
        status: "started",
        reason: "configured",
      });
    },
    stop() {
      for (const unsubscribe of subscriptions) {
        unsubscribe?.();
      }
      subscriptions = [];
      reportExporterStatus({
        signal: "metrics",
        transport: "prometheus-scrape",
        status: "dropped",
      });
      internalDiagnostics = undefined;
      cleanup = undefined;
      registry = undefined;
      outboundHttp = undefined;
      acceptingInteractions = false;
      readTurnObjectCensus = undefined;
      store.reset();
      logger = undefined;
    },
  } satisfies OpenClawPluginService;

  return {
    handler: createMetricsHandler(store, () => {
      const settlement = cleanup?.read();
      for (const {
        step,
        pending,
        timeouts,
        success,
        rejection,
        oldestSeconds,
      } of settlement?.steps ?? []) {
        store.gauge(
          "openclaw_agent_cleanup_pending",
          "Unsettled cleanup operations, including those past deadline.",
          { step },
          pending,
        );
        store.gauge(
          "openclaw_agent_cleanup_oldest_pending_seconds",
          "Oldest pending cleanup age in seconds (upper bound at overflow).",
          { step },
          oldestSeconds,
        );
        store.counterValue(
          "openclaw_agent_cleanup_timeouts_total",
          "Cleanup deadlines reached before settlement.",
          { step },
          timeouts,
        );
        const help = "Cleanup operations settled after their deadline.";
        store.counterValue(
          "openclaw_agent_cleanup_late_settlements_total",
          help,
          { step, outcome: "success" },
          success,
        );
        store.counterValue(
          "openclaw_agent_cleanup_late_settlements_total",
          help,
          { step, outcome: "rejection" },
          rejection,
        );
      }
      for (const { reason, sessions, messages } of settlement?.waits ?? []) {
        store.gauge(
          "openclaw_agent_cleanup_waiting_sessions",
          "Sessions awaiting deferred transcript release.",
          { reason },
          sessions,
        );
        store.gauge(
          "openclaw_agent_cleanup_waiting_messages",
          "Messages at entry to current transcript release waits.",
          { reason },
          messages,
        );
      }
      const snapshot = registry?.read();
      if (snapshot) {
        store.gauge(
          "openclaw_agent_run_registry_contexts",
          "Resident agent run registry contexts, including unowned entries.",
          {},
          snapshot.contexts,
        );
        store.gauge(
          "openclaw_agent_run_registry_claims",
          "Outstanding tracked agent run context claims.",
          {},
          snapshot.claims,
        );
        store.gauge(
          "openclaw_agent_run_registry_queued_leases",
          "Queued leases on resident agent run contexts.",
          {},
          snapshot.queuedLeases,
        );
        store.gauge(
          "openclaw_agent_run_registry_deferred_clears",
          "Resident agent run contexts awaiting claim release after a clear request.",
          {},
          snapshot.deferred,
        );
        store.gauge(
          "openclaw_agent_run_registry_oldest_deferred_clear_seconds",
          "Oldest pending clear age observed during collection, or zero when none.",
          {},
          snapshot.oldestDeferredSeconds,
        );
        store.counterValue(
          "openclaw_agent_run_registry_installs_total",
          "Agent run contexts installed, including replacements.",
          {},
          snapshot.installs,
        );
        store.counterValue(
          "openclaw_agent_run_registry_replacements_total",
          "Agent run contexts displaced by a new installation.",
          {},
          snapshot.replacements,
        );
        store.counterValue(
          "openclaw_agent_run_registry_removals_total",
          "Agent run contexts removed by clear or stale sweep.",
          { reason: "clear" },
          snapshot.clears,
        );
        store.counterValue(
          "openclaw_agent_run_registry_removals_total",
          "Agent run contexts removed by clear or stale sweep.",
          { reason: "sweep" },
          snapshot.sweeps,
        );
      }
      for (const {
        kind,
        harness,
        trigger,
        outcome,
        created,
        finalized,
        live,
        liveSettled,
      } of readTurnObjectCensus?.() ?? []) {
        const labels = {
          kind,
          trigger,
          ...(harness ? { harness } : {}),
          ...(outcome ? { outcome } : {}),
        };
        store.gauge(
          "openclaw_turn_objects_created",
          "Turn objects registered in this process.",
          labels,
          created,
        );
        store.gauge(
          "openclaw_turn_objects_finalized",
          "Registered turn objects reported collected by the JavaScript runtime.",
          labels,
          finalized,
        );
        store.gauge(
          "openclaw_turn_objects_live",
          "Registered turn objects awaiting finalization.",
          labels,
          live,
        );
        store.gauge(
          "openclaw_turn_objects_live_settled",
          "Registered turn objects awaiting finalization more than ten minutes after settlement.",
          labels,
          liveSettled,
        );
      }
      for (const row of outboundHttp?.read() ?? []) {
        const labels = { family: row.family };
        store.counterValue(
          "openclaw_outbound_http_requests_total",
          "Outbound Undici HTTP requests started, including redirect hops.",
          labels,
          row.requests,
        );
        store.counterValue(
          "openclaw_outbound_http_body_bytes_total",
          "Outbound Undici HTTP response body bytes received before content decoding.",
          labels,
          row.bytes,
        );
        store.counterValue(
          "openclaw_outbound_http_body_chunks_total",
          "Outbound Undici HTTP response body chunks delivered by the HTTP parser.",
          labels,
          row.chunks,
        );
      }
    }),
    recordControlUiInteractions(params: unknown): { accepted: number } | undefined {
      if (!acceptingInteractions) {
        return undefined;
      }
      return recordInteractions(params);
    },
    service,
  };
}
