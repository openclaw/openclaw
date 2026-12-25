import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isUserMessage,
  projectRecordedModelPrompt,
} from "../../sessions/user-turn-transcript.message.js";
import { normalizePersistedSteerTargetRunId } from "../../sessions/user-turn-transcript.metadata.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import {
  extractTranscriptIndexEntry,
  hasTranscriptMessage,
  transcriptEventContextEligibility,
} from "./session-transcript-projection-append.js";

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
  const message =
    isRecord(after) && after.type === "message" ? asOptionalRecord(after.message) : undefined;
  const afterMetadata = asOptionalRecord(message?.["__openclaw"]);
  // Talk can finish speaking after the next user turn has been admitted.
  // Attaching or completing display-only speech leaves the model-visible answer unchanged.
  if (
    beforeMessage?.role === "assistant" &&
    typeof afterMetadata?.spokenResponse === "string" &&
    (beforeMetadata?.spokenResponse !== afterMetadata.spokenResponse ||
      beforeMetadata?.spokenResponseOrder !== afterMetadata.spokenResponseOrder)
  ) {
    if (typeof beforeMetadata?.spokenResponse === "string") {
      delete beforeMetadata.spokenResponse;
    }
    delete beforeMetadata?.spokenResponseOrder;
    delete afterMetadata.spokenResponseOrder;
    delete afterMetadata.spokenResponse;
    return isDeepStrictEqual(before, after);
  }
  if (isOpenClawDeliveryMirrorAssistantMessage(beforeMessage)) {
    if (
      !message ||
      afterMetadata?.importedFrom !== "claude-cli" ||
      !stripFirstNativeIdentity(beforeMetadata, afterMetadata)
    ) {
      return false;
    }
    if (beforeMetadata === undefined && Object.keys(afterMetadata).length === 0) {
      delete message["__openclaw"];
    }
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

export function transcriptRewriteProjectionEffect(
  beforeJson: string,
  afterJson: string,
): "unchanged" | "rebuild" | { messageId: string; text: string } {
  const before: unknown = JSON.parse(beforeJson);
  const after: unknown = JSON.parse(afterJson);
  if (!isRecord(before) || !isRecord(after)) {
    return "rebuild";
  }
  const { message: _beforeMessage, ...beforeEnvelope } = before;
  const { message: _afterMessage, ...afterEnvelope } = after;
  if (
    !isDeepStrictEqual(beforeEnvelope, afterEnvelope) ||
    hasTranscriptMessage(before) !== hasTranscriptMessage(after) ||
    transcriptEventContextEligibility(before) !== transcriptEventContextEligibility(after)
  ) {
    return "rebuild";
  }
  const previous = extractTranscriptIndexEntry(before, 0);
  const next = extractTranscriptIndexEntry(after, 0);
  if (isDeepStrictEqual(previous, next)) {
    return "unchanged";
  }
  // The envelope fixes the ID and timestamp. An existing row can keep its search position.
  return previous && next && previous.role === next.role
    ? { messageId: next.messageId, text: next.text }
    : "rebuild";
}
