import {
  context as otelContextApi,
  isSpanContextValid,
  trace,
  type Link,
  type SpanContext,
  type SpanKind,
  type Tracer,
} from "@opentelemetry/api";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import {
  normalizeDiagnosticTraceContext,
  normalizeDiagnosticValue,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import type {
  DiagnosticEventMetadata,
  DiagnosticEventPayload,
  DiagnosticTraceContext,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { redactOtelAttributes } from "./service-attributes.js";
import { MAX_RETAINED_TRUSTED_SPAN_CONTEXTS } from "./service-constants.js";
import { contextForTraceContext, normalizedTrustedTraceContext } from "./service-trace-context.js";

export function createDiagnosticsTraceRuntime(
  tracer: Tracer,
  runtimeOptions: { captureContent?: boolean } = {},
) {
  const activeTrustedSpans = new Map<string, ReturnType<typeof tracer.startSpan>>();
  const activeTrustedSpanAliases = new Map<
    string,
    { span: ReturnType<typeof tracer.startSpan>; spanId: string; owner: string }
  >();
  const retainedTrustedSpanContexts = new Map<string, SpanContext>();
  // Keyed by OpenClaw's diagnostic trace id, which can differ from the OTEL
  // trace id allocated for an otherwise unparented root span.
  // The capacity-evicted `retainedTrustedSpanContexts` replaced the earlier
  // timer-drained retention, so only this trace-id alias survives.
  const trustedSpanContextsByTraceId = new Map<string, SpanContext>();
  const stopActiveTrustedSpans = () => {
    const stopAt = Date.now();
    retainedTrustedSpanContexts.clear();
    trustedSpanContextsByTraceId.clear();
    for (const span of new Set([
      ...activeTrustedSpans.values(),
      ...Array.from(activeTrustedSpanAliases.values(), (entry) => entry.span),
    ])) {
      span.end(stopAt);
    }
    activeTrustedSpans.clear();
    activeTrustedSpanAliases.clear();
  };
  const spanWithDuration = (
    name: string,
    attributes: Record<string, string | number | boolean>,
    durationMs?: number,
    options: {
      parentContext?: ReturnType<typeof contextForTraceContext> | null;
      endTimeMs?: number;
      kind?: SpanKind;
      startTimeMs?: number;
      links?: Link[];
    } = {},
  ) => {
    const endTimeMs = options.endTimeMs ?? Date.now();
    const startTime =
      typeof options.startTimeMs === "number"
        ? options.startTimeMs
        : typeof durationMs === "number" && durationMs >= 0
          ? endTimeMs - durationMs
          : undefined;
    return tracer.startSpan(
      name,
      {
        attributes: redactOtelAttributes(attributes),
        ...(options.kind !== undefined ? { kind: options.kind } : {}),
        ...(startTime !== undefined ? { startTime } : {}),
        ...(options.links?.length ? { links: options.links } : {}),
      },
      options.parentContext ?? undefined,
    );
  };
  const trustedTraceContext = (evt: DiagnosticEventPayload, metadata: DiagnosticEventMetadata) =>
    metadata.trusted ? normalizeDiagnosticTraceContext(evt.trace) : undefined;
  const internalOrTrustedTraceContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) =>
    metadata.internal
      ? normalizeDiagnosticTraceContext(evt.trace)
      : normalizedTrustedTraceContext(evt, metadata);
  const trustedSpanAliasOwner = (evt: DiagnosticEventPayload): string | undefined =>
    "runId" in evt ? evt.runId || undefined : undefined;
  const trustedSpanAliasKey = (spanId: string, owner: string) => `${spanId}:run:${owner}`;
  const retainedTrustedSpanContextKey = (traceId: string, spanId: string, owner?: string) =>
    `${traceId}:${owner ? trustedSpanAliasKey(spanId, owner) : spanId}`;
  const retainedTrustedSpanContext = (
    traceContext: DiagnosticTraceContext | undefined,
    spanId: string | undefined,
    owner?: string,
  ) => {
    if (!traceContext?.traceId || !spanId) {
      return undefined;
    }
    return (
      (owner
        ? retainedTrustedSpanContexts.get(
            retainedTrustedSpanContextKey(traceContext.traceId, spanId, owner),
          )
        : undefined) ??
      retainedTrustedSpanContexts.get(retainedTrustedSpanContextKey(traceContext.traceId, spanId))
    );
  };
  const activeTrustedSpanAlias = (spanId: string, owner: string | undefined) => {
    if (!owner) {
      return undefined;
    }
    return activeTrustedSpanAliases.get(trustedSpanAliasKey(spanId, owner))?.span;
  };
  const firstTrustedSpanContextForTraceId = (traceId: string): SpanContext | undefined =>
    trustedSpanContextsByTraceId.get(traceId);
  const rememberTrustedRootSpanContext = (
    traceContext: DiagnosticTraceContext | undefined,
    span: ReturnType<typeof tracer.startSpan>,
  ): void => {
    if (!traceContext || traceContext.parentSpanId) {
      return;
    }
    const spanContext = span.spanContext();
    if (!spanContext.traceId || trustedSpanContextsByTraceId.has(traceContext.traceId)) {
      return;
    }
    trustedSpanContextsByTraceId.set(traceContext.traceId, spanContext);
  };
  const internalOrTrustedParentContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const traceContext = internalOrTrustedTraceContext(evt, metadata);
    const parentSpanId = traceContext?.parentSpanId ?? traceContext?.spanId;
    if (!traceContext || !parentSpanId) {
      return undefined;
    }
    return contextForTraceContext({
      ...traceContext,
      spanId: parentSpanId,
    });
  };
  const internalOrTrustedExplicitParentContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const traceContext = internalOrTrustedTraceContext(evt, metadata);
    if (!traceContext?.parentSpanId) {
      return undefined;
    }
    return contextForTraceContext({
      ...traceContext,
      spanId: traceContext.parentSpanId,
    });
  };
  const activeTrustedParentContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const traceContext = trustedTraceContext(evt, metadata);
    const parentSpanId = traceContext?.parentSpanId;
    if (!parentSpanId) {
      return undefined;
    }
    const owner = trustedSpanAliasOwner(evt);
    const activeParentSpan =
      activeTrustedSpans.get(parentSpanId) ?? activeTrustedSpanAlias(parentSpanId, owner);
    const directSpanContext =
      activeParentSpan?.spanContext() ??
      retainedTrustedSpanContext(traceContext, parentSpanId, owner);
    if (directSpanContext) {
      return trace.setSpanContext(otelContextApi.active(), directSpanContext);
    }
    if (traceContext.parentSpanIdSource === "remote") {
      return contextForTraceContext({ ...traceContext, spanId: parentSpanId });
    }
    const logicalSpanContext = firstTrustedSpanContextForTraceId(traceContext.traceId);
    return logicalSpanContext
      ? trace.setSpanContext(otelContextApi.active(), logicalSpanContext)
      : undefined;
  };
  const exportedInternalOrTrustedContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const traceContext = internalOrTrustedTraceContext(evt, metadata);
    if (!traceContext) {
      return undefined;
    }
    const owner = trustedSpanAliasOwner(evt);
    const activeSpan =
      (traceContext.spanId
        ? (activeTrustedSpans.get(traceContext.spanId) ??
          activeTrustedSpanAlias(traceContext.spanId, owner))
        : undefined) ??
      (traceContext.parentSpanId
        ? (activeTrustedSpans.get(traceContext.parentSpanId) ??
          activeTrustedSpanAlias(traceContext.parentSpanId, owner))
        : undefined);
    if (activeSpan) {
      return trace.setSpanContext(otelContextApi.active(), activeSpan.spanContext());
    }
    const retainedSpanContext =
      retainedTrustedSpanContext(traceContext, traceContext.spanId, owner) ??
      retainedTrustedSpanContext(traceContext, traceContext.parentSpanId, owner);
    return retainedSpanContext
      ? trace.setSpanContext(otelContextApi.active(), retainedSpanContext)
      : undefined;
  };
  const exportedSpanContextForDiagnosticTraceContext = (
    traceContext: DiagnosticTraceContext,
  ): SpanContext | undefined => {
    if (!traceContext.spanId) {
      return undefined;
    }
    const activeSpan = activeTrustedSpans.get(traceContext.spanId);
    const spanContext =
      activeSpan?.spanContext() ?? retainedTrustedSpanContext(traceContext, traceContext.spanId);
    return spanContext && isSpanContextValid(spanContext) ? spanContext : undefined;
  };
  const activeInternalOrTrustedContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) =>
    exportedInternalOrTrustedContext(evt, metadata) ??
    internalOrTrustedParentContext(evt, metadata);
  const trackInternalOrTrustedSpan = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
    span: ReturnType<typeof tracer.startSpan>,
  ) => {
    const traceContext = internalOrTrustedTraceContext(evt, metadata);
    const spanId = traceContext?.spanId;
    if (spanId) {
      activeTrustedSpans.set(spanId, span);
    }
    rememberTrustedRootSpanContext(traceContext, span);
    return span;
  };
  const resolveTrustedSpanContext = (
    traceContext: DiagnosticTraceContext,
  ): SpanContext | undefined => {
    const spanId = traceContext.spanId;
    if (spanId) {
      const activeSpan = activeTrustedSpans.get(spanId);
      if (activeSpan) {
        return activeSpan.spanContext();
      }
      for (const alias of activeTrustedSpanAliases.values()) {
        const aliasSpanContext = alias.span.spanContext();
        if (aliasSpanContext.spanId === spanId) {
          return aliasSpanContext;
        }
      }
      const retained = retainedTrustedSpanContext(traceContext, spanId);
      if (retained) {
        return retained;
      }
    }
    return firstTrustedSpanContextForTraceId(traceContext.traceId);
  };
  const resolveTrustedParentContext = (traceContext: DiagnosticTraceContext) => {
    const spanContext = resolveTrustedSpanContext(traceContext);
    return spanContext ? trace.setSpanContext(otelContextApi.active(), spanContext) : undefined;
  };
  const takeTrackedTrustedSpan = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const spanId = trustedTraceContext(evt, metadata)?.spanId;
    if (!spanId) {
      return undefined;
    }
    const span = activeTrustedSpans.get(spanId);
    if (span) {
      activeTrustedSpans.delete(spanId);
    }
    return span;
  };
  const getTrackedInternalOrTrustedSpan = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const spanId = internalOrTrustedTraceContext(evt, metadata)?.spanId;
    if (!spanId) {
      return undefined;
    }
    return activeTrustedSpans.get(spanId);
  };
  const setSpanAttrs = (
    span: ReturnType<typeof tracer.startSpan>,
    attributes: Record<string, string | number | boolean>,
  ) => {
    span.setAttributes?.(redactOtelAttributes(attributes));
  };
  const completeTrackedLifecycleSpan = (
    traceContext: DiagnosticTraceContext | undefined,
    span: ReturnType<typeof tracer.startSpan>,
    endTimeMs: number,
  ) => {
    if (!traceContext?.spanId) {
      span.end(endTimeMs);
      return;
    }
    const spanId = traceContext.spanId;
    const spanContext = span.spanContext();
    const retainedKeys: Array<{ spanId: string; owner?: string }> = [{ spanId }];
    for (const [aliasKey, alias] of activeTrustedSpanAliases) {
      if (alias.span === span) {
        retainedKeys.push({ spanId: alias.spanId, owner: alias.owner });
        activeTrustedSpanAliases.delete(aliasKey);
      }
    }
    if (activeTrustedSpans.get(spanId) === span) {
      activeTrustedSpans.delete(spanId);
    }
    span.end(endTimeMs);
    for (const retainedKey of retainedKeys) {
      const traceId = traceContext.traceId;
      const retainedSpanId = retainedKey.spanId;
      const owner = retainedKey.owner;
      retainedTrustedSpanContexts.set(
        retainedTrustedSpanContextKey(traceId, retainedSpanId, owner),
        spanContext,
      );
      pruneMapToMaxSize(retainedTrustedSpanContexts, MAX_RETAINED_TRUSTED_SPAN_CONTEXTS);
    }
  };

  const addRunAttrs = (
    spanAttrs: Record<string, string | number | boolean>,
    evt: {
      runId?: string;
      sessionKey?: string;
      sessionId?: string;
      agentId?: string;
      provider?: string;
      model?: string;
      channel?: string;
      trigger?: string;
    },
  ) => {
    for (const key of ["provider", "model", "channel", "trigger"] as const) {
      const value = evt[key];
      if (value) {
        spanAttrs[`openclaw.${key}`] = value;
      }
    }
    if (evt.agentId) {
      spanAttrs["openclaw.agent"] = normalizeDiagnosticValue(evt.agentId);
    }
    if (runtimeOptions.captureContent) {
      const sessionId = evt.sessionId;
      if (sessionId) {
        spanAttrs["gen_ai.conversation.id"] = sessionId;
        spanAttrs["openclaw.session.id"] = sessionId;
      }
    }
  };

  const paramsSummaryAttrs = (
    summary: Extract<DiagnosticEventPayload, { type: "tool.execution.started" }>["paramsSummary"],
  ): Record<string, string | number> => {
    if (!summary) {
      return {};
    }
    return {
      "openclaw.tool.params.kind": summary.kind,
      ...("length" in summary ? { "openclaw.tool.params.length": summary.length } : {}),
    };
  };
  return {
    tracer,
    activeTrustedSpans,
    activeTrustedSpanAliases,
    trustedSpanAliasKey,
    spanWithDuration,
    trustedTraceContext,
    internalOrTrustedTraceContext,
    internalOrTrustedExplicitParentContext,
    activeTrustedParentContext,
    activeInternalOrTrustedContext,
    exportedInternalOrTrustedContext,
    exportedSpanContextForDiagnosticTraceContext,
    trackInternalOrTrustedSpan,
    resolveTrustedSpanContext,
    resolveTrustedParentContext,
    takeTrackedTrustedSpan,
    getTrackedInternalOrTrustedSpan,
    setSpanAttrs,
    completeTrackedLifecycleSpan,
    addRunAttrs,
    paramsSummaryAttrs,
    stopActiveTrustedSpans,
  };
}

export type DiagnosticsTraceRuntime = ReturnType<typeof createDiagnosticsTraceRuntime>;
