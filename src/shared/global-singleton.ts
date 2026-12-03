/**
 * Process-local singleton helpers for registries, caches, and SDK-visible shared state.
 * Keys must be symbols so unrelated modules cannot collide on `globalThis` property names.
 */
const GLOBAL_SINGLETON_RESETS_KEY = Symbol.for("openclaw.globalSingletonLifecycleResets");

type GlobalSingletonLifecycle =
  | "close-and-restart"
  | "close-only"
  | "plugin-registry"
  | "shared-state";
type InternalSingletonLifecycle = GlobalSingletonLifecycle | "native-workers";
type GlobalSingletonReset<T> = (value: T) => void | Promise<void>;
type RegisteredGlobalSingletonReset = {
  lifecycle: InternalSingletonLifecycle;
  reset: () => void | Promise<void>;
};

function resolveGlobalSingletonResetRegistry(): Map<symbol, RegisteredGlobalSingletonReset> {
  const globalStore = globalThis as Record<PropertyKey, unknown>;
  const existing = globalStore[GLOBAL_SINGLETON_RESETS_KEY];
  if (existing instanceof Map) {
    return existing as Map<symbol, RegisteredGlobalSingletonReset>;
  }
  const created = new Map<symbol, RegisteredGlobalSingletonReset>();
  globalStore[GLOBAL_SINGLETON_RESETS_KEY] = created;
  return created;
}

/** Observe an existing owner's state without initializing it or registering cleanup. */
export function readGlobalSingleton(key: symbol): unknown {
  // SAFETY: Singleton slots are symbol-keyed properties owned by this registry.
  const globalStore = globalThis as Record<PropertyKey, unknown>;
  return Object.hasOwn(globalStore, key) ? globalStore[key] : undefined;
}

/** Resolves a process-local singleton for caches and registries that tolerate helper lookup. */
export function resolveGlobalSingleton<T>(
  key: symbol,
  create: () => T,
  reset?: GlobalSingletonReset<T>,
  lifecycle: GlobalSingletonLifecycle = "close-and-restart",
): T {
  return resolveLifecycleSingleton(key, create, reset, lifecycle);
}

/** Internal registration for the native worker owner, which drains after its clients. */
export function resolveNativeWorkerSingleton<T>(
  key: symbol,
  create: () => T,
  reset: GlobalSingletonReset<T>,
): T {
  return resolveLifecycleSingleton(key, create, reset, "native-workers");
}

function resolveLifecycleSingleton<T>(
  key: symbol,
  create: () => T,
  reset: GlobalSingletonReset<T> | undefined,
  lifecycle: InternalSingletonLifecycle,
): T {
  const globalStore = globalThis as Record<PropertyKey, unknown>;
  let value: T;
  if (Object.hasOwn(globalStore, key)) {
    value = globalStore[key] as T;
  } else {
    value = create();
    globalStore[key] = value;
  }
  if (reset) {
    // Rent: duplicated runtime chunks share both the slot and its lifecycle owner.
    // Keep the callback registered across restarts and reset the shared value in place.
    resolveGlobalSingletonResetRegistry().set(key, {
      lifecycle,
      reset: () => reset(value),
    });
  }
  return value;
}

/** Resolves a process-local Map singleton for keyed caches backed by globalThis. */
export function resolveGlobalMap<TKey, TValue>(
  key: symbol,
  reset?: GlobalSingletonLifecycle | GlobalSingletonReset<Map<TKey, TValue>>,
  lifecycle?: GlobalSingletonLifecycle,
): Map<TKey, TValue> {
  return resolveGlobalSingleton(
    key,
    () => new Map<TKey, TValue>(),
    typeof reset === "string" ? (value) => value.clear() : reset,
    typeof reset === "string" ? reset : lifecycle,
  );
}

/** Resolves a lifecycle-owned process-local Set singleton. */
export function resolveGlobalSet<T>(key: symbol, lifecycle: GlobalSingletonLifecycle): Set<T> {
  return resolveGlobalSingleton(
    key,
    () => new Set<T>(),
    (value) => value.clear(),
    lifecycle,
  );
}

/** Resets every opt-in singleton while preserving shared object identity for the next lifecycle. */
export async function drainGlobalSingletonLifecycleState(
  event: "close" | "plugin-registry" | "restart" | "shared-state" = "close",
  options: { retainSharedState?: boolean } = {},
): Promise<void> {
  const resets = [...resolveGlobalSingletonResetRegistry().values()].filter(({ lifecycle }) => {
    if (event === "shared-state") {
      return lifecycle === "shared-state";
    }
    if (lifecycle === "shared-state") {
      return event !== "plugin-registry" && !options.retainSharedState;
    }
    if (event === "plugin-registry") {
      return lifecycle === "plugin-registry";
    }
    if (lifecycle === "plugin-registry") {
      return false;
    }
    return event === "close" || lifecycle === "close-and-restart" || lifecycle === "native-workers";
  });
  const runPhase = (native: boolean) =>
    Promise.allSettled(
      resets
        .filter(({ lifecycle }) => (lifecycle === "native-workers") === native)
        .map(({ reset }) => {
          try {
            return Promise.resolve(reset());
          } catch (error) {
            return Promise.reject(
              error instanceof Error
                ? error
                : new Error("Global singleton reset failed", { cause: error }),
            );
          }
        }),
    );
  // Execution owners must surrender worker custody before the native supervisor retires.
  const settled = [...(await runPhase(false)), ...(await runPhase(true))];
  const errors = settled.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length > 0) {
    throw new AggregateError(errors, "Failed to reset global singleton lifecycle state");
  }
}
