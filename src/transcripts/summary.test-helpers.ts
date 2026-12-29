import { createTranscriptSpeakerLabels, presentTranscriptTurns } from "./speaker-labels.js";
import { summarizeTranscriptTurns } from "./summary.js";
import type {
  TranscriptSessionDescriptor,
  TranscriptUtterance,
  TranscriptsSummary,
} from "./types.js";

export function summarizeTranscripts(
  params: { session: TranscriptSessionDescriptor; utterances: TranscriptUtterance[] },
  speakerLabel = createTranscriptSpeakerLabels(),
): TranscriptsSummary {
  const turns = presentTranscriptTurns(
    params.utterances.map((row) => ({
      text: row.text,
      startedAt: row.startedAt,
      speakerLabel: speakerLabel(row.speaker?.id, row.speaker?.label),
    })),
  );
  return summarizeTranscriptTurns(params.session, turns, params.utterances.length);
}
