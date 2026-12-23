import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { monotonicNow } from "../../shared/monotonic-time.js";

const USAGE_CACHE_TTL_MS = 30_000;
const USAGE_CACHE_MAX = 256;

export type UsageCacheEntry<T extends object> = {
  configRef: object;
  revision: string | number;
  lastAccessedMonotonic: number;
  value?: T;
  updatedAtMonotonic?: number;
  inFlight?: Promise<T>;
};

function setUsageCache<T extends object>(
  cache: Map<string, UsageCacheEntry<T>>,
  cacheKey: string,
  entry: UsageCacheEntry<T>,
  maxEntries: number,
): void {
  const cutoff = monotonicNow() - USAGE_CACHE_TTL_MS;
  for (const [key, candidate] of cache) {
    if (key !== cacheKey && !candidate.inFlight && candidate.lastAccessedMonotonic <= cutoff) {
      cache.delete(key);
    }
  }
  if (!cache.has(cacheKey) && cache.size >= maxEntries) {
    let evictionKey = cache.keys().next().value;
    for (const [key, candidate] of cache) {
      if (!candidate.inFlight) {
        evictionKey = key;
        break;
      }
    }
    if (evictionKey !== undefined) {
      cache.delete(evictionKey);
    }
  }
  cache.set(cacheKey, entry);
}

function matchingUsageCache<T extends object>(params: {
  cache: Map<string, UsageCacheEntry<T>>;
  cacheKey: string;
  configRef: object;
  revision: string | number;
  canReuse?: (value: T) => boolean;
}): UsageCacheEntry<T> | undefined {
  const candidate = params.cache.get(params.cacheKey);
  return candidate?.configRef === params.configRef &&
    candidate.revision === params.revision &&
    (!candidate.value || params.canReuse?.(candidate.value) !== false)
    ? candidate
    : undefined;
}

export function readRetainedUsageResult<T extends object>(params: {
  cache: Map<string, UsageCacheEntry<T>>;
  cacheKey: string;
  configRef: object;
  revision: string | number;
}): T | undefined {
  return matchingUsageCache(params)?.value;
}

export async function loadUsageResultCached<T extends object>(params: {
  cache: Map<string, UsageCacheEntry<T>>;
  cacheKey: string;
  configRef: object;
  revision: string | number;
  load: () => Promise<T>;
  canReuse?: (value: T) => boolean;
  isComplete?: (value: T) => boolean;
  revisionOnly?: boolean;
  maxEntries?: number;
  shareInFlight?: boolean;
}): Promise<T> {
  const { cache, cacheKey, configRef, revision } = params;
  const nowMonotonic = monotonicNow();
  const cached = matchingUsageCache(params);
  if (cached) {
    cached.lastAccessedMonotonic = nowMonotonic;
  }
  if (
    cached?.value &&
    cached.updatedAtMonotonic !== undefined &&
    (params.revisionOnly || nowMonotonic - cached.updatedAtMonotonic < USAGE_CACHE_TTL_MS)
  ) {
    return cached.value;
  }
  if (cached?.inFlight && params.shareInFlight !== false) {
    return cached.value && cached.updatedAtMonotonic !== undefined
      ? cached.value
      : await cached.inFlight;
  }

  const entry: UsageCacheEntry<T> = cached
    ? { ...cached, inFlight: undefined }
    : { configRef, revision, lastAccessedMonotonic: nowMonotonic };
  const inFlight = trackAsyncWork(() =>
    params
      .load()
      .then((value) => {
        if (params.isComplete?.(value) ?? true) {
          entry.value = value;
          entry.updatedAtMonotonic = monotonicNow();
        } else if (!entry.value) {
          entry.value = value;
          delete entry.updatedAtMonotonic;
        }
        return value;
      })
      .catch((error: unknown) => {
        if (entry.value) {
          return entry.value;
        }
        throw error;
      })
      .finally(() => {
        entry.inFlight = undefined;
        entry.lastAccessedMonotonic = monotonicNow();
      }),
  );

  entry.inFlight = inFlight;
  setUsageCache(cache, cacheKey, entry, params.maxEntries ?? USAGE_CACHE_MAX);
  return entry.value && entry.updatedAtMonotonic !== undefined ? entry.value : await inFlight;
}
