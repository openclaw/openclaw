import { resolveNonNegativeIntegerOption } from "../../packages/normalization-core/src/number-coercion.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { pruneMapToMaxSize } from "./map-size.js";

export function rememberBoundedKey(keys: Set<string>, key: string, maxSize: number): boolean {
  if (keys.has(key)) {
    return false;
  }
  if (keys.size >= maxSize) {
    const oldest = keys.values().next().value;
    if (oldest !== undefined) {
      keys.delete(oldest);
    }
  }
  keys.add(key);
  return true;
}

export type DedupeCache = {
  check: (key: string | undefined | null, now?: number, ownerToken?: object) => boolean;
  peek: (key: string | undefined | null, now?: number) => boolean;
  delete: (key: string | undefined | null, ownerToken?: object) => void;
  clear: () => void;
  size: () => number;
};

export type DedupeCacheOptions = {
  ttlMs: number;
  maxSize: number;
};

export function createDedupeCache(options: DedupeCacheOptions): DedupeCache {
  const ttlMs = resolveNonNegativeIntegerOption(options.ttlMs, 0);
  const maxSize = resolveNonNegativeIntegerOption(options.maxSize, 0);
  const cache = new Map<string, { ownerToken?: object; recordedAt: number }>();
  let oldestRecordedAt = Number.POSITIVE_INFINITY;
  let newestRecordedAt = Number.NEGATIVE_INFINITY;
  let timestampsOrdered = true;

  const prune = (now: number) => {
    const cutoff = ttlMs > 0 ? now - ttlMs : undefined;
    if (cutoff !== undefined && cutoff >= oldestRecordedAt) {
      oldestRecordedAt = Number.POSITIVE_INFINITY;
      for (const [entryKey, entry] of cache) {
        if (entry.recordedAt <= cutoff) {
          cache.delete(entryKey);
        } else if (entry.recordedAt < oldestRecordedAt) {
          oldestRecordedAt = entry.recordedAt;
          if (timestampsOrdered) {
            break;
          }
        }
      }
    }
    if (maxSize <= 0) {
      cache.clear();
      oldestRecordedAt = Number.POSITIVE_INFINITY;
      return;
    }
    pruneMapToMaxSize(cache, maxSize);
  };

  const hasUnexpired = (key: string, now: number, touchOnRead: boolean): boolean => {
    const existing = cache.get(key);
    if (!existing) {
      return false;
    }
    if (ttlMs > 0 && now - existing.recordedAt >= ttlMs) {
      cache.delete(key);
      return false;
    }
    if (touchOnRead) {
      existing.recordedAt = now;
      cache.delete(key);
      cache.set(key, existing);
    }
    return true;
  };

  return {
    check: (key, now, ownerToken) => {
      if (!key) {
        return false;
      }
      const checkedAt = now ?? Date.now();
      if (ttlMs > 0) {
        if (checkedAt < oldestRecordedAt) {
          oldestRecordedAt = checkedAt;
        }
        if (timestampsOrdered) {
          timestampsOrdered = checkedAt >= newestRecordedAt;
          newestRecordedAt = checkedAt;
        }
      }
      if (hasUnexpired(key, checkedAt, true)) {
        return true;
      }
      cache.set(key, { recordedAt: checkedAt, ...(ownerToken ? { ownerToken } : {}) });
      prune(checkedAt);
      return false;
    },
    peek: (key, now = Date.now()) => {
      if (!key) {
        return false;
      }
      return hasUnexpired(key, now, false);
    },
    delete: (key, ownerToken) => {
      if (!key) {
        return;
      }
      if (ownerToken && cache.get(key)?.ownerToken !== ownerToken) {
        return;
      }
      cache.delete(key);
    },
    clear: () => {
      cache.clear();
      oldestRecordedAt = Number.POSITIVE_INFINITY;
      newestRecordedAt = Number.NEGATIVE_INFINITY;
      timestampsOrdered = true;
    },
    size: () => cache.size,
  };
}

export function resolveGlobalDedupeCache(key: symbol, options: DedupeCacheOptions): DedupeCache {
  return resolveGlobalSingleton(key, () => createDedupeCache(options));
}
