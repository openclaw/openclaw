import type { ModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { AgentProfileV2Chat } from "agentprofiles";
import type { ThinkLevel } from "../auto-reply/thinking.shared.js";
import type { ThinkingLevelMap } from "../llm/types.js";

export type ProviderThinkingPolicyContext = ModelCatalogRef;

export type ProviderDefaultThinkingPolicyContext = ProviderThinkingPolicyContext & {
  agentRuntime?: string | null;
  api?: string | null;
  baseUrl?: string | null;
  reasoning?: boolean;
  modelProfileDefaultThinkingLevel?: NonNullable<
    NonNullable<AgentProfileV2Chat["defaults"]>["reasoning"]
  >["level"];
  thinkingLevelMap?: ThinkingLevelMap;
  /**
   * True when the row's effort metadata (compat effort fields and
   * thinkingLevelMap) was copied from the provider's live model catalog rather
   * than authored in operator config. A provider owning a runtime capability
   * cache may replace those fields with currently loaded capabilities; explicit
   * declarations never carry this flag.
   */
  catalogReasoningEfforts?: boolean;
  params?: Record<string, unknown>;
  compat?: {
    thinkingFormat?: string;
    supportsReasoningEffort?: boolean;
    supportedReasoningEfforts?: readonly string[] | null;
    reasoningEffortMap?: Record<string, string>;
    defaultThinkingLevel?: string;
    thinkingLevels?: readonly string[];
    adaptiveThinking?: boolean;
    thinkingRequired?: boolean;
    thinkingLevelLabels?: Record<string, string>;
  } | null;
};

type ProviderThinkingLevelId = ThinkLevel;

type ProviderThinkingLevel = {
  id: ProviderThinkingLevelId;
  label?: string;
  rank?: number;
};

export type ProviderThinkingProfile = {
  levels: ProviderThinkingLevel[] | ReadonlyArray<ProviderThinkingLevel>;
  defaultLevel?: ProviderThinkingLevelId | null;
  requestedDefaultLevel?: ProviderDefaultThinkingPolicyContext["modelProfileDefaultThinkingLevel"];
  preserveWhenCatalogReasoningFalse?: boolean;
};

export type ProviderThinkingRegistry = {
  providers: ReadonlyArray<{
    provider: {
      id: string;
      aliases?: string[];
      hookAliases?: string[];
      resolveThinkingProfile?: (
        context: ProviderDefaultThinkingPolicyContext,
      ) => ProviderThinkingProfile | null | undefined;
    };
  }>;
};

export type ProviderThinkingPolicySource =
  | "active"
  | "active-or-bundled"
  | ProviderThinkingRegistry;
