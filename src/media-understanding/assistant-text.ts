import { extractEmbeddedAssistantText } from "../agents/embedded-agent-utils.js";
import { recordModelFallbackStop } from "../agents/model-fallback-stop.js";
import type { AssistantMessage } from "../llm/types.js";

export class MediaAssistantNoTextError extends Error {}

export function createMediaAssistantTextCoercer(kind: "Image" | "PDF") {
  return (params: { message: AssistantMessage; provider: string; model: string }): string => {
    const label = `${params.provider}/${params.model}`;
    const errorMessage = params.message.errorMessage?.trim();
    if (
      params.message.stopReason === "error" ||
      params.message.stopReason === "aborted" ||
      errorMessage
    ) {
      const error = new Error(
        errorMessage
          ? `${kind} model failed (${label}): ${errorMessage}`
          : `${kind} model failed (${label})`,
      );
      if (
        params.message.diagnostics?.some(
          (diagnostic) => diagnostic.type === "model_request_policy_denied",
        )
      ) {
        recordModelFallbackStop(error);
      }
      throw error;
    }
    const text = extractEmbeddedAssistantText(params.message).trim();
    if (text) {
      return text;
    }
    throw new MediaAssistantNoTextError(`${kind} model returned no text (${label}).`);
  };
}
