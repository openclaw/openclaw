import {
  CLAUDE_FABLE_5_THINKING_PROFILE,
  CLAUDE_OPUS_5_THINKING_PROFILE,
  CLAUDE_SONNET_5_THINKING_PROFILE,
  resolveClaudeMessagesThinkingProfile,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeOpus55ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  requiresClaudeMandatoryAdaptiveThinking,
  supportsClaudeAdaptiveThinking,
  supportsClaudeNativeXhighEffort,
} from "@openclaw/llm-core/model-contracts/anthropic";
import { ANTHROPIC_OPUS_55_DEFAULT_THINKING_LEVEL } from "../agents/model-profiles/anthropic-opus-5-5-defaults.generated.js";
import type { ProviderThinkingProfile } from "./provider-thinking.types.js";

const BASE_CLAUDE_THINKING_LEVELS = [
  { id: "off" },
  { id: "minimal" },
  { id: "low" },
  { id: "medium" },
  { id: "high" },
] as const satisfies ProviderThinkingProfile["levels"];

/** @deprecated Anthropic provider-owned model helper; do not use from third-party plugins. */
export function isClaudeAdaptiveThinkingDefaultModelId(modelId: string): boolean {
  const ref = { id: modelId };
  return supportsClaudeAdaptiveThinking(ref) && !supportsClaudeNativeXhighEffort(ref);
}

/** @deprecated Anthropic provider-owned model helper; do not use from third-party plugins. */
export function resolveClaudeThinkingProfile(
  modelId: string,
  params?: Record<string, unknown>,
  options?: { includeNativeMax?: boolean },
): ProviderThinkingProfile {
  const ref = { id: modelId, params };
  const messages = resolveClaudeMessagesThinkingProfile(ref);
  if (messages) {
    return resolveClaudeOpus55ModelIdentity(ref)
      ? { ...messages, defaultLevel: ANTHROPIC_OPUS_55_DEFAULT_THINKING_LEVEL }
      : messages;
  }
  if (resolveClaudeMythos5ModelIdentity(ref)) {
    return { ...CLAUDE_FABLE_5_THINKING_PROFILE, defaultLevel: "high" };
  }
  if (resolveClaudeOpus5ModelIdentity(ref)) {
    return CLAUDE_OPUS_5_THINKING_PROFILE;
  }
  if (resolveClaudeSonnet5ModelIdentity(ref)) {
    return CLAUDE_SONNET_5_THINKING_PROFILE;
  }
  if (requiresClaudeMandatoryAdaptiveThinking(ref)) {
    return {
      levels: [...BASE_CLAUDE_THINKING_LEVELS.slice(1), { id: "adaptive" }],
      defaultLevel: "adaptive",
      preserveWhenCatalogReasoningFalse: true,
    };
  }
  if (supportsClaudeNativeXhighEffort(ref)) {
    return {
      levels: [...BASE_CLAUDE_THINKING_LEVELS, { id: "xhigh" }, { id: "adaptive" }, { id: "max" }],
      defaultLevel: "off",
    };
  }
  if (supportsClaudeAdaptiveThinking(ref)) {
    return {
      levels: [
        ...BASE_CLAUDE_THINKING_LEVELS,
        { id: "adaptive" },
        ...(options?.includeNativeMax ? [{ id: "max" as const }] : []),
      ],
      defaultLevel: "adaptive",
    };
  }
  return { levels: BASE_CLAUDE_THINKING_LEVELS };
}
