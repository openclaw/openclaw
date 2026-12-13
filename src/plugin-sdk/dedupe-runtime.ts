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
  let persistentStore: PersistentDedupeStore<TRecord> | undefined;
  let persistentStoreDisabled = false;

  const disablePersistentStore = (error: unknown) => {
    persistentStoreDisabled = true;
    persistentStore = undefined;
    params.persistent.logError?.(error);
  };

  const getPersistentStore = (): PersistentDedupeStore<TRecord> | undefined => {
    if (persistentStoreDisabled) {
      return undefined;
    }
    if (persistentStore) {
      return persistentStore;
    }
    try {
      persistentStore = params.persistent.openStore({
        namespace: params.persistent.namespace,
        maxEntries: params.persistent.maxEntries,
        ...(params.ttlMs > 0 ? { defaultTtlMs: params.ttlMs } : {}),
      });
      return persistentStore;
    } catch (error) {
      disablePersistentStore(error);
      return undefined;
    }
  };

  return {
    peek: (key) => memory.peek(key),
    lookup: async (key) => {
      if (memory.peek(key)) {
        return true;
      }
      const store = getPersistentStore();
      if (!store) {
        return false;
      }
      let record: TRecord | undefined;
      try {
        record = await store.lookup(key);
        if (record === undefined) {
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
        disablePersistentStore(error);
        return false;
      }
      const recordedAt = params.persistent.readTimestamp?.(record);
      if (recordedAt !== undefined && params.ttlMs > 0 && Date.now() - recordedAt >= params.ttlMs) {
        return false;
      }
      memory.check(key, recordedAt);
      return true;
    },
    register: async (key, record, opts) => {
      memory.check(key, opts?.at);
      const store = getPersistentStore();
      if (!store) {
        return;
      }
      try {
        await store.register(key, record);
      } catch (error) {
        disablePersistentStore(error);
      }
    },
    clearForTest: () => {
      memory.clear();
      persistentStore = undefined;
      persistentStoreDisabled = false;
    },
  };
}
