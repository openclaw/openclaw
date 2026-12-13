import type { MessageCreateParamsStreaming } from "@anthropic-ai/sdk/resources/messages.js";

export function assertAnthropicPrewarmable(body: MessageCreateParamsStreaming): void {
  const toolChoice = body.tool_choice?.type;
  if (body.thinking?.type === "enabled") {
    throw new Error("Anthropic cache prewarm is not available with budget thinking.");
  }
  if (toolChoice === "any" || toolChoice === "tool") {
    throw new Error("Anthropic cache prewarm is not available with a forced tool choice.");
  }
  if (body.output_config?.format) {
    throw new Error("Anthropic cache prewarm is not available with structured output.");
  }
}

export function anthropicMessageEvents(message: Record<string, unknown>): object[] {
  return [
    { type: "message_start", message: { ...message, content: [] } },
    { type: "message_delta", delta: { stop_reason: message.stop_reason }, usage: message.usage },
    { type: "message_stop" },
  ];
}
