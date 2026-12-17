import { isGoogleGemini3ProModel, isGoogleGemini4Model } from "../internal/google-model-family.js";

export function googleFlashSupportsMinimalThinking(modelId: string): boolean {
  if (isGoogleGemini4Model(modelId) || isGoogleGemini3ProModel(modelId)) {
    return false;
  }
  const match = modelId.toLowerCase().match(/(?:^|\/)gemini-3\.(\d+)-flash(?:-|$)/);
  if (!match) {
    return true;
  }
  return Number.parseInt(match[1] ?? "0", 10) < 7;
}
