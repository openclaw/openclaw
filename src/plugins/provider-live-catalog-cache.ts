import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import type { DiagnosticWorkerRetainedData } from "../infra/diagnostic-process-types.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { estimateRetainedDataSize } from "../infra/retained-data-size.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import {
  consumeLiveCatalogRefresh,
  getProviderCatalogDiscoveryBudget,
  recordLiveCatalogExpiry,
} from "./provider-catalog-expiry.js";

type LiveCatalogCacheEntry<T> = {
  key: string;
  expiresAt: number;
  result: { state: "pending"; value: Promise<T> } | { state: "fulfilled"; value: T };
  retained: boolean;
  superseded?: boolean;
  now?: () => number;
};

type LiveCatalogCache = {
  loadOrder?: number;
  entries: Map<string, LiveCatalogCacheEntry<unknown>>;
  expiry?: { at: number; cancel: () => void };
};

const LIVE_CATALOG_CACHE_MAX_ENTRIES = 100;
const cache = resolveGlobalSingleton<LiveCatalogCache>(
  Symbol.for("openclaw.providerLiveCatalogCache"),
  () => ({ entries: new Map() }),
  clearLiveCatalogCache,
  "close-only",
);
const liveCatalogCache = cache.entries;

export function nextLiveCatalogLoadOrder(): number {
  cache.loadOrder = (cache.loadOrder ?? 0) + 1;
  return cache.loadOrder;
}

function clearLiveCatalogCache(owner: LiveCatalogCache): void {
  owner.entries.clear();
  owner.expiry?.cancel();
  owner.expiry = undefined;
}

function armLiveCatalogExpiry(delayMs: number): void {
  const at = Date.now() + Math.max(1, delayMs);
  if (cache.expiry && cache.expiry.at <= at) {
    return;
  }
  cache.expiry?.cancel();
  cache.expiry = {
    at,
    cancel: runInDetachedAsyncContext(() =>
      scheduleAbsoluteDeadline(at, expireLiveCatalogs, undefined, { unref: true }),
    ),
  };
}

function expireLiveCatalogs(): void {
  cache.expiry = undefined;
  const now = Date.now();
  let next = Infinity;
  for (const [key, entry] of liveCatalogCache) {
    if (entry.result.state !== "fulfilled") {
      continue;
    }
    const remaining = entry.expiresAt - (entry.now?.() ?? now);
    if (remaining <= 0) {
      liveCatalogCache.delete(key);
    } else {
      next = Math.min(next, remaining);
    }
  }
  if (next !== Infinity) {
    armLiveCatalogExpiry(next);
  }
}

async function consumeLiveCatalog<T>(entry: LiveCatalogCacheEntry<T>, signal?: AbortSignal) {
  const result = entry.result;
  const value = await racePromiseWithAbortSignal(
    result.state === "pending" ? result.value : Promise.resolve(result.value),
    signal,
    (aborted) => aborted.reason,
  );
  if (entry.retained) {
    recordLiveCatalogExpiry(entry.expiresAt, entry.key);
  }
  return value;
}

export async function getCachedLiveCatalogValue<T>(params: {
  keyParts: readonly unknown[];
  load: (signal?: AbortSignal) => Promise<T>;
  signal?: AbortSignal;
  shouldCache?: (value: T) => boolean;
  ttlMs?: number;
  now?: () => number;
}): Promise<T> {
  params.signal?.throwIfAborted();
  const rawNow = params.now?.() ?? Date.now();
  const ttlMs = params.ttlMs ?? 30_000;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    return await params.load(params.signal);
  }
  const key = sha256Hex(JSON.stringify(params.keyParts));
  const refresh = consumeLiveCatalogRefresh(key);
  const budget = getProviderCatalogDiscoveryBudget();
  const pendingKey =
    key +
    ":" +
    JSON.stringify([
      budget ? (budget.timeoutMs ?? "unscoped") : 5_000,
      budget?.providerTimeouts,
      budget?.inheritedDeadlineMs,
    ]);
  // SAFETY: Callers reuse key parts only for the same catalog loader and result type.
  const existing = liveCatalogCache.get(key) as LiveCatalogCacheEntry<T> | undefined;
  const warm = existing?.result.state === "fulfilled" && !refresh && existing.expiresAt > rawNow;
  // SAFETY: The pending alias has the same load identity and stable acquisition budget.
  const shared = liveCatalogCache.get(pendingKey) as LiveCatalogCacheEntry<T> | undefined;
  if (
    shared?.result.state === "pending" &&
    shared.expiresAt > rawNow &&
    (refresh || !shared.superseded)
  ) {
    return await consumeLiveCatalog(shared, params.signal);
  }
  if (warm) {
    return await consumeLiveCatalog(existing, params.signal);
  }
  liveCatalogCache.delete(key);
  liveCatalogCache.delete(pendingKey);
  const pending = { state: "pending" as const, value: params.load() };
  const entry: LiveCatalogCacheEntry<T> = {
    key,
    expiresAt: rawNow + ttlMs,
    retained: false,
    result: pending,
    now: params.now,
  };
  pending.value = pending.value
    .then((resolved) => {
      if (!(params.shouldCache?.(resolved) ?? true)) {
        return resolved;
      }
      entry.expiresAt = (params.now?.() ?? Date.now()) + ttlMs;
      entry.retained = true;
      if (entry.superseded || liveCatalogCache.get(pendingKey) !== entry) {
        return resolved;
      }
      for (const [alias, previous] of liveCatalogCache) {
        if (alias === pendingKey) {
          break;
        }
        if (previous.key === key && previous.result.state === "pending") {
          previous.superseded = true;
        }
      }
      entry.result = { state: "fulfilled", value: resolved };
      liveCatalogCache.delete(pendingKey);
      liveCatalogCache.set(key, entry);
      armLiveCatalogExpiry(ttlMs);
      return resolved;
    })
    .finally(() => {
      if (liveCatalogCache.get(pendingKey) === entry) {
        liveCatalogCache.delete(pendingKey);
      }
    });
  pruneMapToMaxSize(liveCatalogCache, LIVE_CATALOG_CACHE_MAX_ENTRIES - 1);
  liveCatalogCache.set(pendingKey, entry);
  return await consumeLiveCatalog(entry, params.signal);
}

export function clearLiveCatalogCacheForTests(): void {
  clearLiveCatalogCache(cache);
}

export function invalidateLiveCatalogResponses(keys: ReadonlySet<string>): void {
  for (const [alias, entry] of liveCatalogCache) {
    if (keys.has(entry.key)) {
      liveCatalogCache.delete(alias);
    }
  }
}

export function getLiveCatalogRetainedData(): DiagnosticWorkerRetainedData[] {
  const values: unknown[] = [];
  let pending = 0;
  for (const entry of new Set(liveCatalogCache.values())) {
    if (entry.result.state === "fulfilled") {
      values.push(entry.result.value);
    } else {
      pending++;
    }
  }
  return [
    { structure: "catalog-source", entries: values.length, ...estimateRetainedDataSize(values) },
    { structure: "catalog-request", entries: pending, approximateBytes: 0 },
  ];
}
