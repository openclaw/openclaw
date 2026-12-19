import { STREAM_ERROR_FALLBACK_TEXT } from "@openclaw/ai/internal/shared";
import { buildHistoryContext, type HistoryEntry } from "../auto-reply/reply/history.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";

export type ConversationEntry = {
  role: "user" | "assistant" | "tool";
  entry: HistoryEntry;
  internalStreamError?: boolean;
};

export type ConversationToolCall = { id?: string; name: string; arguments: string };

export function renderConversationToolCall(call: ConversationToolCall): string {
  return `tool_call id=${call.id ?? ""} name=${call.name} arguments=${call.arguments}`;
}

export const IMAGE_ONLY_USER_MESSAGE = "User sent image(s) with no text.";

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
  if (historyLines.length === 0 && currentConversationEntry.role !== "tool") {
    return currentBody;
  }

  return buildHistoryContext({
    historyText: historyLines.join("\n"),
    currentMessage: `${currentEntry.sender}: ${currentBody}`,
  });
}
