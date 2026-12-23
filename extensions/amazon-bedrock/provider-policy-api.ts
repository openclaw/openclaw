import { normalizeProviderId } from "openclaw/plugin-sdk/model-ref-parse";
import type { ProviderDefaultThinkingPolicyContext } from "openclaw/plugin-sdk/plugin-entry";
import { resolveBedrockThinkingProfile } from "./thinking-policy.js";

export { resolveModelProfileClasses } from "./bedrock-options.js";

export function resolveThinkingProfile(params: ProviderDefaultThinkingPolicyContext) {
  if (normalizeProviderId(params.provider) !== "amazon-bedrock") {
    return null;
  }
  return resolveBedrockThinkingProfile(params);
}
