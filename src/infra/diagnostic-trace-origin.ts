import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { DiagnosticTraceContext } from "./diagnostic-trace-context.js";

type ExportedSpan = Pick<DiagnosticTraceContext, "traceId" | "spanId"> & { traceparent?: string };
type LocalSpan = { span: ExportedSpan; parent?: ExportedSpan };

const localSpans = resolveGlobalSingleton(
  Symbol.for("openclaw.diagnosticTrace.localSpans.v2"),
  () => new WeakMap<object, LocalSpan>(),
);

export function isLocalDiagnosticSpan(value: unknown): boolean {
  return typeof value === "object" && value !== null && localSpans.has(value);
}

export function withSpanOrigin<const T extends DiagnosticTraceContext>(
  context: T,
  local: boolean,
  source?: object,
): T {
  if (local) {
    const origin = source && localSpans.get(source);
    localSpans.set(
      context,
      origin ?? { span: { traceId: context.traceId, spanId: context.spanId } },
    );
  }
  return context;
}

export function bindDiagnosticParent(
  child: DiagnosticTraceContext,
  parent: DiagnosticTraceContext,
) {
  const exported = localSpans.get(parent)?.span;
  if (!exported || child.parentKind !== "local" || child.parentSpanId !== parent.spanId) {
    return;
  }
  const origin = localSpans.get(child);
  if (origin) {
    origin.parent = exported;
  }
  if (exported.traceparent) {
    Object.assign(child, { exportedParent: Object.freeze({ ...exported }) });
  }
}

export function diagnosticTraceHandoff(
  context: DiagnosticTraceContext & { exportedParent?: ExportedSpan },
) {
  const origin = localSpans.get(context);
  const self = origin?.span;
  const span =
    self && self.traceId === context.traceId && self.spanId === context.spanId ? self : undefined;
  const source = origin?.parent ?? context.exportedParent;
  const parent =
    source &&
    context.parentKind === "local" &&
    context.parentSpanId &&
    source.traceId === context.traceId &&
    source.spanId === context.parentSpanId
      ? source
      : undefined;
  return span || parent ? { span, parent } : undefined;
}

export function needsDiagnosticTraceSnapshot(value: object) {
  const trace: unknown = Object.getOwnPropertyDescriptor(value, "trace")?.value;
  return (
    typeof trace === "object" &&
    trace !== null &&
    (localSpans.has(trace) || Object.hasOwn(trace, "exportedParent"))
  );
}

export function copyDiagnosticTraceOrigin(source: object, snapshot: object): void {
  if (!("trace" in snapshot) || typeof snapshot.trace !== "object" || snapshot.trace === null) {
    return;
  }
  if (Object.hasOwn(snapshot.trace, "exportedParent")) {
    Reflect.deleteProperty(snapshot.trace, "exportedParent");
  }
  const trace: unknown = Object.getOwnPropertyDescriptor(source, "trace")?.value;
  const origin = typeof trace === "object" && trace !== null && localSpans.get(trace);
  if (origin) {
    const { traceId, spanId } = origin.span;
    localSpans.set(snapshot.trace, { span: { traceId, spanId } });
  }
}
