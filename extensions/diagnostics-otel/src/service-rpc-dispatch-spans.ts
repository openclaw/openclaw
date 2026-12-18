import {
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
  type SpanContext,
} from "@opentelemetry/api";
import type { DiagnosticTraceContext } from "openclaw/plugin-sdk/diagnostic-runtime";

const MAX_LIVE_RPC_DISPATCH_SPANS = 4096;
const MAX_RETAINED_RPC_DISPATCH_CONTEXTS = 1024;

export type RpcDispatchSpans = ReturnType<typeof createRpcDispatchSpans>;

export function createRpcDispatchSpans() {
  const live = new Map<string, { span: Span; startedAt: number }>();
  const retained = new Map<string, SpanContext>();
  const keyOf = (traceContext: DiagnosticTraceContext | undefined) =>
    traceContext?.spanId ? `${traceContext.traceId}:${traceContext.spanId}` : undefined;
  return {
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
        stale.span.end(stale.startedAt);
      }
      live.set(key, { span, startedAt: ts });
    },
    take(
      traceContext: DiagnosticTraceContext | undefined,
    ): { span: Span; startedAt: number } | undefined {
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
      for (const { span } of live.values()) {
        span.end(ts);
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
