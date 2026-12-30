import { truncateCodePoints } from "@openclaw/normalization-core/code-points";
import { isNativeOpenAIEndpoint } from "../transports/openai-completions-compat.js";
import type { CacheRetention, Model, OpenAICompletionsCompat, StreamOptions } from "../types.js";

const EXTENDED_RETENTION_MODELS = new Set([
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-5.4",
  "gpt-5.2",
  "gpt-5.1-codex-max",
  "gpt-5.1",
  "gpt-5.1-codex",
  "gpt-5.1-codex-mini",
  "gpt-5.1-chat-latest",
  "gpt-5",
  "gpt-5-codex",
  "gpt-4.1",
]);

type PromptCacheModel = Pick<Model, "id" | "provider" | "baseUrl" | "params">;

function routedOpenAIModelId(model: PromptCacheModel): string | undefined {
  const upstream = model.params?.openaiPromptCacheModel;
  return typeof upstream === "string" && model.id === `openai/${upstream}` ? upstream : undefined;
}

export function resolveOpenAIPromptCacheParams(
  model: PromptCacheModel,
  cacheRetention: CacheRetention,
  compat: Required<
    Pick<OpenAICompletionsCompat, "supportsPromptCacheKey" | "supportsLongCacheRetention">
  >,
  promptCacheTtl?: StreamOptions["promptCacheTtl"],
  cachePrewarm?: StreamOptions["cachePrewarm"],
): {
  prompt_cache_retention?: "24h";
  prompt_cache_options?: { ttl?: "30m" | "12h"; prewarm?: boolean };
} {
  const lifetime = resolveOpenAIPromptCacheLifetimeParams(
    model,
    cacheRetention,
    compat,
    promptCacheTtl,
  );
  return cachePrewarm
    ? { ...lifetime, prompt_cache_options: { ...lifetime.prompt_cache_options, prewarm: true } }
    : lifetime;
}

function resolveOpenAIPromptCacheLifetimeParams(
  model: PromptCacheModel,
  cacheRetention: CacheRetention,
  compat: Required<
    Pick<OpenAICompletionsCompat, "supportsPromptCacheKey" | "supportsLongCacheRetention">
  >,
  promptCacheTtl: StreamOptions["promptCacheTtl"],
): { prompt_cache_retention?: "24h"; prompt_cache_options?: { ttl: "30m" | "12h" } } {
  if (
    cacheRetention === "none" ||
    !compat.supportsPromptCacheKey ||
    !compat.supportsLongCacheRetention
  ) {
    return {};
  }
  const routed = routedOpenAIModelId(model);
  const id = routed ?? model.id;
  if (isOpenAIPromptCacheOptionsModel(id)) {
    return promptCacheTtl || cacheRetention === "long"
      ? { prompt_cache_options: { ttl: promptCacheTtl ?? "30m" } }
      : {};
  }
  if (cacheRetention !== "long") {
    return {};
  }
  const modelId = id.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  return (!routed && !isNativeOpenAIEndpoint(model)) || EXTENDED_RETENTION_MODELS.has(modelId)
    ? { prompt_cache_retention: "24h" }
    : {};
}

function isOpenAIPromptCacheOptionsModel(id: string): boolean {
  const version = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(id);
  return Boolean(
    version && (Number(version[1]) > 5 || (Number(version[1]) === 5 && Number(version[2]) >= 6)),
  );
}

export function resolveOpenAIPromptCacheLifetimeMs(
  model: PromptCacheModel,
  cacheRetention: CacheRetention,
  compat: Required<
    Pick<OpenAICompletionsCompat, "supportsPromptCacheKey" | "supportsLongCacheRetention">
  >,
  promptCacheTtl?: StreamOptions["promptCacheTtl"],
): number | undefined {
  const ttl = resolveOpenAIPromptCacheLifetimeParams(model, cacheRetention, compat, promptCacheTtl)
    .prompt_cache_options?.ttl;
  if (ttl) {
    return ttl === "12h" ? 12 * 60 * 60_000 : 30 * 60_000;
  }
  const routed = routedOpenAIModelId(model);
  return cacheRetention !== "none" &&
    compat.supportsPromptCacheKey &&
    (routed !== undefined || isNativeOpenAIEndpoint(model)) &&
    isOpenAIPromptCacheOptionsModel(routed ?? model.id)
    ? 30 * 60_000
    : undefined;
}

export const OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH = 64;

export function clampOpenAIPromptCacheKey(key: string | undefined): string | undefined {
  if (key === undefined) {
    return undefined;
  }
  return truncateCodePoints(key, OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH);
}
