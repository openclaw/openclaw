import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatInputDraft, HumanMention } from "../../lib/chat/chat-types.ts";
import { nativeHistoryMessageSourceId } from "../../lib/chat/history-message-identity.ts";
import { readHumanMentions, updateHumanMentions } from "../../lib/chat/human-mentions.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { projectChatFields } from "./chat-field-projection.ts";

const CHAT_INPUT_HISTORY_LIMIT = 100;

type ChatLocalInputHistoryEntry = {
  text: string;
  ts: number;
};

export function captureChatInputDraft(
  chatMessage: string,
  chatMentions?: readonly HumanMention[],
): ChatInputDraft {
  return { chatMessage, chatMentions: readHumanMentions(chatMessage, chatMentions) };
}

type ChatInputRecall = {
  sessionKey: string;
  sessionId?: string | null;
  items: Array<string | { messageId: string | null }>;
  index: number;
  draft: ChatInputDraft;
  pending?: {
    input: ChatInputHistoryKeyInput;
    request?: Promise<boolean>;
    error?: string | null;
    clearError?: () => void;
    resume?: () => void;
  };
};

export type ChatDraftWithRecall = ChatInputDraft & {
  sessionKey: string;
  chatInputRecall?: ChatInputRecall;
};

export type ChatInputHistoryState = ChatDraftWithRecall & {
  connected: boolean;
  lastError?: string | null;
  currentSessionId?: string | null;
  chatLoading: boolean;
  chatMessages: unknown[];
  chatLocalInputHistoryBySession: Record<string, ChatLocalInputHistoryEntry[]>;
};

export function activeChatInputRecall(state: ChatDraftWithRecall) {
  const recall = state.chatInputRecall;
  const text = recall?.index === -1 ? recall.draft.chatMessage : recall?.items[recall.index];
  return recall?.sessionKey === state.sessionKey && text === state.chatMessage ? recall : undefined;
}

export function chatDraftForPersistence(state: ChatDraftWithRecall): ChatInputDraft {
  return activeChatInputRecall(state)?.draft ?? state;
}

export type ChatInputHistoryKeyInput = {
  key: "ArrowUp" | "ArrowDown";
  selectionStart: number;
  selectionEnd: number;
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
  state.chatInputRecall?.pending?.clearError?.();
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

function isCapped(message: unknown) {
  return asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.truncated === true;
}

export function hasCappedChatInput(messages: readonly unknown[] = []): boolean {
  let inputs = 0;
  for (let i = messages.length - 1; i >= 0 && inputs < CHAT_INPUT_HISTORY_LIMIT; i--) {
    const entry = asOptionalRecord(messages[i]);
    if (typeof entry?.role === "string" && entry.role.toLowerCase() === "user") {
      if (isCapped(entry) && nativeHistoryMessageSourceId(entry)) {
        return true;
      }
      inputs += 1;
    }
  }
  return false;
}

function collectChatInputHistory(state: ChatInputHistoryState): ChatInputRecall["items"] {
  const messages = state.chatMessages;
  const localEntries = state.chatLocalInputHistoryBySession[state.sessionKey] ?? [];
  const candidates: Array<{ input: ChatInputRecall["items"][number]; ts: number }> =
    localEntries.map(({ text, ts }) => ({ input: text, ts }));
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
    const truncated = isCapped(message);
    candidates.push({
      input: truncated ? { messageId: nativeHistoryMessageSourceId(message) } : text,
      ts: typeof entry.timestamp === "number" ? entry.timestamp : 0,
    });
    transcriptInputs += 1;
  }

  candidates.sort((a, b) => b.ts - a.ts);
  return [
    ...new Set(
      candidates.map(({ input }) =>
        typeof input === "string" ? input.replace(/\r\n?/g, "\n") : input,
      ),
    ),
  ];
}

export function handleChatInputHistoryKey(
  state: ChatInputHistoryState,
  input: ChatInputHistoryKeyInput,
  recovery?: {
    load: (messageId: string, sessionId: string | null | undefined) => Promise<string | null>;
    onError: () => () => void;
  },
): boolean | Promise<boolean> {
  const recall = activeChatInputRecall(state);
  state.chatInputRecall = recall;
  if (
    state.chatLoading ||
    input.selectionStart !== input.selectionEnd ||
    (input.selectionStart !== 0 &&
      (input.key === "ArrowUp" || input.selectionEnd !== state.chatMessage.length)) ||
    (!recall && input.key === "ArrowDown")
  ) {
    return false;
  }

  const up = input.key === "ArrowUp";
  if (recall?.pending?.request) {
    if (up) {
      return recall.pending.request;
    }
    recall.pending = undefined;
    if (recall.index === -1) {
      resetChatInputHistoryNavigation(state);
    }
    return true;
  }
  const round =
    recall ??
    projectChatFields<ChatInputRecall>(
      {
        sessionKey: state.sessionKey,
        sessionId: state.currentSessionId,
        items: collectChatInputHistory(state),
        index: -1,
        draft: captureChatInputDraft(state.chatMessage, state.chatMentions),
        pending: undefined,
      },
      ["pending"],
    );
  let index = round.index + (up ? 1 : -1);
  while (!state.connected && typeof round.items[index] === "object") {
    index += up ? 1 : -1;
  }
  if (index < 0) {
    Object.assign(state, round.draft);
    resetChatInputHistoryNavigation(state);
    return true;
  }
  const text = round.items[index];
  if (text === undefined) {
    return false;
  }
  const select = (message: string) => {
    round.pending?.clearError?.();
    round.pending = undefined;
    round.index = index;
    state.chatInputRecall = round;
    state.chatMessage = message;
    state.chatMentions = [];
    return true;
  };
  if (typeof text === "string") {
    return select(text);
  }
  if (!text.messageId || !recovery) {
    recovery?.onError();
    return false;
  }
  state.chatInputRecall = round;
  const pending = recovery
    .load(text.messageId, round.sessionId)
    .catch(() => null)
    .then((full) => {
      if (
        activeChatInputRecall(state) !== round ||
        state.currentSessionId !== round.sessionId ||
        round.pending?.request !== pending
      ) {
        return false;
      }
      if (full === null) {
        round.pending = undefined;
        if (!state.lastError) {
          const clearError = recovery.onError();
          round.pending = { input, error: state.lastError, clearError };
        }
        return false;
      }
      const normalized = full.replace(/\r\n?/g, "\n");
      round.items[index] = normalized;
      return select(normalized);
    });
  round.pending = { input, request: pending };
  return pending;
}
