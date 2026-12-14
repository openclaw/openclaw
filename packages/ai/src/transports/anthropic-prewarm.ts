import type { MessageCreateParamsStreaming } from "@anthropic-ai/sdk/resources/messages.js";

const PREWARM_REFUSAL = "Anthropic cache prewarm is not available with";

/** A prewarm the request's own settings rule out, refused before anything is sent. */
export function anthropicPrewarmRefusal(reason: string): Error {
  return new Error(`${PREWARM_REFUSAL} ${reason}.`);
}

/**
 * Whether a failed prewarm was refused before sending. It reaches the caller as the message of a
 * failed run, so the message carries the mark: no provider was contacted, nothing to back off.
 */
export function isPromptCachePrewarmRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.includes(PREWARM_REFUSAL);
}

export function assertAnthropicPrewarmable(body: MessageCreateParamsStreaming): void {
  const toolChoice = body.tool_choice?.type;
  if (body.thinking?.type === "enabled") {
    throw anthropicPrewarmRefusal("budget thinking");
  }
  if (toolChoice === "any" || toolChoice === "tool") {
    throw anthropicPrewarmRefusal("a forced tool choice");
  }
  if (body.output_config?.format) {
    throw anthropicPrewarmRefusal("structured output");
  }
}

export function anthropicMessageEvents(message: Record<string, unknown>): object[] {
  return [
    { type: "message_start", message: { ...message, content: [] } },
    { type: "message_delta", delta: { stop_reason: message.stop_reason }, usage: message.usage },
    { type: "message_stop" },
  ];
}
