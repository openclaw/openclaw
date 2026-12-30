import type { MediaUnderstandingCapability } from "./types.js";

export const OPENAI_AUDIO_TRANSCRIPTIONS_API = "openai-audio-transcriptions";

export function resolveOpenAiAudioAuthModelApi(params: {
  capability: MediaUnderstandingCapability;
  providerId: string;
}): string | undefined {
  return params.capability === "audio" && params.providerId.trim().toLowerCase() === "openai"
    ? OPENAI_AUDIO_TRANSCRIPTIONS_API
    : undefined;
}
