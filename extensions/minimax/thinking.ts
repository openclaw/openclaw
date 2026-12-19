import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import type { ProviderThinkingProfile } from "openclaw/plugin-sdk/plugin-entry";
import { MINIMAX_M31_FLASH_DEFAULT_THINKING_LEVELS } from "./model-profiles/m31-flash.generated.js";

export const MINIMAX_M31_MODEL_ID = "MiniMax-M3.1-Flash";
export const MINIMAX_M31_PREVIEW_MODEL_ID = "MiniMax-M3.1-Flash-Preview";
export const DEEPSEEK_FLASH_MODEL_ID = "DeepSeek-Flash";

const ADAPTIVE_THINKING_LEVELS = ["off", "adaptive"] as const;
const MINIMAX_M31_THINKING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export function resolveMinimaxM31Effort(requested?: string) {
  return (
    MINIMAX_M31_THINKING_LEVELS.find((level) => level === requested) ??
    expectDefined(
      MINIMAX_M31_FLASH_DEFAULT_THINKING_LEVELS.get(MINIMAX_M31_MODEL_ID),
      MINIMAX_M31_MODEL_ID,
    )
  );
}

export function isMinimaxM31ModelId(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return [MINIMAX_M31_MODEL_ID, MINIMAX_M31_PREVIEW_MODEL_ID].some(
    (id) => id.toLowerCase() === normalized,
  );
}

export function isMinimaxLegacyThinkingModel(id: string): boolean {
  return /^minimax-m[23](?:[.-]|$)/iu.test(id);
}

export function resolveMinimaxThinkingProfile(
  modelId: string,
  m3Default: (typeof ADAPTIVE_THINKING_LEVELS)[number] = "adaptive",
): ProviderThinkingProfile | undefined {
  if (isMinimaxM31ModelId(modelId)) {
    return {
      levels: MINIMAX_M31_THINKING_LEVELS.map((id) => ({ id })),
      defaultLevel: resolveMinimaxM31Effort(),
    };
  }
  if (/^MiniMax-M3(\b|[-.])/i.test(modelId)) {
    return {
      levels: ADAPTIVE_THINKING_LEVELS.map((id) => ({ id })),
      defaultLevel: m3Default,
    };
  }
  return undefined;
}
