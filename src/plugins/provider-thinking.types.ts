import type { ModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { AgentProfileV2Chat } from "agentprofiles";
import type { ThinkLevel } from "../auto-reply/thinking.shared.js";
import type { ThinkingLevelMap } from "../llm/types.js";

/**
 * Provider-owned thinking policy input.
 *
 * Used by shared `/think`, ACP controls, and directive parsing to ask a
 * provider whether a model supports special reasoning UX such as adaptive,
 * xhigh, max, or a binary on/off toggle.
 */
export type ProviderThinkingPolicyContext = ModelCatalogRef;

/**
 * Provider-owned default thinking policy input.
 *
 * `reasoning` is the merged catalog hint for the selected model when one is
 * available. Providers can use it to keep "reasoning model => low" behavior
 * without re-reading the catalog themselves.
 *
 * `compat` carries model-level request contract facts for the selected model
 * when available. Providers can use it to expose model-specific thinking
 * profiles only when the configured payload style supports them.
 */
export type ProviderDefaultThinkingPolicyContext = ProviderThinkingPolicyContext & {
  /** Effective agent runtime selected for this model, when known. */
  agentRuntime?: string | null;
  /** API adapter id from the selected catalog route, when known. */
  api?: string | null;
  /** Base URL from the selected catalog route, when known. */
  baseUrl?: string | null;
  reasoning?: boolean;
  /** Default from the resolved profile for this selected model and runtime. */
  modelProfileDefaultThinkingLevel?: NonNullable<
    NonNullable<AgentProfileV2Chat["defaults"]>["reasoning"]
  >["level"];
  /** Thinking-to-wire mapping from the selected model route. */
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
  /**
   * Optional display label. Use this when the stored value differs from the
   * provider-facing UX, for example binary providers storing `low` but showing
   * `on`.
   */
  label?: string;
  /**
   * Relative strength used to clamp execution when the selected model does not
   * support the requested level. The stored preference remains unchanged.
   */
  rank?: number;
};

export type ProviderThinkingProfile = {
  levels: ProviderThinkingLevel[] | ReadonlyArray<ProviderThinkingLevel>;
  defaultLevel?: ProviderThinkingLevelId | null;
  /** Requested effort when this owner accepts the prepared profile default. */
  requestedDefaultLevel?: ProviderDefaultThinkingPolicyContext["modelProfileDefaultThinkingLevel"];
  /**
   * Some bundled providers have model-specific thinking contracts that are more
   * current than cached generic catalog metadata. Keep this opt-in so
   * `reasoning: false` remains authoritative for ordinary catalog entries.
   */
  preserveWhenCatalogReasoningFalse?: boolean;
};

/** Prepared provider policy ownership, without the broader Gateway registry contract. */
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
