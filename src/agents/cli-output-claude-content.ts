import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readClaudeProgressUpdateText } from "./cli-output-records.js";
import { isThinkingLikeBlock } from "./thinking-block.js";

export function readClaudeReplyContent(content: unknown, options?: { progressUpdates?: boolean }) {
  if (typeof content === "string") {
    return { text: content, thinking: false, supported: true };
  }
  let thinking = false;
  let supported = true;
  const parts: string[] = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (isThinkingLikeBlock(block)) {
      // A progress update is written for the person; only the record's label tells
      // it apart from the reasoning, which stays out of the reply.
      const progressUpdate =
        options?.progressUpdates && isRecord(block)
          ? readClaudeProgressUpdateText(block.thinking)
          : "";
      if (progressUpdate) {
        parts.push(progressUpdate);
      } else {
        thinking = true;
      }
    } else if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else {
      supported = false;
    }
  }
  return { text: parts.join(""), thinking, supported };
}
