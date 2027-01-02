import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Context } from "@opentelemetry/api";
import {
  normalizeDiagnosticValue,
  normalizeDiagnosticLane,
  parseDiagnosticTraceparent,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import type {
  DiagnosticEventMetadata,
  DiagnosticEventPayload,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/security-runtime";
import { assignOptionalNumberAttrs } from "./service-attributes.js";
import {
  assignOtelContentAttr,
  normalizeOtelErrorMessage,
} from "./service-content-normalization.js";
import { CONTROL_UI_TELEMETRY_EXPORT_METHOD } from "./service-control-ui-relay.js";
import type { DiagnosticHandlers, OtelDiagnosticEventPrivateData } from "./service-events.js";
import type { DiagnosticsRecorderRuntime } from "./service-recorder-runtime.js";
import type { RpcDispatchSpans } from "./service-rpc-dispatch-spans.js";
import { contextForTraceContext } from "./service-trace-context.js";
import type { SessionRecoveryDiagnosticEvent } from "./service-types.js";

// Fixed floor so trivial SQLite worker round trips do not each become a span.
const SQLITE_WORKER_REQUEST_SPAN_MIN_MS = 1;

const CALLER_ONLY_RPC_METHODS = new Set(["node.event", "health", "connect", "system-event"]);

function rpcSpanParent(
  runtime: DiagnosticsRecorderRuntime,
  dispatchSpans: RpcDispatchSpans,
  evt: Extract<DiagnosticEventPayload, { type: "gateway.rpc" }>,
  metadata: DiagnosticEventMetadata,
): Context | undefined {
  if (!runtime.tracesEnabled || evt.method === CONTROL_UI_TELEMETRY_EXPORT_METHOD) {
    return undefined;
  }
  const caller = runtime.internalOrTrustedExplicitParentContext(evt, metadata);
  if (caller || CALLER_ONLY_RPC_METHODS.has(evt.method)) {
    return caller;
  }
  if (evt.phase === "handler" || evt.phase === "response") {
    return (
      dispatchSpans.parentContext(runtime.internalOrTrustedTraceContext(evt, metadata)) ??
      ROOT_CONTEXT
    );
  }
  return ROOT_CONTEXT;
}

export function prepareRpcDispatch(
  runtime: DiagnosticsRecorderRuntime,
  dispatchSpans: RpcDispatchSpans,
  evt: Extract<DiagnosticEventPayload, { type: "gateway.rpc"; phase: "received" }>,
  metadata: DiagnosticEventMetadata,
) {
  const parentContext = metadata.trusted && rpcSpanParent(runtime, dispatchSpans, evt, metadata);
  if (!parentContext) {
    return;
  }
  const traceContext = runtime.internalOrTrustedTraceContext(evt, metadata);
  if (traceContext?.spanId && !dispatchSpans.has(traceContext)) {
    const span = runtime.spanWithDuration(
      "openclaw.gateway.rpc.dispatch",
      { "openclaw.gateway.rpc.method": evt.method },
      undefined,
      { startTimeMs: evt.ts, parentContext },
    );
    dispatchSpans.start(traceContext, span, evt.ts);
    runtime.captureTurn(metadata, span, "dispatch");
  }
}

export function recordDatabaseRequest(
  runtime: DiagnosticsRecorderRuntime,
  attrs: Record<string, string | number>,
  durationMs: number,
  endTimeMs: number,
  postgres: OtelDiagnosticEventPrivateData["postgres"],
  workerParent?: Context,
  workerDatabase?: OtelDiagnosticEventPrivateData["workerDatabase"],
) {
  const parentContext = postgres
    ? contextForTraceContext(parseDiagnosticTraceparent(postgres.traceparent), "local")
    : workerParent;
  if (!parentContext) {
    return;
  }
  const engine = workerDatabase?.engine ?? (postgres ? "postgres" : "sqlite");
  const system = engine === "postgres" ? "postgresql" : "sqlite";
  attrs["db.system.name"] = system;
  if (engine === "postgres" && postgres?.statements.length) {
    const { store, backendPid } = postgres.statements[0]!;
    if (store && postgres.statements.every((item) => item.store === store)) {
      attrs["openclaw.postgresql.store"] = store;
    }
    if (
      backendPid !== undefined &&
      postgres.statements.every((item) => item.backendPid === backendPid)
    ) {
      attrs["openclaw.postgresql.backend_pid"] = backendPid;
    }
  }
  if (postgres?.dropped) {
    attrs["openclaw.postgresql.statements_dropped"] = postgres.dropped;
  }
  const request = runtime.spanWithDuration(`openclaw.${system}.request`, attrs, durationMs, {
    endTimeMs,
    parentContext,
    kind: SpanKind.CLIENT,
  });
  const parent =
    postgres && request.isRecording()
      ? trace.setSpanContext(parentContext, request.spanContext())
      : undefined;
  if (workerDatabase?.failed || postgres?.failed) {
    request.setStatus({ code: SpanStatusCode.ERROR });
  }
  request.end(endTimeMs);
  if (postgres && parent) {
    for (const statement of postgres.statements) {
      const summary = statement.collection
        ? `${statement.operation} ${statement.collection}`
        : statement.operation;
      const span = runtime.spanWithDuration(
        summary,
        {
          "db.system.name": "postgresql",
          "openclaw.postgresql.store": statement.store,
          ...(statement.backendPid !== undefined
            ? { "openclaw.postgresql.backend_pid": statement.backendPid }
            : {}),
          ...(statement.namespace ? { "db.namespace": statement.namespace } : {}),
          "db.operation.name": statement.operation,
          ...(statement.collection ? { "db.collection.name": statement.collection } : {}),
          "db.query.summary": summary,
        },
        undefined,
        { parentContext: parent, startTimeMs: statement.startedAt, kind: SpanKind.CLIENT },
      );
      if (statement.outcome === "error") {
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      span.end(statement.startedAt + statement.durationMs);
    }
  }
}

export function createOperationsRecorders(
  runtime: DiagnosticsRecorderRuntime,
  dispatchSpans: RpcDispatchSpans,
  preparesDispatch: boolean,
) {
  const rowSelections = runtime.sessionRowSelectionBaseline;
  const sessionRecoveryAttrs = (evt: SessionRecoveryDiagnosticEvent) => {
    const attrs: Record<string, string> = { "openclaw.state": evt.state };
    if (evt.reason) {
      attrs["openclaw.reason"] = redactSensitiveText(evt.reason);
    }
    if (evt.activeWorkKind) {
      attrs["openclaw.active_work_kind"] = evt.activeWorkKind;
    }
    return attrs;
  };

  const recordMemoryUsageMetrics = (
    evt: Extract<
      DiagnosticEventPayload,
      { type: "diagnostic.memory.sample" | "diagnostic.memory.pressure" }
    >,
    attrs: Record<string, string> = {},
  ) => {
    runtime.memoryRssHistogram.record(evt.memory.rssBytes, attrs);
    runtime.memoryHeapUsedHistogram.record(evt.memory.heapUsedBytes, attrs);
    runtime.memoryHeapTotalHistogram.record(evt.memory.heapTotalBytes, attrs);
    runtime.memoryExternalHistogram.record(evt.memory.externalBytes, attrs);
    runtime.memoryArrayBuffersHistogram.record(evt.memory.arrayBuffersBytes, attrs);
  };

  return {
    "sessions.list.baseline.retired"(evt, metadata) {
      if (metadata.trusted) {
        runtime.sessionsListBaselineRetirementsCounter.add(1, { cause: evt.cause });
      }
    },
    "gateway.ws.event"(evt, metadata) {
      if (!metadata.trusted) {
        return;
      }
      const attrs = { "openclaw.gateway.ws.event": evt.event };
      runtime.gatewayWsEventsCounter.add(evt.count, attrs);
      runtime.gatewayWsEventBytesCounter.add(evt.bytes, attrs);
      if (evt.wireBytes !== undefined) {
        runtime.gatewayWsEventWireBytesCounter.add(evt.wireBytes, attrs);
      }
      for (const [le, count] of Object.entries(evt.frameBytes ?? {})) {
        runtime.gatewayWsEventFrameBytesCounter.add(count, { ...attrs, le });
      }
      if (evt.presenceMode) {
        const presenceAttrs = { "openclaw.gateway.ws.mode": evt.presenceMode };
        runtime.gatewayWsPresenceFramesCounter.add(evt.count, presenceAttrs);
        runtime.gatewayWsPresenceBytesCounter.add(evt.bytes, presenceAttrs);
      }
      if (evt.sessionEvent) {
        const sessionAttrs = {
          ...attrs,
          "openclaw.gateway.ws.reason": evt.sessionEvent.reason,
          "openclaw.gateway.ws.delivery": evt.sessionEvent.delivery,
        };
        runtime.gatewayWsSessionEventFramesCounter.add(evt.count, sessionAttrs);
        runtime.gatewayWsSessionEventBytesCounter.add(evt.bytes, sessionAttrs);
      }
    },
    "gateway.ws.connections"(evt, metadata) {
      if (metadata.trusted) {
        runtime.gatewayWsOperatorConnectionsGauge.record(evt.operators);
      }
    },
    "sessions.list.retention"(evt, metadata) {
      if (metadata.trusted) {
        runtime.sessionsListRetainedViewsGauge.record(evt.views);
        runtime.sessionsListRetainedRefsGauge.record(evt.refs);
        runtime.sessionsListRetainedBytesGauge.record(evt.estimatedBytes);
      }
    },
    "sessions.projection.retention"(evt, metadata) {
      if (metadata.trusted) {
        runtime.sessionProjectionOwnersGauge.record(evt.projections);
        runtime.sessionProjectionRowsRetainedEntriesGauge.record(evt.entries);
        runtime.sessionProjectionRowsRetainedBytesGauge.record(evt.estimatedBytes);
        runtime.sessionProjectionRowsEstimateTruncatedGauge.record(evt.truncatedProjections);
      }
    },
    "sessions.event.retention"(evt, metadata) {
      if (metadata.trusted) {
        runtime.sessionEventRowsRetainedEntriesGauge.record(evt.entries);
        runtime.sessionEventRowsRetainedBytesGauge.record(evt.estimatedBytes);
      }
    },
    "sessions.event.rows.reset"(evt, metadata) {
      if (metadata.trusted) {
        runtime.sessionEventRowsResetCounter.add(evt.count, { cause: evt.cause });
      }
    },
    "worker.request"(evt, metadata, { postgres, retainPostgres, workerDatabase }) {
      if (
        !runtime.tracesEnabled ||
        !metadata.trusted ||
        evt.phase !== "completed" ||
        (evt.kind !== "sqlite_read" && evt.kind !== "sqlite_writer") ||
        evt.durationMs === undefined ||
        (!postgres && evt.durationMs < SQLITE_WORKER_REQUEST_SPAN_MIN_MS)
      ) {
        return;
      }
      const traceContext = runtime.internalOrTrustedTraceContext(evt, metadata);
      const workerParent = postgres
        ? undefined
        : (dispatchSpans.liveContext(traceContext) ??
          runtime.exportedInternalOrTrustedContext(evt, metadata) ??
          dispatchSpans.parentContext(traceContext) ??
          runtime.internalOrTrustedExplicitParentContext(evt, metadata));
      const attrs: Record<string, string | number> = {
        "openclaw.sqlite.kind": evt.kind === "sqlite_writer" ? "writer" : "read",
        "openclaw.sqlite.request_class": evt.requestClass,
      };
      const timing = evt.timing;
      if (timing) {
        const between = (start?: number, end?: number) =>
          start === undefined || end === undefined
            ? undefined
            : Math.round(Math.max(0, end - start) * 10) / 10;
        assignOptionalNumberAttrs(attrs, "openclaw.sqlite.", {
          queue_wait_ms: between(timing.enqueued, timing.dispatched),
          delivery_ms: between(timing.posted, timing.received),
          admission_wait_ms: timing.admissionWaitMs,
          lock_wait_ms: timing.lockWaitMs,
          execute_ms: between(timing.executeStarted, timing.executeFinished),
          commit_ms: timing.commitMs,
          native_commit_ms: timing.nativeCommitMs,
          wal_checkpoint_ms: timing.walCheckpointMs,
          wal_checkpoint_overlap_ms: timing.walCheckpointOverlapMs,
        });
      }
      const postgresTiming = workerDatabase?.postgresTiming;
      if (postgresTiming) {
        assignOptionalNumberAttrs(attrs, "openclaw.postgresql.", {
          lock_wait_ms: postgresTiming.lockWaitMs,
          statement_ms: postgresTiming.statementMs,
          commit_ms: postgresTiming.commitMs,
        });
      }
      if (evt.lockHolderOperation) {
        attrs["openclaw.sqlite.lock_holder_operation"] = normalizeDiagnosticValue(
          evt.lockHolderOperation,
        );
      }
      const { durationMs, ts } = evt;
      if (postgres) {
        dispatchSpans.recordPostgres(traceContext, postgres, retainPostgres, (batch) =>
          recordDatabaseRequest(
            runtime,
            attrs,
            durationMs,
            ts,
            batch,
            workerParent,
            workerDatabase,
          ),
        );
      } else {
        recordDatabaseRequest(
          runtime,
          attrs,
          durationMs,
          ts,
          undefined,
          workerParent,
          workerDatabase,
        );
      }
    },
    "gateway.rpc"(evt, metadata) {
      if (!metadata.trusted || (evt.phase === "response" && evt.firstResponse === false)) {
        return;
      }
      const attrs = { "openclaw.gateway.rpc.method": evt.method };
      if (evt.phase === "received") {
        runtime.gatewayRpcRequestsCounter.add(1, attrs);
        if (!preparesDispatch) {
          prepareRpcDispatch(runtime, dispatchSpans, evt, metadata);
        }
        return;
      }
      const outcomeAttrs = {
        "openclaw.gateway.rpc.phase": evt.phase,
        "openclaw.gateway.rpc.outcome": evt.outcome,
      };
      runtime.gatewayRpcOutcomesCounter.add(1, outcomeAttrs);
      switch (evt.phase) {
        case "response":
          if (evt.outcome === "ok" && evt.sessionsList?.baseMissReason) {
            runtime.sessionsListBaseMissesCounter.add(1, {
              reason: evt.sessionsList.baseMissReason,
            });
          }
          if (evt.outcome === "ok" || evt.outcome === "error") {
            runtime.gatewayRpcFirstResponseHistogram.record(evt.durationMs, attrs);
          }
          break;
        case "handler":
          runtime.gatewayRpcHandlerHistogram.record(evt.durationMs, attrs);
          runtime.gatewayRpcAdmissionHistogram.record(evt.admissionMs, attrs);
          break;
        case "dispatch":
          if (evt.queueWaitMs !== undefined) {
            runtime.gatewayRpcQueueWaitHistogram.record(evt.queueWaitMs, attrs);
          }
          break;
      }
      const parentContext = rpcSpanParent(runtime, dispatchSpans, evt, metadata);
      if (!parentContext) {
        return;
      }
      const spanAttrs = {
        ...attrs,
        ...outcomeAttrs,
        ...(evt.phase === "handler"
          ? {
              "openclaw.gateway.rpc.admission_ms": evt.admissionMs,
              ...(evt.reply ? { "openclaw.gateway.rpc.reply_type": evt.reply.type } : {}),
              ...(evt.reply?.bytes !== undefined
                ? { "openclaw.gateway.rpc.reply_bytes": evt.reply.bytes }
                : {}),
            }
          : {}),
        ...(evt.phase === "dispatch" ? { "openclaw.gateway.rpc.response": evt.response } : {}),
      };
      const liveDispatch =
        evt.phase === "dispatch"
          ? dispatchSpans.take(runtime.internalOrTrustedTraceContext(evt, metadata))
          : undefined;
      if (liveDispatch) {
        runtime.setSpanAttrs(liveDispatch.span, spanAttrs);
      }
      const span =
        liveDispatch?.span ??
        runtime.spanWithDuration(`openclaw.gateway.rpc.${evt.phase}`, spanAttrs, evt.durationMs, {
          endTimeMs: evt.ts,
          parentContext,
        });
      if (evt.outcome === "error" || evt.outcome === "threw") {
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      if (liveDispatch) {
        dispatchSpans.end(liveDispatch, liveDispatch.startedAt + evt.durationMs);
      } else {
        span.end(evt.ts);
      }
    },
    "queue.lane.enqueue"(evt) {
      const attrs = { "openclaw.lane": normalizeDiagnosticLane(evt.lane) };
      runtime.laneEnqueueCounter.add(1, attrs);
      runtime.queueDepthHistogram.record(evt.queueSize, attrs);
    },
    "queue.lane.dequeue"(evt) {
      const attrs = { "openclaw.lane": normalizeDiagnosticLane(evt.lane) };
      runtime.laneDequeueCounter.add(1, attrs);
      runtime.queueDepthHistogram.record(evt.queueSize, attrs);
      if (typeof evt.waitMs === "number") {
        runtime.queueWaitHistogram.record(evt.waitMs, attrs);
      }
    },
    "session.state"(evt) {
      const attrs: Record<string, string> = { "openclaw.state": evt.state };
      if (evt.reason) {
        attrs["openclaw.reason"] = redactSensitiveText(evt.reason);
      }
      runtime.sessionStateCounter.add(1, attrs);
    },
    "session.turn.created"(evt) {
      runtime.sessionTurnCreatedCounter.add(1, {
        "openclaw.agent": normalizeDiagnosticValue(evt.agentId, "unknown"),
        "openclaw.channel": normalizeDiagnosticValue(evt.channel, "unknown"),
        "openclaw.trigger": evt.trigger,
      });
    },
    "session.stuck"(evt) {
      const attrs: Record<string, string> = { "openclaw.state": evt.state };
      runtime.sessionStuckCounter.add(1, attrs);
      if (typeof evt.ageMs === "number") {
        runtime.sessionStuckAgeHistogram.record(evt.ageMs, attrs);
      }
      if (!runtime.tracesEnabled) {
        return;
      }
      const spanAttrs: Record<string, string | number> = { ...attrs };
      spanAttrs["openclaw.queueDepth"] = evt.queueDepth ?? 0;
      spanAttrs["openclaw.ageMs"] = evt.ageMs;
      const span = runtime.tracer.startSpan("openclaw.session.stuck", { attributes: spanAttrs });
      span.setStatus({ code: SpanStatusCode.ERROR, message: "session stuck" });
      span.end();
    },
    "session.recovery.requested"(evt) {
      const attrs = sessionRecoveryAttrs(evt);
      attrs["openclaw.action"] = evt.allowActiveAbort ? "abort" : "recover";
      runtime.sessionRecoveryRequestedCounter.add(1, attrs);
      runtime.sessionRecoveryAgeHistogram.record(evt.ageMs, attrs);
    },
    "session.recovery.completed"(evt) {
      const attrs = sessionRecoveryAttrs(evt);
      attrs["openclaw.status"] = evt.status;
      attrs["openclaw.action"] = normalizeDiagnosticValue(evt.action, "unknown");
      if (evt.outcomeReason) {
        attrs["openclaw.reason"] = redactSensitiveText(evt.outcomeReason);
      }
      runtime.sessionRecoveryCompletedCounter.add(1, attrs);
      runtime.sessionRecoveryAgeHistogram.record(evt.ageMs, attrs);
    },
    "talk.event"(evt, metadata) {
      if (!metadata.trusted) {
        return;
      }
      const attrs = {
        "openclaw.talk.brain": normalizeDiagnosticValue(evt.brain),
        "openclaw.talk.event_type": normalizeDiagnosticValue(evt.talkEventType),
        "openclaw.talk.mode": normalizeDiagnosticValue(evt.mode),
        "openclaw.talk.provider": normalizeDiagnosticValue(evt.provider),
        "openclaw.talk.transport": normalizeDiagnosticValue(evt.transport),
      };
      runtime.talkEventCounter.add(1, attrs);
      if (typeof evt.durationMs === "number") {
        runtime.talkEventDurationHistogram.record(evt.durationMs, attrs);
      }
      if (typeof evt.byteLength === "number") {
        runtime.talkAudioBytesHistogram.record(evt.byteLength, attrs);
      }
    },
    "run.attempt"(evt) {
      runtime.runAttemptCounter.add(1, { "openclaw.attempt": evt.attempt });
    },
    "tool.loop"(evt) {
      const attrs = {
        "openclaw.toolName": normalizeDiagnosticValue(evt.toolName, "tool"),
        "openclaw.loop.level": evt.level,
        "openclaw.loop.action": evt.action,
        "openclaw.loop.detector": evt.detector,
        "openclaw.loop.count": evt.count,
        ...(evt.pairedToolName
          ? { "openclaw.loop.paired_tool": normalizeDiagnosticValue(evt.pairedToolName, "tool") }
          : {}),
      };
      runtime.toolLoopCounter.add(1, attrs);
      if (!runtime.tracesEnabled) {
        return;
      }
      const spanAttrs: Record<string, string | number | boolean> = { ...attrs };
      runtime.addRunAttrs(spanAttrs, evt);
      const span = runtime.spanWithDuration("openclaw.tool.loop", spanAttrs, 0, {
        endTimeMs: evt.ts,
      });
      if (evt.level === "critical" || evt.action === "block") {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: `${evt.detector}:${evt.action}`,
        });
      }
      span.end(evt.ts);
    },
    "diagnostic.memory.sample": (evt, metadata) => {
      recordMemoryUsageMetrics(evt);
      const totals = metadata.trusted && evt.memory.sessionRowSelections;
      if (!totals) {
        return;
      }
      for (const selection of totals.selections) {
        const key = `${selection.kind}:${selection.task}`;
        const previous = rowSelections.selections.get(key);
        const attrs = { kind: selection.kind, task: selection.task };
        runtime.sessionRowSelectionsCounter.add(selection.calls - (previous?.calls ?? 0), attrs);
        runtime.sessionRowSelectionRowsCounter.add(selection.rows - (previous?.rows ?? 0), attrs);
        rowSelections.selections.set(key, selection);
      }
      runtime.sessionRowSelectionResetsCounter.add(totals.resets - rowSelections.resets);
      rowSelections.resets = totals.resets;
    },
    "diagnostic.memory.pressure"(evt) {
      const attrs = {
        "openclaw.memory.level": evt.level,
        "openclaw.memory.reason": evt.reason,
      };
      runtime.memoryPressureCounter.add(1, attrs);
      recordMemoryUsageMetrics(evt, attrs);
      if (!runtime.tracesEnabled) {
        return;
      }
      const spanAttrs: Record<string, string | number | boolean> = {
        ...attrs,
        "openclaw.memory.rss_bytes": evt.memory.rssBytes,
        "openclaw.memory.heap_used_bytes": evt.memory.heapUsedBytes,
        "openclaw.memory.heap_total_bytes": evt.memory.heapTotalBytes,
        "openclaw.memory.external_bytes": evt.memory.externalBytes,
        "openclaw.memory.array_buffers_bytes": evt.memory.arrayBuffersBytes,
      };
      assignOptionalNumberAttrs(spanAttrs, "openclaw.memory.", {
        threshold_bytes: evt.thresholdBytes,
        rss_growth_bytes: evt.rssGrowthBytes,
        window_ms: evt.windowMs,
      });
      const span = runtime.spanWithDuration("openclaw.memory.pressure", spanAttrs, 0, {
        endTimeMs: evt.ts,
      });
      if (evt.level === "critical") {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: evt.reason,
        });
      }
      span.end(evt.ts);
    },
    "diagnostic.async_queue.dropped"(evt) {
      runtime.asyncQueueDroppedCounter.add(evt.droppedEvents, {
        "openclaw.diagnostic.async_queue.drop_class": "total",
      });
      for (const [dropClass, field] of [
        ["trusted", "droppedTrustedEvents"],
        ["untrusted", "droppedUntrustedEvents"],
        ["priority", "droppedPriorityEvents"],
      ] as const) {
        if (evt[field] !== undefined) {
          runtime.asyncQueueDroppedCounter.add(evt[field], {
            "openclaw.diagnostic.async_queue.drop_class": dropClass,
          });
        }
      }
    },
    "run.completed"(evt, metadata, privateData) {
      const attrs: Record<string, string | number> = {
        "openclaw.outcome": evt.outcome,
        "openclaw.provider": evt.provider ?? "unknown",
        "openclaw.model": evt.model ?? "unknown",
      };
      if (evt.channel) {
        attrs["openclaw.channel"] = evt.channel;
      }
      if (evt.blockedBy) {
        attrs["openclaw.blocked_by"] = normalizeDiagnosticValue(evt.blockedBy, "unknown");
      }
      runtime.durationHistogram.record(evt.durationMs, attrs);
      if (!runtime.tracesEnabled) {
        return;
      }
      const spanAttrs: Record<string, string | number | boolean> = {
        "openclaw.outcome": evt.outcome,
      };
      runtime.addRunAttrs(spanAttrs, evt);
      if (evt.blockedBy) {
        spanAttrs["openclaw.blocked_by"] = normalizeDiagnosticValue(evt.blockedBy, "unknown");
      }
      if (evt.errorCategory) {
        spanAttrs["openclaw.errorCategory"] = normalizeDiagnosticValue(evt.errorCategory, "other");
      }
      const redactedError = normalizeOtelErrorMessage(privateData.errorMessage);
      if (redactedError) {
        spanAttrs["openclaw.error"] = redactedError;
      }
      if (runtime.captureContent) {
        assignOtelContentAttr(spanAttrs, "input.value", privateData.messageContent?.userPrompt);
        assignOtelContentAttr(spanAttrs, "output.value", privateData.messageContent?.finalResponse);
      }
      const trustedTrace = runtime.trustedTraceContext(evt, metadata);
      const trackedSpan = trustedTrace?.spanId
        ? runtime.activeTrustedSpans.get(trustedTrace.spanId)
        : undefined;
      const span =
        trackedSpan ??
        runtime.spanWithDuration("openclaw.run", spanAttrs, evt.durationMs, {
          parentContext: runtime.activeTrustedParentContext(evt, metadata),
          endTimeMs: evt.ts,
        });
      runtime.setSpanAttrs(span, spanAttrs);
      if (evt.outcome === "error") {
        const message =
          redactedError ?? (evt.errorCategory ? redactSensitiveText(evt.errorCategory) : undefined);
        span.setStatus({
          code: SpanStatusCode.ERROR,
          ...(message ? { message } : {}),
        });
      }
      runtime.completeTurnSpan(trustedTrace, span, evt.ts, metadata);
    },
  } satisfies DiagnosticHandlers;
}
