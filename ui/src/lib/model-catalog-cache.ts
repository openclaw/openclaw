import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { ModelsListParams } from "../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient, GatewayEventFrame } from "../api/gateway.ts";
import type { ModelCatalogResult } from "../api/types.ts";
import { hasCurrentModelListing } from "./chat/model-ref.ts";
import {
  hasUiSessionDefaults,
  parseAgentSessionKey,
  uiConversationMatches,
  type UiSessionDefaultsHost,
} from "./sessions/session-key.ts";

export type ModelCatalogReadScope = Pick<
  ModelsListParams,
  "agentId" | "sessionKey" | "authProfileId" | "recordingTarget"
>;
type ModelCatalogInvalidationScope = ModelCatalogReadScope & {
  sessionsOnly?: boolean;
  pendingOnly?: boolean;
  catalogChanged?: boolean;
  sessionModelRevision?: string;
};
type ModelCatalogCacheUpdate = {
  type: "published" | "invalidated";
  listingExpired?: boolean;
  matches: (scope: ModelsListParams, key: string) => boolean;
};

export type ModelCatalogClient = Pick<GatewayBrowserClient, "request">;
export type ModelCatalogInvalidation = "clear" | "refresh" | "pending";

export function modelCatalogEventInvalidation(
  event: Pick<GatewayEventFrame, "event" | "payload">,
  scope?: ModelCatalogReadScope,
): ModelCatalogInvalidation | undefined {
  if (event.event === "chat.metadata.changed") {
    const payload = asNullableRecord(event.payload);
    if (payload?.modelSelectionChanged === true) {
      return "clear";
    }
    if (
      scope?.agentId !== undefined &&
      typeof payload?.agentId === "string" &&
      scope.agentId.trim() !== payload.agentId.trim()
    ) {
      return undefined;
    }
    return payload?.modelCatalogChanged === false
      ? payload.modelCatalogStatusChanged === true
        ? "pending"
        : undefined
      : "refresh";
  }
  return undefined;
}

export type ModelCatalogRequest = {
  scope: ModelsListParams;
  timeoutMs?: number | null;
  retired: boolean;
  statusChanged: boolean;
  controller: AbortController;
  promise: Promise<ModelCatalogResult>;
  resolve: (result: ModelCatalogResult) => void;
  reject: (error: unknown) => void;
  subscribers: Set<object>;
};

type ModelCatalogCache = {
  entries: Map<string, ModelCatalogEntry>;
  snapshot?: ModelCatalogRead & { promise: Promise<void>; release: () => void };
  requiresSnapshot?: boolean;
  requests: Map<string, Set<ModelCatalogRequest>>;
};

export type ModelCatalogRead = {
  startedAt: number;
  client: ModelCatalogClient;
  cache: ModelCatalogCache;
  scope?: ModelsListParams;
  signal?: AbortSignal;
  matches: (params: ModelsListParams, key: string) => boolean;
  release?: () => void;
};
type ModelCatalogEntry = {
  scope: ModelCatalogReadScope;
  result: ModelCatalogResult;
  invalidated?: boolean;
  expiresAt?: number;
  listingTimer?: ReturnType<typeof setTimeout>;
};

export const modelCatalogCache = new WeakMap<ModelCatalogClient, ModelCatalogCache>();

const modelCatalogObservers = new WeakMap<
  ModelCatalogClient,
  Set<(update: ModelCatalogCacheUpdate) => void>
>();

export function getModelCatalogCache(client: ModelCatalogClient): ModelCatalogCache {
  let cache = modelCatalogCache.get(client);
  if (!cache) {
    cache = { entries: new Map(), requests: new Map() };
    modelCatalogCache.set(client, cache);
  }
  return cache;
}

function notifyModelCatalogCache(
  client: ModelCatalogClient,
  matches: ModelCatalogCacheUpdate["matches"],
  type: ModelCatalogCacheUpdate["type"] = "invalidated",
  listingExpired = false,
): void {
  const snapshot = modelCatalogCache.get(client)?.snapshot;
  if (
    type === "invalidated" &&
    snapshot &&
    (!snapshot.scope || matches(snapshot.scope, modelCatalogKey(snapshot.scope)))
  ) {
    snapshot.release();
  }
  const update = { type, matches, ...(listingExpired ? { listingExpired } : {}) };
  for (const listener of Array.from(modelCatalogObservers.get(client) ?? [])) {
    listener(update);
  }
}

export function beginModelCatalogRead(
  client: ModelCatalogClient,
  options?: ModelsListParams,
  signal?: AbortSignal,
): ModelCatalogRead {
  const scope = options && modelCatalogParams(options);
  return {
    startedAt: performance.now(),
    client,
    cache: getModelCatalogCache(client),
    scope,
    signal,
    matches: (params, key) =>
      !scope || modelCatalogKey({ ...scope, agentId: scope.agentId ?? params.agentId }) === key,
  };
}

/** Bootstrap owns one read before connected views can request the same projection. */
export function beginModelCatalogSnapshot(
  client: ModelCatalogClient,
  scope?: ModelsListParams,
  startedAt = -Infinity,
) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, 1000);
  const snapshot = Object.assign(beginModelCatalogRead(client, scope), {
    startedAt,
    promise,
    release() {
      clearTimeout(timer);
      if (snapshot.cache.snapshot === snapshot) {
        snapshot.cache.snapshot = undefined;
      }
      resolve();
    },
  });
  snapshot.cache.snapshot?.release();
  snapshot.cache.snapshot = snapshot;
  return snapshot;
}

const MAX_CACHED_MODEL_CATALOGS = 64;

export function modelCatalogParams(options: ModelsListParams): ModelsListParams {
  const { agentId, ...projection } = options;
  const params: ModelsListParams = projection;
  params.view ??= "configured";
  if (agentId !== undefined) {
    params.agentId = agentId.trim();
  }
  return params;
}

export function modelCatalogKey(params: ModelsListParams): string {
  const { refresh: _refresh, ...projection } = params;
  const keys = Object.keys(projection);
  if (projection.recordingTarget) {
    keys.push(...Object.keys(projection.recordingTarget));
  }
  return JSON.stringify(projection, keys.toSorted());
}

export function anchorModelListings(read: ModelCatalogRead, result: ModelCatalogResult) {
  if (!result.models.some((row) => row.listingValidForMs !== undefined)) {
    return result;
  }
  const now = Date.now();
  const elapsed = performance.now() - read.startedAt;
  return {
    ...result,
    models: result.models.flatMap((model) => {
      if (model.listingValidForMs === undefined) {
        return [model];
      }
      const { listingValidForMs, ...row } = model;
      return elapsed >= 0 && listingValidForMs > elapsed
        ? [{ ...row, listingValidUntil: now + (listingValidForMs - elapsed) }]
        : [];
    }),
  };
}

export function currentModelListings(
  result: ModelCatalogResult,
  stale = false,
): ModelCatalogResult {
  const models = result.models.filter((model) => {
    if (!hasCurrentModelListing(model)) {
      return false;
    }
    if (model.listingValidUntil === undefined) {
      return true;
    }
    const provider = model.provider.trim().toLowerCase();
    return (
      !stale &&
      !(result.refreshFailed && !result.refreshFailures?.length) &&
      !result.pendingProviders?.some((id) => id.trim().toLowerCase() === provider) &&
      !result.refreshFailures?.some(
        (failure) =>
          failure.acquisition === "provider" &&
          (!failure.provider?.trim() || failure.provider.trim().toLowerCase() === provider),
      )
    );
  });
  return models.length === result.models.length ? result : { ...result, models };
}

export function publishModelCatalogResult(
  read: ModelCatalogRead,
  params: ModelsListParams,
  publication: ModelCatalogResult,
  statusChanged = false,
): boolean {
  const { cache, client } = read;
  if (modelCatalogCache.get(client) !== cache || read.signal?.aborted) {
    return false;
  }
  const key = modelCatalogKey(modelCatalogParams(params));
  if (!read.matches(params, key)) {
    return false;
  }
  if (read.release) {
    if (cache.snapshot !== read) {
      return false;
    }
    read.release();
    if (cache.entries.has(key)) {
      return false;
    }
  }
  const result = currentModelListings(
    publication,
    statusChanged && Boolean(publication.pendingProviders?.length),
  );
  clearTimeout(cache.entries.get(key)?.listingTimer);
  const entry: ModelCatalogEntry = { scope: params, result };
  const discoverySucceeded = !result.refreshFailed;
  if (params.refresh && discoverySucceeded) {
    for (const other of cache.entries.values()) {
      if (other !== entry) {
        markModelCatalogInvalid(other);
      }
    }
  }
  entry.invalidated =
    !discoverySucceeded || (statusChanged && Boolean(result.pendingProviders?.length));
  entry.expiresAt = discoverySucceeded
    ? result.models.reduce(
        (expiresAt, model) => Math.min(expiresAt, model.unavailableUntil ?? Infinity),
        Infinity,
      )
    : undefined;
  cache.entries.delete(key);
  cache.entries.set(key, entry);
  const listingDeadline = result.models.reduce(
    (deadline, model) => Math.min(deadline, model.listingValidUntil ?? Infinity),
    Infinity,
  );
  if (Number.isFinite(listingDeadline)) {
    entry.expiresAt = Math.min(entry.expiresAt ?? Infinity, listingDeadline);
    entry.listingTimer = setTimeout(() => {
      if (modelCatalogCache.get(client) === cache && cache.entries.get(key) === entry) {
        expireModelCatalog(client, key, entry);
      }
    }, listingDeadline - Date.now());
  }
  const requiredSnapshot = cache.requiresSnapshot;
  cache.requiresSnapshot = result.modelSelectionPolicy?.restricted === true;
  const admissionChanged = requiredSnapshot !== cache.requiresSnapshot;
  for (const pending of cache.requests.get(key)?.values() ?? []) {
    if (discoverySucceeded && (!pending.scope.refresh || (params.refresh && !pending.retired))) {
      if (entry.invalidated) {
        pending.retired = true;
      }
      pending.resolve(result);
    }
  }
  const retired = new Set<string>();
  for (const candidateKey of cache.entries.keys()) {
    if (cache.entries.size <= MAX_CACHED_MODEL_CATALOGS) {
      break;
    }
    clearTimeout(cache.entries.get(candidateKey)?.listingTimer);
    cache.entries.delete(candidateKey);
    retired.add(candidateKey);
  }
  if (retired.size && modelCatalogCache.get(client) === cache) {
    notifyModelCatalogCache(client, (_scope, candidateKey) => retired.has(candidateKey));
  }
  if (params.refresh && discoverySucceeded) {
    notifyModelCatalogCache(client, (_scope, candidateKey) => candidateKey !== key);
  }
  notifyModelCatalogCache(
    client,
    (_scope, candidateKey) =>
      candidateKey === key || (admissionChanged && !cache.entries.has(candidateKey)),
    "published",
  );
  return true;
}

function markModelCatalogInvalid(entry: ModelCatalogEntry): void {
  clearTimeout(entry.listingTimer);
  entry.result = currentModelListings(entry.result, true);
  entry.invalidated = true;
  entry.expiresAt = undefined;
}

function expireModelCatalog(
  client: ModelCatalogClient,
  key: string,
  entry: ModelCatalogEntry,
): void {
  const previous = entry.result;
  markModelCatalogInvalid(entry);
  notifyModelCatalogCache(
    client,
    (_scope, candidateKey) => candidateKey === key,
    "invalidated",
    previous !== entry.result,
  );
}

export function peekModelCatalogByKey(
  client: ModelCatalogClient,
  key: string,
  allowStale = false,
): ModelCatalogResult | undefined {
  const cache = modelCatalogCache.get(client)?.entries;
  const entry = cache?.get(key);
  if (!cache || !entry) {
    return undefined;
  }
  if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
    expireModelCatalog(client, key, entry);
    return peekModelCatalogByKey(client, key, allowStale);
  }
  if (entry.invalidated && !allowStale) {
    return undefined;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry.result;
}

export function clearModelCatalogCache(
  client: ModelCatalogClient,
  options?: { requireSnapshot?: boolean },
): void {
  const cache = modelCatalogCache.get(client);
  cache?.snapshot?.release();
  for (const entry of cache?.entries.values() ?? []) {
    clearTimeout(entry.listingTimer);
  }
  modelCatalogCache.delete(client);
  getModelCatalogCache(client).requiresSnapshot =
    options?.requireSnapshot === true ||
    cache?.requiresSnapshot === true ||
    (cache?.entries.size ?? 0) > 0;
  for (const budgets of cache?.requests.values() ?? []) {
    for (const pending of budgets.values()) {
      const error = new DOMException("Model catalog connection retired", "AbortError");
      pending.controller.abort(error);
      pending.reject(error);
    }
  }
  notifyModelCatalogCache(client, () => true);
}

export function isModelCatalogRetired(
  client: ModelCatalogClient,
  scope: ModelsListParams,
): boolean {
  const cache = modelCatalogCache.get(client);
  return (
    cache?.requiresSnapshot === true &&
    !cache.entries.has(modelCatalogKey(modelCatalogParams(scope)))
  );
}

export function hasUnrestrictedModelCatalogSnapshot(
  client: ModelCatalogClient | null | undefined,
): boolean {
  const cache = client && modelCatalogCache.get(client);
  return Boolean(cache?.entries.size && cache.requiresSnapshot === false);
}

export function invalidateModelCatalogCache(
  client: ModelCatalogClient,
  scope?: ModelCatalogInvalidationScope,
  sessionDefaults?: UiSessionDefaultsHost,
): (scope: ModelsListParams | undefined) => boolean {
  const cache = modelCatalogCache.get(client);
  if (!cache) {
    return () => true;
  }
  const matchesScope = (readScope: ModelsListParams | undefined) => {
    if (!scope || !readScope) {
      return true;
    }
    if (
      (scope.sessionsOnly && readScope.sessionKey === undefined) ||
      (scope.agentId !== undefined &&
        readScope.agentId !== undefined &&
        readScope.agentId !== scope.agentId.trim()) ||
      (scope.authProfileId !== undefined && readScope.authProfileId !== scope.authProfileId)
    ) {
      return false;
    }
    if (scope.sessionKey === undefined) {
      return true;
    }
    if (!sessionDefaults) {
      return readScope.sessionKey === scope.sessionKey;
    }
    if (
      readScope.sessionKey !== undefined &&
      !hasUiSessionDefaults(sessionDefaults) &&
      !parseAgentSessionKey(readScope.sessionKey)
    ) {
      return true;
    }
    return uiConversationMatches(
      sessionDefaults,
      readScope.sessionKey,
      scope.sessionKey,
      scope.agentId,
      readScope.agentId,
    );
  };
  if (scope?.catalogChanged || scope?.pendingOnly) {
    for (const requests of cache.requests.values()) {
      for (const request of requests) {
        if (matchesScope(request.scope)) {
          if (scope.catalogChanged) {
            request.retired = true;
          } else {
            request.statusChanged = true;
          }
        }
      }
    }
  }
  const unchanged = new Set<string>();
  for (const [key, entry] of cache.entries) {
    if (
      scope?.pendingOnly
        ? !entry.result.pendingProviders?.length
        : scope?.sessionModelRevision &&
          entry.result.sessionModelRevision === scope.sessionModelRevision
    ) {
      unchanged.add(key);
    } else if (matchesScope(entry.scope)) {
      markModelCatalogInvalid(entry);
    }
  }
  const matches = (readScope: ModelsListParams | undefined) =>
    matchesScope(readScope) &&
    (!unchanged.size ||
      !readScope ||
      !unchanged.has(modelCatalogKey(modelCatalogParams(readScope))));
  notifyModelCatalogCache(client, matches);
  return matches;
}

export function subscribeModelCatalogCache(
  client: ModelCatalogClient,
  listener: (update: ModelCatalogCacheUpdate) => void,
  readScope?: () => ModelCatalogReadScope,
): () => void {
  const scopedListener = readScope
    ? (update: ModelCatalogCacheUpdate) => {
        const scope = modelCatalogParams(readScope());
        if (update.matches(scope, modelCatalogKey(scope))) {
          listener(update);
        }
      }
    : listener;
  const listeners = modelCatalogObservers.get(client) ?? new Set();
  modelCatalogObservers.set(client, listeners);
  listeners.add(scopedListener);
  return () => {
    if (listeners.delete(scopedListener) && listeners.size === 0) {
      modelCatalogObservers.delete(client);
    }
  };
}
