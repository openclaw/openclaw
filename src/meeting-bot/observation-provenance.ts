import type { MeetingParticipationSource } from "./participation-types.js";
import {
  meetingObservationProvenanceSchema,
  type MeetingObservationProvenance,
  type MeetingTranscriptLine,
  type MeetingTranscriptSnapshot,
} from "./session-types.js";

export function normalizeMeetingObservationProvenance(
  value: unknown,
  fallback: { observer: string; epoch?: unknown; observedAt?: unknown; speaker?: unknown },
): MeetingObservationProvenance {
  const parsed = meetingObservationProvenanceSchema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }
  const fields = meetingObservationProvenanceSchema.shape;
  const observer = fields.observer.safeParse(fallback.observer);
  const epoch = fields.epoch.unwrap().safeParse(fallback.epoch);
  const observedAt = fields.observedAt.unwrap().safeParse(fallback.observedAt);
  const speaker = fields.speaker.unwrap().safeParse(fallback.speaker);
  return {
    observer: observer.success ? observer.data : "unknown",
    ...(epoch.success ? { epoch: epoch.data } : {}),
    ...(observedAt.success ? { observedAt: observedAt.data } : {}),
    ...(speaker.success ? { speaker: speaker.data } : {}),
    self: "unknown",
  };
}

export function snapshotMeetingObservation<T extends { provenance?: MeetingObservationProvenance }>(
  value: T,
): T {
  return {
    ...value,
    ...(value.provenance !== undefined
      ? {
          provenance: { ...value.provenance },
        }
      : {}),
  };
}

export function snapshotMeetingTranscript<
  T extends { lines?: MeetingTranscriptLine[]; pendingLines?: MeetingTranscriptLine[] },
>(snapshot: T): T {
  return {
    ...snapshot,
    ...(snapshot.lines ? { lines: snapshot.lines.map(snapshotMeetingObservation) } : {}),
    ...(snapshot.pendingLines
      ? { pendingLines: snapshot.pendingLines.map(snapshotMeetingObservation) }
      : {}),
  };
}

export function meetingCaptionParticipationSources(
  snapshot: MeetingTranscriptSnapshot,
): MeetingParticipationSource[] {
  return [...snapshot.lines, ...(snapshot.pendingLines ?? [])].flatMap<MeetingParticipationSource>(
    (line) =>
      line.source
        ? [
            {
              ...line.source,
              kind: "caption",
              text: line.text,
              ...(line.provenance ? { provenance: line.provenance } : {}),
            },
          ]
        : [],
  );
}
