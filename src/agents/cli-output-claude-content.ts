import { toAnthropicProgressUpdateText } from "@openclaw/ai/internal/anthropic";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isClaudeSubagentRecord } from "./cli-output-records.js";
import { isThinkingLikeBlock } from "./thinking-block.js";

const CUT_OFF_STAND_IN = "This part of the response was interrupted before it finished.";

/**
 * Claude Code sends notes written for the user as thinking blocks. This returns the row with those
 * notes as text. With display "updates", Anthropic leaves reasoning blocks empty, so any text is a
 * note, and its fragments wait for the complete row. With other displays the signature decides.
 * Anthropic's stand-in for a cut-off response stays thinking.
 */
export function projectClaudeProgressUpdates<T extends Record<string, unknown>>(record: T): T {
  if (isClaudeSubagentRecord(record)) {
    return record;
  }
  const updatesOnly = (record.thinking_display ?? record.thinkingDisplay) === "updates";
  const { event, message } = record;
  if (record.type === "stream_event" && isRecord(event) && isRecord(event.delta)) {
    const { type, thinking } = event.delta;
    return updatesOnly && type === "thinking_delta" && typeof thinking === "string" && thinking
      ? { ...record, event: { ...event, delta: { type, thinking: "" } } }
      : record;
  }
  if (record.type !== "assistant" || !isRecord(message) || !Array.isArray(message.content)) {
    return record;
  }
  let changed = false;
  const content = message.content.map((block: unknown) => {
    if (!isRecord(block) || block.type !== "thinking" || typeof block.thinking !== "string") {
      return block;
    }
    const { thinking, signature } = block;
    const thinkingSignature = typeof signature === "string" ? signature : undefined;
    const noteText = updatesOnly
      ? thinking.trim()
      : toAnthropicProgressUpdateText({ thinking, thinkingSignature })?.text.trim();
    if (!noteText || noteText === CUT_OFF_STAND_IN) {
      return block;
    }
    changed = true;
    return { type: "text", text: thinking };
  });
  return changed ? { ...record, message: { ...message, content } } : record;
}

export function readLoneText(content: unknown): string | undefined {
  const blocks: unknown[] = Array.isArray(content) ? content : [];
  const texts = blocks.flatMap((b) => (isRecord(b) && b.type === "text" && b.text ? [b.text] : []));
  return texts.length === 1 && typeof texts[0] === "string" ? texts[0] : undefined;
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
