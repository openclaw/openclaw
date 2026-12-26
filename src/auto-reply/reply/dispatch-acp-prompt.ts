import { projectRuntimeContextFragments } from "../../agents/internal-runtime-context.js";
import { prefixSystemMessage } from "../../infra/system-message.js";
import { labelRuntimeContextText } from "../../llm/types.js";
import type { SourceReplyDeliveryMode } from "../get-reply-options.types.js";

export function resolveAcpTurnText(params: {
  promptText: string;
  quotedExcerpt?: string;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
}): string {
  const { quotedExcerpt } = params;
  const context =
    quotedExcerpt &&
    labelRuntimeContextText(
      projectRuntimeContextFragments([{ kind: "conversation-data", text: quotedExcerpt }]),
    );
  const prompt = context
    ? [context, params.promptText].filter(Boolean).join("\n\n")
    : params.promptText;
  if (params.sourceReplyDeliveryMode !== "message_tool_only") {
    return prompt;
  }
  const guidance = prefixSystemMessage(
    [
      "Source channel delivery is private by default for this turn.",
      "Normal ACP final output will not be automatically posted to the source channel.",
      "To send visible output, use message(action=send). The target defaults to the current source channel.",
    ].join(" "),
  );
  return prompt ? `${guidance}\n\n${prompt}` : guidance;
}
