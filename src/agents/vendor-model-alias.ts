import type { ModelDefinitionConfig } from "../config/types.models.js";

const mistral = {
  provider: "mistral",
  api: "openai-completions",
  models: new Map([
    ["nemochonk-nano-95b-a7b-preview", "mistral-5-nano"],
    ["mistral-5-nano", "mistral-5-nano"],
    ["nemochonk-flash-422b-a24b-preview", "mistral-5-flash"],
    ["mistral-5-flash", "mistral-5-flash"],
  ]),
};

export function resolveVendorAlias(modelId: string, route?: { api?: string }) {
  if (route && route.api !== mistral.api) {
    return undefined;
  }
  const key = modelId
    .trim()
    .toLowerCase()
    .replace(/^mistral(?:ai)?\//, "");
  const id = mistral.models.get(key);
  return id ? { provider: mistral.provider, id } : undefined;
}

type ModelCapabilities = Pick<
  ModelDefinitionConfig,
  "input" | "reasoning" | "compat" | "thinkingLevelMap"
>;
export function projectOpenAICompatibleDefaults(
  row: Partial<ModelCapabilities> | undefined,
): ModelCapabilities | undefined {
  if (!row?.input || row.reasoning !== true) {
    return undefined;
  }
  return {
    input: [...row.input],
    reasoning: true,
    thinkingLevelMap: row.thinkingLevelMap && { ...row.thinkingLevelMap },
    compat: {
      defaultThinkingLevel: row.compat?.defaultThinkingLevel,
      thinkingLevels: row.compat?.thinkingLevels?.slice(),
      supportsReasoningEffort: true,
      supportsDeveloperRole: false,
      requiresToolResultName: true,
    },
  };
}
