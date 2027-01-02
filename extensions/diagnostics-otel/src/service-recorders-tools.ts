import { ROOT_CONTEXT, SpanStatusCode } from "@opentelemetry/api";
import {
  isInternalDiagnosticEventMetadata,
  normalizeDiagnosticValue,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import type {
  DiagnosticEventMetadata,
  DiagnosticEventPayload,
  DiagnosticEventPrivateData,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { asPositiveFiniteNumber } from "openclaw/plugin-sdk/number-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import { assignOptionalNumberAttrs, isOtelIdentityDetailKey } from "./service-attributes.js";
import type { DiagnosticHandlers } from "./service-events.js";
import {
  assignOtelToolContentAttributes,
  assignOtelToolIdentityAttributes,
} from "./service-genai-content.js";
import type { DiagnosticsRecorderRuntime } from "./service-recorder-runtime.js";
import { recordDatabaseRequest } from "./service-recorders-operations.js";
import type { RpcDispatchSpans } from "./service-rpc-dispatch-spans.js";

export function createToolAndSystemRecorders(
  runtime: DiagnosticsRecorderRuntime,
  dispatchSpans: RpcDispatchSpans,
) {
  const toolExecutionBaseAttrs = (
    evt: Extract<
      DiagnosticEventPayload,
      {
        type:
          | "tool.execution.started"
          | "tool.execution.completed"
          | "tool.execution.error"
          | "tool.execution.blocked";
      }
    >,
  ): Record<string, string | number | boolean> => ({
    "openclaw.toolName": evt.toolName,
    "openclaw.tool.source": normalizeDiagnosticValue(evt.toolSource, "core"),
    "gen_ai.tool.name": evt.toolName,
    ...(evt.toolOwner ? { "openclaw.tool.owner": normalizeDiagnosticValue(evt.toolOwner) } : {}),
    ...(evt.paramsSummary ? { "openclaw.tool.params.kind": evt.paramsSummary.kind } : {}),
  });
  const toolTimestampMs = (evt: { sourceTimestampMs?: number; ts: number }) =>
    evt.sourceTimestampMs ?? evt.ts;

  function recordToolExecutionFinished(
    evt: Extract<
      DiagnosticEventPayload,
      { type: "tool.execution.completed" | "tool.execution.error" }
    >,
    metadata: DiagnosticEventMetadata,
    { toolContent }: DiagnosticEventPrivateData,
  ) {
    const attrs = toolExecutionBaseAttrs(evt);
    if (evt.type === "tool.execution.error") {
      attrs["openclaw.errorCategory"] = normalizeDiagnosticValue(evt.errorCategory, "other");
    }
    runtime.toolExecutionDurationHistogram.record(evt.durationMs, attrs);
    if (!runtime.tracesEnabled) {
      return;
    }
    const spanAttrs: Record<string, string | number | boolean> = {
      ...attrs,
      ...runtime.paramsSummaryAttrs(evt.paramsSummary),
    };
    runtime.addRunAttrs(spanAttrs, evt);
    assignOtelToolIdentityAttributes(spanAttrs, evt);
    if (evt.type === "tool.execution.error") {
      spanAttrs["error.type"] = normalizeDiagnosticValue(evt.errorCategory, "other");
      if (evt.errorCode) {
        spanAttrs["openclaw.errorCode"] = normalizeDiagnosticValue(evt.errorCode, "other");
      }
    }
    assignOtelToolContentAttributes(spanAttrs, toolContent, runtime.captureContent);
    const tracked = runtime.takeTrackedTrustedSpan(evt, metadata);
    const span =
      tracked ??
      runtime.spanWithDuration("openclaw.tool.execution", spanAttrs, evt.durationMs, {
        parentContext: runtime.activeTrustedParentContext(evt, metadata),
        endTimeMs: toolTimestampMs(evt),
      });
    runtime.setSpanAttrs(span, spanAttrs);
    if (evt.type === "tool.execution.error") {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: redactSensitiveText(evt.errorCategory),
      });
    }
    runtime.completeTrackedLifecycleSpan(
      tracked &&
        (evt.toolSource === "mcp" || (evt.toolSource === "core" && evt.toolName === "exec"))
        ? runtime.trustedTraceContext(evt, metadata)
        : undefined,
      span,
      toolTimestampMs(evt),
    );
  }

  return {
    "diagnostic.gc"(evt, metadata) {
      if (!metadata.trusted && !isInternalDiagnosticEventMetadata(metadata)) {
        return;
      }
      runtime.gcDurationHistogram.record(
        evt.durationMs,
        {
          "openclaw.gc.kind": evt.kind ?? "unknown",
          "openclaw.gc.thread": evt.thread ?? "main",
          ...(evt.workerSlot === undefined ? {} : { "openclaw.gc.worker_slot": evt.workerSlot }),
        },
        ROOT_CONTEXT,
      );
    },
    "gateway.event_loop.sample"(evt, metadata) {
      if (!metadata.trusted && !isInternalDiagnosticEventMetadata(metadata)) {
        return;
      }
      runtime.gatewayEventLoopDelayMaxHistogram.record(evt.delayMaxMs, undefined, ROOT_CONTEXT);
      runtime.gatewayEventLoopObservedCounter.add(evt.intervalMs, undefined, ROOT_CONTEXT);
    },
    "skill.used"(evt, metadata) {
      if (!metadata.trusted) {
        return;
      }
      const attrs = {
        "openclaw.skill.name": normalizeDiagnosticValue(evt.skillName, "skill"),
        "openclaw.skill.source": normalizeDiagnosticValue(evt.skillSource),
        "openclaw.skill.activation": normalizeDiagnosticValue(evt.activation),
        ...(evt.agentId ? { "openclaw.agent": normalizeDiagnosticValue(evt.agentId) } : {}),
        ...(evt.toolName
          ? { "openclaw.toolName": normalizeDiagnosticValue(evt.toolName, "tool") }
          : {}),
      };
      runtime.skillUsedCounter.add(1, attrs);
      if (!runtime.tracesEnabled) {
        return;
      }
      const spanAttrs: Record<string, string | number | boolean> = {
        ...attrs,
        ...(evt.skillFingerprint ? { "openclaw.skill.fingerprint": evt.skillFingerprint } : {}),
      };
      runtime.addRunAttrs(spanAttrs, evt);
      const span = runtime.spanWithDuration("openclaw.skill.used", spanAttrs, 0, {
        parentContext: runtime.activeTrustedParentContext(evt, metadata),
        endTimeMs: evt.ts,
      });
      runtime.setSpanAttrs(span, spanAttrs);
      span.end(evt.ts);
    },
    "tool.execution.started"(evt, metadata) {
      if (!runtime.tracesEnabled || !metadata.trusted) {
        return;
      }
      if (runtime.getTrackedInternalOrTrustedSpan(evt, metadata)) {
        return;
      }
      const spanAttrs = {
        ...toolExecutionBaseAttrs(evt),
        ...runtime.paramsSummaryAttrs(evt.paramsSummary),
      };
      runtime.addRunAttrs(spanAttrs, evt);
      assignOtelToolIdentityAttributes(spanAttrs, evt);
      runtime.trackInternalOrTrustedSpan(
        evt,
        metadata,
        runtime.spanWithDuration("openclaw.tool.execution", spanAttrs, undefined, {
          parentContext: runtime.activeTrustedParentContext(evt, metadata),
          startTimeMs: toolTimestampMs(evt),
        }),
      );
    },
    "tool.execution.blocked"(evt, metadata) {
      runtime.toolExecutionBlockedCounter.add(1, {
        ...toolExecutionBaseAttrs(evt),
        "openclaw.deniedReason": normalizeDiagnosticValue(evt.deniedReason, "other"),
      });
      if (!runtime.tracesEnabled) {
        return;
      }
      const spanAttrs: Record<string, string | number | boolean> = {
        ...toolExecutionBaseAttrs(evt),
        ...runtime.paramsSummaryAttrs(evt.paramsSummary),
        "openclaw.outcome": "blocked",
        "openclaw.deniedReason": normalizeDiagnosticValue(evt.deniedReason, "other"),
      };
      runtime.addRunAttrs(spanAttrs, evt);
      assignOtelToolIdentityAttributes(spanAttrs, evt);
      const span =
        runtime.takeTrackedTrustedSpan(evt, metadata) ??
        runtime.spanWithDuration("openclaw.tool.execution", spanAttrs, 0, {
          parentContext: runtime.activeTrustedParentContext(evt, metadata),
          endTimeMs: toolTimestampMs(evt),
        });
      runtime.setSpanAttrs(span, spanAttrs);
      span.end(toolTimestampMs(evt));
    },
    "payload.large"(evt) {
      const attrs = {
        "openclaw.payload.action": evt.action,
        "openclaw.payload.surface": normalizeDiagnosticValue(evt.surface, "unknown"),
        "openclaw.channel": normalizeDiagnosticValue(evt.channel, "none"),
        "openclaw.plugin": normalizeDiagnosticValue(evt.pluginId, "none"),
        "openclaw.reason": normalizeDiagnosticValue(evt.reason, "none"),
      };
      runtime.payloadLargeCounter.add(1, attrs);
      const bytes = asPositiveFiniteNumber(evt.bytes);
      if (bytes !== undefined) {
        runtime.payloadLargeBytesHistogram.record(bytes, attrs);
      }
    },
    "exec.process.completed"(evt, metadata) {
      const attrs: Record<string, string | number> = {
        "openclaw.exec.target": evt.target,
        "openclaw.exec.mode": evt.mode,
        "openclaw.outcome": evt.outcome,
      };
      if (evt.failureKind) {
        attrs["openclaw.failureKind"] = evt.failureKind;
      }
      if (!isInternalDiagnosticEventMetadata(metadata)) {
        runtime.execProcessDurationHistogram.record(evt.durationMs, attrs);
      }
      if (!runtime.tracesEnabled) {
        return;
      }

      const spanAttrs: Record<string, string | number | boolean> = {
        ...attrs,
        "openclaw.exec.command_length": evt.commandLength,
      };
      if (typeof evt.exitCode === "number") {
        spanAttrs["openclaw.exec.exit_code"] = evt.exitCode;
      }
      if (evt.exitSignal) {
        spanAttrs["openclaw.exec.exit_signal"] = normalizeDiagnosticValue(evt.exitSignal, "other");
      }
      if (evt.timedOut !== undefined) {
        spanAttrs["openclaw.exec.timed_out"] = evt.timedOut;
      }

      const parentContext = runtime.exportedInternalOrTrustedContext(evt, metadata, ROOT_CONTEXT);
      if (parentContext === ROOT_CONTEXT) {
        spanAttrs["openclaw.exec.root"] = true;
      }
      const span = runtime.spanWithDuration("openclaw.exec", spanAttrs, evt.durationMs, {
        parentContext,
        endTimeMs: evt.ts,
      });
      if (evt.outcome === "failed") {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          ...(evt.failureKind ? { message: evt.failureKind } : {}),
        });
      }
      span.end(evt.ts);
    },
    "diagnostic.heartbeat"(evt) {
      runtime.queueDepthHistogram.record(evt.queued, { "openclaw.channel": "heartbeat" });
    },
    "diagnostic.liveness.warning"(evt) {
      const reason = evt.reasons.join(":");
      const attrs = {
        "openclaw.liveness.reason": normalizeDiagnosticValue(reason, "unknown"),
      };
      runtime.livenessWarningCounter.add(1, attrs);
      runtime.queueDepthHistogram.record(evt.queued, { "openclaw.channel": "liveness" });
      for (const [histogram, value] of [
        [runtime.livenessEventLoopDelayP99Histogram, evt.eventLoopDelayP99Ms],
        [runtime.livenessEventLoopDelayMaxHistogram, evt.eventLoopDelayMaxMs],
        [runtime.livenessEventLoopUtilizationHistogram, evt.eventLoopUtilization],
        [runtime.livenessCpuCoreRatioHistogram, evt.cpuCoreRatio],
      ] as const) {
        if (value !== undefined) {
          histogram.record(value, attrs);
        }
      }
      if (!runtime.tracesEnabled) {
        return;
      }
      const spanAttrs: Record<string, string | number> = {
        ...attrs,
        "openclaw.liveness.active": evt.active,
        "openclaw.liveness.waiting": evt.waiting,
        "openclaw.liveness.queued": evt.queued,
        "openclaw.liveness.interval_ms": evt.intervalMs,
      };
      assignOptionalNumberAttrs(spanAttrs, "openclaw.liveness.", {
        event_loop_delay_p99_ms: evt.eventLoopDelayP99Ms,
        event_loop_delay_max_ms: evt.eventLoopDelayMaxMs,
        event_loop_utilization: evt.eventLoopUtilization,
        cpu_user_ms: evt.cpuUserMs,
        cpu_system_ms: evt.cpuSystemMs,
        cpu_total_ms: evt.cpuTotalMs,
        cpu_core_ratio: evt.cpuCoreRatio,
      });
      const span = runtime.spanWithDuration("openclaw.liveness.warning", spanAttrs, 0, {
        endTimeMs: evt.ts,
      });
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: reason,
      });
      span.end(evt.ts);
    },
    "diagnostic.phase.completed"(evt, metadata, { postgres, retainPostgres }) {
      if (
        !runtime.tracesEnabled ||
        (typeof evt.details?.intervals === "number" && evt.details.intervalsTruncated !== true)
      ) {
        return;
      }
      const spanAttrs: Record<string, string | number> = {
        "openclaw.phase": normalizeDiagnosticValue(evt.name, "unknown"),
      };
      assignOptionalNumberAttrs(spanAttrs, "openclaw.phase.", {
        cpu_user_ms: evt.cpuUserMs,
        cpu_system_ms: evt.cpuSystemMs,
        cpu_total_ms: evt.cpuTotalMs,
        cpu_core_ratio: evt.cpuCoreRatio,
      });
      const { root, linkTraceId, linkSpanId, ...details } = evt.details ?? {};
      for (const [key, value] of Object.entries(details)) {
        if (!runtime.captureContent && isOtelIdentityDetailKey(key)) {
          continue;
        }
        spanAttrs[`openclaw.phase.detail.${key}`] =
          typeof value === "boolean" ? String(value) : value;
      }
      const endTimeMs = evt.endedAt ?? evt.ts;
      const traceContext = metadata.trusted
        ? runtime.internalOrTrustedTraceContext(evt, metadata)
        : undefined;
      if (
        metadata.trusted &&
        postgres &&
        (evt.name === "session.history.read" || evt.name === "state.read") &&
        evt.durationMs !== undefined
      ) {
        const { durationMs } = evt;
        const attrs = {
          "openclaw.sqlite.kind": "read",
          "openclaw.sqlite.request_class":
            evt.name === "state.read" ? "state-read" : "history-page",
        };
        assignOptionalNumberAttrs(attrs, "openclaw.postgresql.", {
          statement_ms: postgres.statementMs,
          bridge_ms: postgres.bridgeMs,
          round_trips: postgres.roundTrips,
        });
        dispatchSpans.recordPostgres(traceContext, postgres, retainPostgres, (batch) =>
          recordDatabaseRequest(runtime, attrs, durationMs, endTimeMs, batch),
        );
      }
      if (traceContext && root === true) {
        const span = runtime.spanWithDuration(
          "openclaw.diagnostic.phase",
          spanAttrs,
          evt.durationMs,
          { endTimeMs, parentContext: ROOT_CONTEXT },
        );
        runtime.completeTrackedLifecycleSpan(traceContext, span, endTimeMs);
        return;
      }
      const linkedContext =
        metadata.trusted && typeof linkTraceId === "string" && typeof linkSpanId === "string"
          ? runtime.exportedSpanContextForDiagnosticTraceContext({
              traceId: linkTraceId,
              spanId: linkSpanId,
            })
          : undefined;
      // Phases measured after acknowledgement belong to the run, never the request's dispatch.
      // Known gap: a steer settlement with no run context of its own exports as a root span
      // (or under a supplied upstream parent).
      const stage = evt.details?.stage;
      const postAck = stage === "startup" || stage === "steer" || stage === "queued";
      const span = runtime.spanWithDuration(
        "openclaw.diagnostic.phase",
        spanAttrs,
        evt.durationMs,
        {
          endTimeMs,
          ...(linkedContext ? { links: [{ context: linkedContext }] } : {}),
          ...(metadata.trusted
            ? {
                parentContext:
                  (postAck
                    ? undefined
                    : dispatchSpans.parentContext(
                        runtime.internalOrTrustedTraceContext(evt, metadata),
                      )) ?? runtime.resolvedParentContext(evt, metadata),
              }
            : {}),
        },
      );
      span.end(endTimeMs);
    },
    "telemetry.exporter"(evt, metadata) {
      if (!metadata.trusted) {
        return;
      }
      runtime.telemetryExporterCounter.add(1, {
        "openclaw.exporter": normalizeDiagnosticValue(evt.exporter, "unknown"),
        "openclaw.signal": evt.signal,
        "openclaw.status": evt.status,
        ...(evt.reason ? { "openclaw.reason": evt.reason } : {}),
        ...(evt.errorCategory
          ? { "openclaw.errorCategory": normalizeDiagnosticValue(evt.errorCategory, "other") }
          : {}),
      });
    },
    "tool.execution.completed": recordToolExecutionFinished,
    "tool.execution.error": recordToolExecutionFinished,
  } satisfies DiagnosticHandlers;
}
