import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export function isGoogleGemini25ThinkingBudgetModel(modelId: string): boolean {
  return /(?:^|\/)gemini-2\.5-/.test(normalizeLowercaseStringOrEmpty(modelId));
}

const GEMINI_3_PRO = /(?:^|\/)gemini-(?:3(?:\.\d+)?-pro|pro-latest)(?:-|$)/;
const GEMINI_3_FLASH = /(?:^|\/)gemini-(?:3(?:\.\d+)?-flash|flash(?:-lite)?-latest)(?:-|$)/;
const GEMINI_4 = /(?:^|\/)gemini-4(?:[-.]|$)/;
const GEMINI_HELIUM = /(?:^|\/)gemini-helium(?:-|$)/;

export function isGoogleGemini3ProModel(modelId: string): boolean {
  return GEMINI_3_PRO.test(normalizeLowercaseStringOrEmpty(modelId));
}

export function isGoogleGemini3FlashModel(modelId: string): boolean {
  return GEMINI_3_FLASH.test(normalizeLowercaseStringOrEmpty(modelId));
}

export function isGoogleGemini4Model(modelId: string): boolean {
  return GEMINI_4.test(normalizeLowercaseStringOrEmpty(modelId));
}

function matchesThinkingLevelFamily(normalized: string): boolean {
  return (
    GEMINI_3_PRO.test(normalized) ||
    GEMINI_3_FLASH.test(normalized) ||
    GEMINI_4.test(normalized) ||
    GEMINI_HELIUM.test(normalized)
  );
}

export function isGoogleGemini3ThinkingLevelModel(modelId: string): boolean {
  return matchesThinkingLevelFamily(normalizeLowercaseStringOrEmpty(modelId));
}

export function isGoogleThinkingLevelModel(model: {
  id: string;
  thinkingLevelMap?: Partial<Record<string, string | null>> | null;
}): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(model.id);
  return (
    matchesThinkingLevelFamily(normalized) ||
    (/(?:^|\/)gemini-/.test(normalized) &&
      !/(?:^|\/)gemini-[12](?:[-.]|$)/.test(normalized) &&
      Object.values(model.thinkingLevelMap ?? {}).some((level) => typeof level === "string"))
  );
}
