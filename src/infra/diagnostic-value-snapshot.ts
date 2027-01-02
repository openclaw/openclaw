import { copyDiagnosticTraceOrigin, isLocalDiagnosticSpan } from "./diagnostic-trace-origin.js";

const immutableSnapshots = new WeakSet<object>();

export function cloneDiagnosticValueForListener<T extends object>(value: T, owned = false): T {
  if (immutableSnapshots.has(value)) {
    return value;
  }
  if (
    owned &&
    !("trace" in value && isLocalDiagnosticSpan(value.trace)) &&
    Object.getOwnPropertySymbols(value).length === 0 &&
    Object.values(value).every((nested) => isImmutableDiagnosticValue(nested))
  ) {
    immutableSnapshots.add(value);
    return Object.freeze(value);
  }
  const snapshot = structuredClone(value);
  copyDiagnosticTraceOrigin(value, snapshot);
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
