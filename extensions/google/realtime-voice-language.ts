import type { SpeechConfig } from "@google/genai";
import { supportsSpeechLanguageCode } from "./realtime-voice-model-contract.js";

function resolveLanguage(hint: string | undefined): { code: string; name: string } | undefined {
  const code = hint?.trim().split(/[-_]/)[0]?.toLowerCase();
  const name =
    code && /^[a-z]{2,3}$/.test(code) && !["und", "mul", "zxx"].includes(code)
      ? new Intl.DisplayNames(["en"], { type: "language", fallback: "none" }).of(code)
      : undefined;
  return code && name ? { code, name } : undefined;
}

export function buildGoogleRealtimeSystemInstruction(
  instructions: string | undefined,
  hint: string | undefined,
): string | undefined {
  const name = resolveLanguage(hint)?.name;
  if (!name) {
    return instructions;
  }
  const preference =
    `Reply language: ${name}. Respond in ${name} even when an utterance is transcribed as ` +
    "another language, because short or noisy audio can be mistranscribed. " +
    "If the caller clearly speaks at length in another language, follow that language. " +
    "If the caller asks you to speak a different language, switch to it.";
  return instructions ? `${preference}\n\n${instructions}` : preference;
}

export function buildGoogleRealtimeSpeechConfig(
  model: string,
  voice: string | undefined,
  hint: string | undefined,
): { speechConfig?: SpeechConfig } {
  const languageCode = supportsSpeechLanguageCode(model) ? resolveLanguage(hint)?.code : undefined;
  if (!voice && !languageCode) {
    return {};
  }
  return {
    speechConfig: {
      ...(voice ? { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } : {}),
      ...(languageCode ? { languageCode } : {}),
    },
  };
}
