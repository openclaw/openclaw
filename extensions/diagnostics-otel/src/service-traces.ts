import {
  context as otelContextApi,
  isSpanContextValid,
  trace,
  type Context,
  type Link,
  type SpanContext,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  type Tracer,
} from "@opentelemetry/api";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import {
  areDiagnosticsEnabledForProcess,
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
import type { RpcDispatchSpans } from "./service-rpc-dispatch-spans.js";
import { contextForTraceContext, normalizedTrustedTraceContext } from "./service-trace-context.js";

type ChannelTurn = {
  sequence?: number;
  attributes?: Record<string, string | number>;
  error?: string;
};

type TurnOutcome = Partial<
  Pick<Extract<DiagnosticEventPayload, { type: "message.processed" }>, "outcome" | "reason">
> & { errorType?: string; agentId?: string; afterSequence?: number };

const HTTP_METHODS = new Set([
  "CONNECT",
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
  "TRACE",
]);

export function createDiagnosticsTraceRuntime(
  tracer: Tracer,
  runtimeOptions: {
    captureContent?: boolean;
    sdkPreloaded?: boolean;
    dispatchSpans: RpcDispatchSpans;
  },
) {
  const activeTrustedSpans = new Map<string, ReturnType<typeof tracer.startSpan>>();
  const channelTurnSpans = new WeakMap<ReturnType<typeof tracer.startSpan>, ChannelTurn>();
  const activeGatewayHttpSpans = new Map<string, ReturnType<typeof tracer.startSpan>>();
  const activeExportedSpan = (spanId: string, httpRequest = false) =>
    httpRequest
      ? activeGatewayHttpSpans.get(spanId)
      : (activeTrustedSpans.get(spanId) ?? activeGatewayHttpSpans.get(spanId));
  const activeTrustedSpanAliases = new Map<
    string,
    { span: ReturnType<typeof tracer.startSpan>; spanId: string; owner: string }
  >();
  const retainedTrustedSpanContexts = new Map<string, SpanContext>();
  const retainedHttpContexts = new Map<string, SpanContext>();
  const stopActiveTrustedSpans = () => {
    const stopAt = Date.now();
    retainedTrustedSpanContexts.clear();
    retainedHttpContexts.clear();
    for (const span of new Set([
      ...activeTrustedSpans.values(),
      ...activeGatewayHttpSpans.values(),
      ...Array.from(activeTrustedSpanAliases.values(), (entry) => entry.span),
    ])) {
      span.end(stopAt);
    }
    activeTrustedSpans.clear();
    activeGatewayHttpSpans.clear();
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
        attributes: redactOtelAttributes(
          options.parentContext === null
            ? { ...attributes, "openclaw.parent_missing": true }
            : attributes,
        ),
        ...(options.kind !== undefined ? { kind: options.kind } : {}),
        ...(startTime !== undefined ? { startTime } : {}),
        ...(options.links?.length ? { links: options.links } : {}),
      },
      options.parentContext === null ? ROOT_CONTEXT : options.parentContext,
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
    const key = retainedTrustedSpanContextKey(traceContext.traceId, spanId);
    return (
      (owner
        ? retainedTrustedSpanContexts.get(
            retainedTrustedSpanContextKey(traceContext.traceId, spanId, owner),
          )
        : undefined) ??
      retainedHttpContexts.get(key) ??
      retainedTrustedSpanContexts.get(key)
    );
  };
  const activeTrustedSpanAlias = (spanId: string, owner: string | undefined) => {
    if (!owner) {
      return undefined;
    }
    return activeTrustedSpanAliases.get(trustedSpanAliasKey(spanId, owner))?.span;
  };
  const exportedSpanContextForDiagnosticTraceContext = (
    traceContext: DiagnosticTraceContext,
    target: "span" | "parent" = "span",
    owner?: string,
  ): SpanContext | undefined => {
    const spanId = target === "parent" ? traceContext.parentSpanId : traceContext.spanId;
    if (!spanId) {
      return undefined;
    }
    const http =
      target === "parent" ? traceContext.parentKind === "http" : traceContext.httpRequest;
    const active =
      activeExportedSpan(spanId, http) ??
      (http ? undefined : activeTrustedSpanAlias(spanId, owner));
    const span =
      active?.spanContext() ??
      (http
        ? retainedHttpContexts.get(retainedTrustedSpanContextKey(traceContext.traceId, spanId))
        : retainedTrustedSpanContext(traceContext, spanId, owner));
    if (!span && target === "parent" && !http) {
      const dispatch = runtimeOptions.dispatchSpans.parentContext({
        traceId: traceContext.traceId,
        spanId,
      });
      return dispatch && trace.getSpanContext(dispatch);
    }
    return span && isSpanContextValid(span) ? span : undefined;
  };
  const httpParentContext = (request: DiagnosticTraceContext) => {
    const http = exportedSpanContextForDiagnosticTraceContext(request);
    return http ? trace.setSpanContext(ROOT_CONTEXT, http) : null;
  };
  const explicitParentContext = (traceContext: DiagnosticTraceContext | undefined) => {
    if (!traceContext?.parentSpanId || traceContext.httpRequest || traceContext.parentKind) {
      return undefined;
    }
    return contextForTraceContext({
      ...traceContext,
      spanId: traceContext.parentSpanId,
    });
  };
  const internalOrTrustedExplicitParentContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => explicitParentContext(internalOrTrustedTraceContext(evt, metadata));
  const activeTrustedParentContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const traceContext = trustedTraceContext(evt, metadata);
    if (traceContext?.httpRequest) {
      return httpParentContext(traceContext);
    }
    const parentSpanId = traceContext?.parentSpanId;
    if (!parentSpanId) {
      const preloadedStart =
        runtimeOptions.sdkPreloaded &&
        (evt.type === "tool.execution.started" || evt.type === "model.call.started");
      return traceContext && !preloadedStart ? ROOT_CONTEXT : undefined;
    }
    const spanContext = exportedSpanContextForDiagnosticTraceContext(
      traceContext,
      "parent",
      trustedSpanAliasOwner(evt),
    );
    if (!spanContext) {
      return null;
    }
    return trace.setSpanContext(otelContextApi.active(), spanContext);
  };
  const exportedContext = (
    traceContext: DiagnosticTraceContext | undefined,
    owner?: string,
    parentless?: Context | null,
  ) => {
    if (!traceContext) {
      return parentless;
    }
    if (traceContext.httpRequest) {
      return httpParentContext(traceContext);
    }
    const span =
      exportedSpanContextForDiagnosticTraceContext(traceContext, "span", owner) ??
      exportedSpanContextForDiagnosticTraceContext(traceContext, "parent", owner);
    if (!span) {
      return traceContext.parentSpanId ? null : parentless;
    }
    return trace.setSpanContext(otelContextApi.active(), span);
  };
  const exportedInternalOrTrustedContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
    parentless?: Context,
  ) => {
    const scope = internalOrTrustedTraceContext(evt, metadata);
    return exportedContext(
      scope,
      trustedSpanAliasOwner(evt),
      evt.type === "exec.process.completed" && scope?.spanId ? null : parentless,
    );
  };
  const resolvedTraceParent = (scope: DiagnosticTraceContext | undefined, owner?: string) => {
    const parent = exportedContext(scope, owner, ROOT_CONTEXT);
    return parent === null ? (explicitParentContext(scope) ?? null) : parent;
  };
  const resolvedParentContext = (evt: DiagnosticEventPayload, metadata: DiagnosticEventMetadata) =>
    resolvedTraceParent(internalOrTrustedTraceContext(evt, metadata), trustedSpanAliasOwner(evt));
  const activeInternalOrTrustedContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
    localDeliveryScope?: boolean,
  ) => {
    const parent = exportedInternalOrTrustedContext(evt, metadata);
    if (parent === null) {
      return internalOrTrustedExplicitParentContext(evt, metadata) ?? null;
    }
    if (parent) {
      return parent;
    }
    const scope = internalOrTrustedTraceContext(evt, metadata);
    return scope && localDeliveryScope ? null : contextForTraceContext(scope);
  };
  const trackInternalOrTrustedSpan = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
    span: ReturnType<typeof tracer.startSpan>,
  ) => {
    const spanId = internalOrTrustedTraceContext(evt, metadata)?.spanId;
    if (spanId) {
      activeTrustedSpans.set(spanId, span);
    }
    return span;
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

  const startChannelTurn = (scope: DiagnosticTraceContext, channel: string) => {
    const id = scope.spanId;
    if (!areDiagnosticsEnabledForProcess() || !id || activeTrustedSpans.has(id)) {
      return undefined;
    }
    const span = spanWithDuration(
      "openclaw.message.processed",
      { "openclaw.channel": normalizeDiagnosticValue(channel) },
      undefined,
      { parentContext: resolvedTraceParent(scope) },
    );
    const turn: ChannelTurn = {};
    channelTurnSpans.set(span, turn);
    activeTrustedSpans.set(id, span);
    return (failed: boolean, note?: TurnOutcome, aborted?: boolean) => {
      if (activeTrustedSpans.get(id) !== span) {
        return;
      }
      const agentId = note?.agentId && normalizeDiagnosticValue(note.agentId);
      const useLifecycle =
        !agentId &&
        (note?.afterSequence === undefined || (turn.sequence ?? 0) > note.afterSequence);
      const attrs = useLifecycle ? (turn.attributes ?? {}) : {};
      const reported = note?.outcome ?? attrs["openclaw.outcome"];
      const reason = note?.outcome ? note.reason : attrs["openclaw.reason"];
      const interrupted = aborted && reported === "skipped" && reason === "reply_operation_aborted";
      const outcome = failed && !interrupted ? "error" : (reported ?? "completed");
      attrs["openclaw.outcome"] = outcome;
      if (outcome === reported && typeof reason === "string" && reason) {
        attrs["openclaw.reason"] = normalizeDiagnosticValue(reason);
      } else {
        delete attrs["openclaw.reason"];
      }
      const errorType = note?.errorType && normalizeDiagnosticValue(note.errorType);
      if (agentId) {
        attrs["openclaw.agent"] = agentId;
      }
      if (errorType) {
        attrs["error.type"] = errorType;
      }
      setSpanAttrs(span, attrs);
      if (outcome === "error") {
        const message = errorType ?? (useLifecycle ? turn.error : undefined);
        span.setStatus({
          code: SpanStatusCode.ERROR,
          ...(message ? { message } : {}),
        });
      }
      completeTrackedLifecycleSpan(scope, span, Date.now());
    };
  };

  const startGatewayHttpSpan = (
    request: DiagnosticTraceContext,
    method: string,
    scheme: "http" | "https",
  ) => {
    const knownMethod = HTTP_METHODS.has(method);
    const span = spanWithDuration(
      knownMethod ? method : "HTTP",
      {
        "http.request.method": knownMethod ? method : "_OTHER",
        "url.scheme": scheme,
      },
      undefined,
      {
        kind: SpanKind.SERVER,
        parentContext: request.parentSpanId
          ? contextForTraceContext({ ...request, spanId: request.parentSpanId })
          : ROOT_CONTEXT,
      },
    );
    if (request.spanId) {
      activeGatewayHttpSpans.set(request.spanId, span);
    }
    return (statusCode?: number, failed?: boolean) => {
      if (request.spanId && !activeGatewayHttpSpans.delete(request.spanId)) {
        return;
      }
      if (statusCode !== undefined) {
        span.setAttribute("http.response.status_code", statusCode);
      }
      const serverError = statusCode !== undefined && statusCode >= 500;
      if (failed || serverError) {
        span.setAttribute("error.type", serverError ? String(statusCode) : "_OTHER");
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      span.end();
      if (request.spanId) {
        retainedHttpContexts.set(
          retainedTrustedSpanContextKey(request.traceId, request.spanId),
          span.spanContext(),
        );
        pruneMapToMaxSize(retainedHttpContexts, MAX_RETAINED_TRUSTED_SPAN_CONTEXTS);
      }
    };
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
    activeExportedSpan,
    activeTrustedSpanAliases,
    trustedSpanAliasKey,
    spanWithDuration,
    startChannelTurn,
    channelTurnSpans,
    startGatewayHttpSpan,
    trustedTraceContext,
    internalOrTrustedTraceContext,
    internalOrTrustedExplicitParentContext,
    activeTrustedParentContext,
    activeInternalOrTrustedContext,
    exportedInternalOrTrustedContext,
    resolvedParentContext,
    exportedSpanContextForDiagnosticTraceContext,
    trackInternalOrTrustedSpan,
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
