import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isUserMessage,
  projectRecordedModelPrompt,
} from "../../sessions/user-turn-transcript.message.js";
import { normalizePersistedSteerTargetRunId } from "../../sessions/user-turn-transcript.metadata.js";
import {
  ASSISTANT_DISPLAY_CONTENT_FIELD,
  readAssistantDisplayContent,
} from "../../shared/assistant-display-content.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import {
  extractTranscriptIndexEntry,
  hasTranscriptMessage,
  transcriptEventContextEligibility,
} from "./session-transcript-projection-append.js";

// On the parsed comparison copy, ignore a complete first correlation. A partial
// identity or replacement must remain visible to the full-event comparison.
function stripFirstNativeIdentity(
  previous: Record<string, unknown> | undefined,
  metadata: Record<string, unknown>,
): boolean {
  const fields = ["importedFrom", "cliSessionId", "externalId"];
  if (
    !fields.every((key) => {
      const value = metadata[key];
      return previous?.[key] === undefined && typeof value === "string" && value.trim();
    })
  ) {
    return false;
  }
  for (const key of fields) {
    delete metadata[key];
  }
  return true;
}

export function transcriptRewritePreservesAdmission(
  beforeJson: string,
  afterJson: string,
): boolean {
  const before: unknown = JSON.parse(beforeJson);
  const after: unknown = JSON.parse(afterJson);
  const beforeMessage = isRecord(before) ? asOptionalRecord(before.message) : undefined;
  const beforeMetadata = asOptionalRecord(beforeMessage?.["__openclaw"]);
  if (isOpenClawDeliveryMirrorAssistantMessage(beforeMessage)) {
    const message =
      isRecord(after) && after.type === "message" ? asOptionalRecord(after.message) : undefined;
    const metadata = asOptionalRecord(message?.["__openclaw"]);
    // WebChat has already delivered the answer when Claude supplies its checkpoint.
    if (
      !message ||
      metadata?.importedFrom !== "claude-cli" ||
      !stripFirstNativeIdentity(beforeMetadata, metadata)
    ) {
      return false;
    }
    if (beforeMetadata === undefined && Object.keys(metadata).length === 0) {
      delete message["__openclaw"];
    }
    return isDeepStrictEqual(before, after);
  }
  const afterMessage =
    isRecord(after) && after.type === "message" ? asOptionalRecord(after.message) : undefined;
  if (
    isRecord(before) &&
    before.type === "message" &&
    beforeMessage?.role === "assistant" &&
    afterMessage?.role === "assistant" &&
    Array.isArray(afterMessage[ASSISTANT_DISPLAY_CONTENT_FIELD]) &&
    [beforeMessage, afterMessage].every((message) =>
      readAssistantDisplayContent(message).every(
        (block) => block.type === "text" || block.type === "attachment",
      ),
    )
  ) {
    // Downloadable files and their captions are UI projections. Keep other media
    // conservative because display images can participate in model context.
    delete beforeMessage[ASSISTANT_DISPLAY_CONTENT_FIELD];
    delete afterMessage[ASSISTANT_DISPLAY_CONTENT_FIELD];
    return isDeepStrictEqual(before, after);
  }
  const previousSteerTarget = beforeMetadata?.steerTargetRunId;
  const previousProjection = beforeMetadata?.modelPromptProjection;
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
      if (event === after && metadata.steerTargetRunId) {
        stripFirstNativeIdentity(beforeMetadata, metadata);
      }
      delete metadata.steerTargetRunId;
      // Recording already-identical replay text must not revoke earlier completed turns.
      if (event === after && previousProjection === undefined && metadata.modelPromptProjection) {
        const projection = metadata.modelPromptProjection;
        if (
          !isRecord(projection) ||
          projection.version !== 1 ||
          typeof projection.text !== "string"
        ) {
          return false;
        }
        const projected = projectRecordedModelPrompt(event.message);
        if (!isDeepStrictEqual(projected.content, event.message.content)) {
          return false;
        }
        delete metadata.modelPromptProjection;
      }
      if (Object.keys(metadata).length === 0) {
        delete event.message["__openclaw"];
      }
    }
  }
  return isDeepStrictEqual(before, after);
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
