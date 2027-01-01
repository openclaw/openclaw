import type { AssistantHistoryMessage } from "@openclaw/llm-core";
import type { AgentEvent } from "../../packages/agent-core/src/types.js";

type Completion = Extract<AgentEvent, { type: "message_end" }> & {
  message: AssistantHistoryMessage;
};

export function createSdkCompletionStream(
  completed: (message: AssistantHistoryMessage) => Promise<void> | void,
) {
  let pending: Completion[] = [];
  const flush = async () => {
    const events = pending;
    pending = [];
    const last = events.at(-1);
    if (!last) {
      return undefined;
    }
    const parts = events.map((event) => event.message);
    let message = last.responseContinues ? { ...last.message, endTurn: false } : last.message;
    if (parts.length > 1 || message.content.some((block) => block.type === "toolCall")) {
      const content = parts.flatMap((part) => part.content);
      message = {
        ...message,
        content,
        openclawSplitAnswer: true,
        stopReason:
          message.stopReason === "stop" &&
          message.endTurn === false &&
          !message.openclawToolTurnEnded &&
          content.some((block) => block.type === "toolCall" && !block.async)
            ? "toolUse"
            : message.stopReason,
      };
      const display = parts.flatMap((part) => {
        const projected =
          "openclawDisplayContent" in part ? part.openclawDisplayContent : undefined;
        return Array.isArray(projected) ? projected : part.content;
      });
      if (parts.some((part) => "openclawDisplayContent" in part)) {
        Object.assign(message, { openclawDisplayContent: display });
      }
    }
    await completed(message);
    return message;
  };
  return {
    flush,
    async accept(event: AgentEvent) {
      if (event.type === "message_end" && event.message.role === "assistant") {
        pending.push({ ...event, message: event.message });
      }
      if (event.type === "turn_end" || event.type === "agent_end") {
        await flush();
      }
    },
  };
}
