import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createTranscriptModelProjector,
  projectTranscriptForModel,
  type TranscriptModelOptions,
} from "openclaw/plugin-sdk/agent-harness-session-runtime";

const CODEX_TRANSCRIPT_MODEL: TranscriptModelOptions = { stoppedPartials: "omit" };

/** A spoken-only reply has no visible text, so the model reads the words it spoke. */
function withSpokenText(message: AgentMessage): AgentMessage {
  const text = message.role === "assistant" && message.openclawDelivery?.tts?.text?.trim();
  return text &&
    !message.content.some(
      (part) => part.type === "toolCall" || (part.type === "text" && part.text.trim()),
    )
    ? { ...message, content: [...message.content, { type: "text", text }] }
    : message;
}

/** Transcript rows Codex may show the model, classified by the shared transcript owner. */
export function projectCodexModelHistory(
  messages: readonly AgentMessage[],
  currentTurn?: unknown,
): AgentMessage[] {
  return Array.from(
    projectTranscriptForModel(messages, currentTurn, CODEX_TRANSCRIPT_MODEL),
    withSpokenText,
  );
}

export function createCodexModelHistoryProjector(emit: (message: AgentMessage) => void) {
  return createTranscriptModelProjector<AgentMessage>(
    (message) => emit(withSpokenText(message)),
    CODEX_TRANSCRIPT_MODEL,
  );
}
