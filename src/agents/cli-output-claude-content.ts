import { toAnthropicProgressUpdateText } from "@openclaw/ai/internal/anthropic";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { claudeVisibleText } from "./cli-output-events.js";
import { isClaudeSubagentRecord } from "./cli-output-records.js";
import { isThinkingLikeBlock } from "./thinking-block.js";

const CUT_OFF_STAND_IN = "This part of the response was interrupted before it finished.";

export const claudeNoteGap = (text: string) => (/\S$/u.test(text) ? "\n\n" : "");

/**
 * Claude Code sends notes written for the user as thinking blocks. Only the signature tells them
 * from reasoning: the display label repeats the request, which a model can ignore. Anthropic's
 * stand-in for a cut-off response stays thinking.
 */
export function readClaudeNote(block: unknown): string | undefined {
  if (!isRecord(block) || block.type !== "thinking" || typeof block.thinking !== "string") {
    return undefined;
  }
  const { thinking, signature } = block;
  const thinkingSignature = typeof signature === "string" ? signature : undefined;
  const note = toAnthropicProgressUpdateText({ thinking, thinkingSignature })?.text;
  const visible = note && claudeVisibleText(note);
  return visible && visible.trim() !== CUT_OFF_STAND_IN
    ? visible + (note.slice(note.trimEnd().length) || claudeNoteGap(visible))
    : undefined;
}

export function projectClaudeNotes<T extends Record<string, unknown>>(record: T): T {
  const { message } = record;
  if (
    record.type !== "assistant" ||
    isClaudeSubagentRecord(record) ||
    !isRecord(message) ||
    !Array.isArray(message.content) ||
    !message.content.some(readClaudeNote)
  ) {
    return record;
  }
  let previous: Record<string, unknown> & { text: string } = { text: "" };
  const content = message.content.map((block: unknown) => {
    const note = readClaudeNote(block);
    if (note) {
      previous.text += claudeNoteGap(previous.text);
      return (previous = { type: "text", text: note });
    }
    return isRecord(block) && typeof block.text === "string" && block.text
      ? (previous = { ...block, text: block.text })
      : block;
  });
  return { ...record, message: { ...message, content } };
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
