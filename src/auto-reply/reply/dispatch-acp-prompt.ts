import { prefixSystemMessage } from "../../infra/system-message.js";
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
      "Normal ACP final output will not be automatically posted to the source channel.",
      "If a visible reply is needed, use message(action=send); follow its target requirements. Without the message tool you cannot post a reply here.",
      "Use final=false for updates and mid-task answers, then continue working. Finish the work and include the remaining answers before sending the completed reply with final=true.",
    ].join(" "),
  );
  return params.promptText ? `${guidance}\n\n${params.promptText}` : guidance;
}
