import { resolveOpenAICompletionsCompat } from "../transports/openai-completions-compat.js";
import {
  isOfficialOpenAIResponsesBaseUrl,
  supportsNativeOpenAIResponsesEndpoint,
} from "../transports/openai-responses-endpoint.js";
import type { CacheRetention, Model, OpenAICompletionsCompat, StreamOptions } from "../types.js";
import { resolveCacheRetention } from "./cache-retention.js";
import { resolveOpenAIPromptCacheParams } from "./openai-prompt-cache.js";

export function resolveOpenAIResponsesCacheRetention(
  model: Model,
  options?: Pick<StreamOptions, "cacheRetention" | "cacheRetentionDefault" | "promptCacheTtl">,
  compat?: Required<
    Pick<OpenAICompletionsCompat, "supportsPromptCacheKey" | "supportsLongCacheRetention">
  >,
): CacheRetention {
  const fallback = options?.cacheRetentionDefault;
  if (
    options?.cacheRetention !== undefined ||
    options?.promptCacheTtl !== undefined ||
    (typeof process !== "undefined" && process.env.OPENCLAW_CACHE_RETENTION === "long") ||
    (fallback !== "none" && fallback !== "short" && fallback !== "long") ||
    !(
      supportsNativeOpenAIResponsesEndpoint(model) ||
      (model.api === "openclaw-openai-responses-transport" &&
        model.provider.trim().toLowerCase() === "openai" &&
        isOfficialOpenAIResponsesBaseUrl(model.baseUrl))
    )
  ) {
    return resolveCacheRetention(options?.cacheRetention);
  }
  const capabilities = compat ?? resolveOpenAICompletionsCompat(model);
  if (!capabilities.supportsPromptCacheKey) {
    return resolveCacheRetention(options?.cacheRetention);
  }
  if (fallback === "long") {
    const lifetime = resolveOpenAIPromptCacheParams(model, fallback, capabilities);
    if (!lifetime.prompt_cache_retention && !lifetime.prompt_cache_options?.ttl) {
      return resolveCacheRetention(options?.cacheRetention);
    }
  }
  return fallback;
}
