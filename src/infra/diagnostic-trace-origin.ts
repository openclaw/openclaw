import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const localSpans = resolveGlobalSingleton(
  Symbol.for("openclaw.diagnosticTrace.localSpans"),
  () => new WeakSet<object>(),
);

export function isLocalDiagnosticSpan(value: unknown): boolean {
  return typeof value === "object" && value !== null && localSpans.has(value);
}

export function withSpanOrigin<const T extends object>(context: T, local: boolean): T {
  if (local) {
    localSpans.add(context);
  }
  return context;
}

export function copyDiagnosticTraceOrigin(source: object, snapshot: object): void {
  if (!("trace" in snapshot) || typeof snapshot.trace !== "object" || snapshot.trace === null) {
    return;
  }
  if (isLocalDiagnosticSpan(Object.getOwnPropertyDescriptor(source, "trace")?.value)) {
    localSpans.add(snapshot.trace);
  }
}
