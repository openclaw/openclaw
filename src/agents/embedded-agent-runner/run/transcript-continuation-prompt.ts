import { labelRuntimeContextText, type RuntimeContextMessage } from "@openclaw/llm-core/types";

export const TRANSCRIPT_CONTINUATION_PROMPT =
  "Continue the current task from the existing transcript, preserving completed work and the user's constraints. Use recorded tool results to determine what completed. Before retrying an action with an unknown outcome, inspect its state. If the recorded results already satisfy the remaining request, report them without additional tool calls. Do not restart the task or repeat completed actions.";

const REPETITION_RECOVERY_REMINDER =
  "Your previous response was stopped for repetition. Return to the user’s outstanding request. Use recorded results; do not repeat completed actions or the repeated passage. Take the next useful step, or give the final answer if finished.";

export function buildRepetitionRecoveryReminder(): RuntimeContextMessage {
  return {
    role: "user",
    synthetic: true,
    runtimeContext: {},
    cacheCheckpoint: false,
    content: labelRuntimeContextText(REPETITION_RECOVERY_REMINDER),
    timestamp: Date.now(),
  };
}
