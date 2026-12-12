import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { Model, ThinkingLevel as AgentThinkingLevel } from "../types.js";

export function isGoogleGemini3ProModel(modelId: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(modelId);
  return /(?:^|\/)gemini-(?:3(?:\.\d+)?-pro|pro-latest)(?:-|$)/.test(normalized);
}

export function isGoogleGemini3FlashModel(modelId: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(modelId);
  return /(?:^|\/)gemini-(?:3(?:\.\d+)?-flash|flash(?:-lite)?-latest)(?:-|$)/.test(normalized);
}

export function isGoogleGemini4Model(modelId: string): boolean {
  return /(?:^|\/)gemini-4(?:[-.]|$)/.test(normalizeLowercaseStringOrEmpty(modelId));
}

/** Identifies thinkingLevel-family Gemini models (3.x and 4). */
export function isGoogleGemini3ThinkingLevelModel(modelId: string): boolean {
  return (
    isGoogleGemini3ProModel(modelId) ||
    isGoogleGemini3FlashModel(modelId) ||
    isGoogleGemini4Model(modelId)
  );
}

/** Reports MINIMAL support for Gemini 3 and 4 thinkingLevel models. */
export function googleFlashSupportsMinimalThinking(modelId: string): boolean {
  // Live Gemini API contract on 2026-10-13: Gemini 4 also rejects MINIMAL.
  // Gemini 3.1 Pro supports LOW, MEDIUM and HIGH only.
  if (isGoogleGemini4Model(modelId) || isGoogleGemini3ProModel(modelId)) {
    return false;
  }
  const match = modelId.toLowerCase().match(/(?:^|\/)gemini-3\.(\d+)-flash(?:-|$)/);
  if (!match) {
    return true;
  }
  // Live Gemini API contract on 2026-08-13: gemini-3.7-flash rejects thinkingLevel
  // MINIMAL with HTTP 400 INVALID_ARGUMENT; 3.6 and earlier flash models accept it.
  return Number.parseInt(match[1] ?? "0", 10) < 7;
}

export type GoogleDisabledThinkingLevel = "minimal" | "low";

/** Mandatory wire `thinkingLevel` when a Gemini 3/4 model cannot disable thinking on `off`. */
export function resolveGoogleDisabledThinkingLevel(
  modelId: string,
): GoogleDisabledThinkingLevel | undefined {
  if (!isGoogleGemini3ThinkingLevelModel(modelId)) {
    return undefined;
  }
  return googleFlashSupportsMinimalThinking(modelId) ? "minimal" : "low";
}

const GOOGLE_DISABLED_THINKING_APIS = new Set<string>([
  "google-generative-ai",
  "google-vertex",
  "google-interactions",
]);

/** Mandatory thinking reserve level for Google HTTP thinkingLevel models when `thinkLevel === "off"`. */
export function resolveGoogleDisabledThinkingBudgetLevel(
  model?: Pick<Model, "api" | "id" | "reasoning">,
): AgentThinkingLevel | undefined {
  if (!model?.reasoning || !GOOGLE_DISABLED_THINKING_APIS.has(model.api)) {
    return undefined;
  }
  return resolveGoogleDisabledThinkingLevel(model.id);
}
