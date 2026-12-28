import { hasRuntimeContextMarker, type Context, type Message } from "@openclaw/llm-core";
import type { AgentMessage } from "../../runtime/index.js";
import { fitColdHistory } from "../../sessions/compaction/checkpoint.js";
import {
  estimateMessageTokenPressure,
  SAFETY_MARGIN,
} from "../../sessions/context-token-pressure.js";

const isRequestMessage = (message: AgentMessage): message is Message =>
  message.role === "user" || message.role === "assistant" || message.role === "toolResult";

const isUserInput = (message: Message) =>
  message.role === "user" && !message.operatorMessage && !hasRuntimeContextMarker(message);

export function fitOverWindowContext(params: {
  context: Context;
  promptTokens: number;
  inputTokenLimit: number;
  fixedTokens: number;
}): Context | undefined {
  const { context, promptTokens, inputTokenLimit, fixedTokens } = params;
  const answered = context.messages.findLastIndex(
    (message) => message.role === "assistant" && message.stopReason === "stop",
  );
  const latest = context.messages.findLast(isUserInput);
  if (!latest) {
    return undefined;
  }
  const estimated =
    fixedTokens +
    context.messages.reduce((sum, message) => sum + estimateMessageTokenPressure(message), 0);
  const scale = Math.max(1, promptTokens / estimated);
  const budget = Math.floor((inputTokenLimit / scale - fixedTokens) / SAFETY_MARGIN);
  const history = context.messages.map((message) => ({ message }));
  const waiting = context.messages.slice(answered + 1).filter(isUserInput);
  for (const keepWhole of [
    new Set<AgentMessage>([...waiting, latest]),
    new Set<AgentMessage>([latest]),
  ]) {
    const messages = fitColdHistory(history, budget, keepWhole).messages.filter(isRequestMessage);
    const sent = new Set<AgentMessage>(messages);
    if ([...keepWhole].every((message) => sent.has(message))) {
      return { ...context, messages };
    }
  }
  return undefined;
}
