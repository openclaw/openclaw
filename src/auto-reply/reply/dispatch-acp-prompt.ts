import { prefixSystemMessage } from "../../infra/system-message.js";
import { chatReply } from "../../shared/chat-reply-guidance.js";
import type { SourceReplyDeliveryMode } from "../get-reply-options.types.js";

export function resolveAcpTurnText(params: {
  promptText: string;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
}): string {
  if (params.sourceReplyDeliveryMode !== "message_tool_only") {
    return params.promptText;
  }
  const guidance = prefixSystemMessage(
    [
      chatReply.toolOnly,
      chatReply.send,
      "Follow the tool's target requirements.",
      `If the tool is unavailable: ${chatReply.returnAnswerWithoutPosting}`,
      chatReply.update,
      chatReply.finish,
      "Set `final=true` to complete a reply sent here.",
      chatReply.dedup,
    ].join(" "),
  );
  return params.promptText ? `${guidance}\n\n${params.promptText}` : guidance;
}
