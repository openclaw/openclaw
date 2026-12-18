export type ContextWindowCacheState = {
  configuredTokenCache: Map<string, number>;
  discoveredTokenCache: Map<string, number>;
  contextWindowCache: Map<string, number>;
};

const CONTEXT_WINDOW_CACHE_STATE_KEY = Symbol.for("openclaw.contextWindowCacheState");
const contextWindowCacheGlobal = globalThis as typeof globalThis & {
  [CONTEXT_WINDOW_CACHE_STATE_KEY]?: ContextWindowCacheState;
};
const CONTEXT_WINDOW_CACHE_STATE = (contextWindowCacheGlobal[CONTEXT_WINDOW_CACHE_STATE_KEY] ??= {
  configuredTokenCache: new Map(),
  discoveredTokenCache: new Map(),
  contextWindowCache: new Map(),
});

export function getContextWindowCaches(): ContextWindowCacheState {
  return CONTEXT_WINDOW_CACHE_STATE;
}

export function replaceContextWindowCaches(params: ContextWindowCacheState): void {
  CONTEXT_WINDOW_CACHE_STATE.configuredTokenCache = params.configuredTokenCache;
  CONTEXT_WINDOW_CACHE_STATE.discoveredTokenCache = params.discoveredTokenCache;
  CONTEXT_WINDOW_CACHE_STATE.contextWindowCache = params.contextWindowCache;
}

export function replaceDiscoveredContextTokenCache(cache: Map<string, number>): void {
  CONTEXT_WINDOW_CACHE_STATE.discoveredTokenCache = cache;
}

const PROVIDER_CONTEXT_TOKEN_CACHE_PREFIX = "\0provider:";

export function providerContextTokenCacheKey(provider: string, modelId: string): string {
  return `${PROVIDER_CONTEXT_TOKEN_CACHE_PREFIX}${provider}\0${modelId}`;
}

export function lookupCachedContextTokens(modelId?: string): number | undefined {
  if (!modelId) {
    return undefined;
  }
  return (
    CONTEXT_WINDOW_CACHE_STATE.configuredTokenCache.get(modelId) ??
    CONTEXT_WINDOW_CACHE_STATE.discoveredTokenCache.get(modelId)
  );
}

export function lookupCachedContextWindow(modelId?: string): number | undefined {
  if (!modelId) {
    return undefined;
  }
  return CONTEXT_WINDOW_CACHE_STATE.contextWindowCache.get(modelId);
}

export function minPositiveContextTokens(...values: Array<number | undefined>): number | undefined {
  let result: number | undefined;
  for (const value of values) {
    if (typeof value !== "number" || value <= 0) {
      continue;
    }
    result = result === undefined ? value : Math.min(result, value);
  }
  return result;
}
