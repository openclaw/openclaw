import { hasRuntimeContextMarker, type Context, type Message } from "@openclaw/llm-core";
import type { AgentMessage } from "../../runtime/index.js";
import { EARLIER_OMITTED, fitColdHistory } from "../../sessions/compaction/checkpoint.js";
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
  const inputsAfter = (index: number) => context.messages.slice(index + 1).filter(isUserInput);
  const lastReply = context.messages.findLastIndex(({ role }) => role === "assistant");
  const answered = context.messages.findLastIndex(
    (message) => message.role === "assistant" && message.stopReason === "stop",
  );
  const accepted = inputsAfter(lastReply);
  const unanswered = inputsAfter(answered);
  const resultsAfter = (index: number) =>
    context.messages.slice(index + 1).filter(({ role }) => role === "toolResult");
  for (const keepWhole of [
    [...unanswered, ...resultsAfter(answered)],
    [...unanswered, ...resultsAfter(lastReply)],
    unanswered,
    accepted,
    [],
  ]) {
    const whole = new Set<AgentMessage>([...keepWhole, latest]);
    const messages = fitColdHistory(history, budget, whole).messages.filter(isRequestMessage);
    const sent = new Set<AgentMessage>(messages);
    const inputs = messages.filter(
      (message) => isUserInput(message) && message.content !== EARLIER_OMITTED,
    );
    if ([...whole].every((message) => sent.has(message)) && inputs.length >= accepted.length) {
      return { ...context, messages };
    }
  }
  return undefined;
}
