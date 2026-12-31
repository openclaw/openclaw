import { toAnthropicProgressUpdateText } from "@openclaw/ai/internal/anthropic";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { claudeVisibleText } from "./cli-output-events.js";
import { isClaudeSubagentRecord } from "./cli-output-records.js";
import { isThinkingLikeBlock } from "./thinking-block.js";

const CUT_OFF_STAND_IN = "This part of the response was interrupted before it finished.";

/**
 * Claude Code sends notes written for the user as thinking blocks, each in a row of its own. Only
 * the signature tells them from reasoning: the display label repeats the request, which a model can
 * ignore. Anthropic's stand-in for a cut-off response stays thinking.
 */
export function projectClaudeNote<T extends Record<string, unknown>>(record: T): T {
  const message = isRecord(record.message) ? record.message : {};
  const content: unknown[] = Array.isArray(message.content) ? message.content : [];
  const block = content.length === 1 ? content[0] : undefined;
  if (
    record.type !== "assistant" ||
    isClaudeSubagentRecord(record) ||
    !isRecord(block) ||
    block.type !== "thinking" ||
    typeof block.thinking !== "string"
  ) {
    return record;
  }
  const { thinking, signature } = block;
  const thinkingSignature = typeof signature === "string" ? signature : undefined;
  const note = toAnthropicProgressUpdateText({ thinking, thinkingSignature })?.text;
  const text = note && claudeVisibleText(note);
  return text && text.trim() !== CUT_OFF_STAND_IN
    ? { ...record, message: { ...message, content: [{ type: "text", text }] } }
    : record;
}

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
