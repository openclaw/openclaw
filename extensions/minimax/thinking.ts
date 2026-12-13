import type { ProviderThinkingProfile } from "openclaw/plugin-sdk/plugin-entry";

export const MINIMAX_M31_MODEL_ID = "MiniMax-M3.1-Flash";
export const MINIMAX_M31_PREVIEW_MODEL_ID = "MiniMax-M3.1-Flash-Preview";
export const DEEPSEEK_FLASH_MODEL_ID = "DeepSeek-Flash";

const ADAPTIVE_THINKING_LEVELS = ["off", "adaptive"] as const;
export const MINIMAX_M31_THINKING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export const DEEPSEEK_FLASH_THINKING_LEVELS = [
  "off",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export function isMinimaxM31ModelId(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return [MINIMAX_M31_MODEL_ID, MINIMAX_M31_PREVIEW_MODEL_ID].some(
    (id) => id.toLowerCase() === normalized,
  );
}

export function isMinimaxLegacyThinkingModel(id: string): boolean {
  return /^minimax-m[23](?:[.-]|$)/iu.test(id);
}

export function isDeepSeekFlashModelId(modelId: string): boolean {
  return modelId.trim().toLowerCase() === DEEPSEEK_FLASH_MODEL_ID.toLowerCase();
}

export function resolveMinimaxThinkingProfile(
  modelId: string,
): ProviderThinkingProfile | undefined {
  if (isDeepSeekFlashModelId(modelId)) {
    return {
      levels: DEEPSEEK_FLASH_THINKING_LEVELS.map((id) => ({ id })),
      defaultLevel: "max",
    };
  }
  if (isMinimaxM31ModelId(modelId)) {
    return {
      levels: MINIMAX_M31_THINKING_LEVELS.map((id) => ({ id })),
      defaultLevel: "max",
    };
  }
  if (/^MiniMax-M3(\b|[-.])/i.test(modelId)) {
    return {
      levels: ADAPTIVE_THINKING_LEVELS.map((id) => ({ id })),
      defaultLevel: "adaptive",
    };
  }
  return undefined;
}
