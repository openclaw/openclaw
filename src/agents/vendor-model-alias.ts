import type { ModelDefinitionConfig } from "../config/types.models.js";

export function resolveVendorAlias(modelId: string) {
  switch (
    modelId
      .trim()
      .toLowerCase()
      .replace(/^mistral(?:ai)?\//, "")
  ) {
    case "nemochonk-nano-95b-a7b-preview":
    case "mistral-5-nano":
      return { provider: "mistral", id: "mistral-5-nano" };
    case "nemochonk-flash-422b-a24b-preview":
    case "mistral-5-flash":
      return { provider: "mistral", id: "mistral-5-flash" };
    default:
      return undefined;
  }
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
