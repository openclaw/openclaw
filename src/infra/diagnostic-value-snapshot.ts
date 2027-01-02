import { copyDiagnosticTraceOrigin } from "./diagnostic-trace-origin.js";
import type { DiagnosticTraceContext } from "./diagnostic-trace-types.js";

const immutableSnapshots = new WeakSet<object>();
const publicTraceFields = [
  "traceId",
  "spanId",
  "parentSpanId",
  "traceFlags",
  "parentKind",
  "httpRequest",
] as const satisfies readonly (keyof DiagnosticTraceContext)[];

function listenerTrace(trace: object) {
  const fields: Record<string, unknown> = {};
  for (const key of publicTraceFields) {
    const field = Object.getOwnPropertyDescriptor(trace, key);
    if (field && "value" in field) {
      fields[key] = field.value;
    }
  }
  return fields;
}

export function cloneDiagnosticValueForListener<T extends object>(value: T, owned = false): T {
  if (immutableSnapshots.has(value)) {
    return value;
  }
  const trace = "trace" in value ? value.trace : undefined;
  const hasTrace = typeof trace === "object" && trace !== null;
  if (
    owned &&
    (!hasTrace || immutableSnapshots.has(trace)) &&
    Object.getOwnPropertySymbols(value).length === 0 &&
    Object.values(value).every((nested) => isImmutableDiagnosticValue(nested))
  ) {
    immutableSnapshots.add(value);
    return Object.freeze(value);
  }
  const snapshot = structuredClone(hasTrace ? { ...value, trace: listenerTrace(trace) } : value);
  if ("trace" in snapshot && typeof snapshot.trace === "object" && snapshot.trace !== null) {
    copyDiagnosticTraceOrigin(value, snapshot);
    freezeOwnedDiagnosticSnapshot(snapshot.trace);
  }
  return freezeOwnedDiagnosticSnapshot(snapshot);
}

export function freezeOwnedDiagnosticSnapshot<T extends object>(snapshot: T): T {
  if (freezeDiagnosticValue(snapshot, new WeakSet())) {
    immutableSnapshots.add(snapshot);
  }
  return snapshot;
}

export function createDiagnosticValueForListeners<T extends object>(
  value: T,
  owned = false,
): () => T {
  let shared: T | undefined;
  return () => {
    if (shared) {
      return shared;
    }
    const snapshot = cloneDiagnosticValueForListener(value, owned);
    if (immutableSnapshots.has(snapshot)) {
      shared = snapshot;
    }
    return snapshot;
  };
}

function isImmutableDiagnosticValue(value: unknown, seen?: WeakSet<object>): boolean {
  if (!value || typeof value !== "object") {
    return typeof value !== "function" && typeof value !== "symbol";
  }
  if (immutableSnapshots.has(value) || seen?.has(value)) {
    return true;
  }
  const prototype = Object.getPrototypeOf(value);
  if (
    !Object.isFrozen(value) ||
    (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null)
  ) {
    return false;
  }
  let visited = seen;
  return Reflect.ownKeys(value).every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key === "symbol" || !("value" in descriptor)) {
      return false;
    }
    if (descriptor.value && typeof descriptor.value === "object") {
      (visited ??= new WeakSet()).add(value);
    }
    return isImmutableDiagnosticValue(descriptor.value, visited);
  });
}

function freezeDiagnosticValue(value: unknown, seen: WeakSet<object>): boolean {
  if (!value || typeof value !== "object" || immutableSnapshots.has(value) || seen.has(value)) {
    return true;
  }
  if (ArrayBuffer.isView(value)) {
    return false;
  }
  seen.add(value);
  const prototype = Object.getPrototypeOf(value);
  let shareable =
    prototype === Object.prototype || prototype === Array.prototype || prototype === null;
  for (const nested of Object.values(value)) {
    if (!freezeDiagnosticValue(nested, seen)) {
      shareable = false;
    }
  }
  Object.freeze(value);
  return shareable;
}
