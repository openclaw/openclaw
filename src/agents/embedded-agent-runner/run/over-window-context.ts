import { hasRuntimeContextMarker, type Context, type Message } from "@openclaw/llm-core";
import type { AgentMessage } from "../../runtime/index.js";
import { fitColdHistory } from "../../sessions/compaction/checkpoint.js";
import {
  estimateMessageTokenPressure,
  SAFETY_MARGIN,
} from "../../sessions/context-token-pressure.js";

const isRequestMessage = (message: AgentMessage): message is Message =>
  message.role === "user" || message.role === "assistant" || message.role === "toolResult";

export function fitOverWindowContext(params: {
  context: Context;
  promptTokens: number;
  inputTokenLimit: number;
  fixedTokens: number;
}): Context | undefined {
  const { context, promptTokens, inputTokenLimit, fixedTokens } = params;
  const current = context.messages.findLast(
    (message) => message.role === "user" && !hasRuntimeContextMarker(message),
  );
  const estimated =
    fixedTokens +
    context.messages.reduce((sum, message) => sum + estimateMessageTokenPressure(message), 0);
  const scale = Math.max(1, promptTokens / estimated);
  const budget = Math.floor((inputTokenLimit / scale - fixedTokens) / SAFETY_MARGIN);
  const messages = fitColdHistory(
    context.messages.map((message) => ({ message })),
    budget,
    current,
  ).messages.filter(isRequestMessage);
  return current && messages.includes(current) ? { ...context, messages } : undefined;
}
