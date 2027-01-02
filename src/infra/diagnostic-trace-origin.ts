import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { DiagnosticTraceContext } from "./diagnostic-trace-types.js";

type ExportedSpan = { traceId: string; spanId?: string; exported?: unknown; remote: boolean };
type SpanOrigin = { span: ExportedSpan; parent?: ExportedSpan };

const origins = resolveGlobalSingleton(
  Symbol.for("openclaw.diagnosticTrace.spanOrigins"),
  () => new WeakMap<object, SpanOrigin>(),
);

export function isLocalDiagnosticSpan(value: unknown): boolean {
  return typeof value === "object" && value !== null && origins.get(value)?.span.remote === false;
}

function bindOrigin(context: DiagnosticTraceContext, remote: boolean) {
  const binding: SpanOrigin = {
    span: { traceId: context.traceId, spanId: context.spanId, remote },
  };
  origins.set(context, binding);
  return binding;
}

export function withSpanOrigin<const T extends DiagnosticTraceContext>(
  context: T,
  source: object | "local" | "remote",
): T {
  if (typeof source === "string") {
    bindOrigin(context, source === "remote");
  } else {
    const origin = origins.get(source);
    if (origin) {
      origins.set(context, origin);
    }
  }
  return context;
}

function matchesParent(child: DiagnosticTraceContext, parent: ExportedSpan) {
  return (
    child.parentKind === (parent.remote ? undefined : "local") &&
    child.traceId === parent.traceId &&
    child.parentSpanId === parent.spanId
  );
}

export function withDiagnosticParent(
  child: DiagnosticTraceContext,
  parent: ExportedSpan | undefined,
) {
  if (parent && matchesParent(child, parent)) {
    const origin = origins.get(child) ?? bindOrigin(child, false);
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
  if (origin && !origin.span.remote) {
    const { traceId, spanId } = origin.span;
    origins.set(snapshot.trace, { span: { traceId, spanId, remote: false } });
  }
}
