import type { AssistantHistoryMessage } from "@openclaw/llm-core";
import type { AgentEvent, AgentMessage } from "../../packages/agent-core/src/types.js";

type Completion = Extract<AgentEvent, { type: "message_end" }> & {
  message: AssistantHistoryMessage;
};

export function replaceAssistantFragments(
  messages: AgentMessage[],
  parts: readonly AssistantHistoryMessage[],
  message: AssistantHistoryMessage,
) {
  const last = parts.at(-1);
  const position = last ? messages.lastIndexOf(last) : -1;
  if (position < 0) {
    return messages;
  }
  const owned = new Set<AgentMessage>(parts);
  return messages.flatMap((row, index) =>
    index === position ? [message] : owned.has(row) ? [] : [row],
  );
}

export function createSdkCompletionStream(
  emit: (event: AgentEvent) => Promise<void> | void,
  completed?: (parts: readonly AssistantHistoryMessage[], message: AssistantHistoryMessage) => void,
) {
  let pending: Completion[] = [];
  let completion: AssistantHistoryMessage | undefined;
  let streamedCall: string | undefined;
  let messages: AgentMessage[] = [];
  const flush = async () => {
    const events = pending;
    pending = [];
    const last = events.at(-1);
    if (!last) {
      return undefined;
    }
    const parts = events.map((event) => event.message);
    let message = last.responseContinues ? { ...last.message, endTurn: false } : last.message;
    if (parts.length > 1) {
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
      messages = replaceAssistantFragments(messages, parts, message);
      completed?.(parts, message);
    }
    completion = message;
    const { responseContinues: _, ...rest } = last;
    await emit({ ...rest, message });
    return message;
  };
  return {
    get messages() {
      return messages;
    },
    flush,
    async accept(event: AgentEvent) {
      if (event.type === "agent_start") {
        messages = [];
      }
      if (event.type === "turn_start") {
        completion = undefined;
        streamedCall = undefined;
      }
      if (event.type === "message_update") {
        const update = event.assistantMessageEvent;
        streamedCall =
          update.type === "toolcall_end" && update.toolCall.async ? update.toolCall.id : undefined;
      }
      if (event.type === "message_end") {
        const index = messages.push(event.message) - 1;
        if (event.message.role === "assistant") {
          const last = event.message.content.at(-1);
          const streaming = last?.type === "toolCall" && last.id === streamedCall && last.async;
          streamedCall = undefined;
          pending.push({ ...event, message: event.message });
          if (!event.responseContinues && !streaming) {
            await flush();
          }
          return;
        }
        try {
          await emit(event);
        } finally {
          messages[index] = event.message;
        }
        return;
      }
      if (event.type === "turn_end") {
        await flush();
        await emit(
          completion
            ? { ...event, message: { ...event.message, ...completion, usage: event.message.usage } }
            : event,
        );
        return;
      }
      if (event.type === "agent_end") {
        await flush();
        await emit({ ...event, messages });
        return;
      }
      await emit(event);
    },
  };
}
