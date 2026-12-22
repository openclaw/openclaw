import { createHash } from "node:crypto";
import type { TranscriptDisplayPosition } from "../chat/transcript-display-position.js";
import type { NestedToolActivity } from "./nested-tool-activity.js";

export type TranscriptDisplayActivity = Pick<
  NestedToolActivity["details"],
  "afterEntryId" | "scopeId" | "startOrder"
>;

export function createTranscriptDisplaySource(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

export function createTranscriptDisplayPositionFromActivity(
  source: string,
  rawSeq: number,
  activity: TranscriptDisplayActivity | undefined,
  entrySeq: (id: string) => number | undefined,
  inheritedThrough?: number,
): TranscriptDisplayPosition {
  const position: TranscriptDisplayPosition = { source, rawSeq };
  if (inheritedThrough !== undefined && rawSeq <= inheritedThrough) {
    position.inherited = true;
  }
  if (!activity) {
    return position;
  }
  const { afterEntryId, scopeId, startOrder } = activity;
  const afterRawSeq = afterEntryId === null ? null : entrySeq(afterEntryId);
  if (afterRawSeq === null || (afterRawSeq !== undefined && afterRawSeq < rawSeq)) {
    position.activity = { afterRawSeq, scopeId, startOrder };
  }
  return position;
}
