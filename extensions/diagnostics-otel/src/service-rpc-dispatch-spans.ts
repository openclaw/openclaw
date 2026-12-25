import {
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
  type SpanContext,
} from "@opentelemetry/api";
import type { DiagnosticTraceContext } from "openclaw/plugin-sdk/diagnostic-runtime";
import type { OtelDiagnosticEventPrivateData } from "./service-events.js";

const MAX_LIVE_RPC_DISPATCH_SPANS = 4096;
const MAX_RETAINED_RPC_DISPATCH_CONTEXTS = 1024;
const MAX_PENDING_POSTGRES_STATEMENTS = 8192;

type PostgresBatch = NonNullable<OtelDiagnosticEventPrivateData["postgres"]>;
type LiveDispatch = {
  span: Span;
  startedAt: number;
  postgres?: Array<{ record: () => void; release?: () => void }>;
  pending?: number;
  dropped?: number;
  droppedRequests?: number;
  droppedFailures?: number;
};

export type RpcDispatchSpans = ReturnType<typeof createRpcDispatchSpans>;

export function createRpcDispatchSpans() {
  const live = new Map<string, LiveDispatch>();
  let pendingStatements = 0;
  const end = (entry: LiveDispatch, ts: number) => {
    pendingStatements -= entry.pending ?? 0;
    if (entry.dropped) {
      entry.span.setAttribute("openclaw.postgresql.statements_dropped", entry.dropped);
    }
    if (entry.droppedRequests) {
      entry.span.setAttribute("openclaw.postgresql.requests_dropped", entry.droppedRequests);
    }
    if (entry.droppedFailures) {
      entry.span.setAttribute("openclaw.postgresql.failed_requests_dropped", entry.droppedFailures);
    }
    try {
      entry.span.end(ts);
      entry.postgres?.forEach(({ record }) => record());
    } finally {
      entry.postgres?.forEach(({ release }) => release?.());
    }
  };
  const retained = new Map<string, SpanContext>();
  const keyOf = (traceContext: DiagnosticTraceContext | undefined) =>
    traceContext?.spanId ? `${traceContext.traceId}:${traceContext.spanId}` : undefined;
  return {
    end,
    recordPostgres(
      traceContext: DiagnosticTraceContext | undefined,
      batch: PostgresBatch,
      retain: OtelDiagnosticEventPrivateData["retainPostgres"],
      record: (batch: PostgresBatch) => void,
    ): void {
      const key = keyOf(traceContext);
      const entry = key && live.get(key);
      if (!entry) {
        record(batch);
        return;
      }
      const slots = Math.max(1, batch.statements.length);
      if (batch.omitted || pendingStatements + slots > MAX_PENDING_POSTGRES_STATEMENTS) {
        entry.dropped = (entry.dropped ?? 0) + batch.dropped + batch.statements.length;
        entry.droppedRequests = (entry.droppedRequests ?? 0) + 1;
        if (batch.failed) {
          entry.droppedFailures = (entry.droppedFailures ?? 0) + 1;
        }
        return;
      }
      pendingStatements += slots;
      entry.pending = (entry.pending ?? 0) + slots;
      (entry.postgres ??= []).push({ record: () => record(batch), release: retain?.() });
    },
    has(traceContext: DiagnosticTraceContext | undefined): boolean {
      const key = keyOf(traceContext);
      return key !== undefined && (live.has(key) || retained.has(key));
    },
    start(traceContext: DiagnosticTraceContext | undefined, span: Span, ts: number): void {
      const key = keyOf(traceContext);
      if (!key) {
        span.end(ts);
        return;
      }
      for (const [staleKey, stale] of live) {
        if (live.size < MAX_LIVE_RPC_DISPATCH_SPANS) {
          break;
        }
        live.delete(staleKey);
        stale.span.setStatus({ code: SpanStatusCode.ERROR, message: "completion not observed" });
        end(stale, stale.startedAt);
      }
      live.set(key, { span, startedAt: ts });
    },
    take(traceContext: DiagnosticTraceContext | undefined): LiveDispatch | undefined {
      const key = keyOf(traceContext);
      const entry = key ? live.get(key) : undefined;
      if (key && entry) {
        live.delete(key);
        retained.set(key, entry.span.spanContext());
        for (const oldKey of retained.keys()) {
          if (retained.size <= MAX_RETAINED_RPC_DISPATCH_CONTEXTS) {
            break;
          }
          retained.delete(oldKey);
        }
      }
      return entry;
    },
    liveContext(traceContext: DiagnosticTraceContext | undefined): Context | undefined {
      const key = keyOf(traceContext);
      const span = key ? live.get(key)?.span : undefined;
      return span ? trace.setSpanContext(ROOT_CONTEXT, span.spanContext()) : undefined;
    },
    endAll(ts: number): void {
      for (const entry of live.values()) {
        end(entry, ts);
      }
      live.clear();
      retained.clear();
    },
    // Known gap: a completed dispatch context is retained for the latest 1,024 completed
    // requests, so request-stage children reported after that many later completions export
    // as root spans.
    parentContext(traceContext: DiagnosticTraceContext | undefined): Context | undefined {
      const key = keyOf(traceContext);
      const spanContext = key
        ? (live.get(key)?.span.spanContext() ?? retained.get(key))
        : undefined;
      return spanContext ? trace.setSpanContext(ROOT_CONTEXT, spanContext) : undefined;
    },
  };
}
