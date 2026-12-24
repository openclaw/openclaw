export {
  canReplayCompletionsTools,
  clearOpenAICompletionsToolFields,
  resolveCompletionsRequestWindow,
  resolveOpenAICompletionsCompat,
} from "../transports/openai-completions-compat.js";
export {
  observesStreamedReasoning,
  requiresReasoningContentReplay,
} from "../transports/openai-completions-reasoning-replay.js";
