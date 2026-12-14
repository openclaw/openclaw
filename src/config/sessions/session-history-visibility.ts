import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE } from "../../agents/internal-runtime-context.js";
import { isMeaningfulMediaFact, readPersistedMediaFacts } from "../../media/media-facts.js";
import { projectAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { isAssistantTextContentBlockType } from "../../shared/chat-message-content.js";

const INTERNAL_REASONING_TYPES = new Set(["thinking", "reasoning", "redacted_thinking"]);
// Mirrors STREAM_ERROR_FALLBACK_TEXT from @openclaw/ai; this layer cannot import the agent runtime.
const STREAM_ERROR_FALLBACK_TEXT = "[assistant turn failed before producing content]";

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
        !INTERNAL_REASONING_TYPES.has(entry.type as string)
      );
    })
  ) {
    return true;
  }
  if ((readPersistedMediaFacts(message) ?? []).some(isMeaningfulMediaFact)) {
    return true;
  }
  return Boolean(
    blocks?.some((block) => {
      const entry = asOptionalRecord(block);
      return (
        entry !== undefined &&
        INTERNAL_REASONING_TYPES.has(entry.type as string) &&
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
