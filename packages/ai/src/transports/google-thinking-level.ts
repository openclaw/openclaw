import type { ThinkingLevelMap } from "@openclaw/llm-core";
import { isGoogleGemini3ProModel, isGoogleGemini4Model } from "../internal/google-model-family.js";

export function googleSupportsXHighThinking(model: {
  thinkingLevelMap?: ThinkingLevelMap | null;
}): boolean {
  return model.thinkingLevelMap?.xhigh === "xhigh";
}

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

export function googleModelSupportsMinimalThinking(model: {
  id: string;
  thinkingLevelMap?: Partial<Record<string, string | null>> | null;
}): boolean {
  if (model.thinkingLevelMap?.minimal === "minimal") {
    return true;
  }
  if (model.thinkingLevelMap?.minimal === null) {
    return false;
  }
  return googleFlashSupportsMinimalThinking(model.id);
}
