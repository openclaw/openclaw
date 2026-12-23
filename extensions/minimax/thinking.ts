import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import type { ProviderThinkingProfile } from "openclaw/plugin-sdk/plugin-entry";
import { MINIMAX_M31_FLASH_DEFAULT_THINKING_LEVELS } from "./model-profiles/m31-flash.generated.js";

export const MINIMAX_M31_MODEL_ID = "MiniMax-M3.1-Flash";
export const MINIMAX_M31_PREVIEW_MODEL_ID = "MiniMax-M3.1-Flash-Preview";
export const MINIMAX_M4_MODEL_ID = "MiniMax-M4";

const ADAPTIVE_THINKING_LEVELS = ["off", "adaptive"] as const;
export const MINIMAX_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export function resolveMinimaxEffort(requested?: string) {
  return (
    MINIMAX_EFFORT_LEVELS.find((level) => level === requested) ??
    expectDefined(
      MINIMAX_M31_FLASH_DEFAULT_THINKING_LEVELS.get(MINIMAX_M31_MODEL_ID),
      MINIMAX_M31_MODEL_ID,
    )
  );
}

export function isMinimaxEffortModel(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return [MINIMAX_M4_MODEL_ID, MINIMAX_M31_MODEL_ID, MINIMAX_M31_PREVIEW_MODEL_ID].some(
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
  if (isMinimaxEffortModel(modelId)) {
    return {
      levels: MINIMAX_EFFORT_LEVELS.map((id) => ({ id })),
      defaultLevel: resolveMinimaxEffort(),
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
