import type { HumanMention } from "../../lib/chat/chat-types.ts";
import { updateHumanMentions } from "../../lib/chat/human-mentions.ts";
import { extractText } from "../../lib/chat/message-extract.ts";

const CHAT_INPUT_HISTORY_LIMIT = 100;

type ChatLocalInputHistoryEntry = {
  text: string;
  ts: number;
};

type ChatInputDraft = {
  chatMessage: string;
  chatMentions?: readonly HumanMention[];
};

type ChatInputRecall = {
  sessionKey: string;
  sessionId?: string | null;
  items: string[];
  index: number;
  draft: ChatInputDraft;
};

export type ChatDraftWithRecall = ChatInputDraft & {
  sessionKey: string;
  chatInputRecall?: ChatInputRecall;
};

export type ChatInputHistoryState = ChatDraftWithRecall & {
  currentSessionId?: string | null;
  chatLoading: boolean;
  chatMessages: unknown[];
  chatLocalInputHistoryBySession: Record<string, ChatLocalInputHistoryEntry[]>;
};

export function activeChatInputRecall(state: ChatDraftWithRecall) {
  const recall = state.chatInputRecall;
  return recall?.sessionKey === state.sessionKey && recall.items[recall.index] === state.chatMessage
    ? recall
    : undefined;
}

export function chatDraftForPersistence(state: ChatDraftWithRecall): ChatInputDraft {
  return activeChatInputRecall(state)?.draft ?? state;
}

export type ChatInputHistoryKeyInput = {
  key: "ArrowUp" | "ArrowDown";
  selectionStart: number;
  selectionEnd: number;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  isComposing: boolean;
  keyCode: number;
};

export type ChatInputHistoryKeyResult = {
  handled: boolean;
  preventDefault: boolean;
  restoreCaret: "up" | "down" | null;
};

export function recordNonTranscriptInputHistory(state: ChatInputHistoryState, text: string) {
  const trimmed = text.trim();
  if (!trimmed) {
    return;
  }
  const sessionEntries = state.chatLocalInputHistoryBySession[state.sessionKey] ?? [];
  if (sessionEntries[0]?.text === trimmed) {
    return;
  }
  state.chatLocalInputHistoryBySession[state.sessionKey] = [
    { text: trimmed, ts: Date.now() },
    ...sessionEntries,
  ].slice(0, CHAT_INPUT_HISTORY_LIMIT);
}

export function resetChatInputHistoryNavigation(state: ChatDraftWithRecall) {
  state.chatInputRecall = undefined;
}

export function handleChatDraftChange(
  state: ChatInputHistoryState,
  next: string,
  mentions?: readonly HumanMention[],
) {
  state.chatMentions = mentions ?? updateHumanMentions(state.chatMessage, next, state.chatMentions);
  state.chatMessage = next;
  resetChatInputHistoryNavigation(state);
}

function collectChatInputHistory(state: ChatInputHistoryState): string[] {
  // Snapshot once per navigation round so incoming chat events don't shift arrow-key traversal order.
  const messages = state.chatMessages;
  const localEntries = state.chatLocalInputHistoryBySession[state.sessionKey] ?? [];
  // Assistant/tool activity must not evict the user inputs it answered.
  const candidates: Array<{ text: string; ts: number }> = [...localEntries];
  let transcriptInputs = 0;
  for (let i = messages.length - 1; i >= 0 && transcriptInputs < CHAT_INPUT_HISTORY_LIMIT; i--) {
    const message = messages[i];
    if (!message || typeof message !== "object") {
      continue;
    }
    const entry = message as { role?: unknown; timestamp?: unknown };
    const role = typeof entry.role === "string" ? entry.role.toLowerCase() : "";
    if (role !== "user") {
      continue;
    }
    const text = extractText(message);
    if (!text || !text.trim()) {
      continue;
    }
    candidates.push({ text, ts: typeof entry.timestamp === "number" ? entry.timestamp : 0 });
    transcriptInputs += 1;
  }

  candidates.sort((a, b) => b.ts - a.ts);
  // Recalled drafts use textarea line endings, so reading the field back is not an edit.
  return [...new Set(candidates.map(({ text }) => text.replace(/\r\n?/g, "\n")))];
}

export function handleChatInputHistoryKey(
  state: ChatInputHistoryState,
  input: ChatInputHistoryKeyInput,
): ChatInputHistoryKeyResult {
  // Programmatic draft updates can bypass handleChatDraftChange(); if the current
  // draft no longer matches the active recalled item, drop back to editing mode.
  const recall = activeChatInputRecall(state);
  state.chatInputRecall = recall;
  if (
    state.chatLoading ||
    input.altKey ||
    input.ctrlKey ||
    input.metaKey ||
    input.shiftKey ||
    input.isComposing ||
    input.keyCode === 229 ||
    input.selectionStart !== input.selectionEnd ||
    (input.selectionStart !== 0 &&
      (input.key === "ArrowUp" || input.selectionEnd !== state.chatMessage.length)) ||
    (!recall && input.key === "ArrowDown")
  ) {
    return { handled: false, preventDefault: false, restoreCaret: null };
  }

  const up = input.key === "ArrowUp";
  const round = recall ?? {
    sessionKey: state.sessionKey,
    sessionId: state.currentSessionId,
    items: collectChatInputHistory(state),
    index: -1,
    draft: { chatMessage: state.chatMessage, chatMentions: state.chatMentions },
  };
  const index = round.index + (up ? 1 : -1);
  if (index < 0) {
    Object.assign(state, round.draft);
    resetChatInputHistoryNavigation(state);
  } else {
    const text = round.items[index];
    if (text === undefined) {
      return { handled: false, preventDefault: false, restoreCaret: null };
    }
    round.index = index;
    state.chatInputRecall = round;
    state.chatMessage = text;
    state.chatMentions = [];
  }
  return { handled: true, preventDefault: true, restoreCaret: up ? "up" : "down" };
}
