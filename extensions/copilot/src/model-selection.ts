import type { AttemptParamsLike } from "./attempt-types.js";
export function resolveCopilotReasoningEffort(
  thinkLevel: AttemptParamsLike["thinkLevel"] | undefined,
): AttemptParamsLike["reasoningEffort"] {
  return thinkLevel === "low" ||
    thinkLevel === "medium" ||
    thinkLevel === "high" ||
    thinkLevel === "xhigh"
    ? thinkLevel
    : undefined;
}
