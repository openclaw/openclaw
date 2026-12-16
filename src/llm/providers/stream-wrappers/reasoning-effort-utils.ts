import type { ThinkLevel } from "../../../auto-reply/thinking.js";

/** Reasoning effort values accepted by OpenAI-compatible providers. */
type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

/** Maps OpenClaw thinking levels onto provider reasoning-effort labels. */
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
  if (thinkingLevel === "max" || thinkingLevel === "ultra" || thinkingLevel === "hyper") {
    return "xhigh";
  }
  return thinkingLevel;
}
