import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";

/** Process-local bounded TTL cache using monotonic elapsed time. */
export function createBoundedTtlCache<T>(maxEntries: number, touchOnGet = false) {
  const store = new Map<string, { value: T; expiresAt: number }>();
  return {
    get(key: string): { value: T } | undefined {
      const entry = store.get(key);
      if (!entry) {
        return undefined;
      }
      if (entry.expiresAt <= performance.now()) {
        store.delete(key);
        return undefined;
      }
      if (touchOnGet) {
        store.delete(key);
        store.set(key, entry);
      }
      return entry;
    },
    set(key: string, value: T, ttlMs: number): void {
      store.delete(key);
      store.set(key, { value, expiresAt: performance.now() + ttlMs });
      pruneMapToMaxSize(store, maxEntries);
    },
  };
}
