/** Model-only instruction that resumes an admitted turn from its recorded transcript. */
export const TRANSCRIPT_CONTINUATION_PROMPT =
  "Continue the current task from the existing transcript, preserving completed work and the user's constraints. Use recorded tool results to determine what completed. Before retrying an action with an unknown outcome, inspect its state. If the recorded results already satisfy the remaining request, report them without additional tool calls. Do not restart the task or repeat completed actions.";
