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
import type { OtelDiagnosticEventPrivateData } from "./service-events.js";
import type { RpcDispatchSpans } from "./service-rpc-dispatch-spans.js";
import { contextForTraceContext, normalizedTrustedTraceContext } from "./service-trace-context.js";
import type { HarnessRunDiagnosticEvent } from "./service-types.js";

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
  const activeMessageGroups = new Map<
    NonNullable<OtelDiagnosticEventPrivateData["onGroupEnd"]>,
    ReturnType<typeof tracer.startSpan>
  >();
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
  const retainedTurnContexts = new Map<string, SpanContext>();
  const cronRunContexts = new WeakMap<DiagnosticTraceContext, SpanContext>();
  const owners = new WeakMap<
    ReturnType<typeof tracer.startSpan> | SpanContext,
    { kind: "turn" | "skill-workshop-review"; trace: DiagnosticTraceContext }
  >();
  const retainedHttpContexts = new Map<string, SpanContext>();
  const stopActiveTrustedSpans = () => {
    const stopAt = Date.now();
    retainedTrustedSpanContexts.clear();
    retainedTurnContexts.clear();
    retainedHttpContexts.clear();
    for (const span of new Set([
      ...activeTrustedSpans.values(),
      ...activeMessageGroups.values(),
      ...activeGatewayHttpSpans.values(),
      ...Array.from(activeTrustedSpanAliases.values(), (entry) => entry.span),
    ])) {
      span.end(stopAt);
    }
    activeTrustedSpans.clear();
    activeMessageGroups.clear();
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
        : retainedTrustedSpanContext(traceContext, spanId, owner)) ??
      (target === "span" && !http ? cronRunContexts.get(traceContext) : undefined);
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
  const lateParentContext = (scope: DiagnosticTraceContext | undefined) => {
    if (!scope?.parentSpanId || scope.httpRequest || scope.parentKind === "http") {
      return null;
    }
    const turn = retainedTurnContexts.get(
      retainedTrustedSpanContextKey(scope.traceId, scope.parentSpanId),
    );
    return turn
      ? trace.setSpanContext(otelContextApi.active(), turn)
      : (explicitParentContext(scope) ?? null);
  };
  const ownerFor = (traceContext: DiagnosticTraceContext, spanId: string | undefined) => {
    if (!spanId) {
      return undefined;
    }
    const key = retainedTrustedSpanContextKey(traceContext.traceId, spanId);
    const span =
      activeTrustedSpans.get(spanId) ??
      retainedTrustedSpanContexts.get(key) ??
      retainedTurnContexts.get(key);
    if (!span) {
      return undefined;
    }
    const owner = owners.get(span);
    return owner?.trace.traceId === traceContext.traceId ? { ...owner, span } : undefined;
  };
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
    if (
      (evt.type === "model.usage" ||
        evt.type === "model.call.started" ||
        evt.type === "model.call.completed" ||
        evt.type === "model.call.error") &&
      evt.purpose === "conversation-label"
    ) {
      const owner = ownerFor(traceContext, parentSpanId);
      if (owner?.kind === "turn") {
        const { span } = owner;
        return trace.setSpanContext(
          otelContextApi.active(),
          "spanContext" in span ? span.spanContext() : span,
        );
      }
    }
    const spanContext = exportedSpanContextForDiagnosticTraceContext(
      traceContext,
      "parent",
      trustedSpanAliasOwner(evt),
    );
    return spanContext
      ? trace.setSpanContext(otelContextApi.active(), spanContext)
      : lateParentContext(traceContext);
  };
  const exportedInternalOrTrustedContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
    parentless?: Context,
  ) => {
    const traceContext = internalOrTrustedTraceContext(evt, metadata);
    if (!traceContext) {
      return parentless;
    }
    if (traceContext.httpRequest) {
      return httpParentContext(traceContext);
    }
    const owner = trustedSpanAliasOwner(evt);
    const span =
      exportedSpanContextForDiagnosticTraceContext(traceContext, "span", owner) ??
      ((evt.type === "message.delivery.completed" || evt.type === "message.delivery.error") &&
      traceContext.spanId
        ? retainedTurnContexts.get(
            retainedTrustedSpanContextKey(traceContext.traceId, traceContext.spanId),
          )
        : undefined) ??
      exportedSpanContextForDiagnosticTraceContext(traceContext, "parent", owner);
    if (!span) {
      return traceContext.parentSpanId ||
        (evt.type === "exec.process.completed" && traceContext.spanId)
        ? null
        : parentless;
    }
    return trace.setSpanContext(otelContextApi.active(), span);
  };
  const resolvedParentContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    if (
      evt.type === "message.queued" ||
      evt.type === "message.dispatch.started" ||
      evt.type === "message.processed"
    ) {
      const dispatch = runtimeOptions.dispatchSpans.parentContext(
        internalOrTrustedTraceContext(evt, metadata),
      );
      if (dispatch) {
        return dispatch;
      }
    }
    const parent = exportedInternalOrTrustedContext(evt, metadata, ROOT_CONTEXT);
    return parent === null
      ? (internalOrTrustedExplicitParentContext(evt, metadata) ?? null)
      : parent;
  };
  const activeInternalOrTrustedContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
    localDeliveryScope?: boolean,
  ) => {
    const parent = exportedInternalOrTrustedContext(evt, metadata);
    if (parent) {
      return parent;
    }
    const scope = internalOrTrustedTraceContext(evt, metadata);
    if (parent === null) {
      return lateParentContext(scope);
    }
    return scope && localDeliveryScope ? null : contextForTraceContext(scope);
  };
  const resolveTurnContext = (traceContext: DiagnosticTraceContext) => {
    const find = (spanId: string | undefined) => {
      const owner = ownerFor(traceContext, spanId);
      if (owner?.kind !== "turn") {
        return undefined;
      }
      const exported = "spanContext" in owner.span ? owner.span.spanContext() : owner.span;
      return {
        trace: owner.trace,
        traceFlags: exported.traceFlags.toString(16).padStart(2, "0"),
      };
    };
    return (
      find(traceContext.spanId) ??
      (traceContext.httpRequest ? undefined : find(traceContext.parentSpanId))
    );
  };
  const trackInternalOrTrustedSpan = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
    span: ReturnType<typeof tracer.startSpan>,
  ) => {
    const context = internalOrTrustedTraceContext(evt, metadata);
    if (context?.spanId) {
      activeTrustedSpans.set(context.spanId, span);
      if (
        evt.type === "run.started" ||
        evt.type === "harness.run.started" ||
        evt.type === "message.queued" ||
        evt.type === "message.dispatch.started"
      ) {
        owners.set(span, { kind: "turn", trace: context });
      }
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
    const operation = owners.get(span);
    if (operation) {
      owners.set(spanContext, operation);
    }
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

  const completeTurnSpan = (
    context: DiagnosticTraceContext | undefined,
    span: ReturnType<typeof tracer.startSpan>,
    endTimeMs: number,
  ) => {
    if (context?.spanId) {
      const exported = span.spanContext();
      retainedTurnContexts.set(
        retainedTrustedSpanContextKey(context.traceId, context.spanId),
        exported,
      );
      pruneMapToMaxSize(retainedTurnContexts, MAX_RETAINED_TRUSTED_SPAN_CONTEXTS);
      if (activeTrustedSpans.get(context.spanId) === span) {
        completeTrackedLifecycleSpan(context, span, endTimeMs);
        return;
      }
      owners.set(exported, { kind: "turn", trace: context });
    }
    span.end(endTimeMs);
  };

  const startGatewayHttpSpan = (
    request: DiagnosticTraceContext,
    method: string,
    scheme: "http" | "https",
  ) => {
    const knownMethod = HTTP_METHODS.has(method);
    const name = knownMethod ? method : "HTTP";
    const span = spanWithDuration(
      name,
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
    return (statusCode?: number, failed?: boolean, route?: string) => {
      if (request.spanId && !activeGatewayHttpSpans.delete(request.spanId)) {
        return;
      }
      if (route) {
        span.setAttribute("http.route", route);
        span.updateName(`${name} ${route}`);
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

  const addHarnessRunAttrs = (
    attrs: Record<string, string | number | boolean>,
    evt: HarnessRunDiagnosticEvent,
    metadata: DiagnosticEventMetadata,
  ) => {
    addRunAttrs(attrs, evt);
    const context = trustedTraceContext(evt, metadata);
    if (context && ownerFor(context, context.parentSpanId)?.kind === "skill-workshop-review") {
      attrs["openclaw.trigger"] = "skill-workshop-review";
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
    cronRunContexts,
    activeMessageGroups,
    activeExportedSpan,
    activeTrustedSpanAliases,
    trustedSpanAliasKey,
    spanWithDuration,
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
    trackReview: (span: ReturnType<typeof tracer.startSpan>, context: DiagnosticTraceContext) =>
      owners.set(span, { kind: "skill-workshop-review", trace: context }),
    completeTurnSpan,
    resolveTurnContext,
    takeTrackedTrustedSpan,
    getTrackedInternalOrTrustedSpan,
    setSpanAttrs,
    completeTrackedLifecycleSpan,
    addRunAttrs,
    addHarnessRunAttrs,
    paramsSummaryAttrs,
    stopActiveTrustedSpans,
  };
}

export type DiagnosticsTraceRuntime = ReturnType<typeof createDiagnosticsTraceRuntime>;
