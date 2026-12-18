import { resolveAgentAssistantTurnId } from "../../packages/agent-core/src/tool-execution-context.js";
import type { AssistantHistoryMessage } from "../llm/types.js";
import { extractToolAuthoredSourceReplyPayload } from "./embedded-agent-messaging-extraction.js";
import type { MessagingToolSourceReplyPayload } from "./embedded-agent-messaging.types.js";

export function captureToolAuthoredSourceReply(params: {
  result: unknown;
  toolCallId: string;
  idempotencyScope: string;
}): MessagingToolSourceReplyPayload | undefined {
  const extracted = extractToolAuthoredSourceReplyPayload(params.result);
  if (!extracted) {
    return undefined;
  }
  return {
    ...extracted,
    idempotencyKey:
      extracted.idempotencyKey ??
      `${params.idempotencyScope}:tool-source-reply:${params.toolCallId}`,
    sourceReplyFinal: true,
    toolAuthored: true,
    toolAuthoredForToolCallId: params.toolCallId,
  };
}

export function isToolAuthoredSourceReplyForAssistant(
  payload: MessagingToolSourceReplyPayload,
  assistant: AssistantHistoryMessage | null | undefined,
): boolean {
  return (
    payload.toolAuthored === true &&
    Boolean(
      assistant &&
      assistant.stopReason !== "error" &&
      assistant.stopReason !== "aborted" &&
      (payload.toolAuthoredForTurnId
        ? payload.toolAuthoredForTurnId === resolveAgentAssistantTurnId(assistant)
        : assistant.content.some(
            (block) => block.type === "toolCall" && block.id === payload.toolAuthoredForToolCallId,
          )),
    )
  );
}
