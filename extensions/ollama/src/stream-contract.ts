export const OLLAMA_INCOMPLETE_STREAM_ERROR = "Ollama API stream ended without a final response";

export function resolveOllamaStopReason(response: {
  done_reason?: string;
  message: { tool_calls?: readonly unknown[] };
}) {
  if (response.done_reason === "length") {
    return "length" as const;
  }
  if (response.message.tool_calls?.length) {
    return "toolUse" as const;
  }
  return "stop" as const;
}
