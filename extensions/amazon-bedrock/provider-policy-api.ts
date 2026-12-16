import { normalizeProviderId } from "openclaw/plugin-sdk/model-ref-parse";
import { resolveBedrockThinkingProfile } from "./thinking-policy.js";

export { resolveModelProfileClasses } from "./bedrock-options.js";

export function resolveThinkingProfile(params: {
  provider: string;
  modelId: string;
  params?: Record<string, unknown>;
}) {
  if (normalizeProviderId(params.provider) !== "amazon-bedrock") {
    return null;
  }
  return resolveBedrockThinkingProfile(params.modelId, params.params);
}
