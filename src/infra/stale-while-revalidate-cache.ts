import { getOrCreatePromise } from "../shared/lazy-promise.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import { racePromiseWithAbortSignal } from "./abort-signal.js";
import { pruneMapToMaxSize } from "./map-size.js";

type CacheEntry<T> = { expiresAt: number } & (
  | { kind: "value"; value: T }
  | { kind: "error"; error: unknown }
);

export function createStaleWhileRevalidateCache<T>(options: {
  maxEntries: number;
  maxPending?: number;
  ttlMs: number;
  cacheable?: (value: T) => boolean;
  errorTtlMs?: (error: unknown) => number;
  onBackgroundError?: (error: unknown) => void;
}) {
  let values = new Map<string, CacheEntry<T>>();
  let pending = new Map<string, Promise<T>>();
  let active = 0;
  return {
    async read(
      key: string,
      load: (previous: T | undefined) => Promise<T>,
      readOptions: { allowStale?: boolean; refresh?: boolean; signal?: AbortSignal } = {},
    ): Promise<{ value: T; stale: boolean }> {
      readOptions.signal?.throwIfAborted();
      const entries = values;
      const loads = pending;
      const cached = entries.get(key);
      if (!readOptions.refresh && cached && cached.expiresAt > monotonicNow()) {
        if (cached.kind === "error") {
          throw cached.error;
        }
        return { value: cached.value, stale: false };
      }
      const stale =
        !readOptions.refresh && readOptions.allowStale !== false && cached?.kind === "value"
          ? cached
          : undefined;
      if (
        (!loads.has(key) || readOptions.refresh) &&
        active >= (options.maxPending ?? options.maxEntries)
      ) {
        if (stale) {
          return { value: stale.value, stale: true };
        }
        throw new Error("Read cache is busy; retry shortly.");
      }
      if (readOptions.refresh) {
        loads.delete(key);
      }
      const refresh: Promise<T> = getOrCreatePromise(
        loads,
        key,
        () => {
          active += 1;
          // Start synchronously; settle only after the promise is installed in the map.
          return (async () => load(cached?.kind === "value" ? cached.value : undefined))()
            .then((value) => {
              if (loads.get(key) !== refresh) {
                return value;
              }
              if (options.cacheable?.(value) !== false) {
                entries.set(key, {
                  kind: "value",
                  value,
                  expiresAt: monotonicNow() + options.ttlMs,
                });
                pruneMapToMaxSize(entries, options.maxEntries);
              } else {
                entries.delete(key);
              }
              return value;
            })
            .catch((error: unknown) => {
              if (loads.get(key) === refresh) {
                entries.delete(key);
                const ttl = options.errorTtlMs?.(error) ?? 0;
                if (ttl > 0) {
                  entries.set(key, { kind: "error", error, expiresAt: monotonicNow() + ttl });
                  pruneMapToMaxSize(entries, options.maxEntries);
                }
                if (stale) {
                  options.onBackgroundError?.(error);
                }
              }
              throw error;
            })
            .finally(() => {
              active -= 1;
            });
        },
        { evictOnSettled: true },
      );
      if (stale) {
        void refresh.catch(() => {});
        return { value: stale.value, stale: true };
      }
      const value = await racePromiseWithAbortSignal(refresh, readOptions.signal, (signal) => {
        // Existing readers can still finish; a retry must not join the abandoned load.
        if (loads.get(key) === refresh) {
          loads.delete(key);
          entries.delete(key);
        }
        return signal.reason;
      });
      return { value, stale: false };
    },
    delete(key: string) {
      values.delete(key);
      pending.delete(key);
    },
    deleteValue(value: T) {
      // Retire these facts without superseding an already-running replacement.
      for (const [key, entry] of values) {
        if (entry.kind === "value" && entry.value === value) {
          values.delete(key);
        }
      }
    },
    clear() {
      // Existing loads may settle, but only into the retired maps they captured.
      values = new Map();
      pending = new Map();
    },
  };
}
