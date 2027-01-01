import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { OPENAI_API_BASE_URL as DEFAULT_OPENAI_BASE_URL } from "./base-url.js";

export const REALTIME_SPEECH_MODEL = "gpt-realtime-2.1-mini";
export const RETIRING_SPEECH_MODELS = new Set([
  "tts-1",
  "tts-1-hd",
  "gpt-4o-mini-tts",
  "gpt-4o-mini-tts-2025-03-20",
  "gpt-4o-mini-tts-2025-12-15",
]);

export const OPENAI_REALTIME_VOICES = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
  "marin",
  "cedar",
] as const;

export function normalizeOpenAITtsBaseUrl(baseUrl?: string): string {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    return DEFAULT_OPENAI_BASE_URL;
  }
  return trimmed.replace(/\/+$/, "");
}

export function isCustomOpenAITtsBaseUrl(baseUrl?: string): boolean {
  return (
    normalizeOpenAITtsBaseUrl(
      normalizeOptionalString(baseUrl) ?? process.env.OPENAI_TTS_BASE_URL,
    ) !== DEFAULT_OPENAI_BASE_URL
  );
}
