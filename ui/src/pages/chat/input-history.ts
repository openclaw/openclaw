import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { HumanMention } from "../../lib/chat/chat-types.ts";
import { nativeHistoryMessageSourceId } from "../../lib/chat/history-message-identity.ts";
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
  items: Array<string | { messageId: string | null }>;
  index: number;
  draft: ChatInputDraft;
  pending?: Promise<boolean>;
};

export type ChatDraftWithRecall = ChatInputDraft & {
  sessionKey: string;
  chatInputRecall?: ChatInputRecall;
};

export type ChatInputHistoryState = ChatDraftWithRecall & {
  connected: boolean;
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
  state.chatInputRecall = undefined;
}

/** Restores the unsent draft a recall round covered, then ends that round. */
export function restoreChatInputRecallDraft(
  state: ChatDraftWithRecall & { composerDraftChanged?: () => void },
): void {
  const recall = activeChatInputRecall(state);
  if (!recall) {
    return;
  }
  state.chatMessage = recall.draft.chatMessage;
  state.chatMentions = recall.draft.chatMentions;
  state.chatInputRecall = undefined;
  state.composerDraftChanged?.();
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

function collectChatInputHistory(state: ChatInputHistoryState): ChatInputRecall["items"] {
  // Snapshot once per navigation round so incoming chat events don't shift arrow-key traversal order.
  const messages = state.chatMessages;
  const localEntries = state.chatLocalInputHistoryBySession[state.sessionKey] ?? [];
  // Assistant/tool activity must not evict the user inputs it answered.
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
    const truncated =
      asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.truncated === true;
    candidates.push({
      input: truncated ? { messageId: nativeHistoryMessageSourceId(message) } : text,
      ts: typeof entry.timestamp === "number" ? entry.timestamp : 0,
    });
    transcriptInputs += 1;
  }

  candidates.sort((a, b) => b.ts - a.ts);
  // Recalled drafts use textarea line endings, so reading the field back is not an edit.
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
    onError: () => void;
  },
): boolean | Promise<boolean> {
  // Programmatic draft updates can bypass handleChatDraftChange(); if the current
  // draft no longer matches the active recalled item, drop back to editing mode.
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
  if (recall?.pending) {
    if (up) {
      return recall.pending;
    }
    recall.pending = undefined;
    if (recall.index === -1) {
      resetChatInputHistoryNavigation(state);
    }
    return true;
  }
  const round: ChatInputRecall = recall ?? {
    sessionKey: state.sessionKey,
    sessionId: state.currentSessionId,
    items: collectChatInputHistory(state),
    index: -1,
    draft: { chatMessage: state.chatMessage, chatMentions: state.chatMentions },
  };
  let index = round.index + (up ? 1 : -1);
  while (!state.connected && typeof round.items[index] === "object") {
    index += up ? 1 : -1;
  }
  if (index < 0) {
    Object.assign(state, round.draft);
    resetChatInputHistoryNavigation(state);
  } else {
    const text = round.items[index];
    if (text === undefined) {
      return false;
    }
    if (typeof text !== "string") {
      if (!text.messageId || !recovery) {
        recovery?.onError();
        return false;
      }
      state.chatInputRecall = round;
      const messageId = text.messageId;
      const isCurrent = (): boolean =>
        activeChatInputRecall(state) === round &&
        state.currentSessionId === round.sessionId &&
        round.pending === pending;
      const pending = recovery.load(messageId, round.sessionId).then(
        (full) => {
          if (!isCurrent()) {
            return false;
          }
          round.pending = undefined;
          if (full === null) {
            recovery.onError();
            return false;
          }
          const normalized = full.replace(/\r\n?/g, "\n");
          round.items[index] = normalized;
          round.index = index;
          state.chatMessage = normalized;
          state.chatMentions = [];
          return true;
        },
        () => {
          if (isCurrent()) {
            round.pending = undefined;
            recovery.onError();
          }
          return false;
        },
      );
      round.pending = pending;
      return pending;
    }
    round.index = index;
    state.chatInputRecall = round;
    state.chatMessage = text;
    state.chatMentions = [];
  }
  return true;
}
