import { parseReplyDirectives } from "../auto-reply/reply/reply-directives.js";
import { prepareTerminalAssistantReply } from "./assistant-terminal-reply.js";
import type { AgentMessage } from "./runtime/index.js";

export const ANSWER_ONLY_RECOVERY_CONTRACT =
  "Your reply goes directly to the user; output only the final answer with no plan, status narration, or reference to these instructions.";

const MIN_COMPLETE_INSTRUCTION_LENGTH = 40;
const OUTER_QUOTE_CHARS = new Set(['"', "'", "`"]);

export function withAnswerOnlyRecoveryContract(instruction: string): string {
  return `${instruction} ${ANSWER_ONLY_RECOVERY_CONTRACT}`;
}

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

function buildCompleteInstructionCandidates(injectedInstruction: string): Set<string> {
  const candidates = new Set<string>();
  const normalizedContract = normalizeExactInstructionText(ANSWER_ONLY_RECOVERY_CONTRACT);

  const addInstruction = (raw: string) => {
    const norm = normalizeExactInstructionText(raw);
    if (norm.length >= MIN_COMPLETE_INSTRUCTION_LENGTH) {
      candidates.add(norm);
    }
    const contractIndex = norm.indexOf(normalizedContract);
    if (contractIndex >= 0) {
      candidates.add(normalizedContract);
      const base = norm.slice(0, contractIndex).trim();
      if (base.length >= MIN_COMPLETE_INSTRUCTION_LENGTH) {
        candidates.add(base);
      }
      const baseWithContract = norm.slice(0, contractIndex + normalizedContract.length).trim();
      if (baseWithContract.length >= MIN_COMPLETE_INSTRUCTION_LENGTH) {
        candidates.add(baseWithContract);
      }
      const trailing = norm.slice(contractIndex + normalizedContract.length).trim();
      if (trailing.length >= MIN_COMPLETE_INSTRUCTION_LENGTH) {
        candidates.add(trailing);
      }
    }
  };

  addInstruction(injectedInstruction);
  if (/\n\s*\n/.test(injectedInstruction)) {
    addInstruction(injectedInstruction.split(/\n\s*\n/, 1)[0] ?? "");
  }

  return candidates;
}

/**
 * Returns true when `text` is a complete verbatim echo (allowing trivial
 * whitespace, markdown blockquote, outer quote, and case differences) of the
 * exact recovery instruction injected for this attempt, its base nudge, or
 * its answer-only contract.
 */
export function isRecoveryInstructionEcho(
  text: string,
  injectedInstruction: string | undefined,
): boolean {
  if (!injectedInstruction || !text.trim()) {
    return false;
  }
  const normalizedText = normalizeExactInstructionText(text);
  return (
    Boolean(normalizedText) &&
    buildCompleteInstructionCandidates(injectedInstruction).has(normalizedText)
  );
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
