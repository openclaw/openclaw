import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parseReplyDirectives } from "../auto-reply/reply/reply-directives.js";
import { resolveRawAssistantAnswerText } from "../shared/assistant-answer-text.js";
import {
  parseAssistantActivityRecap,
  parseAssistantActivityRecapParts,
  ACTIVITY_RECAP_OPEN,
} from "../utils/directive-tags-batch.js";
import {
  prepareAgentRunTerminalReply,
  sanitizeAgentRunTerminalReply,
} from "./agent-run-terminal-reply.js";
import {
  extractAssistantVisibleText,
  prepareAssistantVisibleText,
  type AssistantTextSource,
} from "./embedded-agent-utils.js";

/** Render native final-answer parts once for both terminal evidence and full completion text. */
export function prepareTerminalAssistantReply(assistant: AssistantTextSource | undefined) {
  const authoredText = resolveRawAssistantAnswerText(assistant);
  const nativeParts: string[] = [];
  const contentIndices: Array<number | undefined> = [];
  if (assistant) {
    prepareAssistantVisibleText(assistant, (text, _final, _phase, contentIndex) => {
      nativeParts.push(text);
      contentIndices.push(contentIndex);
      return text;
    });
  }
  const parsed = nativeParts.length
    ? parseAssistantActivityRecapParts(nativeParts)
    : { ...parseAssistantActivityRecap(authoredText), parts: undefined };
  const strippedParts = parsed.parts;
  let rawText = parsed.text;
  if (assistant && strippedParts) {
    const textByIndex = new Map(
      contentIndices.map((contentIndex, index) => [contentIndex, strippedParts[index] ?? ""]),
    );
    const content = Array.isArray(assistant.content)
      ? assistant.content.map((block, index) => {
          const text = textByIndex.get(index);
          return text !== undefined && isRecord(block) ? { ...block, text } : block;
        })
      : strippedParts.join("");
    rawText = resolveRawAssistantAnswerText({ ...assistant, content });
  }
  const reply = prepareAgentRunTerminalReply({ preparedText: { ...parsed, text: rawText } });
  if (rawText !== authoredText) {
    reply.terminalReply.publicRawText = { answer: rawText };
  }
  if (assistant && reply.terminalReply.disposition !== "silent") {
    // Preserve native part boundaries for either edge selected by the reply owner.
    const prefixOnly = rawText.endsWith(reply.text);
    let remainingPrefix = prefixOnly ? rawText.length - reply.text.length : 0;
    let remainingLength = prefixOnly ? Infinity : reply.text.length;
    let nativeSourceText = "";
    const preserveRecapCode = nativeParts.join("").includes(ACTIVITY_RECAP_OPEN);
    const visibleParts: string[] = [];
    let partIndex = 0;
    const render = prepareAssistantVisibleText(assistant, (sourceText, final) => {
      const text = strippedParts ? (strippedParts[partIndex++] ?? "") : sourceText;
      if (!prefixOnly) {
        nativeSourceText += text;
      }
      const removed = Math.min(remainingPrefix, text.length);
      remainingPrefix -= removed;
      const visible = text.slice(removed, removed + remainingLength);
      remainingLength -= visible.length;
      if (preserveRecapCode) {
        visibleParts.push(visible);
        return final ? visibleParts.join("\n") : "";
      }
      return visible;
    });
    reply.text =
      prefixOnly || nativeSourceText === rawText
        ? render()
        : extractAssistantVisibleText(assistant, (_text, final) => (final ? reply.text : ""));
    reply.terminalReply = {
      ...reply.terminalReply,
      ...sanitizeAgentRunTerminalReply(parseReplyDirectives(reply.text).text),
    };
  }
  return reply;
}
