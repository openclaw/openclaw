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

/** Counts rows appended since `before`. A rewrite or suffix replacement rotates the generation. */
export function countAppendedTranscriptRows(
  before: SessionTranscriptContextVersion,
  after: SessionTranscriptContextVersion,
): number | undefined {
  return before.generation === after.generation &&
    before.rawSeq !== null &&
    after.rawSeq !== null &&
    after.rawSeq > before.rawSeq
    ? after.rawSeq - before.rawSeq
    : undefined;
}
