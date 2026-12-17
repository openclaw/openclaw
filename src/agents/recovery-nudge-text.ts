import { parseReplyDirectives } from "../auto-reply/reply/reply-directives.js";
import { prepareTerminalAssistantReply } from "./assistant-terminal-reply.js";
import type { AgentMessage } from "./runtime/index.js";

export const ANSWER_ONLY_RECOVERY_CONTRACT =
  "Your reply goes directly to the user; output only the final answer with no plan, status narration, or reference to these instructions.";

const ECHO_RUN_WORD_COUNT = 8;
const MIN_NON_OVERLAPPING_ECHO_RUNS = 2;

export function withAnswerOnlyRecoveryContract(instruction: string): string {
  return `${instruction} ${ANSWER_ONLY_RECOVERY_CONTRACT}`;
}

function tokenizeWords(value: string): string[] {
  return value.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
}

/**
 * Returns true when `text` restates at least two non-overlapping 8-word runs
 * from the exact recovery instruction injected for this attempt.
 */
export function isRecoveryInstructionEcho(
  text: string,
  injectedInstruction: string | undefined,
): boolean {
  if (!injectedInstruction || !text.trim()) {
    return false;
  }
  const instructionTokens = tokenizeWords(injectedInstruction);
  if (instructionTokens.length < ECHO_RUN_WORD_COUNT * MIN_NON_OVERLAPPING_ECHO_RUNS) {
    return false;
  }
  const textTokens = tokenizeWords(text);
  if (textTokens.length < ECHO_RUN_WORD_COUNT * MIN_NON_OVERLAPPING_ECHO_RUNS) {
    return false;
  }

  const instructionRuns = new Set<string>();
  for (let i = 0; i <= instructionTokens.length - ECHO_RUN_WORD_COUNT; i += 1) {
    instructionRuns.add(instructionTokens.slice(i, i + ECHO_RUN_WORD_COUNT).join(" "));
  }

  let matchedRuns = 0;
  for (let i = 0; i <= textTokens.length - ECHO_RUN_WORD_COUNT;) {
    const run = textTokens.slice(i, i + ECHO_RUN_WORD_COUNT).join(" ");
    if (instructionRuns.has(run)) {
      matchedRuns += 1;
      if (matchedRuns >= MIN_NON_OVERLAPPING_ECHO_RUNS) {
        return true;
      }
      i += ECHO_RUN_WORD_COUNT;
      continue;
    }
    i += 1;
  }

  return false;
}

/**
 * Returns true when `message` is a tool-free, media-free assistant reply that
 * echoes the recovery instruction injected for this attempt.
 */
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
