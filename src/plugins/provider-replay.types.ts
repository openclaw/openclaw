import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderRuntimeModel } from "./provider-runtime-model.types.js";

export type ProviderReasoningOutputMode = "native" | "tagged";

export type ProviderReplayPolicy = {
  sanitizeMode?: "full" | "images-only";
  sanitizeToolCallIds?: boolean;
  toolCallIdMode?: "strict" | "strict9";
  duplicateToolCallIdStyle?: "openai";
  preserveNativeAnthropicToolUseIds?: boolean;
  preserveSignatures?: boolean;
  preserveSignedThinkingBeforeCompaction?: boolean;
  /** @deprecated Ignored. Runtime context always stays in history. */
  appendOnlyRuntimeContext?: boolean;
  /** @deprecated Ignored. Transports choose prompt-update roles. */
  inHistorySystemUpdates?: boolean;
  sanitizeThoughtSignatures?: {
    allowBase64Only?: boolean;
    includeCamelCase?: boolean;
    keepEncryptedReasoningDetails?: boolean;
  };
  dropThinkingBlocks?: boolean;
  dropReasoningFromHistory?: boolean;
  repairToolUseResultPairing?: boolean;
  applyAssistantFirstOrderingFix?: boolean;
  validateGeminiTurns?: boolean;
  validateAnthropicTurns?: boolean;
  allowSyntheticToolResults?: boolean;
  supportsTurnInstructionReferences?: boolean;
};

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

export type ProviderSanitizeReplayHistoryContextV2 = Omit<
  ProviderSanitizeReplayHistoryContext,
  "sessionState"
> & { sessionState?: ProviderReplaySessionStateV2 };

export type ProviderValidateReplayTurnsContext = ProviderReplayPolicyContext & {
  sessionId?: string;
  messages: AgentMessage[];
  sessionState?: ProviderReplaySessionState;
};

export type ProviderNormalizeToolSchemasContext = ProviderReplayPolicyContext & {
  tools: AnyAgentTool[];
};

export type ProviderToolSchemaDiagnostic = {
  toolName: string;
  toolIndex?: number;
  violations: string[];
};

export type ProviderReasoningOutputModeContext = ProviderReplayPolicyContext;
