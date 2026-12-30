import { matchesExactOrPrefix } from "openclaw/plugin-sdk/provider-model-shared";
import {
  DEEPSEEK_FLASH_MODEL_ID,
  MINIMAX_EFFORT_LEVELS,
  MINIMAX_M31_MODEL_ID,
  MINIMAX_M31_PREVIEW_MODEL_ID,
  MINIMAX_M4_DEFAULT_EFFORT,
  MINIMAX_M4_MODEL_ID,
} from "./thinking.js";

export const MINIMAX_DEFAULT_MODEL_ID = "MiniMax-M3";
export const MINIMAX_DEFAULT_MODEL_REF = `minimax/${MINIMAX_DEFAULT_MODEL_ID}`;

export const MINIMAX_TEXT_MODEL_ORDER = [
  MINIMAX_M4_MODEL_ID,
  "MiniMax-M3",
  MINIMAX_M31_MODEL_ID,
  MINIMAX_M31_PREVIEW_MODEL_ID,
] as const;

const MINIMAX_MULTIMODAL_PROFILE = {
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 1_000_000,
  compat: { codeMode: "preferred", supportsTemperature: false },
} as const;

// Distinct Anthropic budgets for this transport: off/adaptive/minimal/low/medium/high.
// Host ultra remains an OpenClaw alias of high; do not list it on the row.
export const DEEPSEEK_FLASH_THINKING_LEVELS = [
  "off",
  "adaptive",
  "minimal",
  "low",
  "medium",
  "high",
] as const;

export const MINIMAX_TEXT_MODEL_CATALOG = {
  [MINIMAX_M4_MODEL_ID]: {
    name: "MiniMax M4",
    ...MINIMAX_MULTIMODAL_PROFILE,
    maxTokens: 131_072,
    compat: {
      ...MINIMAX_MULTIMODAL_PROFILE.compat,
      thinkingLevels: MINIMAX_EFFORT_LEVELS.slice(),
      // The OpenAI-compatible route sends these as reasoning_effort.
      supportedReasoningEfforts: MINIMAX_EFFORT_LEVELS.slice(),
      defaultThinkingLevel: MINIMAX_M4_DEFAULT_EFFORT,
    },
  },
  [MINIMAX_M31_MODEL_ID]: {
    name: "MiniMax M3.1 Flash",
    ...MINIMAX_MULTIMODAL_PROFILE,
  },
  [DEEPSEEK_FLASH_MODEL_ID]: {
    name: "DeepSeek Flash",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1_000_000,
    maxTokens: 393_216,
  },
  [MINIMAX_M31_PREVIEW_MODEL_ID]: {
    name: "MiniMax M3.1 Flash Preview",
    ...MINIMAX_MULTIMODAL_PROFILE,
  },
  "MiniMax-M3": {
    name: "MiniMax M3",
    ...MINIMAX_MULTIMODAL_PROFILE,
  },
} as const;

export const MINIMAX_TEXT_MODEL_REFS = MINIMAX_TEXT_MODEL_ORDER.map(
  (modelId) => `minimax/${modelId}`,
);

const MINIMAX_MODERN_MODEL_MATCHERS = ["minimax-m3", "minimax-m4"] as const;

export function isMiniMaxModernModelId(modelId: string): boolean {
  return matchesExactOrPrefix(modelId, MINIMAX_MODERN_MODEL_MATCHERS);
}
