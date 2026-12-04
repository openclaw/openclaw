import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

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

/** Interactions preview models that accept in-history system_input steps. */
export function supportsGoogleInteractionsSystemInput(
  api: string | null | undefined,
  modelId: string | undefined,
): boolean {
  if (api !== "google-interactions" || !modelId) {
    return false;
  }
  const normalized = normalizeLowercaseStringOrEmpty(modelId);
  const id = normalized.slice(normalized.lastIndexOf("/") + 1);
  return id === "gemini-4-carbon" || id === "gemini-4-neon" || id === "gemini-4-hydrogen";
}
