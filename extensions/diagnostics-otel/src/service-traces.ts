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
import type { ChannelTurnBridge, HarnessRunDiagnosticEvent } from "./service-types.js";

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

export type RetainedChannelTurn = {
  context?: SpanContext;
  reported: boolean;
};

export function createDiagnosticsTraceRuntime(
  tracer: Tracer,
  runtimeOptions: {
    captureContent?: boolean;
    sdkPreloaded?: boolean;
    dispatchSpans: RpcDispatchSpans;
    retainedChannelTurns: Map<string, RetainedChannelTurn>;
  },
) {
  const activeTrustedSpans = new Map<string, ReturnType<typeof tracer.startSpan>>();
  const provisionalErrors = new WeakSet<ReturnType<typeof tracer.startSpan>>();
  const channelTurnSpans = new WeakMap<
    ReturnType<typeof tracer.startSpan>,
    (() => void) | undefined
  >();
  const endSpan = (span: ReturnType<typeof tracer.startSpan>, endTimeMs: number) => {
    channelTurnSpans.get(span)?.();
    channelTurnSpans.delete(span);
    span.end(endTimeMs);
  };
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
  const owners = new WeakMap<
    ReturnType<typeof tracer.startSpan> | SpanContext,
    { kind: "turn" | "skill-workshop-review"; trace: DiagnosticTraceContext }
  >();
  const retainedHttpContexts = new Map<string, SpanContext>();
  const { retainedChannelTurns } = runtimeOptions;
  const retainChannelTurn = (
    key: string,
    span: ReturnType<typeof tracer.startSpan>,
    reported: boolean,
  ) => {
    const { traceId, spanId, traceFlags } = span.spanContext();
    retainedChannelTurns.set(key, {
      context: { traceId, spanId, traceFlags },
      reported,
    });
    pruneMapToMaxSize(retainedChannelTurns, MAX_RETAINED_TRUSTED_SPAN_CONTEXTS);
  };
  const stopActiveTrustedSpans = () => {
    const stopAt = Date.now();
    retainedTrustedSpanContexts.clear();
    retainedHttpContexts.clear();
    for (const span of new Set([
      ...activeTrustedSpans.values(),
      ...activeGatewayHttpSpans.values(),
      ...Array.from(activeTrustedSpanAliases.values(), (entry) => entry.span),
    ])) {
      const scope = channelTurnSpans.has(span) ? owners.get(span)?.trace : undefined;
      if (scope?.spanId) {
        if (provisionalErrors.has(span)) {
          channelTurnSpans.set(span, undefined);
        }
        retainChannelTurn(
          retainedTrustedSpanContextKey(scope.traceId, scope.spanId),
          span,
          Boolean(channelTurnSpans.get(span)),
        );
      }
      endSpan(span, stopAt);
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
    if (
      traceContext.spanId &&
      retainedChannelTurns.has(
        retainedTrustedSpanContextKey(traceContext.traceId, traceContext.spanId),
      )
    ) {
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
  const labelTurnKey = (traceId: string, spanId: string) => `label:${traceId}:${spanId}`;
  const ownerFor = (traceContext: DiagnosticTraceContext, spanId: string | undefined) => {
    if (!spanId) {
      return undefined;
    }
    const span =
      activeTrustedSpans.get(spanId) ??
      retainedTrustedSpanContexts.get(
        retainedTrustedSpanContextKey(traceContext.traceId, spanId),
      ) ??
      retainedTrustedSpanContexts.get(labelTurnKey(traceContext.traceId, spanId));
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
    const spanContext =
      exportedSpanContextForDiagnosticTraceContext(
        traceContext,
        "parent",
        trustedSpanAliasOwner(evt),
      ) ??
      ((evt.type === "run.started" || evt.type === "harness.run.started") &&
      traceContext.parentKind !== "http"
        ? retainedChannelTurns.get(
            retainedTrustedSpanContextKey(traceContext.traceId, parentSpanId),
          )?.context
        : undefined);
    if (!spanContext) {
      return null;
    }
    return trace.setSpanContext(otelContextApi.active(), spanContext);
  };
  const exportedContext = (
    traceContext: DiagnosticTraceContext | undefined,
    owner?: string,
    parentless?: Context | null,
    channelTurn = false,
  ) => {
    if (!traceContext) {
      return parentless;
    }
    if (traceContext.httpRequest) {
      return httpParentContext(traceContext);
    }
    const retained = (id?: string) =>
      channelTurn && id
        ? retainedChannelTurns.get(retainedTrustedSpanContextKey(traceContext.traceId, id))?.context
        : undefined;
    const span =
      exportedSpanContextForDiagnosticTraceContext(traceContext, "span", owner) ??
      retained(traceContext.spanId) ??
      exportedSpanContextForDiagnosticTraceContext(traceContext, "parent", owner) ??
      (traceContext.parentKind === "http" ? undefined : retained(traceContext.parentSpanId));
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
      evt.type === "message.delivery.completed" || evt.type === "message.delivery.error",
    );
  };
  const resolvedTraceParent = (scope: DiagnosticTraceContext | undefined, owner?: string) => {
    const parent = exportedContext(scope, owner, ROOT_CONTEXT, true);
    return parent === null ? (explicitParentContext(scope) ?? null) : parent;
  };
  const resolvedParentContext = (
    evt: DiagnosticEventPayload,
    metadata: DiagnosticEventMetadata,
  ) => {
    const scope = internalOrTrustedTraceContext(evt, metadata);
    if (evt.type === "message.dispatch.started" || evt.type === "message.processed") {
      const dispatch = runtimeOptions.dispatchSpans.parentContext(scope);
      if (dispatch) {
        return dispatch;
      }
    }
    return resolvedTraceParent(scope, trustedSpanAliasOwner(evt));
  };
  const hasInvalidatedSender = (scope: DiagnosticTraceContext) => {
    for (const id of [scope.spanId, scope.parentSpanId]) {
      const retained =
        id && retainedChannelTurns.get(retainedTrustedSpanContextKey(scope.traceId, id));
      if (retained && !retained.context) {
        return true;
      }
    }
    return false;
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
    if (scope && hasInvalidatedSender(scope)) {
      return null;
    }
    if (parent === null) {
      return explicitParentContext(scope) ?? null;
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
        evt.type === "message.dispatch.started"
      ) {
        owners.set(span, { kind: "turn", trace: context });
        retainChannelTurn(
          retainedTrustedSpanContextKey(context.traceId, context.spanId),
          span,
          evt.type !== "message.dispatch.started",
        );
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
    endSpan(span, endTimeMs);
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
      retainChannelTurn(retainedTrustedSpanContextKey(context.traceId, context.spanId), span, true);
      if (activeTrustedSpans.get(context.spanId) === span) {
        completeTrackedLifecycleSpan(context, span, endTimeMs);
        return;
      }
      const exported = span.spanContext();
      owners.set(exported, { kind: "turn", trace: context });
      retainedTrustedSpanContexts.set(labelTurnKey(context.traceId, context.spanId), exported);
      pruneMapToMaxSize(retainedTrustedSpanContexts, MAX_RETAINED_TRUSTED_SPAN_CONTEXTS);
    }
    span.end(endTimeMs);
  };

  const markChannelTurnFailed = (span: ReturnType<typeof tracer.startSpan>) => {
    setSpanAttrs(span, { "openclaw.outcome": "error" });
    span.setStatus({ code: SpanStatusCode.ERROR });
  };

  const startChannelTurn: ChannelTurnBridge["startChannelTurn"] = (scope, channel, agentId) => {
    const id = scope.spanId;
    if (!areDiagnosticsEnabledForProcess() || !id) {
      return undefined;
    }
    const retained = retainedChannelTurns.get(retainedTrustedSpanContextKey(scope.traceId, id));
    const active = activeTrustedSpans.get(id);
    if (retained?.reported || (active && !retained)) {
      return undefined;
    }
    const span =
      active ??
      spanWithDuration(
        "openclaw.message.processed",
        {
          "openclaw.channel": normalizeDiagnosticValue(channel),
          ...(agentId ? { "openclaw.agent": normalizeDiagnosticValue(agentId) } : {}),
        },
        undefined,
        {
          parentContext:
            runtimeOptions.dispatchSpans.parentContext(scope) ?? resolvedTraceParent(scope),
        },
      );
    channelTurnSpans.set(span, undefined);
    activeTrustedSpans.set(id, span);
    owners.set(span, { kind: "turn", trace: scope });
    return (failed: boolean) => {
      if (activeTrustedSpans.get(id) === span) {
        if (failed && !channelTurnSpans.get(span)) {
          markChannelTurnFailed(span);
        }
        completeTurnSpan(scope, span, Date.now());
      }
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
    activeExportedSpan,
    activeTrustedSpanAliases,
    trustedSpanAliasKey,
    spanWithDuration,
    channelTurnBridge: {
      startChannelTurn,
      noteChannelTurnOutcome(scope, outcome) {
        const span = scope.spanId && activeTrustedSpans.get(scope.spanId);
        if (span && channelTurnSpans.has(span) && !channelTurnSpans.get(span)) {
          channelTurnSpans.set(span, () => {
            if (outcome === "error") {
              markChannelTurnFailed(span);
            } else {
              setSpanAttrs(span, { "openclaw.outcome": outcome });
            }
          });
        }
      },
      resolveDeliveryParent(scope) {
        if (exportedContext(scope, undefined, undefined, true)) {
          return "retained";
        }
        return hasInvalidatedSender(scope) ? "invalidated" : undefined;
      },
      retryChannelTurn(scope, state) {
        const span = scope.spanId && activeTrustedSpans.get(scope.spanId);
        if (!span && scope.spanId && state === "waiting") {
          const retained = retainedChannelTurns.get(
            retainedTrustedSpanContextKey(scope.traceId, scope.spanId),
          );
          if (retained) {
            retained.reported = false;
          }
        }
        if (span && channelTurnSpans.has(span)) {
          if (state === "provisional") {
            provisionalErrors.add(span);
            return;
          }
          provisionalErrors.delete(span);
          channelTurnSpans.set(
            span,
            state === "waiting" ? undefined : () => markChannelTurnFailed(span),
          );
        }
      },
    } satisfies ChannelTurnBridge,
    channelTurnSpans,
    provisionalErrors,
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
