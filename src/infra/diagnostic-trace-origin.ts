import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { DiagnosticTraceContext } from "./diagnostic-trace-types.js";

type ExportedSpan = { traceId: string; spanId?: string; exported?: unknown; remote?: true };
type LocalSpan = { span: ExportedSpan; parent?: ExportedSpan };

const localSpans = resolveGlobalSingleton(
  Symbol.for("openclaw.diagnosticTrace.localSpans.v2"),
  () => new WeakMap<object, LocalSpan>(),
);

export function isLocalDiagnosticSpan(value: unknown): boolean {
  return typeof value === "object" && value !== null && localSpans.has(value);
}

function bindOrigin(context: DiagnosticTraceContext, origin?: LocalSpan) {
  const binding = origin ?? { span: { traceId: context.traceId, spanId: context.spanId } };
  localSpans.set(context, binding);
  return binding;
}

export function withSpanOrigin<const T extends DiagnosticTraceContext>(
  context: T,
  local: boolean,
  source?: object,
): T {
  if (local) {
    bindOrigin(context, source && localSpans.get(source));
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
    const origin = localSpans.get(child) ?? bindOrigin(child);
    origin.parent = parent;
  }
  return child;
}

export function diagnosticTraceHandoff(context: DiagnosticTraceContext) {
  const origin = localSpans.get(context);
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
  const origin = typeof trace === "object" && trace !== null && localSpans.get(trace);
  if (origin) {
    const { traceId, spanId } = origin.span;
    localSpans.set(snapshot.trace, { span: { traceId, spanId } });
  }
}
