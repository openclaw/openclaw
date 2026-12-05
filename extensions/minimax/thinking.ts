// MiniMax thinking policy keeps M3 active by default while preserving M2.x leak prevention.
import type { ProviderThinkingProfile } from "openclaw/plugin-sdk/plugin-entry";

export const MINIMAX_M4_MODEL_ID = "MiniMax-M4";
export const MINIMAX_M31_MODEL_ID = "MiniMax-M3.1-Flash";
export const MINIMAX_M31_PREVIEW_MODEL_ID = "MiniMax-M3.1-Flash-Preview";

const BUDGET_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;
const ADAPTIVE_THINKING_LEVELS = ["off", "adaptive"] as const;
// The effort ladder MiniMax-M3.1-Flash accepts; MiniMax-M4 accepts the same one.
export const MINIMAX_M31_THINKING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export function isMinimaxM31ModelId(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return [MINIMAX_M31_MODEL_ID, MINIMAX_M31_PREVIEW_MODEL_ID].some(
    (id) => id.toLowerCase() === normalized,
  );
}

// M4 and M3.1 Flash reason the same way: thinking is always on, `disabled`
// returns 400, and `effort` picks the depth with `max` as the default.
export function isMinimaxEffortThinkingModelId(modelId: string): boolean {
  return (
    isMinimaxM31ModelId(modelId) ||
    modelId.trim().toLowerCase() === MINIMAX_M4_MODEL_ID.toLowerCase()
  );
}

export function isMinimaxLegacyThinkingModel(id: string): boolean {
  return /^minimax-m[23](?:[.-]|$)/iu.test(id);
}

export function resolveMinimaxThinkingProfile(
  modelId: string,
): ProviderThinkingProfile | undefined {
  if (isMinimaxEffortThinkingModelId(modelId)) {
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
  if (/^MiniMax-M2(?:\b|[-.])/i.test(modelId)) {
    return {
      levels: BUDGET_THINKING_LEVELS.map((id) => ({ id })),
      defaultLevel: "off",
    };
  }
  return undefined;
}
