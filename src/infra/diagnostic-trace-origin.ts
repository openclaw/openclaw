import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { DiagnosticTraceContext } from "./diagnostic-trace-context.js";

type ExportedSpan = { traceparent?: string; proof?: string };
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
    localSpans.set(context, (source && localSpans.get(source)) ?? { span: {} });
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
  if (origin) {
    return origin;
  }
  if (context.parentKind === "local" && context.parentSpanId && context.exportedParent) {
    const { traceparent, proof } = context.exportedParent;
    return { parent: { traceparent, proof } };
  }
  return undefined;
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
  if (isLocalDiagnosticSpan(Object.getOwnPropertyDescriptor(source, "trace")?.value)) {
    localSpans.set(snapshot.trace, { span: {} });
  }
}
