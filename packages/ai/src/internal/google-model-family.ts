import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

/** Live-probed Gemini API key Interactions route; not Vertex, proxies, or Gemini Live. */
export function supportsGoogleNativeAudioInput(route: {
  provider: string;
  id: string;
  api?: string | null;
  baseUrl?: string | null;
}): boolean {
  if (
    route.provider !== "google" ||
    route.id !== "gemini-3.1-flash-lite" ||
    route.api !== "google-interactions"
  ) {
    return false;
  }
  const baseUrl = route.baseUrl?.trim().replace(/\/+$/, "");
  return (
    baseUrl === "https://generativelanguage.googleapis.com/v1beta" ||
    baseUrl === "https://generativelanguage.googleapis.com"
  );
}

export const GOOGLE_NATIVE_AUDIO_MIME_TYPES: ReadonlySet<string> = new Set([
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
]);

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
