import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const OPENAI_TO_POLLY_MAP = new Map<string, string>([
  ["alloy", "Polly.Joanna"],
  ["echo", "Polly.Matthew"],
  ["fable", "Polly.Amy"],
  ["onyx", "Polly.Brian"],
  ["nova", "Polly.Salli"],
  ["shimmer", "Polly.Kimberly"],
]);

const DEFAULT_POLLY_VOICE = "Polly.Joanna";

export function mapVoiceToPolly(voice: string | undefined): string {
  if (!voice) {
    return DEFAULT_POLLY_VOICE;
  }

  if (voice.startsWith("Polly.") || voice.startsWith("Google.")) {
    return voice;
  }

  return OPENAI_TO_POLLY_MAP.get(normalizeLowercaseStringOrEmpty(voice)) ?? DEFAULT_POLLY_VOICE;
}
