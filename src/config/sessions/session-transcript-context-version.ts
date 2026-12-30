import type {
  SessionTranscriptContextVersion,
  SessionTranscriptWatermark,
} from "./session-transcript-context-version.types.js";

export function isNextSessionTranscriptWatermark(
  before: SessionTranscriptWatermark | null | undefined,
  after: SessionTranscriptWatermark | null | undefined,
): boolean {
  return (
    before?.maxSeq != null &&
    after?.generation === before.generation &&
    after.maxSeq === before.maxSeq + 1
  );
}

export function sameSessionTranscriptContextVersion(
  left: SessionTranscriptContextVersion | undefined,
  right: SessionTranscriptContextVersion | undefined,
): boolean {
  if (!left || !right) {
    return left === right;
  }
  return (
    left.generation === right.generation &&
    left.rawSeq === right.rawSeq &&
    left.updatedAt === right.updatedAt
  );
}

export function continuesSessionTranscriptContextVersion(
  before: SessionTranscriptContextVersion | undefined,
  after: SessionTranscriptContextVersion,
): boolean {
  return (
    before !== undefined &&
    after.generation === before.generation &&
    (after.rawSeq ?? -1) >= (before.rawSeq ?? -1)
  );
}
