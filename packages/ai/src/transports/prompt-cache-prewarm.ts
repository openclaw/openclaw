import type { Model } from "@openclaw/llm-core";
import {
  isOpenAIResponsesApi,
  resolveOpenAIResponsesRequestServiceTier,
} from "./openai-responses-payload-policy.js";

/**
 * Why this request cannot renew a prompt cache as a `cachePrewarm`, or undefined when it can:
 * Anthropic Messages `max_tokens: 0`, OpenAI Responses `prompt_cache_options.prewarm`. Any other
 * transport would answer a prewarm as an ordinary generation, and a request sent with
 * `cacheRetention: "none"` carries no cache to renew.
 */
export function resolvePromptCachePrewarmRefusal(
  model: Pick<Model, "api" | "baseUrl" | "id" | "provider">,
  requestParams?: Record<string, unknown>,
): string | undefined {
  if (
    requestParams?.cacheRetention === "none" ||
    (model.api !== "anthropic-messages" && !isOpenAIResponsesApi(model.api))
  ) {
    return "no known warmable lifetime";
  }
  // OpenAI rejects `prompt_cache_options.prewarm` on the ultrafast tier (400 unsupported_value).
  // The tier is the one the request asks for, before model restrictions: a model without
  // Ultrafast refuses the request rather than sending Fast.
  return resolveOpenAIResponsesRequestServiceTier(model, requestParams) === "ultrafast"
    ? "prewarm unsupported on the ultrafast tier"
    : undefined;
}
