import { resolveClaudeThinkingProfile } from "openclaw/plugin-sdk/claude-model-runtime";

export function resolveThinkingProfile(params: {
  provider: string;
  modelId: string;
  params?: Record<string, unknown>;
}) {
  if (params.provider.trim().toLowerCase() !== "anthropic-vertex") {
    return null;
  }
  return resolveClaudeThinkingProfile(params.modelId, params.params, {
    includeNativeMax: true,
  });
}
