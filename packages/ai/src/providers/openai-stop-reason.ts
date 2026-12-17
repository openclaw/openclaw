import type { StopReason } from "../types.js";

export type OpenAIStopReasonResult = {
  stopReason: StopReason;
  errorMessage?: string;
};

export function mapOpenAIStopReason(
  reason: string | null,
  options?: { allowSingularToolCall?: boolean },
): OpenAIStopReasonResult {
  switch (reason) {
    case null:
    case "stop":
    case "STOP":
    case "end":
    // Together documents `eos` (end of sequence) as a normal Chat Completions finish.
    case "eos":
      return { stopReason: "stop" };
    case "length":
    case "MAX_TOKENS":
      return { stopReason: "length" };
    case "function_call":
    case "tool_calls":
      return { stopReason: "toolUse" };
    case "tool_call":
      if (options?.allowSingularToolCall) {
        return { stopReason: "toolUse" };
      }
      break;
  }

  return {
    stopReason: "error",
    errorMessage: `Provider finish_reason: ${reason}`,
  };
}
