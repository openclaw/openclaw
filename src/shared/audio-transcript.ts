const AUDIO_TRANSCRIPT_PREFIX =
  "[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: ";

// Authority comes from the message sender, so the label claims no authorship and no trust level.
export function formatAudioTranscriptForAgent(transcript: string): string {
  return AUDIO_TRANSCRIPT_PREFIX + JSON.stringify(transcript);
}

const QUOTED_AUDIO_TRANSCRIPT_PREFIXES = [
  AUDIO_TRANSCRIPT_PREFIX + '"',
  '[Audio transcript (machine-generated, untrusted)]: "',
];

export function readAudioTranscriptPayload(line: string): string | undefined {
  const prefix = QUOTED_AUDIO_TRANSCRIPT_PREFIXES.find((label) => line.startsWith(label));
  return prefix === undefined ? undefined : line.slice(prefix.length - 1);
}
