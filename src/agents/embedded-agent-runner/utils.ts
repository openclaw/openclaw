import {
  resolveProviderThinkingLevel,
  type ThinkLevel,
  type ThinkingCatalogEntry,
} from "../../auto-reply/thinking.js";
import type { ProviderThinkLevel } from "../../auto-reply/thinking.shared.js";
import type { Model } from "../../llm/types.js";
import type { ThinkingLevel } from "../runtime/index.js";

export type { ProviderThinkLevel };

export function mapThinkingLevelForProvider(
  level: ThinkLevel | undefined,
  model: ThinkingCatalogEntry | Model,
): ProviderThinkLevel | undefined {
  return resolveProviderThinkingLevel({
    provider: model.provider,
    model: model.id,
    catalog: [model],
    agentRuntime: "openclaw",
    level,
  });
}

export function mapThinkingLevel(providerLevel?: ProviderThinkLevel): ThinkingLevel {
  return providerLevel === "adaptive" ? "high" : providerLevel || "off";
}

export function prepareEmbeddedThinking(
  level: ThinkLevel | undefined,
  target: ThinkingCatalogEntry | Model | ((level?: ThinkLevel) => ProviderThinkLevel | undefined),
) {
  const providerThinkingLevel =
    typeof target === "function" ? target(level) : mapThinkingLevelForProvider(level, target);
  return {
    providerThinkingLevel,
    agentCoreThinkingLevel: mapThinkingLevel(providerThinkingLevel),
    proactiveSubagentOrchestration: level === "ultra",
  };
}

export type { ThinkLevel };
