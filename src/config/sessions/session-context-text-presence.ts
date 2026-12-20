import type { AgentMessage } from "@openclaw/agent-core";
import {
  escapeInternalRuntimeContextDelimiters,
  readRuntimeContextFragments,
} from "../../agents/internal-runtime-context.js";
import { normalizeInboundTextNewlines } from "../../auto-reply/reply/inbound-text.js";
import { readModelPromptProjection } from "../../sessions/user-turn-transcript.message.js";
import {
  extractAssistantTextForPhase,
  prepareAssistantTranscriptText,
} from "../../shared/chat-message-content.js";

export function hasSessionContextText(
  messages: readonly AgentMessage[],
  params: { contextText: string; matchesAssistantText: (text: string) => boolean },
): boolean {
  const contextText = normalizeInboundTextNewlines(params.contextText).trim();
  if (!contextText) {
    return false;
  }
  const encodedContextText = JSON.stringify(
    escapeInternalRuntimeContextDelimiters(contextText),
  ).slice(1, -1);
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "assistant") {
      for (const phase of [undefined, "commentary", "final_answer"] as const) {
        const text = extractAssistantTextForPhase(message, { phase });
        if (!text) {
          continue;
        }
        const prepared = prepareAssistantTranscriptText(
          { ...message, phase, text: undefined, content: [{ type: "text", text }] },
          text,
        );
        if (prepared?.trim() && params.matchesAssistantText(prepared)) {
          return true;
        }
      }
    }
    const projection = readModelPromptProjection(message);
    if (projection) {
      const text = normalizeInboundTextNewlines(projection);
      if (text.includes(contextText) || text.includes(encodedContextText)) {
        return true;
      }
    }
    if (
      readRuntimeContextFragments(message).some(
        (fragment) =>
          fragment.kind === "conversation-data" &&
          normalizeInboundTextNewlines(fragment.text).includes(contextText),
      )
    ) {
      return true;
    }
  }
  return false;
}
