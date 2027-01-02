import type { ProviderDefaultThinkingPolicyContext } from "openclaw/plugin-sdk/plugin-entry";
import { normalizeOpenRouterBaseUrl, OPENROUTER_IMAGE_DEFAULT } from "./provider-defaults.js";
import { resolveOpenRouterThinkingProfile } from "./thinking-policy.js";

export { resolveModelProfileClasses } from "./thinking-policy.js";

export function resolveThinkingProfile(params: ProviderDefaultThinkingPolicyContext) {
  return resolveOpenRouterThinkingProfile(params.modelId, params);
}

export function imageDefaultCompatibility() {
  return {
    model: OPENROUTER_IMAGE_DEFAULT,
    customFallback(baseUrl?: string) {
      return baseUrl?.trim() && !normalizeOpenRouterBaseUrl(baseUrl)
        ? `${OPENROUTER_IMAGE_DEFAULT}-preview`
        : undefined;
    },
  };
}
