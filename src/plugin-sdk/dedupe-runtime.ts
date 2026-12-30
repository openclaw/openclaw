import { resolveGlobalDedupeCache } from "../infra/dedupe.js";
import type { OpenKeyedStoreOptions } from "./plugin-state-runtime.js";

export { createDedupeCache, resolveGlobalDedupeCache } from "../infra/dedupe.js";

type PersistentDedupeStore<TRecord> = {
  register(key: string, value: TRecord, opts?: { ttlMs?: number }): Promise<void>;
  lookup(key: string): Promise<TRecord | undefined>;
};

type PersistentDedupeEntryMetadata = {
  key: string;
  expiresAt?: number;
};

export type PersistentDedupeCache<TRecord> = {
  peek(key: string): boolean;
  lookup(key: string): Promise<boolean>;
  register(key: string, record: TRecord, opts?: { at?: number }): Promise<void>;
  clearForTest(): void;
};

export function createPersistentDedupeCache<TRecord>(params: {
  globalKey: symbol;
  ttlMs: number;
  maxSize: number;
  persistent: {
    namespace: string;
    maxEntries: number;
    openStore: (options: OpenKeyedStoreOptions) => PersistentDedupeStore<TRecord> | undefined;
    logError?: (error: unknown) => void;
    readTimestamp?: (record: TRecord) => number | undefined;
  };
}): PersistentDedupeCache<TRecord> {
  const memory = resolveGlobalDedupeCache(params.globalKey, {
    ttlMs: params.ttlMs,
    maxSize: params.maxSize,
  });
  let failureReported = false;

  const reportFailure = (error: unknown) => {
    if (!failureReported) {
      failureReported = true;
      params.persistent.logError?.(error);
    }
  };

  const openPersistentStore = (): PersistentDedupeStore<TRecord> | undefined => {
    try {
      return params.persistent.openStore({
        namespace: params.persistent.namespace,
        maxEntries: params.persistent.maxEntries,
        ...(params.ttlMs > 0 ? { defaultTtlMs: params.ttlMs } : {}),
      });
    } catch (error) {
      reportFailure(error);
      return undefined;
    }
  };

  return {
    peek: (key) => memory.peek(key),
    lookup: async (key) => {
      if (memory.peek(key)) {
        return true;
      }
      const store = openPersistentStore();
      if (!store) {
        return false;
      }
      let record: TRecord | undefined;
      try {
        record = await store.lookup(key);
        if (record === undefined) {
          failureReported = false;
          return false;
        }
        if (params.ttlMs <= 0) {
          const metadataStore = store as {
            entries?: () => Promise<PersistentDedupeEntryMetadata[] | undefined>;
          };
          if (typeof metadataStore.entries === "function") {
            const entries = await metadataStore.entries();
            if (Array.isArray(entries)) {
              const entry = entries.find((candidate) => candidate.key === key);
              failureReported = false;
              if (!entry) {
                return false;
              }
              if (entry.expiresAt !== undefined) {
                return entry.expiresAt > Date.now();
              }
            }
          }
        }
      } catch (error) {
        reportFailure(error);
        return false;
      }
      failureReported = false;
      const recordedAt = params.persistent.readTimestamp?.(record);
      if (recordedAt !== undefined && params.ttlMs > 0 && Date.now() - recordedAt >= params.ttlMs) {
        return false;
      }
      memory.check(key, recordedAt);
      return true;
    },
    register: async (key, record, opts) => {
      memory.check(key, opts?.at);
      const store = openPersistentStore();
      if (!store) {
        return;
      }
      try {
        await store.register(key, record);
        failureReported = false;
      } catch (error) {
        reportFailure(error);
      }
    },
    clearForTest: () => {
      memory.clear();
      failureReported = false;
    },
  };
}
