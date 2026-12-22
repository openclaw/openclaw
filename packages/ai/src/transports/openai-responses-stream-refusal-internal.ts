import { isRefusalMessageItem, isRefusalPart } from "../providers/openai-responses-message-text.js";
import type { Api, AssistantMessage, Model } from "../types.js";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.js";
import type { OpenAIResponsesStreamEvent } from "./openai-responses-stream-types-internal.js";

export function createResponsesRefusalTracker(
  output: AssistantMessage,
  provider: Model<Api>["provider"],
) {
  let refused = false;
  return (event: OpenAIResponsesStreamEvent) => {
    refused ||=
      event.type === "response.refusal.delta" ||
      event.type === "response.refusal.done" ||
      ((event.type === "response.content_part.added" ||
        event.type === "response.content_part.done") &&
        isRefusalPart(event.part)) ||
      ((event.type === "response.output_item.added" ||
        event.type === "response.output_item.done") &&
        isRefusalMessageItem(event.item));
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      if (refused || (event.response.output ?? []).some(isRefusalMessageItem)) {
        appendAssistantMessageDiagnostic(output, {
          type: "provider_refusal",
          timestamp: Date.now(),
          details: { provider, category: "refusal" },
        });
      }
    }
  };
}
