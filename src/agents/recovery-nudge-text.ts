import { parseReplyDirectives } from "../auto-reply/reply/reply-directives.js";
import { prepareTerminalAssistantReply } from "./assistant-terminal-reply.js";
import type { AgentMessage } from "./runtime/index.js";

export const SETTLED_TOOL_TERMINAL_CONTINUATION_INSTRUCTION =
  "Your turn ended without a final reply. Give results, not progress. Note unfinished work. If already answered, answer exactly NO_REPLY. Do not repeat completed tool calls or restart from scratch. Do not call tools in this step.";
export const REQUIRED_RESULT_TOOL_TERMINAL_CONTINUATION_INSTRUCTION =
  "Your turn ended without a final result. Continue from the current transcript and produce the required result now. NO_REPLY is not allowed. Do not repeat completed tool calls or restart from scratch. Do not call tools in this step. Summarize the recorded results in plain text.";
export const READ_ONLY_TOOL_CONTINUATION_INSTRUCTION =
  "Your turn ended before completing the task. Continue from the current transcript, using tools for any remaining work, then produce the final reply. Do not repeat completed tool calls or restart from scratch.";

const MIN_COMPLETE_INSTRUCTION_LENGTH = 40;
const OUTER_QUOTE_CHARS = new Set(['"', "'", "`"]);
const SETTLED_INSTRUCTIONS = [
  SETTLED_TOOL_TERMINAL_CONTINUATION_INSTRUCTION,
  REQUIRED_RESULT_TOOL_TERMINAL_CONTINUATION_INSTRUCTION,
  READ_ONLY_TOOL_CONTINUATION_INSTRUCTION,
].map(normalizeExactInstructionText);

function normalizeExactInstructionText(value: string): string {
  let normalized = value
    .trim()
    .replace(/^[>\s]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  while (normalized.length >= 2) {
    const first = normalized[0];
    if (!first || !OUTER_QUOTE_CHARS.has(first) || normalized.at(-1) !== first) {
      break;
    }
    normalized = normalized.slice(1, -1).trim();
  }
  return normalized.toLowerCase();
}

export function isRecoveryInstructionEcho(
  text: string,
  injectedInstruction: string | undefined,
): boolean {
  if (!injectedInstruction) {
    return false;
  }
  const reply = normalizeExactInstructionText(text);
  if (reply.length < MIN_COMPLETE_INSTRUCTION_LENGTH) {
    return false;
  }
  const instruction = normalizeExactInstructionText(injectedInstruction);
  if (reply === instruction) {
    return true;
  }
  const firstParagraph = injectedInstruction.split(/\n\s*\n/, 1)[0] ?? "";
  const nudge =
    firstParagraph === injectedInstruction
      ? instruction
      : normalizeExactInstructionText(firstParagraph);
  return (
    reply === nudge ||
    SETTLED_INSTRUCTIONS.some(
      (base) =>
        nudge.startsWith(`${base} `) && (reply === base || reply === nudge.slice(base.length + 1)),
    )
  );
}

export function isEchoedAssistantMessage(
  message: AgentMessage,
  injectedInstruction: string | undefined,
): boolean {
  if (!injectedInstruction || message.role !== "assistant") {
    return false;
  }
  if (
    message.stopReason === "toolUse" ||
    message.content.some(
      (block) => block !== null && typeof block === "object" && block.type === "toolCall",
    )
  ) {
    return false;
  }
  const prepared = prepareTerminalAssistantReply(message);
  if (prepared.terminalReply.disposition !== "visible") {
    return false;
  }
  if (parseReplyDirectives(prepared.text).mediaUrls?.length) {
    return false;
  }
  return isRecoveryInstructionEcho(prepared.text, injectedInstruction);
}
