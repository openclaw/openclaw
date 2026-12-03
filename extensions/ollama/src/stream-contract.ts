// Lightweight stream constants used before the Ollama transport is activated.
import type { ProviderFailoverErrorContext } from "openclaw/plugin-sdk/plugin-entry";

export const OLLAMA_INCOMPLETE_STREAM_ERROR = "Ollama API stream ended without a final response";
export const OLLAMA_LOCAL_REFUSAL_TYPE = "ollama_local_connection_refused";
export const OLLAMA_LOCAL_REFUSAL_MESSAGE = "Ollama isn’t responding. Check that it’s running.";

export function isOllamaLocalRefusal(error: ProviderFailoverErrorContext): boolean {
  return (
    error.provider === "ollama" &&
    error.status === undefined &&
    error.code === "ECONNREFUSED" &&
    error.errorType === OLLAMA_LOCAL_REFUSAL_TYPE
  );
}

export function resolveOllamaStopReason(response: {
  done_reason?: string;
  message: { tool_calls?: readonly unknown[] };
}) {
  // Ollama's length terminal means generation hit its token limit, even when
  // the partial response already contains a complete-looking tool call.
  if (response.done_reason === "length") {
    return "length" as const;
  }
  if (response.message.tool_calls?.length) {
    return "toolUse" as const;
  }
  return "stop" as const;
}
