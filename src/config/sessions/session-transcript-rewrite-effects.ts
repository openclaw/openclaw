import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isUserMessage } from "../../sessions/user-turn-transcript.message.js";
import { normalizePersistedSteerTargetRunId } from "../../sessions/user-turn-transcript.metadata.js";
import {
  extractTranscriptIndexEntry,
  hasTranscriptMessage,
  transcriptEventContextEligibility,
} from "./session-transcript-projection-append.js";

export function transcriptRewritePreservesAdmission(
  beforeJson: string,
  afterJson: string,
): boolean {
  const before: unknown = JSON.parse(beforeJson);
  const after: unknown = JSON.parse(afterJson);
  const beforeMetadata =
    isRecord(before) && isUserMessage(before.message) ? before.message["__openclaw"] : undefined;
  const previousSteerTarget = beforeMetadata?.steerTargetRunId;
  const previousProjection = beforeMetadata?.modelPromptProjection;
  // The loop below strips keys from both events in place; keep the original before-metadata for the
  // first-time annotation check on the after event.
  const beforeMetadataSnapshot = isRecord(beforeMetadata) ? { ...beforeMetadata } : undefined;
  for (const event of [before, after]) {
    if (!isRecord(event) || event.type !== "message" || !isUserMessage(event.message)) {
      return false;
    }
    const metadata = event.message["__openclaw"];
    if (metadata !== undefined && !isRecord(metadata)) {
      return false;
    }
    if (
      event === after &&
      (previousSteerTarget !== undefined || metadata?.steerTargetRunId !== undefined)
    ) {
      const target = normalizePersistedSteerTargetRunId(metadata?.steerTargetRunId);
      if (!target || target !== metadata?.steerTargetRunId) {
        return false;
      }
    }
    if (metadata) {
      // An accepted steer adds its native transcript identity without changing the admitted input.
      if (
        event === after &&
        metadata.steerTargetRunId &&
        beforeMetadata?.externalId === undefined &&
        beforeMetadata?.importedFrom === undefined &&
        beforeMetadata?.cliSessionId === undefined &&
        [metadata.externalId, metadata.importedFrom, metadata.cliSessionId].every(
          (value) => typeof value === "string" && value.trim(),
        )
      ) {
        delete metadata.externalId;
        delete metadata.importedFrom;
        delete metadata.cliSessionId;
      }
      delete metadata.steerTargetRunId;
      // Recording the prompt the model saw for this turn, for the first time, does not change any
      // existing history: earlier completed turns stay admitted. The projection usually differs from the
      // stored content (that is why it is recorded: a prompt hook prepended or appended text), so the
      // first-time attach is accepted on its shape alone. Overwriting an existing projection still rotates.
      if (event === after && previousProjection === undefined && metadata.modelPromptProjection) {
        const projection = metadata.modelPromptProjection;
        if (
          !isRecord(projection) ||
          projection.version !== 1 ||
          typeof projection.text !== "string"
        ) {
          return false;
        }
        delete metadata.modelPromptProjection;
      }
      // A first-time Codex user-turn annotation (mirror identity and provenance for this run) is
      // bookkeeping on the just-persisted user row, not a history change.
      if (event === after && isFirstTimeUserTurnAnnotation(metadata, beforeMetadataSnapshot)) {
        for (const key of USER_TURN_ANNOTATION_KEYS) {
          delete metadata[key];
        }
        if (beforeMetadataSnapshot?.runId === undefined) {
          delete metadata.runId;
        }
      }
      if (Object.keys(metadata).length === 0) {
        delete event.message["__openclaw"];
      }
    }
  }
  return isDeepStrictEqual(before, after);
}

const USER_TURN_ANNOTATION_KEYS = [
  "mirrorIdentity",
  "upstreamUserText",
  "mirrorOrigin",
  "mirrorSourceFingerprint",
] as const;

/** All four annotation keys appear for the first time as strings (identity, origin and fingerprint non-empty),
 * bound to a non-empty run id that is new or unchanged, and the run is not terminal on either side. */
function isFirstTimeUserTurnAnnotation(
  after: Record<string, unknown>,
  before: Record<string, unknown> | undefined,
): boolean {
  if (before?.runTerminal !== undefined || after.runTerminal !== undefined) {
    return false;
  }
  if (
    !USER_TURN_ANNOTATION_KEYS.every(
      (key) => before?.[key] === undefined && typeof after[key] === "string",
    )
  ) {
    return false;
  }
  if (
    !(after.mirrorIdentity as string) ||
    !(after.mirrorOrigin as string) ||
    !(after.mirrorSourceFingerprint as string)
  ) {
    return false;
  }
  if (typeof after.runId !== "string" || !after.runId) {
    return false;
  }
  return before?.runId === undefined || before.runId === after.runId;
}

export function transcriptRewritePreservesProjection(
  beforeJson: string,
  afterJson: string,
): boolean {
  const before: unknown = JSON.parse(beforeJson);
  const after: unknown = JSON.parse(afterJson);
  if (!isRecord(before) || !isRecord(after)) {
    return false;
  }
  const { message: _beforeMessage, ...beforeEnvelope } = before;
  const { message: _afterMessage, ...afterEnvelope } = after;
  // Equal envelopes preserve tree topology and timestamp; exact rewrites retain created_at,
  // so the index extractor's fallback timestamp is identical for both versions as well.
  return (
    isDeepStrictEqual(beforeEnvelope, afterEnvelope) &&
    hasTranscriptMessage(before) === hasTranscriptMessage(after) &&
    transcriptEventContextEligibility(before) === transcriptEventContextEligibility(after) &&
    isDeepStrictEqual(extractTranscriptIndexEntry(before, 0), extractTranscriptIndexEntry(after, 0))
  );
}
