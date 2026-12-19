import { isGoogleThinkingLevelModel } from "@openclaw/ai/internal/google-model-family";
import {
  googleModelSupportsMinimalThinking,
  googleSupportsXHighThinking,
} from "@openclaw/ai/transports";
import type { ModelThinkingLevel, ThinkingLevelMap } from "@openclaw/llm-core/types";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export type GoogleThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";
/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export type GoogleThinkingInputLevel = ModelThinkingLevel | "adaptive";

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function isGoogleThinkingRequiredModel(modelId: string): boolean {
  return normalizeLowercaseStringOrEmpty(modelId).includes("gemini-2.5-pro");
}

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function isGoogleGemini25ThinkingBudgetModel(modelId: string): boolean {
  return /(?:^|\/)gemini-2\.5-/.test(normalizeLowercaseStringOrEmpty(modelId));
}

/**
 * Maps legacy numeric/semantic thinking input onto Gemini 3 and 4's provider enum.
 * @deprecated Google provider-owned stream helper; do not use from third-party plugins.
 */
export function resolveGoogleGemini3ThinkingLevel(params: {
  modelId?: string;
  thinkingLevel?: GoogleThinkingInputLevel;
  thinkingBudget?: number;
  thinkingLevelMap?: Partial<Record<string, string | null>> | null;
}): GoogleThinkingLevel | undefined {
  if (typeof params.modelId !== "string") {
    return undefined;
  }
  if (
    !isGoogleThinkingLevelModel({ id: params.modelId, thinkingLevelMap: params.thinkingLevelMap })
  ) {
    return undefined;
  }
  const minimalLevel = googleModelSupportsMinimalThinking({
    id: params.modelId,
    thinkingLevelMap: params.thinkingLevelMap,
  })
    ? "MINIMAL"
    : "LOW";
  switch (params.thinkingLevel) {
    case "off":
    case "minimal":
      return minimalLevel;
    case "low":
      return "LOW";
    case "medium":
      return "MEDIUM";
    case "high":
    case "max":
    case "xhigh":
      return "HIGH";
    case "adaptive":
      return undefined;
    case undefined:
      break;
  }
  if (typeof params.thinkingBudget !== "number" || params.thinkingBudget < 0) {
    return undefined;
  }
  if (params.thinkingBudget <= 0) {
    return minimalLevel;
  }
  if (params.thinkingBudget <= 2048) {
    return "LOW";
  }
  if (params.thinkingBudget <= 8192) {
    return "MEDIUM";
  }
  return "HIGH";
}

/**
 * Removes `thinkingBudget=0` only for Gemini models that reject disabled thinking.
 * @deprecated Google provider-owned stream helper; do not use from third-party plugins.
 */
export function stripInvalidGoogleThinkingBudget(params: {
  thinkingConfig: Record<string, unknown>;
  modelId?: string;
}): boolean {
  if (
    params.thinkingConfig.thinkingBudget !== 0 ||
    typeof params.modelId !== "string" ||
    !isGoogleThinkingRequiredModel(params.modelId)
  ) {
    return false;
  }
  delete params.thinkingConfig.thinkingBudget;
  return true;
}

function mapThinkLevelToGemma4ThinkingLevel(
  thinkingLevel?: GoogleThinkingInputLevel,
): "MINIMAL" | "HIGH" | undefined {
  switch (thinkingLevel) {
    case "off":
      return undefined;
    case "minimal":
    case "low":
      return "MINIMAL";
    case "medium":
    case "adaptive":
    case "high":
    case "max":
    case "xhigh":
      return "HIGH";
    default:
      return undefined;
  }
}

function normalizeGemma4ThinkingLevel(value: unknown): "MINIMAL" | "HIGH" | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  switch (value.trim().toUpperCase()) {
    case "MINIMAL":
    case "LOW":
      return "MINIMAL";
    case "MEDIUM":
    case "HIGH":
      return "HIGH";
    default:
      return undefined;
  }
}

/**
 * Normalizes Google thinking config across SDK payload shapes before provider transport.
 * @deprecated Google provider-owned stream helper; do not use from third-party plugins.
 */
export function sanitizeGoogleThinkingPayload(params: {
  payload: unknown;
  modelId?: string;
  thinkingLevel?: GoogleThinkingInputLevel;
  /** Catalog row map; `xhigh: "xhigh"` keeps xhigh/max at Google's XHIGH. */
  thinkingLevelMap?: ThinkingLevelMap | null;
}): void {
  if (!params.payload || typeof params.payload !== "object") {
    return;
  }
  const payloadObj = params.payload as Record<string, unknown>;
  for (const field of ["config", "generationConfig"]) {
    const container = payloadObj[field];
    const modelId = params.modelId;
    const thinkingLevel = params.thinkingLevel;
    if (!container || typeof container !== "object") {
      continue;
    }
    const configObj = container as Record<string, unknown>;
    const thinkingConfig = configObj.thinkingConfig;
    if (!thinkingConfig || typeof thinkingConfig !== "object") {
      continue;
    }
    const thinkingConfigObj = thinkingConfig as Record<string, unknown>;

    if (
      typeof modelId === "string" &&
      normalizeLowercaseStringOrEmpty(modelId).startsWith("gemma-4")
    ) {
      const normalizedThinkingLevel = normalizeGemma4ThinkingLevel(thinkingConfigObj.thinkingLevel);
      const explicitMappedLevel = mapThinkLevelToGemma4ThinkingLevel(thinkingLevel);
      const disabledViaBudget =
        typeof thinkingConfigObj.thinkingBudget === "number" &&
        thinkingConfigObj.thinkingBudget <= 0;
      const hadThinkingBudget = thinkingConfigObj.thinkingBudget !== undefined;
      delete thinkingConfigObj.thinkingBudget;

      if (
        thinkingLevel === "off" ||
        (disabledViaBudget && explicitMappedLevel === undefined && !normalizedThinkingLevel)
      ) {
        delete thinkingConfigObj.thinkingLevel;
        if (Object.keys(thinkingConfigObj).length === 0) {
          delete configObj.thinkingConfig;
        }
        continue;
      }

      const mappedLevel =
        explicitMappedLevel ??
        normalizedThinkingLevel ??
        (hadThinkingBudget ? "MINIMAL" : undefined);

      if (mappedLevel) {
        thinkingConfigObj.thinkingLevel = mappedLevel;
      }
      continue;
    }

    const thinkingBudget = thinkingConfigObj.thinkingBudget;

    if (
      thinkingLevel === "adaptive" &&
      typeof modelId === "string" &&
      isGoogleGemini25ThinkingBudgetModel(modelId)
    ) {
      delete thinkingConfigObj.thinkingLevel;
      thinkingConfigObj.thinkingBudget = -1;
      continue;
    }

    if (
      typeof modelId === "string" &&
      isGoogleThinkingLevelModel({ id: modelId, thinkingLevelMap: params.thinkingLevelMap })
    ) {
      delete thinkingConfigObj.thinkingBudget;
      if (thinkingLevel === "adaptive") {
        delete thinkingConfigObj.thinkingLevel;
      } else {
        const mappedLevel =
          (thinkingLevel === "xhigh" || thinkingLevel === "max") &&
          googleSupportsXHighThinking(params)
            ? "XHIGH"
            : resolveGoogleGemini3ThinkingLevel({
                modelId,
                thinkingLevel,
                thinkingBudget: typeof thinkingBudget === "number" ? thinkingBudget : undefined,
                thinkingLevelMap: params.thinkingLevelMap,
              });
        if (mappedLevel) {
          thinkingConfigObj.thinkingLevel = mappedLevel;
        }
      }
    } else if (
      !stripInvalidGoogleThinkingBudget({
        thinkingConfig: thinkingConfigObj,
        modelId,
      })
    ) {
      if (typeof thinkingBudget !== "number" || thinkingBudget >= 0) {
        continue;
      }
      delete thinkingConfigObj.thinkingBudget;
    }
    if (Object.keys(thinkingConfigObj).length === 0) {
      delete configObj.thinkingConfig;
    }
  }
}
