import type { ThinkLevel } from "../../../auto-reply/thinking.js";

type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

export function mapThinkingLevelToReasoningEffort(thinkingLevel: ThinkLevel): ReasoningEffort {
  if (thinkingLevel === "persistent") {
    throw new Error("Persistent is a turn mode, not a fixed reasoning effort.");
  }
  if (thinkingLevel === "off") {
    return "none";
  }
  if (thinkingLevel === "adaptive") {
    return "medium";
  }
  if (thinkingLevel === "max" || thinkingLevel === "ultra") {
    return "xhigh";
  }
  return thinkingLevel;
}
