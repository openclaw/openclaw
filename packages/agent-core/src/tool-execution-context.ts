import { AsyncLocalStorage } from "node:async_hooks";
import type { AssistantMessage } from "@openclaw/llm-core";
import type { AgentToolCall } from "./types.js";

export type AgentToolPendingInput = {
  hasPending: (kind?: "wait") => boolean;
  subscribe: (listener: () => void) => () => void;
};

export interface AgentToolExecutionContext {
  assistantMessage: AssistantMessage;
  toolCall: AgentToolCall;
  pendingInput?: AgentToolPendingInput;
  hasUnobservedAsyncToolResults?: boolean;
  settleEarlierCalls?: () => Promise<boolean>;
}

const activeToolExecution = new AsyncLocalStorage<AgentToolExecutionContext>();

const firstInputScopeByInvocation = new WeakMap<AssistantMessage, WeakMap<AgentToolCall, object>>();

export function captureAgentToolInputScope(
  context: Pick<AgentToolExecutionContext, "assistantMessage" | "toolCall">,
  inputScope: object,
): void {
  let calls = firstInputScopeByInvocation.get(context.assistantMessage);
  if (!calls) {
    calls = new WeakMap();
    firstInputScopeByInvocation.set(context.assistantMessage, calls);
  }
  if (!calls.has(context.toolCall)) {
    calls.set(context.toolCall, inputScope);
  }
}

export function getAgentToolInputScope(
  context:
    | Pick<AgentToolExecutionContext, "assistantMessage" | "toolCall">
    | undefined = activeToolExecution.getStore(),
): object | undefined {
  return context
    ? firstInputScopeByInvocation.get(context.assistantMessage)?.get(context.toolCall)
    : undefined;
}

export function getAgentToolExecutionContext(): AgentToolExecutionContext | undefined {
  return activeToolExecution.getStore();
}

export function resolveAgentAssistantTurnId(
  message: Pick<AssistantMessage, "responseId" | "turnId">,
): string | undefined {
  return message.responseId?.trim() || message.turnId?.trim() || undefined;
}

export function getAgentToolAssistantTurnId(): string | undefined {
  const message = getAgentToolExecutionContext()?.assistantMessage;
  return message ? resolveAgentAssistantTurnId(message) : undefined;
}

export function runWithAgentToolExecutionContext<T>(
  context: AgentToolExecutionContext,
  run: () => T,
): T {
  return activeToolExecution.run(context, run);
}
