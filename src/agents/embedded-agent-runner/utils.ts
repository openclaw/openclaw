import {
  resolveProviderThinkingLevel,
  type ThinkLevel,
  type ThinkingCatalogEntry,
} from "../../auto-reply/thinking.js";
import type { ProviderThinkLevel } from "../../auto-reply/thinking.shared.js";
import type { Model } from "../../llm/types.js";
import type { ThinkingLevel } from "../runtime/index.js";

export type { ProviderThinkLevel };

/** Converts logical product modes into provider-facing effort values. */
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
  // Runtime streams do not expose a distinct adaptive level. Preserve the
  // provider-owned adaptive default by using Claude's documented high effort.
  return providerLevel === "adaptive" ? "high" : providerLevel || "off";
}

export type { ThinkLevel };
