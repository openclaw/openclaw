import {
  isGoogleGemini25ThinkingBudgetModel,
  isGoogleThinkingLevelModel,
} from "@openclaw/ai/internal/google-model-family";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { ThinkLevel } from "../auto-reply/thinking.shared.js";

const GOOGLE_ADAPTIVE_PROVIDERS = new Set(["google", "google-vertex", "google-gemini-cli"]);

function stripGoogleModelPrefixes(modelId: string): string {
  return normalizeLowercaseStringOrEmpty(modelId)
    .replace(/^(?:google|google-vertex|google-gemini-cli)\//u, "")
    .replace(/^models\//u, "");
}

const GOOGLE_GENERATE_CONTENT_APIS = new Set([
  "google-generative-ai",
  "google-vertex",
  "google-gemini-cli",
]);

// Preserve persisted auto/adaptive intent until the authenticated route is known.
// Unlike a Doctor rewrite, this follows the selected route even on profile retries.
export function resolveLegacyGoogleAdaptiveLevel(params: {
  level?: ThinkLevel;
  provider?: string | null;
  modelId?: string | null;
  api?: string | null;
  thinkingLevelMap?: Partial<Record<string, string | null>> | null;
}): "minimal" | "medium" | "high" | undefined {
  if (params.level !== "adaptive") {
    return undefined;
  }
  const provider = normalizeLowercaseStringOrEmpty(params.provider);
  if (!GOOGLE_ADAPTIVE_PROVIDERS.has(provider)) {
    return undefined;
  }
  const bareModelId = stripGoogleModelPrefixes(params.modelId ?? "");
  if (!bareModelId || isGoogleGemini25ThinkingBudgetModel(bareModelId)) {
    return undefined;
  }
  const isGemma4 = /^gemma-4(?:[-.]|$)/.test(bareModelId);
  const isHelium = /^gemini-(?:4-)?helium(?:-|$)/.test(bareModelId);
  const isRemovedGemini =
    isHelium ||
    isGoogleThinkingLevelModel({
      id: bareModelId,
      thinkingLevelMap: params.thinkingLevelMap,
    });
  if (!isGemma4 && !isRemovedGemini) {
    return undefined;
  }
  let target: "minimal" | "medium" | "high";
  if (
    isGemma4 ||
    (params.api && !GOOGLE_GENERATE_CONTENT_APIS.has(normalizeLowercaseStringOrEmpty(params.api)))
  ) {
    target = "high";
  } else if (
    isHelium ||
    /^gemini-4-(?:neon|hydrogen)(?:-|$)/.test(bareModelId) ||
    /^gemini-3(?:\.1)?-pro(?:-|$)/.test(bareModelId) ||
    /^gemini-3(?:\.1)?-flash(?:-preview)?$/.test(bareModelId) ||
    /^gemini-(?:pro|flash)-latest$/.test(bareModelId)
  ) {
    target = "high";
  } else if (/^gemini-(?:3\.[15]-flash-lite|flash-lite-latest)(?:-|$)/.test(bareModelId)) {
    target = "minimal";
  } else {
    target = "medium";
  }
  if (params.thinkingLevelMap?.[target] === null) {
    if (params.thinkingLevelMap?.medium !== null) {
      return "medium";
    }
    if (params.thinkingLevelMap?.high !== null) {
      return "high";
    }
  }
  return target;
}
