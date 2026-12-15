import { normalizeOptionalString as readString } from "@openclaw/normalization-core/string-coerce";

type SpeakerSelectionConfig = Record<string, unknown>;

export function withSpeakerSelectionCompat(
  config: SpeakerSelectionConfig | undefined,
): SpeakerSelectionConfig {
  const next: SpeakerSelectionConfig = config ? { ...config } : {};
  const speakerVoice = readString(next.speakerVoice);
  const speakerVoiceId = readString(next.speakerVoiceId);
  const voice = readString(next.voice);
  const voiceName = readString(next.voiceName);
  const voiceId = readString(next.voiceId);
  const canonicalVoice = speakerVoice ?? (speakerVoiceId ? undefined : (voice ?? voiceName));
  const canonicalVoiceId = speakerVoiceId ?? (speakerVoice ? undefined : voiceId);
  if (canonicalVoice) {
    next.speakerVoice = canonicalVoice;
    next.voice = canonicalVoice;
    next.voiceName = canonicalVoice;
  }
  if (canonicalVoiceId) {
    next.speakerVoiceId = canonicalVoiceId;
    next.voiceId = canonicalVoiceId;
  }
  return next;
}

export function withSpeakerSelectionFallbackCompat(
  config: SpeakerSelectionConfig | undefined,
): SpeakerSelectionConfig {
  const next: SpeakerSelectionConfig = config ? { ...config } : {};
  const speakerVoice = readString(next.speakerVoice);
  const speakerVoiceId = readString(next.speakerVoiceId);
  if (speakerVoice) {
    next.voice ??= speakerVoice;
    next.voiceName ??= speakerVoice;
  }
  if (speakerVoiceId) {
    next.voiceId ??= speakerVoiceId;
  }
  return next;
}
