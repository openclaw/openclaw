import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { normalizeDiagnosticValue } from "openclaw/plugin-sdk/diagnostic-runtime";
import type {
  DiagnosticEventMetadata,
  DiagnosticEventPrivateData,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import {
  asNonNegativeFiniteNumber,
  asPositiveFiniteNumber,
} from "openclaw/plugin-sdk/number-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import { redactOtelAttributes } from "./service-attributes.js";
import type { DiagnosticHandlers } from "./service-events.js";
import {
  addUpstreamRequestIdSpanEvent,
  assignGenAiModelCallAttrs,
  assignModelCallPromptStatsAttrs,
  assignPositiveNumberAttr,
  assignModelCallUsageAttrs,
  assignModelResponseUsageAttrs,
  genAiOperationName,
  modelCallSpanName,
} from "./service-genai-attributes.js";
import { assignOtelModelContentAttributes } from "./service-genai-content.js";
import type { DiagnosticsRecorderRuntime } from "./service-recorder-runtime.js";
import type { ModelCallLifecycleDiagnosticEvent } from "./service-types.js";

export function createModelRecorders(runtime: DiagnosticsRecorderRuntime) {
  function recordModelCallFinished(
    evt: ModelCallLifecycleDiagnosticEvent,
    metadata: DiagnosticEventMetadata,
    { modelContent, modelServerAddress }: DiagnosticEventPrivateData,
  ) {
    const errorType =
      evt.type === "model.call.error"
        ? normalizeDiagnosticValue(evt.errorCategory, "other")
        : undefined;
    const metricAttrs = {
      "openclaw.provider": evt.provider,
      "openclaw.model": evt.model,
      "openclaw.api": normalizeDiagnosticValue(evt.api),
      "openclaw.transport": normalizeDiagnosticValue(evt.transport),
      "openclaw.model_call.observation_unit": evt.observationUnit ?? "request",
      ...(errorType !== undefined ? { "openclaw.errorCategory": errorType } : {}),
      ...(evt.type === "model.call.error" && evt.failureKind
        ? { "openclaw.failureKind": normalizeDiagnosticValue(evt.failureKind, "other") }
        : {}),
    };
    runtime.modelCallDurationHistogram.record(evt.durationMs, metricAttrs);
    for (const [histogram, value] of [
      [runtime.modelCallRequestBytesHistogram, evt.requestPayloadBytes],
      [runtime.modelCallResponseBytesHistogram, evt.responseStreamBytes],
      [runtime.modelCallTimeToFirstByteHistogram, evt.timeToFirstByteMs],
    ] as const) {
      const normalized = asPositiveFiniteNumber(value);
      if (normalized !== undefined) {
        histogram.record(normalized, metricAttrs);
      }
    }
    runtime.genAiOperationDurationHistogram.record(evt.durationMs / 1000, {
      "gen_ai.operation.name": genAiOperationName(evt.api, evt.observationUnit),
      "gen_ai.provider.name": normalizeDiagnosticValue(evt.provider),
      "gen_ai.request.model": normalizeDiagnosticValue(evt.model),
      ...(errorType ? { "error.type": errorType } : {}),
    });
    if (!runtime.tracesEnabled) {
      return;
    }
    const spanAttrs: Record<string, string | number | boolean> = {
      "openclaw.provider": evt.provider,
      "openclaw.model": evt.model,
      ...(errorType !== undefined
        ? { "openclaw.errorCategory": errorType, "error.type": errorType }
        : {}),
    };
    runtime.addRunAttrs(spanAttrs, evt);
    if (evt.type === "model.call.error" && evt.failureKind) {
      spanAttrs["openclaw.failureKind"] = normalizeDiagnosticValue(evt.failureKind, "other");
    }
    assignGenAiModelCallAttrs(spanAttrs, evt);
    if (evt.api) {
      spanAttrs["openclaw.api"] = evt.api;
    }
    if (evt.transport) {
      spanAttrs["openclaw.transport"] = evt.transport;
    }
    for (const [key, value] of [
      ["openclaw.model_call.request_bytes", evt.requestPayloadBytes],
      ["openclaw.model_call.response_bytes", evt.responseStreamBytes],
      ["openclaw.model_call.time_to_first_byte_ms", evt.timeToFirstByteMs],
    ] as const) {
      assignPositiveNumberAttr(spanAttrs, key, value);
    }
    if (evt.observationUnit !== "turn") {
      if (runtime.captureModelServerAddress && metadata.trusted && modelServerAddress) {
        spanAttrs["server.address"] = modelServerAddress;
      }
      for (const [key, value] of [
        ["openclaw.model_call.time_to_first_token_ms", evt.timeToFirstTokenMs],
        ["openclaw.model_call.time_to_first_text_delta_ms", evt.timeToFirstTextDeltaMs],
        [
          "openclaw.model_call.time_to_first_token_upper_bound_ms",
          evt.timeToFirstTokenUpperBoundMs,
        ],
        ["openclaw.model_call.generation_duration_ms", evt.generationDurationMs],
        ["openclaw.model_call.provider_processing_ms", evt.providerProcessingMs],
        ["openclaw.model_call.provider_wait_estimate_ms", evt.providerWaitEstimateMs],
      ] as const) {
        const ms = asNonNegativeFiniteNumber(value);
        if (ms !== undefined) {
          spanAttrs[key] = ms;
        }
      }
    }
    assignModelCallPromptStatsAttrs(spanAttrs, evt);
    assignModelCallUsageAttrs(spanAttrs, evt);
    assignOtelModelContentAttributes(spanAttrs, modelContent, runtime.captureContent);
    const span =
      runtime.takeTrackedTrustedSpan(evt, metadata) ??
      runtime.spanWithDuration(modelCallSpanName(evt), spanAttrs, evt.durationMs, {
        kind: SpanKind.CLIENT,
        parentContext: runtime.activeTrustedParentContext(evt, metadata),
        endTimeMs: evt.ts,
      });
    runtime.setSpanAttrs(span, spanAttrs);
    if (metadata.trusted && evt.observationUnit !== "turn" && evt.retryEvents) {
      for (const event of evt.retryEvents) {
        if (event.kind === "backoff") {
          span.addEvent(
            "openclaw.model.backoff",
            { "openclaw.backoff.delay_ms": event.delayMs },
            event.timestamp,
          );
        } else {
          span.addEvent(
            "openclaw.model.retry",
            { "http.response.status_code": event.status },
            event.timestamp,
          );
        }
      }
    }
    addUpstreamRequestIdSpanEvent(span, evt.upstreamRequestIdHash);
    if (evt.type === "model.call.error") {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: redactSensitiveText(evt.errorCategory),
      });
    }
    span.end(evt.ts);
  }

  return {
    "model.response.observed"(evt, metadata) {
      if (!runtime.tracesEnabled || !metadata.trusted) {
        return;
      }
      const span = runtime.getTrackedInternalOrTrustedSpan(evt, metadata);
      if (!span) {
        return;
      }
      const attrs: Record<string, string | number | boolean> = {
        "openclaw.upstreamRequestIdHash": evt.upstreamRequestIdHash,
        "openclaw.model_response.timestamp_source": evt.timestampSource,
        "openclaw.model_response.usage_source": evt.usageSource,
        "openclaw.model_response.usage_scope": evt.usageScope,
      };
      assignModelResponseUsageAttrs(attrs, evt);
      span.addEvent("openclaw.model.response.observed", redactOtelAttributes(attrs), evt.ts);
    },
    "model.call.started"(evt, metadata) {
      if (!runtime.tracesEnabled || !metadata.trusted) {
        return;
      }
      if (runtime.getTrackedInternalOrTrustedSpan(evt, metadata)) {
        return;
      }
      const spanAttrs: Record<string, string | number | boolean> = {
        "openclaw.provider": evt.provider,
        "openclaw.model": evt.model,
      };
      runtime.addRunAttrs(spanAttrs, evt);
      assignGenAiModelCallAttrs(spanAttrs, evt);
      if (evt.api) {
        spanAttrs["openclaw.api"] = evt.api;
      }
      if (evt.transport) {
        spanAttrs["openclaw.transport"] = evt.transport;
      }
      assignModelCallPromptStatsAttrs(spanAttrs, evt);
      runtime.trackInternalOrTrustedSpan(
        evt,
        metadata,
        runtime.spanWithDuration(modelCallSpanName(evt), spanAttrs, undefined, {
          kind: SpanKind.CLIENT,
          parentContext: runtime.activeTrustedParentContext(evt, metadata),
          startTimeMs: evt.ts,
        }),
      );
    },
    "model.call.completed": recordModelCallFinished,
    "model.call.error": recordModelCallFinished,
  } satisfies DiagnosticHandlers;
}
