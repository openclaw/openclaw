import {
  resolveFailedAssistantReplay,
  STREAM_ERROR_FALLBACK_TEXT,
} from "@openclaw/ai/internal/shared";
import type { AgentMessage } from "../agents/runtime/index.js";
import { buildHistoryContext, type HistoryEntry } from "../auto-reply/reply/history.js";
import { projectRecordedModelPrompt } from "../sessions/user-turn-transcript.message.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";

export type ConversationEntry = {
  role: "user" | "assistant" | "tool";
  entry: HistoryEntry;
  internalStreamError?: boolean;
};

export type ConversationToolCall = { id?: string; name: string; arguments: string };

export function renderConversationToolCall(call: ConversationToolCall): string {
  return `tool_call id=${call.id ?? ""} name=${call.name} arguments=${call.arguments}`;
}

// Placeholder user text for an image-only turn. The agent command requires a
// non-empty message even when the real payload is the attached image, so both
// the /v1/chat/completions and /v1/responses prompt builders substitute this
// for the active user turn. Keep it shared so the two endpoints stay in sync.
export const IMAGE_ONLY_USER_MESSAGE = "User sent image(s) with no text.";

/** Normalize content-array bodies and omit provenance-marked stream-error placeholders. */
function toPromptBody(entry: ConversationEntry): string | null {
  const raw = entry.entry.body;
  const body = typeof raw === "string" ? raw : (extractTextFromChatContent(raw) ?? "");
  return entry.role === "assistant" &&
    entry.internalStreamError === true &&
    body.trim() === STREAM_ERROR_FALLBACK_TEXT
    ? null
    : body;
}

export function buildAgentMessageFromConversationEntries(entries: ConversationEntry[]): string {
  // Prefer the last user/tool entry as "current message" so the agent responds to
  // the latest user input or tool output, not the assistant's previous message.
  let currentIndex = entries.findLastIndex(
    (entry) => entry?.role === "user" || entry?.role === "tool",
  );
  if (currentIndex < 0) {
    currentIndex = entries.length - 1;
  }

  const currentConversationEntry = entries[currentIndex];
  const currentEntry = currentConversationEntry?.entry;
  if (!currentConversationEntry || !currentEntry) {
    return "";
  }

  const historyLines: string[] = [];
  // Both HTTP adapters construct dense entries before selecting the current turn.
  for (let index = 0; index < currentIndex; index += 1) {
    const entry = entries[index]!;
    const body = toPromptBody(entry);
    if (body !== null) {
      historyLines.push(`${entry.entry.sender}: ${body}`);
    }
  }
  const currentBody = toPromptBody(currentConversationEntry);
  if (currentBody === null) {
    return "";
  }
  // A completed tool call still needs its identity when its output is empty.
  if (historyLines.length === 0 && currentConversationEntry.role !== "tool") {
    return currentBody;
  }

  return buildHistoryContext({
    historyText: historyLines.join("\n"),
    currentMessage: `${currentEntry.sender}: ${currentBody}`,
  });
}

export function resolveContinuedUserMessage(
  entries: ConversationEntry[],
  messages: readonly AgentMessage[],
): string | undefined {
  const history = messages.filter(
    (message) =>
      message.role === "user" || (message.role === "assistant" && message.stopReason !== "toolUse"),
  );
  const current = entries.at(-1)?.entry.body;
  let cursor = history.length;
  for (let i = entries.length - 2; i >= 0; i--) {
    const stored = history[--cursor];
    const previous = stored && projectRecordedModelPrompt(stored);
    const supplied = entries[i]!;
    const role = supplied.role === "tool" ? "user" : supplied.role;
    if (
      previous?.role !== role ||
      resolveFailedAssistantReplay(previous, { pairingAware: false }) !== "keep"
    ) {
      return undefined;
    }
    const text =
      previous.role === "assistant"
        ? extractAssistantPhaseText(previous)?.trim()
        : extractTextFromChatContent(previous.content, { normalizeText: (value) => value.trim() });
    if (supplied.role === "tool" || text !== supplied.entry.body) {
      return previous.role === "user" &&
        text === buildAgentMessageFromConversationEntries(entries.slice(0, i + 1))
        ? current
        : undefined;
    }
  }
  return current;
}
