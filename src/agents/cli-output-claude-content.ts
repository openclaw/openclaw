import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isThinkingLikeBlock } from "./thinking-block.js";

export function readClaudeReplyContent(content: unknown) {
  if (typeof content === "string") {
    return { text: content, thinking: false, supported: true };
  }
  let thinking = false;
  let supported = true;
  const parts: string[] = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (isThinkingLikeBlock(block)) {
      thinking = true;
    } else if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else {
      supported = false;
    }
  }
  return { text: parts.join(""), thinking, supported };
}
