import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

const ANTIGRAVITY_BARE_PRO_IDS = new Set(["gemini-3-pro", "gemini-3.1-pro", "gemini-3-1-pro"]);
const GOOGLE_PROVIDER_PREFIX = "google/";
const GOOGLE_MODEL_ALIASES = new Map([
  ["gemini-3-pro", "gemini-3.1-pro-preview"],
  ["gemini-3-pro-preview", "gemini-3.1-pro-preview"],
  ["gemini-3-flash", "gemini-3-flash-preview"],
  ["gemini-3.1-pro", "gemini-3.1-pro-preview"],
  // The Flash Lite preview endpoint retired after the model graduated to GA.
  ["gemini-3.1-flash-lite-preview", "gemini-3.1-flash-lite"],
  ["gemini-3.1-flash", "gemini-3-flash-preview"],
  ["gemini-3.1-flash-preview", "gemini-3-flash-preview"],
  ["gemini-4", "gemini-4-carbon"],
  ["gemini-4-helium", "gemini-helium"],
  ["gemma-4-26b", "gemma-4-26b-a4b-it"],
]);

export function normalizeGooglePreviewModelId(id: string): string {
  if (id.startsWith(GOOGLE_PROVIDER_PREFIX)) {
    const modelId = id.slice(GOOGLE_PROVIDER_PREFIX.length);
    const normalizedModelId = normalizeGooglePreviewModelId(modelId);
    return normalizedModelId === modelId ? id : `${GOOGLE_PROVIDER_PREFIX}${normalizedModelId}`;
  }
  return GOOGLE_MODEL_ALIASES.get(id) ?? id;
}

/** Normalizes a `google/` id in another host's catalog. Google renamed Helium; hosts may still list the old id. */
export function normalizeHostedGoogleModelId(id: string): string {
  return id === "google/gemini-4-helium" ? id : normalizeGooglePreviewModelId(id);
}

export function normalizeTogetherModelId(id: string): string {
  return id === "moonshotai/Kimi-K2.5" ? "moonshotai/Kimi-K2.6" : id;
}

export function normalizeOpenRouterModelFamilyId(modelId: unknown): string | undefined {
  if (typeof modelId !== "string") {
    return undefined;
  }
  const normalized = normalizeLowercaseStringOrEmpty(modelId);
  return normalized.replace(/^openrouter\//, "").replace(/^~/, "");
}

export function normalizeAntigravityPreviewModelId(id: string): string {
  if (ANTIGRAVITY_BARE_PRO_IDS.has(id)) {
    return `${id}-low`;
  }
  return id;
}
