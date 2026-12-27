import { STREAM_ERROR_FALLBACK_TEXT } from "@openclaw/ai/internal/shared";
import { resolveEmbeddedSessionContextLimits } from "../agents/embedded-agent-runner/run/session-context-limits.js";
import { buildHistoryContext, type HistoryEntry } from "../auto-reply/reply/history.js";
import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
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

export async function resolveContinuedUserMessage(
  entries: ConversationEntry[],
  target: SessionTranscriptRuntimeTarget,
  cfg: OpenClawConfig,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { SessionManager } = await import("../agents/sessions/session-manager.js");
  const { getHistoryLimitFromSessionKey, limitHistoryTurns } =
    await import("../agents/embedded-agent-runner/history.js");
  const session = await SessionManager.openModelContextAsync(target, {
    limits: resolveEmbeddedSessionContextLimits({}),
    signal,
  });
  const history = limitHistoryTurns(
    session.buildSessionContext().messages,
    getHistoryLimitFromSessionKey(target.sessionKey, cfg),
  ).filter(
    (message) =>
      message.role === "user" || (message.role === "assistant" && message.stopReason !== "toolUse"),
  );
  const current = entries.at(-1)?.entry.body;
  let cursor = history.length;
  for (let i = entries.length - 2; i >= 0; i--) {
    const previous = history[--cursor];
    const supplied = entries[i]!;
    const role = supplied.role === "tool" ? "user" : supplied.role;
    if (previous?.role !== role) {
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
