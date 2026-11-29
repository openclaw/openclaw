export const SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION =
  "The child run ended. Continue the original assignment within the existing authorization, including fixable findings. Report a concrete blocker only when progress needs a new decision or authority.";

export const SUBAGENT_PRIVATE_COMPLETION_INSTRUCTION = `Process this result privately. ${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} Your final reply stays internal: briefly record the reviewed outcome and any remaining work. If the original request requires a user-facing update, send it through an available, permitted messaging tool; do not rely on your final reply for delivery. Avoid repeating an update that was already delivered.`;
