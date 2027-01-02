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

export function withSpanOrigin<const T extends DiagnosticTraceContext>(
  context: T,
  local: boolean,
  source?: object,
): T {
  if (local) {
    localSpans.set(
      context,
      (source && localSpans.get(source)) ?? {
        span: { traceId: context.traceId, spanId: context.spanId },
      },
    );
  }
  return context;
}

export function withDiagnosticParent(
  child: DiagnosticTraceContext,
  parent: ExportedSpan | undefined,
) {
  const origin = localSpans.get(child);
  if (
    origin &&
    parent &&
    child.parentKind === (parent.remote ? undefined : "local") &&
    child.traceId === parent.traceId &&
    child.parentSpanId === parent.spanId
  ) {
    origin.parent = parent;
  }
  return child;
}

export function diagnosticTraceHandoff(context: DiagnosticTraceContext) {
  const origin = localSpans.get(context);
  if (!origin || origin.span.traceId !== context.traceId || origin.span.spanId !== context.spanId) {
    return undefined;
  }
  if (
    origin.parent &&
    (context.parentKind !== (origin.parent.remote ? undefined : "local") ||
      origin.parent.traceId !== context.traceId ||
      origin.parent.spanId !== context.parentSpanId)
  ) {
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
