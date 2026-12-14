import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { pruneMapToMaxSize } from "../infra/map-size.js";

type FixedWindowState = {
  count: number;
  windowStartMs: number;
};

type CounterState = {
  count: number;
  updatedAtMs: number;
};

export type FixedWindowRateLimiter = {
  isRateLimited: (key: string, nowMs?: number) => boolean;
  size: () => number;
  clear: () => void;
};

export type BoundedCounter = {
  increment: (key: string, nowMs?: number) => number;
  size: () => number;
  clear: () => void;
};

export const WEBHOOK_RATE_LIMIT_DEFAULTS = Object.freeze({
  windowMs: 60_000,
  maxRequests: 120,
  maxTrackedKeys: 4_096,
});

export const WEBHOOK_ANOMALY_COUNTER_DEFAULTS = Object.freeze({
  maxTrackedKeys: 4_096,
  ttlMs: 6 * 60 * 60_000,
  logEvery: 25,
});

export const WEBHOOK_ANOMALY_STATUS_CODES = Object.freeze([400, 401, 408, 413, 415, 429]);

export type WebhookAnomalyTracker = {
  record: (params: {
    key: string;
    statusCode: number;
    message: (count: number) => string;
    log?: (message: string) => void;
    nowMs?: number;
  }) => number;
  size: () => number;
  clear: () => void;
};

function createBoundedTimedMap<T>(
  maxTrackedKeys: number,
  pruneIntervalMs: number,
  isExpired?: (entry: T, nowMs: number) => boolean,
) {
  const entries = new Map<string, T>();
  let lastPruneMs = 0;
  return {
    get(key: string, nowMs: number) {
      if (isExpired && nowMs - lastPruneMs >= pruneIntervalMs) {
        for (const [entryKey, entry] of entries) {
          if (isExpired(entry, nowMs)) {
            entries.delete(entryKey);
          }
        }
        lastPruneMs = nowMs;
      }
      return entries.get(key);
    },
    touch(key: string, value: T) {
      entries.delete(key);
      entries.set(key, value);
      pruneMapToMaxSize(entries, maxTrackedKeys);
    },
    size: () => entries.size,
    clear() {
      entries.clear();
      lastPruneMs = 0;
    },
  };
}

export function createFixedWindowRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  maxTrackedKeys: number;
  pruneIntervalMs?: number;
}): FixedWindowRateLimiter {
  const windowMs = resolveIntegerOption(options.windowMs, WEBHOOK_RATE_LIMIT_DEFAULTS.windowMs, {
    min: 1,
  });
  const maxRequests = resolveIntegerOption(
    options.maxRequests,
    WEBHOOK_RATE_LIMIT_DEFAULTS.maxRequests,
    { min: 1 },
  );
  const maxTrackedKeys = resolveIntegerOption(
    options.maxTrackedKeys,
    WEBHOOK_RATE_LIMIT_DEFAULTS.maxTrackedKeys,
    { min: 1 },
  );
  const pruneIntervalMs = resolveIntegerOption(options.pruneIntervalMs, windowMs, {
    min: 1,
  });
  const state = createBoundedTimedMap<FixedWindowState>(
    maxTrackedKeys,
    pruneIntervalMs,
    (entry, nowMs) => nowMs - entry.windowStartMs >= windowMs,
  );

  return {
    isRateLimited: (key: string, nowMs = Date.now()) => {
      if (!key) {
        return false;
      }
      const existing = state.get(key, nowMs);
      if (!existing || nowMs - existing.windowStartMs >= windowMs) {
        state.touch(key, { count: 1, windowStartMs: nowMs });
        return false;
      }

      const nextCount = existing.count + 1;
      state.touch(key, { count: nextCount, windowStartMs: existing.windowStartMs });
      return nextCount > maxRequests;
    },
    size: state.size,
    clear: () => state.clear(),
  };
}

export function createBoundedCounter(options: {
  maxTrackedKeys: number;
  ttlMs?: number;
  pruneIntervalMs?: number;
}): BoundedCounter {
  const maxTrackedKeys = resolveIntegerOption(
    options.maxTrackedKeys,
    WEBHOOK_ANOMALY_COUNTER_DEFAULTS.maxTrackedKeys,
    { min: 1 },
  );
  const ttlMs = resolveIntegerOption(options.ttlMs, 0, { min: 0 });
  const pruneIntervalMs = resolveIntegerOption(
    options.pruneIntervalMs,
    ttlMs > 0 ? ttlMs : 60_000,
    { min: 1 },
  );
  const isExpired = (entry: CounterState, nowMs: number) =>
    ttlMs > 0 && nowMs - entry.updatedAtMs >= ttlMs;
  const counters = createBoundedTimedMap<CounterState>(
    maxTrackedKeys,
    pruneIntervalMs,
    ttlMs > 0 ? isExpired : undefined,
  );

  return {
    increment: (key: string, nowMs = Date.now()) => {
      if (!key) {
        return 0;
      }
      const existing = counters.get(key, nowMs);
      const baseCount = existing && !isExpired(existing, nowMs) ? existing.count : 0;
      const nextCount = baseCount + 1;
      counters.touch(key, { count: nextCount, updatedAtMs: nowMs });
      return nextCount;
    },
    size: counters.size,
    clear: () => counters.clear(),
  };
}

export function createWebhookAnomalyTracker(options?: {
  maxTrackedKeys?: number;
  ttlMs?: number;
  logEvery?: number;
  trackedStatusCodes?: readonly number[];
}): WebhookAnomalyTracker {
  const maxTrackedKeys = resolveIntegerOption(
    options?.maxTrackedKeys,
    WEBHOOK_ANOMALY_COUNTER_DEFAULTS.maxTrackedKeys,
    { min: 1 },
  );
  const ttlMs = resolveIntegerOption(options?.ttlMs, WEBHOOK_ANOMALY_COUNTER_DEFAULTS.ttlMs, {
    min: 0,
  });
  const logEvery = resolveIntegerOption(
    options?.logEvery,
    WEBHOOK_ANOMALY_COUNTER_DEFAULTS.logEvery,
    { min: 1 },
  );
  const trackedStatusCodes = new Set(options?.trackedStatusCodes ?? WEBHOOK_ANOMALY_STATUS_CODES);
  const counter = createBoundedCounter({ maxTrackedKeys, ttlMs });

  return {
    record: ({ key, statusCode, message, log, nowMs }) => {
      if (!key || !trackedStatusCodes.has(statusCode)) {
        return 0;
      }
      const next = counter.increment(key, nowMs);
      if (log && (next === 1 || next % logEvery === 0)) {
        log(message(next));
      }
      return next;
    },
    size: counter.size,
    clear: counter.clear,
  };
}
