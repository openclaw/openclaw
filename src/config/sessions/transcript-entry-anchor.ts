import { isDeepStrictEqual } from "node:util";
import { isSameOpenClawAgentDatabasePath } from "../../state/openclaw-agent-db.paths.js";

export type TranscriptEntryAnchor = Readonly<{
  agentId: string;
  sessionId: string;
  sessionKey: string;
  storePath: string;
  generation: string;
  entryId: string;
  rawSeq: number;
  effectiveParentId: string | null;
  activeMessagePosition: number;
  idempotencyKey?: string;
  /** Writer-stamped record timestamp of the committed entry. */
  recordTimestampMs?: number;
  /** Writer-stamped raw sequence of a nested tool activity's `afterEntryId`; `null` when it has none. */
  activityAfterRawSeq?: number | null;
  /** Writer-stamped visible-history seq of the committed entry, as history reads number it. */
  displaySeq?: number;
  usageApplied?: true;
}>;

export function sameTranscriptEntryAnchor(
  left: TranscriptEntryAnchor,
  right: TranscriptEntryAnchor | undefined,
): boolean {
  return (
    right !== undefined &&
    (
      [
        "agentId",
        "sessionId",
        "sessionKey",
        "generation",
        "entryId",
        "rawSeq",
        "effectiveParentId",
        "activeMessagePosition",
      ] as const
    ).every((field) => left[field] === right[field]) &&
    (left.storePath === right.storePath ||
      isSameOpenClawAgentDatabasePath(left.storePath, right.storePath))
  );
}

export type TranscriptTurnAdmission = TranscriptEntryAnchor &
  Readonly<{
    logicalTurnId: string;
    role: "user";
  }>;

function transcriptEntryAnchorIdentity(anchor: TranscriptEntryAnchor): TranscriptEntryAnchor {
  return {
    agentId: anchor.agentId,
    sessionId: anchor.sessionId,
    sessionKey: anchor.sessionKey,
    storePath: anchor.storePath,
    generation: anchor.generation,
    entryId: anchor.entryId,
    rawSeq: anchor.rawSeq,
    effectiveParentId: anchor.effectiveParentId,
    activeMessagePosition: anchor.activeMessagePosition,
    ...(Object.hasOwn(anchor, "idempotencyKey") ? { idempotencyKey: anchor.idempotencyKey } : {}),
  };
}

export function sameExactTranscriptEntryAnchor(
  current: TranscriptEntryAnchor | undefined,
  expected: TranscriptEntryAnchor,
): boolean {
  return (
    current !== undefined &&
    isDeepStrictEqual(
      transcriptEntryAnchorIdentity(current),
      transcriptEntryAnchorIdentity(expected),
    )
  );
}

export function snapshotTranscriptEntryAnchor(
  anchor: TranscriptEntryAnchor,
): TranscriptEntryAnchor {
  return {
    ...transcriptEntryAnchorIdentity(anchor),
    ...(anchor.recordTimestampMs !== undefined
      ? { recordTimestampMs: anchor.recordTimestampMs }
      : {}),
    ...(anchor.activityAfterRawSeq !== undefined
      ? { activityAfterRawSeq: anchor.activityAfterRawSeq }
      : {}),
    ...(anchor.displaySeq !== undefined ? { displaySeq: anchor.displaySeq } : {}),
    ...(anchor.usageApplied ? { usageApplied: true } : {}),
  };
}

export function snapshotTranscriptTurnAdmission(
  admission: TranscriptTurnAdmission,
): TranscriptTurnAdmission {
  return {
    ...snapshotTranscriptEntryAnchor(admission),
    logicalTurnId: admission.logicalTurnId,
    role: admission.role,
  };
}

export type TranscriptTurnBoundary = Readonly<{
  admission: TranscriptTurnAdmission;
  terminal: TranscriptEntryAnchor;
}>;

export function storedTranscriptEntryAnchor<T extends TranscriptEntryAnchor>(
  anchor: T,
): Omit<T, "recordTimestampMs" | "activityAfterRawSeq" | "displaySeq" | "usageApplied"> {
  const {
    recordTimestampMs: _recordTimestampMs,
    activityAfterRawSeq: _activityAfterRawSeq,
    displaySeq: _displaySeq,
    usageApplied: _usageApplied,
    ...stored
  } = anchor;
  return stored;
}

export function storedTranscriptTurnAnchors<
  T extends
    | Readonly<{ admission: TranscriptTurnAdmission }>
    | Readonly<{ boundary: TranscriptTurnBoundary }>,
>(payload: T): T {
  if ("boundary" in payload) {
    return {
      ...payload,
      boundary: {
        ...payload.boundary,
        admission: storedTranscriptEntryAnchor(payload.boundary.admission),
        terminal: storedTranscriptEntryAnchor(payload.boundary.terminal),
      },
    };
  }
  return { ...payload, admission: storedTranscriptEntryAnchor(payload.admission) };
}
