import {
  resolveClaudeFable5ModelIdentity,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  resolveClaudeThinkingProfile,
} from "openclaw/plugin-sdk/claude-model-runtime";
import type {
  ProviderRuntimeModel,
  ProviderThinkingProfile,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  resolveClaudeNativeThinkingLevelMap,
  supportsClaudeNativeMaxEffort,
  usesClaude5RequestContract,
} from "openclaw/plugin-sdk/provider-model-shared";

export function isClaude5BedrockModel(model: Pick<ProviderRuntimeModel, "id" | "params">): boolean {
  return usesClaude5RequestContract(model);
}

export function supportsBedrockNativeMaxEffort(
  modelId: string,
  params?: Record<string, unknown>,
): boolean {
  const modelRef = { id: modelId, params };
  return isClaude5BedrockModel(modelRef) || supportsClaudeNativeMaxEffort(modelRef);
}

export function resolveBedrockNativeThinkingLevelMap(
  modelId: string,
  params?: Record<string, unknown>,
): ProviderRuntimeModel["thinkingLevelMap"] | undefined {
  const modelRef = { id: modelId, params };
  if (resolveClaudeFable5ModelIdentity(modelRef) || resolveClaudeMythos5ModelIdentity(modelRef)) {
    return { off: "low", minimal: "low", xhigh: "xhigh", max: "max" };
  }
  if (resolveClaudeOpus5ModelIdentity(modelRef)) {
    return { xhigh: "xhigh", max: "max" };
  }
  if (resolveClaudeSonnet5ModelIdentity(modelRef)) {
    return { off: "low", minimal: "low", xhigh: "xhigh", max: "max" };
  }
  return resolveClaudeNativeThinkingLevelMap(modelRef);
}

export function resolveBedrockClaudeThinkingProfile(
  modelId: string,
  params?: Record<string, unknown>,
): ProviderThinkingProfile {
  return resolveClaudeThinkingProfile(modelId.trim(), params, { includeNativeMax: true });
}
