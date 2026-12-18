import {
  isCronExecutionInputProvenance,
  isInternalPluginEvent,
  isProgressCardRefreshInputProvenance,
  isSubagentCoordinationInputProvenance,
  normalizeInputProvenance,
  type InputProvenance,
} from "../../sessions/input-provenance.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../../shared/assistant-display-content.js";
import {
  extractAssistantTranscriptSourceText,
  parseAssistantTextSignature,
  type AssistantPhase,
} from "../../shared/chat-message-content.js";
import type { AgentMessage } from "../runtime/index.js";

export function projectAgentHarnessTranscriptMessageForDisplay<T extends AgentMessage>(params: {
  hidden: boolean;
  inputProvenance?: InputProvenance;
  runId?: string;
  assistantPhase?: { phase: AssistantPhase; itemId: string };
  message: T;
}): T {
  const phase = params.assistantPhase;
  let message = params.message;
  if (
    phase?.phase === "commentary" &&
    message.role === "assistant" &&
    Reflect.get(message, "phase") === undefined &&
    !message.content.some(
      (block) => block.type === "text" && parseAssistantTextSignature(block)?.phase,
    ) &&
    !Array.isArray(Reflect.get(message, ASSISTANT_DISPLAY_CONTENT_FIELD))
  ) {
    message = Object.assign({}, message, {
      phase: phase.phase,
      openclawStreamFallback: {
        source: "segment",
        itemId: phase.itemId,
        replacementText: extractAssistantTranscriptSourceText(message) ?? "",
      },
    });
  }
  const inputProvenance =
    params.message.role === "user"
      ? (normalizeInputProvenance(Reflect.get(params.message, "provenance")) ??
        params.inputProvenance)
      : params.inputProvenance;
  const scheduled = isCronExecutionInputProvenance(inputProvenance);
  const toolCall =
    params.message.role === "assistant" &&
    params.message.content.some((block) => block.type === "toolCall");
  const successfulAssistant =
    params.message.role === "assistant" &&
    params.message.stopReason !== "error" &&
    params.message.stopReason !== "aborted";
  const executionOnly =
    (scheduled || isInternalPluginEvent(inputProvenance)) &&
    (params.message.role === "user" ||
      (scheduled && toolCall) ||
      (params.message.role === "toolResult" && !params.message.isError) ||
      successfulAssistant);
  if (
    !params.hidden &&
    !isSubagentCoordinationInputProvenance(inputProvenance) &&
    !isProgressCardRefreshInputProvenance(inputProvenance) &&
    !executionOnly
  ) {
    return message;
  }
  if (Reflect.get(message, "display") === false) {
    return message;
  }
  return Object.assign({}, message, { display: false });
}
