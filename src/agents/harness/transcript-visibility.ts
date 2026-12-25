import {
  isCronExecutionInputProvenance,
  isInternalPluginEvent,
  isProgressCardRefreshInputProvenance,
  isSubagentCoordinationInputProvenance,
  normalizeInputProvenance,
  type InputProvenance,
} from "../../sessions/input-provenance.js";
import { isIntermediateAssistantTranscriptMessage } from "../embedded-agent-runner/message-visibility.js";
import type { AgentMessage } from "../runtime/index.js";

export function projectAgentHarnessTranscriptMessageForDisplay<T extends AgentMessage>(params: {
  hidden: boolean;
  /** Nobody sees this turn's final reply, so later turns must not read it as an answer. */
  privateCompletion?: boolean;
  inputProvenance?: InputProvenance;
  runId?: string;
  message: T;
}): T {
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
  // Separate progress and reasoning messages stay in context. Notes inside the final reply's
  // own message leave with it, because they can repeat the question nobody saw.
  const finalReply =
    params.message.role === "assistant" &&
    successfulAssistant &&
    !toolCall &&
    params.message.content.some((block) => block.type === "text") &&
    params.message.endTurn !== false &&
    !isIntermediateAssistantTranscriptMessage(params.message);
  if (params.privateCompletion && finalReply) {
    return Object.assign({}, params.message, { display: false, excludeFromContext: true });
  }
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
    return params.message;
  }
  if (Reflect.get(params.message, "display") === false) {
    return params.message;
  }
  return Object.assign({}, params.message, { display: false });
}
