import { getAgentToolExecutionContext } from "../../../packages/agent-core/src/tool-execution-context.js";
import { resolveMessageToolSourceReplyFinal } from "../embedded-agent-message-tool-source-reply.js";

export function resolveExecutingMessageSendFinal(
  params: Record<string, unknown>,
  finalByDefault: boolean | undefined,
): boolean {
  const executingToolCall = getAgentToolExecutionContext();
  return resolveMessageToolSourceReplyFinal(params, finalByDefault, {
    assistantMessage: executingToolCall?.assistantMessage,
    toolCallId: executingToolCall?.toolCall.id,
  });
}
