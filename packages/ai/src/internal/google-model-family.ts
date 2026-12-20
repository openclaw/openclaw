import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export function isGoogleGemini25ThinkingBudgetModel(modelId: string): boolean {
  return /(?:^|\/)gemini-2\.5-/.test(normalizeLowercaseStringOrEmpty(modelId));
}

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

export function isGoogleGemini3ThinkingLevelModel(modelId: string): boolean {
  return (
    isGoogleGemini3ProModel(modelId) ||
    isGoogleGemini3FlashModel(modelId) ||
    isGoogleGemini4Model(modelId)
  );
}

function isGoogleMappedThinkingLevelFamily(modelId: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(modelId);
  return /(?:^|\/)gemini-/.test(normalized) && !/(?:^|\/)gemini-[12](?:[-.]|$)/.test(normalized);
}

export function isGoogleThinkingLevelModel(model: {
  id: string;
  thinkingLevelMap?: Partial<Record<string, string | null>> | null;
}): boolean {
  if (isGoogleGemini3ThinkingLevelModel(model.id)) {
    return true;
  }
  return (
    isGoogleMappedThinkingLevelFamily(model.id) &&
    Object.values(model.thinkingLevelMap ?? {}).some((level) => typeof level === "string")
  );
}

const GOOGLE_ADAPTIVE_MIGRATION_PROVIDERS = new Set([
  "google",
  "google-vertex",
  "google-gemini-cli",
]);

function stripGoogleModelPrefixes(modelId: string): string {
  return normalizeLowercaseStringOrEmpty(modelId)
    .replace(/^(?:google|google-vertex|google-gemini-cli)\//u, "")
    .replace(/^models\//u, "");
}

export function resolveRemovedGoogleAdaptiveThinkingLevel(params: {
  provider?: string | null;
  modelId?: string | null;
  thinkingLevelMap?: Partial<Record<string, string | null>> | null;
}): "minimal" | "medium" | "high" | undefined {
  const provider = normalizeLowercaseStringOrEmpty(params.provider);
  if (provider && !GOOGLE_ADAPTIVE_MIGRATION_PROVIDERS.has(provider)) {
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
  if (isGemma4) {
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
