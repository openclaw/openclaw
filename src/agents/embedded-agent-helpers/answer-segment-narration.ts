import type { AssistantHistoryMessage } from "../../llm/types.js";

export type CompletedToolMeta = {
  toolCallId?: string;
  isError?: boolean;
};

/**
 * A sealed segment whose assistant message ended in a tool call carries narration, not an
 * answer, when that tool actually ran. A tool that was skipped, blocked or failed leaves the
 * narration as the only user-visible output for the segment.
 */
export function segmentEndedInCompletedToolCall(
  lastAssistant: Pick<AssistantHistoryMessage, "stopReason" | "content">,
  toolMetas: readonly CompletedToolMeta[] | undefined,
): boolean {
  if (lastAssistant.stopReason !== "toolUse" || !toolMetas?.length) {
    return false;
  }
  return lastAssistant.content.some(
    (block) =>
      block.type === "toolCall" &&
      toolMetas.some((meta) => meta.toolCallId === block.id && meta.isError !== true),
  );
}
