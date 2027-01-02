import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { DiagnosticTraceContext } from "./diagnostic-trace-types.js";

type Origin = "local" | "remote" | "unbound";
type ExportedSpan = { traceId: string; spanId?: string; exported?: unknown; kind: Origin };
type SpanOrigin = { span: ExportedSpan; parent?: ExportedSpan };

const origins = resolveGlobalSingleton(
  Symbol.for("openclaw.diagnosticTrace.spanOrigins"),
  () => new WeakMap<object, SpanOrigin>(),
);

export function isLocalDiagnosticSpan(value: unknown): boolean {
  return typeof value === "object" && value !== null && origins.get(value)?.span.kind === "local";
}

function bindOrigin(context: DiagnosticTraceContext, kind: Origin) {
  const binding: SpanOrigin = {
    span: { traceId: context.traceId, spanId: context.spanId, kind },
  };
  origins.set(context, binding);
  return binding;
}

export function withSpanOrigin<const T extends DiagnosticTraceContext>(
  context: T,
  source: object | "remote" | "local",
  fallback?: "unbound",
): T {
  const origin = typeof source === "object" && origins.get(source);
  if (origin && origin.span.traceId === context.traceId && origin.span.spanId === context.spanId) {
    origins.set(context, origin);
  } else if (typeof source === "string" || fallback) {
    bindOrigin(context, typeof source === "string" ? source : "unbound");
  }
  return context;
}

function matchesParent(child: DiagnosticTraceContext, parent: ExportedSpan) {
  return (
    child.parentKind === (parent.kind === "local" ? "local" : undefined) &&
    child.traceId === parent.traceId &&
    child.parentSpanId === parent.spanId
  );
}

export function withDiagnosticParent(
  child: DiagnosticTraceContext,
  parent: ExportedSpan | undefined,
) {
  if (parent && matchesParent(child, parent)) {
    const origin = origins.get(child) ?? bindOrigin(child, "local");
    origin.parent = parent;
  }
  return child;
}

export function diagnosticTraceHandoff(context: DiagnosticTraceContext) {
  const origin = origins.get(context);
  if (!origin || origin.span.traceId !== context.traceId || origin.span.spanId !== context.spanId) {
    return undefined;
  }
  if (origin.parent && !matchesParent(context, origin.parent)) {
    return { span: origin.span };
  }
  return origin;
}

export function copyDiagnosticTraceOrigin(source: object, snapshot: object): void {
  if (!("trace" in snapshot) || typeof snapshot.trace !== "object" || snapshot.trace === null) {
    return;
  }
  const trace: unknown = Object.getOwnPropertyDescriptor(source, "trace")?.value;
  const origin = typeof trace === "object" && trace !== null && origins.get(trace);
  if (origin && origin.span.kind !== "remote") {
    const { traceId, spanId } = origin.span;
    origins.set(snapshot.trace, { span: { traceId, spanId, kind: origin.span.kind } });
  }
}
