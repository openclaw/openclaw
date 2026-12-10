import { parseReplyDirectives } from "../auto-reply/reply/reply-directives.js";
import { resolveRawAssistantAnswerText } from "../shared/assistant-answer-text.js";
import {
  parseAssistantActivityRecap,
  parseAssistantActivityRecapParts,
  ACTIVITY_RECAP_OPEN,
} from "../shared/text/activity-recap.js";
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
  if (assistant) {
    prepareAssistantVisibleText(assistant, (text) => {
      nativeParts.push(text);
      return text;
    });
  }
  const parsed = nativeParts.length
    ? parseAssistantActivityRecapParts(nativeParts)
    : { ...parseAssistantActivityRecap(authoredText), parts: undefined };
  const rawText = parsed.text;
  const reply = prepareAgentRunTerminalReply({ preparedText: parsed });
  if (assistant && reply.terminalReply.disposition !== "silent") {
    // Preserve native part boundaries for either edge selected by the reply owner.
    const prefixOnly = rawText.endsWith(reply.text);
    let remainingPrefix = prefixOnly ? rawText.length - reply.text.length : 0;
    let remainingLength = prefixOnly ? Infinity : reply.text.length;
    let nativeSourceText = "";
    const strippedParts = parsed.parts;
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
    reply.terminalReply = sanitizeAgentRunTerminalReply(parseReplyDirectives(reply.text).text);
  }
  return reply;
}
