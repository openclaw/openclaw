/**
 * Combines provider plugin replay hooks with core transport fallbacks so chat
 * history sanitization, tool IDs, thinking blocks, and turn validation align.
 */
import { requiresReasoningContentReplay } from "@openclaw/ai/internal/openai-completions-compat";
import { isOpenAIResponsesApi } from "@openclaw/ai/internal/openai-responses-payload-policy";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderRuntimePluginHandle } from "../plugins/provider-hook-runtime.js";
import { resolveProviderRuntimePlugin } from "../plugins/provider-hook-runtime.js";
import { buildAnthropicReplayPolicyForModel } from "../plugins/provider-replay-helpers.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import type { ProviderReplayPolicy } from "../plugins/types.js";
import { isAnthropicApi } from "./embedded-agent-helpers/anthropic-api.js";
import { isGoogleModelApi } from "./embedded-agent-helpers/google.js";
import type { TranscriptPolicy } from "./transcript-policy.types.js";

const DEFAULT_TRANSCRIPT_POLICY: TranscriptPolicy = {
  sanitizeMode: "images-only",
  sanitizeToolCallIds: false,
  toolCallIdMode: undefined,
  duplicateToolCallIdStyle: undefined,
  preserveNativeAnthropicToolUseIds: false,
  repairToolUseResultPairing: true,
  preserveSignatures: false,
  preserveSignedThinkingBeforeCompaction: false,
  sanitizeThoughtSignatures: undefined,
  dropThinkingBlocks: false,
  dropReasoningFromHistory: false,
  applyGoogleTurnOrdering: false,
  validateGeminiTurns: false,
  validateAnthropicTurns: false,
  allowSyntheticToolResults: false,
};

function modelDisablesReasoningEffort(model?: ProviderRuntimeModel): boolean {
  const compat = model?.compat as { supportsReasoningEffort?: boolean } | undefined;
  return compat?.supportsReasoningEffort === false;
}

/**
 * Provides a narrow replay-policy fallback for providers that do not have an
 * owning runtime plugin.
 *
 * This exists to preserve generic custom-provider behavior. Bundled providers
 * should express replay ownership through `buildReplayPolicy` instead.
 */
function buildUnownedProviderTransportReplayFallback(
  params: {
    modelApi?: string | null;
    modelId?: string | null;
    model?: ProviderRuntimeModel;
  },
  isStrictOpenAiCompatible: boolean,
): ProviderReplayPolicy | undefined {
  const isGoogle = isGoogleModelApi(params.modelApi);
  if (isAnthropicApi(params.modelApi)) {
    return {
      ...buildAnthropicReplayPolicyForModel(params.modelId ?? undefined, params.model),
      ...(modelDisablesReasoningEffort(params.model) ? { dropThinkingBlocks: true } : {}),
    };
  }
  const isOpenAiResponses = isOpenAIResponsesApi(params.modelApi);
  const requiresOpenAiCompatibleToolIdSanitization = isStrictOpenAiCompatible || isOpenAiResponses;

  if (!isGoogle && !requiresOpenAiCompatibleToolIdSanitization) {
    return undefined;
  }

  const modelId = normalizeLowercaseStringOrEmpty(params.modelId);
  const isClaudeOpenAiResponses =
    isOpenAiResponses && /(?:^|[./:_-])claude(?:$|[./:_-])/.test(modelId);
  return {
    sanitizeMode: isGoogle ? "full" : undefined,
    preserveSignedThinkingBeforeCompaction: isGoogle ? true : undefined,
    sanitizeToolCallIds: true,
    toolCallIdMode: "strict",
    sanitizeThoughtSignatures: isGoogle
      ? {
          allowBase64Only: true,
          includeCamelCase: true,
        }
      : undefined,
    dropReasoningFromHistory: isStrictOpenAiCompatible
      ? params.model?.reasoning !== true && !requiresReasoningContentReplay(params.modelId)
      : undefined,
    applyAssistantFirstOrderingFix: isGoogle || isStrictOpenAiCompatible ? true : undefined,
    validateGeminiTurns: isGoogle || isStrictOpenAiCompatible ? true : undefined,
    validateAnthropicTurns: isStrictOpenAiCompatible || isClaudeOpenAiResponses ? true : undefined,
    allowSyntheticToolResults: isGoogle || isOpenAiResponses ? true : undefined,
  };
}

/** Resolve the effective replay policy from the prepared provider and model context. */
export function resolveTranscriptPolicy(params: {
  modelApi?: string | null;
  provider?: string | null;
  modelId?: string | null;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  model?: ProviderRuntimeModel;
  runtimeHandle?: ProviderRuntimePluginHandle;
}): TranscriptPolicy {
  const provider = normalizeProviderId(params.provider ?? "");
  const runtimePlugin =
    params.runtimeHandle?.plugin ??
    (provider
      ? resolveProviderRuntimePlugin({
          provider,
          modelId: params.modelId,
          config: params.config,
          workspaceDir: params.workspaceDir,
          env: params.env,
        })
      : undefined);
  const context = {
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
    provider,
    modelId: params.modelId ?? "",
    modelApi: params.modelApi,
    model: params.model,
  };

  // Provider hooks replace the transport fallback, not the core history invariant.
  const buildReplayPolicy = runtimePlugin?.buildReplayPolicy;
  const isChatCompletions = params.modelApi === "openai-completions";
  const replayPolicy = buildReplayPolicy
    ? (buildReplayPolicy(context) ?? undefined)
    : buildUnownedProviderTransportReplayFallback(context, isChatCompletions);
  const policy = { ...DEFAULT_TRANSCRIPT_POLICY };
  for (const [key, value] of Object.entries(replayPolicy ?? {})) {
    if (value != null && key !== "appendOnlyRuntimeContext" && key !== "inHistorySystemUpdates") {
      Object.assign(policy, {
        [key === "applyAssistantFirstOrderingFix" ? "applyGoogleTurnOrdering" : key]: value,
      });
    }
  }
  policy.supportsTurnInstructionReferences ||= isChatCompletions;
  return policy;
}
