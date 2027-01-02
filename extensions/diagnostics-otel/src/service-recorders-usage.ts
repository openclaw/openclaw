import { ROOT_CONTEXT, SpanStatusCode, trace } from "@opentelemetry/api";
import { normalizeDiagnosticValue } from "openclaw/plugin-sdk/diagnostic-runtime";
import type {
  DiagnosticEventMetadata,
  DiagnosticEventPayload,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import { cronJobSpanAttributes } from "./service-attributes.js";
import { assignOtelContentAttr } from "./service-content-normalization.js";
import type { DiagnosticHandlers, OtelDiagnosticEventPrivateData } from "./service-events.js";
import {
  assignGenAiSpanIdentityAttrs,
  assignPositiveNumberAttr,
} from "./service-genai-attributes.js";
import type { DiagnosticsRecorderRuntime } from "./service-recorder-runtime.js";
import type { MessageDeliveryDiagnosticEvent } from "./service-types.js";

export function createUsageRecorders(runtime: DiagnosticsRecorderRuntime) {
  function messageParent(
    evt: Extract<
      DiagnosticEventPayload,
      { type: "message.queued" | "message.dispatch.started" | "message.processed" }
    >,
    metadata: DiagnosticEventMetadata,
    { onGroupEnd, processingStartedAtMs }: OtelDiagnosticEventPrivateData,
  ) {
    if (!metadata.internal || !onGroupEnd) {
      return runtime.resolvedParentContext(evt, metadata);
    }
    const parent = runtime.resolvedParentContext(evt, metadata);
    if (parent && trace.getSpanContext(parent)) {
      return parent;
    }
    let group = runtime.activeMessageGroups.get(onGroupEnd);
    if (!group) {
      group = runtime.spanWithDuration(
        "openclaw.message.group",
        {
          "openclaw.channel": normalizeDiagnosticValue(evt.channel),
        },
        undefined,
        { parentContext: parent, startTimeMs: processingStartedAtMs ?? evt.ts },
      );
      const owned = group;
      onGroupEnd(() => {
        if (runtime.activeMessageGroups.delete(onGroupEnd)) {
          owned.end();
        }
      });
      runtime.activeMessageGroups.set(onGroupEnd, group);
    }
    return trace.setSpanContext(ROOT_CONTEXT, group.spanContext());
  }

  function startMessageSpan(
    evt: Extract<DiagnosticEventPayload, { type: "message.queued" | "message.dispatch.started" }>,
    metadata: DiagnosticEventMetadata,
    attrs: Record<string, string>,
    privateData: OtelDiagnosticEventPrivateData,
  ) {
    if (!runtime.tracesEnabled) {
      return;
    }
    const scope = runtime.internalOrTrustedTraceContext(evt, metadata);
    const id = scope?.spanId;
    if (!id || runtime.activeTrustedSpans.has(id)) {
      return;
    }
    const span = runtime.trackInternalOrTrustedSpan(
      evt,
      metadata,
      runtime.spanWithDuration("openclaw.message.processed", attrs, undefined, {
        parentContext: messageParent(evt, metadata, privateData),
        startTimeMs: privateData.processingStartedAtMs ?? evt.ts,
      }),
    );
    if (metadata.internal && evt.type === "message.queued") {
      privateData.onDispatchEnd?.((outcome) => {
        if (runtime.activeTrustedSpans.get(id) !== span) {
          return;
        }
        if (outcome) {
          runtime.setSpanAttrs(span, { "openclaw.outcome": outcome });
        }
        if (outcome === "error") {
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        runtime.completeTurnSpan(scope, span, Date.now(), metadata);
      });
    }
  }

  const messageDeliveryAttrs = (evt: MessageDeliveryDiagnosticEvent): Record<string, string> => ({
    "openclaw.channel": normalizeDiagnosticValue(evt.channel),
    "openclaw.delivery.kind": normalizeDiagnosticValue(evt.deliveryKind, "other"),
  });

  function recordMessageDeliveryFinished(
    evt: Extract<
      DiagnosticEventPayload,
      { type: "message.delivery.completed" | "message.delivery.error" }
    >,
    metadata: DiagnosticEventMetadata,
    privateData: OtelDiagnosticEventPrivateData,
  ) {
    const attrs = {
      ...messageDeliveryAttrs(evt),
      "openclaw.outcome": evt.type === "message.delivery.error" ? "error" : "completed",
      ...(evt.type === "message.delivery.error"
        ? { "openclaw.errorCategory": normalizeDiagnosticValue(evt.errorCategory, "other") }
        : {}),
    };
    runtime.messageDeliveryDurationHistogram.record(evt.durationMs, attrs);
    if (!runtime.tracesEnabled) {
      return;
    }
    const span = runtime.spanWithDuration(
      "openclaw.message.delivery",
      {
        ...attrs,
        ...(evt.type === "message.delivery.completed"
          ? { "openclaw.delivery.result_count": evt.resultCount }
          : {}),
      },
      evt.durationMs,
      {
        parentContext: runtime.activeInternalOrTrustedContext(
          evt,
          metadata,
          privateData.localDeliveryScope,
        ),
        endTimeMs: evt.ts,
      },
    );
    if (evt.type === "message.delivery.error") {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: redactSensitiveText(evt.errorCategory),
      });
    } else if (evt.resultCount > 0) {
      span.setStatus({ code: SpanStatusCode.OK });
    }
    span.end(evt.ts);
  }

  return {
    "model.usage"(evt, metadata, { hostPluginId }) {
      const attrs = {
        "openclaw.channel": evt.channel ?? "unknown",
        "openclaw.agent": normalizeDiagnosticValue(evt.agentId),
        "openclaw.provider": evt.provider ?? "unknown",
        "openclaw.model": evt.model ?? "unknown",
        ...(evt.purpose ? { "openclaw.purpose": evt.purpose } : {}),
        ...(evt.runtimeKind ? { "openclaw.runtime.kind": evt.runtimeKind } : {}),
      };
      const genAiAttrs: Record<string, string> = {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": normalizeDiagnosticValue(evt.provider),
        "gen_ai.request.model": normalizeDiagnosticValue(evt.model),
      };

      const unavailable = evt.usageReport?.state === "unavailable";
      const usage: typeof evt.usage = unavailable ? {} : evt.usage;
      // GenAI input tokens include cached prompt tokens on both the span and the metric.
      const genAiInputTokens = unavailable
        ? undefined
        : (usage.promptTokens ??
          (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0));
      for (const [tokenType, field] of [
        ["input", "input"],
        ["output", "output"],
        ["cache_read", "cacheRead"],
        ["cache_write", "cacheWrite"],
        ["prompt", "promptTokens"],
        ["total", "total"],
      ] as const) {
        const amount = usage[field];
        if (!amount) {
          continue;
        }
        runtime.tokensCounter.add(amount, { ...attrs, "openclaw.token": tokenType });
      }
      for (const [tokenType, amount] of [
        ["input", genAiInputTokens],
        ["output", usage.output],
      ] as const) {
        if (amount) {
          runtime.genAiTokenUsageHistogram.record(amount, {
            ...genAiAttrs,
            "gen_ai.token.type": tokenType,
          });
        }
      }

      if (!unavailable && evt.costUsd) {
        runtime.costCounter.add(evt.costUsd, attrs);
      }
      if (evt.durationMs) {
        runtime.durationHistogram.record(evt.durationMs, attrs);
      }
      for (const kind of ["limit", "used"] as const) {
        const amount = evt.context?.[kind];
        if (amount) {
          runtime.contextHistogram.record(amount, { ...attrs, "openclaw.context": kind });
        }
      }

      if (!runtime.tracesEnabled) {
        return;
      }
      const spanAttrs: Record<string, string | number> = {
        ...attrs,
        ...(evt.usageReport ? { "openclaw.usage.state": evt.usageReport.state } : {}),
        ...(!unavailable
          ? {
              "openclaw.tokens.input": usage.input ?? 0,
              "openclaw.tokens.output": usage.output ?? 0,
              "openclaw.tokens.cache_read": usage.cacheRead ?? 0,
              "openclaw.tokens.cache_write": usage.cacheWrite ?? 0,
              "openclaw.tokens.total": usage.total ?? 0,
            }
          : {}),
      };
      if (metadata.trusted && metadata.internal && hostPluginId) {
        spanAttrs["openclaw.plugin"] = normalizeDiagnosticValue(hostPluginId);
      }
      assignGenAiSpanIdentityAttrs(spanAttrs, evt);
      runtime.addRunAttrs(spanAttrs, evt);
      assignPositiveNumberAttr(spanAttrs, "gen_ai.usage.input_tokens", genAiInputTokens);
      assignPositiveNumberAttr(spanAttrs, "gen_ai.usage.output_tokens", usage.output);
      assignPositiveNumberAttr(spanAttrs, "gen_ai.usage.cache_read.input_tokens", usage.cacheRead);
      assignPositiveNumberAttr(
        spanAttrs,
        "gen_ai.usage.cache_creation.input_tokens",
        usage.cacheWrite,
      );

      const span = runtime.spanWithDuration("openclaw.model.usage", spanAttrs, evt.durationMs, {
        parentContext: runtime.activeTrustedParentContext(evt, metadata),
        endTimeMs: evt.ts,
      });
      span.end(evt.ts);
    },
    "webhook.received"(evt) {
      const attrs = {
        "openclaw.channel": evt.channel ?? "unknown",
        "openclaw.webhook": evt.updateType ?? "unknown",
      };
      runtime.webhookReceivedCounter.add(1, attrs);
    },
    "webhook.processed"(evt) {
      const attrs = {
        "openclaw.channel": normalizeDiagnosticValue(evt.channel),
        "openclaw.webhook": normalizeDiagnosticValue(evt.updateType),
      };
      if (typeof evt.durationMs === "number") {
        runtime.webhookDurationHistogram.record(evt.durationMs, attrs);
      }
      if (!runtime.tracesEnabled) {
        return;
      }
      const spanAttrs: Record<string, string | number> = { ...attrs };
      const span = runtime.spanWithDuration(
        "openclaw.webhook.processed",
        spanAttrs,
        evt.durationMs,
      );
      span.end();
    },
    "webhook.error"(evt) {
      const attrs = {
        "openclaw.channel": normalizeDiagnosticValue(evt.channel),
        "openclaw.webhook": normalizeDiagnosticValue(evt.updateType),
      };
      runtime.webhookErrorCounter.add(1, attrs);
      if (!runtime.tracesEnabled) {
        return;
      }
      const redactedError = redactSensitiveText(evt.error);
      const spanAttrs: Record<string, string | number> = {
        ...attrs,
        "openclaw.error": redactedError,
      };
      const span = runtime.tracer.startSpan("openclaw.webhook.error", {
        attributes: spanAttrs,
      });
      span.setStatus({ code: SpanStatusCode.ERROR, message: redactedError });
      span.end();
    },
    "message.queued"(evt, metadata, privateData) {
      const attrs = {
        "openclaw.channel": normalizeDiagnosticValue(evt.channel),
        "openclaw.source": normalizeDiagnosticValue(evt.source),
      };
      runtime.messageQueuedCounter.add(1, attrs);
      if (typeof evt.queueDepth === "number") {
        runtime.queueDepthHistogram.record(evt.queueDepth, attrs);
      }
      if (metadata.internal && evt.source === "dispatch" && privateData.onDispatchEnd) {
        startMessageSpan(evt, metadata, attrs, privateData);
      }
    },
    "message.received"(evt) {
      runtime.messageReceivedCounter.add(1, {
        "openclaw.channel": normalizeDiagnosticValue(evt.channel),
        "openclaw.source": normalizeDiagnosticValue(evt.source),
      });
    },
    "message.dispatch.started"(evt, metadata, privateData) {
      const attrs = {
        "openclaw.channel": normalizeDiagnosticValue(evt.channel),
        "openclaw.source": normalizeDiagnosticValue(evt.source),
      };
      runtime.messageDispatchStartedCounter.add(1, attrs);
      startMessageSpan(evt, metadata, attrs, privateData);
    },
    "message.dispatch.completed"(evt) {
      const attrs = {
        "openclaw.channel": normalizeDiagnosticValue(evt.channel),
        "openclaw.outcome": evt.outcome,
        "openclaw.reason": normalizeDiagnosticValue(evt.reason, "none"),
        "openclaw.source": normalizeDiagnosticValue(evt.source),
      };
      runtime.messageDispatchCompletedCounter.add(1, attrs);
      runtime.messageDispatchDurationHistogram.record(evt.durationMs, attrs);
    },
    "message.processed"(evt, metadata, privateData) {
      const attrs = {
        "openclaw.channel": normalizeDiagnosticValue(evt.channel),
        "openclaw.outcome": evt.outcome ?? "unknown",
      };
      runtime.messageProcessedCounter.add(1, attrs);
      if (typeof evt.durationMs === "number") {
        runtime.messageDurationHistogram.record(evt.durationMs, attrs);
      }
      if (!runtime.tracesEnabled) {
        return;
      }
      const spanAttrs: Record<string, string | number> = {
        ...attrs,
        ...cronJobSpanAttributes(privateData.cronJob),
      };
      runtime.addRunAttrs(spanAttrs, evt);
      if (evt.reason) {
        spanAttrs["openclaw.reason"] = normalizeDiagnosticValue(evt.reason, "unknown");
      }
      if (runtime.captureContent) {
        assignOtelContentAttr(spanAttrs, "input.value", privateData.messageContent?.userPrompt);
        assignOtelContentAttr(spanAttrs, "output.value", privateData.messageContent?.finalResponse);
      }
      const trackedSpan = runtime.getTrackedInternalOrTrustedSpan(evt, metadata);
      const span =
        trackedSpan ??
        runtime.spanWithDuration("openclaw.message.processed", spanAttrs, evt.durationMs, {
          parentContext: messageParent(evt, metadata, privateData),
          endTimeMs: evt.ts,
        });
      runtime.setSpanAttrs(span, spanAttrs);
      if (evt.outcome === "error" && evt.error) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: redactSensitiveText(evt.error) });
      }
      runtime.completeTurnSpan(
        runtime.internalOrTrustedTraceContext(evt, metadata),
        span,
        evt.ts,
        metadata,
      );
    },
    "message.delivery.started"(evt) {
      runtime.messageDeliveryStartedCounter.add(1, messageDeliveryAttrs(evt));
    },
    "run.started"(evt, metadata) {
      if (!runtime.tracesEnabled || !metadata.trusted) {
        return;
      }
      const spanAttrs: Record<string, string | number | boolean> = {};
      runtime.addRunAttrs(spanAttrs, evt);
      const span = runtime.trackInternalOrTrustedSpan(
        evt,
        metadata,
        runtime.spanWithDuration("openclaw.run", spanAttrs, undefined, {
          parentContext: runtime.activeTrustedParentContext(evt, metadata),
          startTimeMs: evt.ts,
        }),
      );
      const parentSpanId = runtime.trustedTraceContext(evt, metadata)?.parentSpanId;
      if (parentSpanId && !runtime.activeTrustedSpans.has(parentSpanId)) {
        const owner = evt.runId;
        runtime.activeTrustedSpanAliases.set(runtime.trustedSpanAliasKey(parentSpanId, owner), {
          span,
          spanId: parentSpanId,
          owner,
        });
      }
    },
    "message.delivery.completed": recordMessageDeliveryFinished,
    "message.delivery.error": recordMessageDeliveryFinished,
  } satisfies DiagnosticHandlers;
}
