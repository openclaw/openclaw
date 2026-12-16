import type { AgentMessage } from "@openclaw/agent-core";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import {
  isReasoningOnlyLengthAssistantTurn,
  isStreamErrorFallbackContent,
  resolveFailedAssistantReplay,
} from "../../../packages/ai/src/replay-turn-classification.js";
import { readOpenAIResponsesItemRecoveryAnchor } from "../../../packages/ai/src/transports/openai-responses-item-recovery.js";
import { stripInternalMetadataForDisplay } from "../../auto-reply/reply/display-text-sanitize.js";
import { isOwnedTranscriptPayload } from "../../config/sessions/transcript-json.js";
import { hasPersistedMedia } from "../../sessions/user-turn-media.js";
import { isSilentAssistantTranscriptMessage } from "../../shared/chat-message-content.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { isExcludedFromModelReplay } from "../../shared/transcript-only-openclaw-assistant.js";
import { createCompletedToolCallPredicate } from "../tool-call-shared.js";
import { isZeroUsageEmptyStopAssistantTurn } from "./empty-assistant-turn.js";

const MANAGED_DISPLAY_BLOCK_TYPES = new Set([
  "attachment",
  "attachment_error",
  "audio",
  "image",
  "video",
]);
type AssistantReplayMessage = Extract<AgentMessage, { role: "assistant" }>;
const normalizedReplayMessages = new WeakMap<AgentMessage, AgentMessage | null>();

function sanitizeUserReplayContent(
  message: Extract<AgentMessage, { role: "user" }>,
): AgentMessage | null {
  const replayContent = message.content;
  if (typeof replayContent === "string") {
    return replayContent.trim() || hasPersistedMedia(message) ? message : null;
  }
  if (!Array.isArray(replayContent)) {
    return message;
  }

  let touched = false;
  const sanitizedContent = replayContent.filter((block) => {
    const record = asOptionalObjectRecord(block);
    const keep =
      record?.type !== "text" || typeof record.text !== "string" || Boolean(record.text.trim());
    touched ||= !keep;
    return keep;
  });
  if (sanitizedContent.length === 0) {
    return hasPersistedMedia(message) ? { ...message, content: "" } : null;
  }
  return touched ? { ...message, content: sanitizedContent } : message;
}

function normalizeAssistantReplayBlockContent(
  message: AssistantReplayMessage,
  replayContent: AssistantReplayMessage["content"],
): AssistantReplayMessage | null {
  let touched = false;
  const sanitizedContent: AssistantReplayMessage["content"] = [];
  for (const block of replayContent) {
    const record = asOptionalRecord(block);
    const type = record?.type;
    if (typeof type === "string" && MANAGED_DISPLAY_BLOCK_TYPES.has(type)) {
      touched = true;
      continue;
    }
    const text = record?.text;
    if (typeof text !== "string") {
      sanitizedContent.push(block);
      continue;
    }
    const strippedText = stripInternalMetadataForDisplay(text);
    const trimmed = strippedText.trim();
    if (strippedText === text) {
      sanitizedContent.push(block);
      continue;
    }
    touched = true;
    if (trimmed) {
      const sanitizedBlock = { ...block, text: strippedText };
      sanitizedContent.push(sanitizedBlock);
    }
  }
  const spoken = message.openclawDelivery?.tts?.text;
  if (
    spoken?.trim() &&
    !sanitizedContent.some((block) => {
      const record = asOptionalRecord(block);
      return (
        record?.type === "toolCall" ||
        (record?.type === "text" && typeof record.text === "string" && record.text.trim())
      );
    })
  ) {
    sanitizedContent.push({ type: "text", text: spoken });
    touched = true;
  }
  if (!touched) {
    return message;
  }
  if (sanitizedContent.length === 0) {
    return null;
  }
  return { ...message, content: sanitizedContent };
}

function normalizeAssistantReplayMessage(
  message: AssistantReplayMessage,
): AssistantReplayMessage | null {
  if (isExcludedFromModelReplay(message)) {
    return null;
  }
  if (
    isStreamErrorFallbackContent(message.content) &&
    (message.stopReason === "error" ||
      message.stopReason === "aborted" ||
      isZeroUsageEmptyStopAssistantTurn({ ...message, content: [] }))
  ) {
    return null;
  }
  const replayContent = message.content;
  if (asOptionalRecord(message)?.display !== false && isSilentAssistantTranscriptMessage(message)) {
    return null;
  }
  if (typeof replayContent === "string") {
    const strippedText = stripInternalMetadataForDisplay(replayContent);
    const trimmed = strippedText.trim();
    return !trimmed ? null : { ...message, content: [{ type: "text", text: strippedText }] };
  }
  const blockContent = Array.isArray(replayContent)
    ? replayContent
    : replayContent != null && typeof replayContent === "object"
      ? [replayContent]
      : [];
  const assistantMessage =
    blockContent === replayContent ? message : { ...message, content: blockContent };
  const normalized = normalizeAssistantReplayBlockContent(assistantMessage, blockContent);
  if (!normalized || isReasoningOnlyLengthAssistantTurn(normalized)) {
    return null;
  }
  return normalized;
}

export function normalizeReplayMessage(message: AgentMessage): AgentMessage | null {
  if (message?.role !== "user" && message?.role !== "assistant") {
    return message;
  }
  let normalized = normalizedReplayMessages.get(message);
  if (normalized === undefined) {
    normalized =
      message.role === "user"
        ? sanitizeUserReplayContent(message)
        : normalizeAssistantReplayMessage(message);
    if (isOwnedTranscriptPayload(message)) {
      normalizedReplayMessages.set(
        message,
        normalized === message ? message : freezeJsonSnapshot(normalized),
      );
    }
  }
  return normalized;
}

/**
 * Which recorded assistant rows replay counts as answers: rows it keeps, and silent replies it
 * drops only for being silent. A failed attempt counts as transport replay classifies it, and
 * with tool calls only for calls whose results exist.
 */
export function createReplayAnswerPredicate(
  messages: readonly AgentMessage[],
): (message: AgentMessage) => boolean {
  let completed: ReturnType<typeof createCompletedToolCallPredicate> | undefined;
  return (message) => {
    if (message.role !== "assistant") {
      return false;
    }
    const failed = message.stopReason === "error" || message.stopReason === "aborted";
    if (failed && resolveFailedAssistantReplay(message, { pairingAware: true }) === "drop") {
      return false;
    }
    const normalized = normalizeReplayMessage(message);
    if (!normalized || normalized.role !== "assistant") {
      return (
        (!failed &&
          asOptionalRecord(message)?.display !== false &&
          isSilentAssistantTranscriptMessage(message)) ||
        readOpenAIResponsesItemRecoveryAnchor(message.providerReplay) !== undefined
      );
    }
    const calls = normalized.content.filter((block) => block.type === "toolCall");
    return (
      !failed ||
      !calls.length ||
      calls.some((block) => (completed ??= createCompletedToolCallPredicate(messages))(block))
    );
  };
}
