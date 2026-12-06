export const AUDIO_TRANSCRIPT_PREFIX =
  "[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: ";

const AUDIO_TRANSCRIPT_PREFIXES = [
  AUDIO_TRANSCRIPT_PREFIX,
  "[Audio transcript (machine-generated, untrusted)]: ",
];

export function readAudioTranscriptPayload(line: string): string | undefined {
  const prefix = AUDIO_TRANSCRIPT_PREFIXES.find(
    (label) => line.startsWith(label) && line[label.length] === '"',
  );
  return prefix === undefined ? undefined : line.slice(prefix.length);
}
