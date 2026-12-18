import { resolveOpenAICompletionsCompat } from "../transports/openai-completions-compat.js";
import { resolveOpenAIResponsesProfileCachePolicy } from "../transports/openai-responses-payload-policy.js";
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
    (fallback !== "none" && fallback !== "short" && fallback !== "long") ||
    !resolveOpenAIResponsesProfileCachePolicy(model)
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
  return resolveCacheRetention(undefined, fallback);
}
