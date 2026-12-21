import {
  isCronExecutionInputProvenance,
  isInternalPluginEvent,
  isProgressCardRefreshInputProvenance,
  isSubagentCoordinationInputProvenance,
  normalizeInputProvenance,
  type InputProvenance,
} from "../../sessions/input-provenance.js";
import { attachSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import type { AgentMessage } from "../runtime/index.js";

export function projectAgentHarnessTranscriptMessageForDisplay<T extends AgentMessage>(params: {
  hidden: boolean;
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
  if (isProgressCardRefreshInputProvenance(inputProvenance) && params.runId) {
    return { ...attachSessionTranscriptRunId(params.message, params.runId), display: false };
  }
  if (Reflect.get(params.message, "display") === false) {
    return params.message;
  }
  return Object.assign({}, params.message, { display: false });
}
