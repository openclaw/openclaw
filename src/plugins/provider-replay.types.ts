import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderRuntimeModel } from "./provider-runtime-model.types.js";

export type ProviderReasoningOutputMode = "native" | "tagged";

/**
 * Provider-owned replay/compaction transcript policy.
 *
 * These values are consumed by shared history replay and compaction logic.
 * Return only the fields the provider wants to override; core fills the rest
 * with its default policy.
 */
export type ProviderReplayPolicy = {
  sanitizeMode?: "full" | "images-only";
  sanitizeToolCallIds?: boolean;
  toolCallIdMode?: "strict" | "strict9";
  duplicateToolCallIdStyle?: "openai";
  preserveNativeAnthropicToolUseIds?: boolean;
  preserveSignatures?: boolean;
  /** @deprecated Ignored. Runtime context always stays in history. */
  appendOnlyRuntimeContext?: boolean;
  /** @deprecated Ignored. Transports choose prompt-update roles. */
  inHistorySystemUpdates?: boolean;
  sanitizeThoughtSignatures?: {
    allowBase64Only?: boolean;
    includeCamelCase?: boolean;
    /**
     * Keep serialized `reasoning.encrypted` details, which Chat Completions routes replay as
     * `reasoning_details` rather than as a Gemini thought signature.
     */
    keepEncryptedReasoningDetails?: boolean;
  };
  dropThinkingBlocks?: boolean;
  dropReasoningFromHistory?: boolean;
  repairToolUseResultPairing?: boolean;
  applyAssistantFirstOrderingFix?: boolean;
  validateGeminiTurns?: boolean;
  validateAnthropicTurns?: boolean;
  allowSyntheticToolResults?: boolean;
  /** Every request carries the whole projected history, so a repeated turn-instruction block may point back to its retained copy. */
  supportsTurnInstructionReferences?: boolean;
};

/**
 * Provider-owned replay/compaction policy input.
 *
 * Use this when transcript replay rules depend on provider/model transport
 * behavior and should stay with the provider plugin instead of core tables.
 */
export type ProviderReplayPolicyContext = {
  config?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  provider: string;
  modelId?: string;
  modelApi?: string | null;
  model?: ProviderRuntimeModel;
  /** @deprecated No longer supplied. Transports choose prompt-update roles. */
  inHistorySystemUpdates?: boolean;
};

export type ProviderReplaySessionEntry = {
  customType: string;
  data?: unknown;
};

/** @deprecated Use ProviderReplaySessionStateV2; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
export type ProviderReplaySessionState = {
  getCustomEntries(): ProviderReplaySessionEntry[];
  /** @deprecated Use ProviderReplaySessionStateV2.appendCustomEntryAsync; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  appendCustomEntry(customType: string, data: unknown): void;
};

/** Worker-backed host state. The legacy synchronous adapter remains available for its deprecation window. */
export type ProviderReplaySessionStateV2 = ProviderReplaySessionState & {
  appendCustomEntryAsync(customType: string, data: unknown): Promise<string>;
};

/**
 * Provider-owned replay-history sanitization input.
 *
 * Runs after core applies generic transcript cleanup so plugins can make
 * provider-specific replay rewrites without owning the whole compaction flow.
 * @deprecated Use ProviderSanitizeReplayHistoryContextV2; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release.
 */
export type ProviderSanitizeReplayHistoryContext = ProviderReplayPolicyContext & {
  sessionId: string;
  messages: AgentMessage[];
  allowedToolNames?: Iterable<string>;
  sessionState?: ProviderReplaySessionState;
};

/** Replay input with required worker-backed persistence when session state is present. */
export type ProviderSanitizeReplayHistoryContextV2 = Omit<
  ProviderSanitizeReplayHistoryContext,
  "sessionState"
> & { sessionState?: ProviderReplaySessionStateV2 };

/**
 * Provider-owned final replay-turn validation input.
 *
 * Use this for providers that require strict turn ordering or additional
 * replay-time transcript validation beyond generic sanitation.
 */
export type ProviderValidateReplayTurnsContext = ProviderReplayPolicyContext & {
  sessionId?: string;
  messages: AgentMessage[];
  sessionState?: ProviderReplaySessionState;
};

/**
 * Provider-owned tool-schema normalization input.
 *
 * Runs before tool registration for replay/compaction/inference so providers
 * can rewrite schema keywords that their transport family does not support.
 */
export type ProviderNormalizeToolSchemasContext = ProviderReplayPolicyContext & {
  tools: AnyAgentTool[];
};

export type ProviderToolSchemaDiagnostic = {
  toolName: string;
  toolIndex?: number;
  violations: string[];
};

/**
 * Provider-owned reasoning output mode input.
 *
 * Use this when a provider requires a specific reasoning-output contract, such
 * as text tags instead of native structured reasoning fields.
 */
export type ProviderReasoningOutputModeContext = ProviderReplayPolicyContext;
