import {
  asOptionalObjectRecord as readObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { prepareAgentRunReplyText } from "../../agents/agent-run-terminal-reply.js";
import { OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE } from "../../agents/internal-runtime-context.js";
import {
  isHeartbeatOkResponse,
  isHeartbeatUserMessage,
} from "../../auto-reply/heartbeat-filter.js";
import { HEARTBEAT_PROMPT } from "../../auto-reply/heartbeat.js";
import { readTaggedReplyControl } from "../../auto-reply/reply/tagged-reply-control.js";
import { stripEnvelopeFromMessage } from "../../chat/display-envelope.js";
import { isToolCallContentType, isToolResultContentType } from "../../chat/tool-content.js";
import { isMeaningfulMediaFact, readPersistedMediaFacts } from "../../media/media-facts.js";
import { normalizeInputProvenance } from "../../sessions/input-provenance.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import {
  ASSISTANT_DISPLAY_CONTENT_FIELD,
  hasLiteralAssistantMentionText,
  projectAssistantDisplayContent,
} from "../../shared/assistant-display-content.js";
import {
  extractAssistantPhaseText,
  isAssistantTextContentBlockType,
  isSilentAssistantTranscriptMessage,
  readAssistantTextBlocksForPhase,
  readTerminalSourceReplyDeliveryMirror,
  resolveAssistantMessagePhase,
} from "../../shared/chat-message-content.js";
import {
  isAcpDeliveryRepostCandidate,
  isOpenClawMessageToolMirrorAssistantMessage,
} from "../../shared/transcript-only-openclaw-assistant.js";

// Mirrors STREAM_ERROR_FALLBACK_TEXT from @openclaw/ai; this layer cannot import the agent runtime.
const STREAM_ERROR_FALLBACK_TEXT = "[assistant turn failed before producing content]";

function isToolHistoryBlockType(type: unknown): boolean {
  if (typeof type !== "string") {
    return false;
  }
  const normalized = type.trim();
  return isToolCallContentType(normalized) || isToolResultContentType(normalized);
}

function hasAssistantMixedToolVisibleText(message: unknown): boolean {
  const content = readObjectRecord(message)?.content;
  if (!Array.isArray(content)) {
    return false;
  }
  let hasToolHistoryBlock = false;
  let hasText = false;
  for (const block of content) {
    const entry = readObjectRecord(block);
    if (!entry) {
      continue;
    }
    hasToolHistoryBlock ||= isToolHistoryBlockType(entry.type);
    if (
      isAssistantTextContentBlockType(entry.type) &&
      typeof entry.text === "string" &&
      entry.text.trim()
    ) {
      hasText = true;
    }
  }
  return hasToolHistoryBlock && hasText;
}

export function isProjectedForwardedMessage(message: Record<string, unknown>): boolean {
  if (message.role !== "assistant") {
    return false;
  }
  const provenance = normalizeInputProvenance(message.provenance);
  return (
    (provenance?.kind === "inter_session" && provenance.sourceTool === "sessions_send") ||
    (provenance?.kind === "internal_system" &&
      provenance.sourceTool === "cron" &&
      Boolean(provenance.jobId && provenance.runId && provenance.sourceSessionKey))
  );
}

/** Prepares raw stored text before display transforms, retaining its visible disposition. */
export function prepareAssistantHistoryMessage(message: unknown): unknown {
  const entry = readObjectRecord(message);
  if (
    entry?.role !== "assistant" ||
    entry.display === true ||
    entry.display === false ||
    hasLiteralAssistantMentionText(entry) ||
    readTerminalSourceReplyDeliveryMirror(entry) ||
    isProjectedForwardedMessage(entry)
  ) {
    return message;
  }
  const projected = projectAssistantDisplayContent(entry);
  const contentField = projected === entry ? "content" : ASSISTANT_DISPLAY_CONTENT_FIELD;
  const field = typeof entry.text === "string" ? "text" : contentField;
  const inlineText = entry[field];
  if (typeof inlineText !== "string" && !Array.isArray(projected.content)) {
    return message;
  }
  const finalBlocks = readAssistantTextBlocksForPhase(projected, "final_answer");
  const blocks = finalBlocks.length ? finalBlocks : readAssistantTextBlocksForPhase(projected);
  const rawText =
    typeof inlineText === "string" ? inlineText : blocks.map((block) => block.text).join("");
  const tagged = readTaggedReplyControl(rawText);
  const text = tagged ? tagged.text : prepareAgentRunReplyText(rawText);
  if (text === undefined || text === rawText) {
    return message;
  }
  // History is projected more than once. This is already prepared text,
  // even when it is itself NO_REPLY or starts with another control-looking line.
  if (typeof inlineText === "string") {
    return { ...entry, [field]: text, display: true };
  }
  let remainingPrefix =
    tagged?.start ?? (rawText.endsWith(text) ? rawText.length - text.length : 0);
  let remainingLength = text.length;
  const replacements = new Map<unknown, unknown>();
  for (const block of blocks) {
    const removed = Math.min(remainingPrefix, block.text.length);
    remainingPrefix -= removed;
    const visible = block.text.slice(removed, removed + remainingLength);
    remainingLength -= visible.length;
    if (visible !== block.text) {
      replacements.set(block, { ...block, text: visible });
    }
  }
  return {
    ...entry,
    [contentField]: Array.isArray(projected.content)
      ? projected.content.map((block) => replacements.get(block) ?? block)
      : projected.content,
    display: true,
  };
}

export function prepareTranscriptHistoryDisplay(message: Record<string, unknown>) {
  const projected = projectAssistantDisplayContent(message);
  const withoutEnvelope = stripEnvelopeFromMessage(prepareAssistantHistoryMessage(projected));
  return readObjectRecord(prepareAssistantHistoryMessage(withoutEnvelope)) ?? projected;
}

function hasAssistantHistoryDisplayMaterial(message: Record<string, unknown>): boolean {
  const blocks = Array.isArray(message.content) ? message.content : undefined;
  const texts = blocks
    ? blocks.flatMap((block) => {
        const entry = asOptionalRecord(block);
        return entry && isAssistantTextContentBlockType(entry.type) ? [entry.text] : [];
      })
    : [message.content];
  if (
    [...texts, message.text].some(
      (text) =>
        typeof text === "string" &&
        text.trim().length > 0 &&
        text.trim() !== STREAM_ERROR_FALLBACK_TEXT,
    )
  ) {
    return true;
  }
  if (
    blocks?.some((block) => {
      const entry = asOptionalRecord(block);
      return (
        entry !== undefined &&
        !isAssistantTextContentBlockType(entry.type) &&
        !isAssistantInternalReasoningContentType(entry.type)
      );
    })
  ) {
    return true;
  }
  if (hasTranscriptMediaFacts(message)) {
    return true;
  }
  return Boolean(
    blocks?.some((block) => {
      const entry = asOptionalRecord(block);
      return (
        entry !== undefined &&
        isAssistantInternalReasoningContentType(entry.type) &&
        [entry.thinking, entry.text].some(
          (value) => typeof value === "string" && value.trim().length > 0,
        )
      );
    }),
  );
}

/**
 * Chat history removes completed assistant rows without display material before it
 * compares neighbouring deliveries (see the projection pipeline in
 * chat-display-projection.core.ts). Activity bookkeeping must skip the same rows when
 * it chooses the predecessor used for ACP duplicate detection.
 */
export function isDroppedCompletedAssistantHistoryMessage(
  message: Record<string, unknown>,
): boolean {
  if (
    message.role !== "assistant" ||
    (message.stopReason !== "stop" && message.stopReason !== "length")
  ) {
    return false;
  }
  // History judges display material after projecting the display-content field.
  return !hasAssistantHistoryDisplayMaterial(projectAssistantDisplayContent(message));
}

export function isVisibleHistoryNonMessageEvent(event: Record<string, unknown>): boolean {
  return (
    event.type === "reset" ||
    event.type === "compaction" ||
    (event.type === "custom_message" &&
      event.display === true &&
      event.customType !== OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE)
  );
}

export function shouldDropAssistantHistoryMessage(message: unknown): boolean {
  const entry = readObjectRecord(message);
  if (entry?.role !== "assistant") {
    return false;
  }
  if (entry.display === false) {
    return true;
  }
  if (
    entry.display === true ||
    hasLiteralAssistantMentionText(entry) ||
    readTerminalSourceReplyDeliveryMirror(entry)
  ) {
    return false;
  }
  if (isProjectedForwardedMessage(entry)) {
    return false;
  }
  return resolveAssistantMessagePhase(message) === "commentary"
    ? !hasAssistantMixedToolVisibleText(message)
    : isSilentAssistantTranscriptMessage(message);
}

export function isDroppedAssistantHistoryMessage(message: Record<string, unknown>): boolean {
  if (message.role !== "assistant") {
    return false;
  }
  if (isOpenClawMessageToolMirrorAssistantMessage(message)) {
    return true;
  }
  const prepared = prepareTranscriptHistoryDisplay(message);
  return (
    shouldDropAssistantHistoryMessage(prepared) ||
    isDroppedCompletedAssistantHistoryMessage(prepared)
  );
}

export function isActivityHistoryPredecessor(message: Record<string, unknown>): boolean {
  return (
    !isDroppedAssistantHistoryMessage(message) &&
    (message.stopReason !== "error" ||
      !isPureStreamErrorFallbackAssistantMessage(projectAssistantDisplayContent(message)) ||
      Boolean(readSessionTranscriptRunId(message)))
  );
}

export type RoleContentMessage = {
  role: string;
  content?: unknown;
};

export function isAssistantInternalReasoningContentType(type: unknown): boolean {
  return type === "thinking" || type === "reasoning" || type === "redacted_thinking";
}

export function hasAssistantNonTextContent(message: unknown, includeReasoning = true): boolean {
  const content = readObjectRecord(message)?.content;
  return (
    Array.isArray(content) &&
    content.some((block) => {
      const entry = readObjectRecord(block);
      return (
        entry &&
        !isAssistantTextContentBlockType(entry.type) &&
        (includeReasoning || !isAssistantInternalReasoningContentType(entry.type))
      );
    })
  );
}

export function extractAssistantTextForSilentCheck(message: unknown): string | undefined {
  const entry = readObjectRecord(message);
  if (entry?.role !== "assistant") {
    return undefined;
  }
  if (typeof entry.text === "string") {
    return entry.text;
  }
  if (typeof entry.content === "string") {
    return entry.content;
  }
  if (!Array.isArray(entry.content) || entry.content.length === 0) {
    return undefined;
  }

  const texts: string[] = [];
  for (const block of entry.content) {
    const typed = readObjectRecord(block);
    if (!typed) {
      return undefined;
    }
    if (isAssistantInternalReasoningContentType(typed.type)) {
      continue;
    }
    if (!isAssistantTextContentBlockType(typed.type) || typeof typed.text !== "string") {
      return undefined;
    }
    texts.push(typed.text);
  }
  return texts.length > 0 ? texts.join("\n") : undefined;
}

export function hasTranscriptMediaFacts(message: Record<string, unknown>): boolean {
  return (readPersistedMediaFacts(message) ?? []).some(isMeaningfulMediaFact);
}

export function isPureStreamErrorFallbackAssistantMessage(
  message: Record<string, unknown>,
): boolean {
  if (message.role !== "assistant" || message.stopReason !== "error") {
    return false;
  }
  const text = extractAssistantTextForSilentCheck(message);
  return (
    text !== undefined &&
    text.trim() === STREAM_ERROR_FALLBACK_TEXT &&
    !hasAssistantNonTextContent(message) &&
    !hasTranscriptMediaFacts(message)
  );
}

export function asRoleContentMessage(message: Record<string, unknown>): RoleContentMessage | null {
  const role = typeof message.role === "string" ? message.role.toLowerCase() : "";
  if (!role) {
    return null;
  }
  return {
    ...message,
    role,
    ...(message.content !== undefined
      ? { content: message.content }
      : message.text !== undefined
        ? { content: message.text }
        : {}),
  };
}

export function isDisplayHeartbeatAcknowledgement(
  message: RoleContentMessage,
  allowTruncated = false,
): boolean {
  return (
    (!hasAssistantNonTextContent(message) || Boolean(extractAssistantPhaseText(message))) &&
    isHeartbeatOkResponse(message, undefined, allowTruncated)
  );
}

export function isHeartbeatHistoryReply(
  prompt: RoleContentMessage | null,
  reply: Record<string, unknown>,
): boolean {
  const roleContent = asRoleContentMessage(reply);
  return Boolean(
    prompt &&
    roleContent &&
    isHeartbeatUserMessage(prompt, HEARTBEAT_PROMPT) &&
    !hasLiteralAssistantMentionText(reply) &&
    !isProjectedForwardedMessage(reply) &&
    isDisplayHeartbeatAcknowledgement(
      roleContent,
      isHeartbeatUserMessage(prompt, HEARTBEAT_PROMPT, { heartbeatOnly: true }),
    ),
  );
}

export function needsTranscriptActivityPredecessor(value: unknown): boolean {
  if (isAcpDeliveryRepostCandidate(value)) {
    return true;
  }
  const message = readObjectRecord(value);
  if (message?.role !== "assistant" || message.display === false) {
    return false;
  }
  const prepared = asRoleContentMessage(prepareTranscriptHistoryDisplay(message));
  return Boolean(
    prepared &&
    isDisplayHeartbeatAcknowledgement(prepared, true) &&
    !isDisplayHeartbeatAcknowledgement(prepared),
  );
}
