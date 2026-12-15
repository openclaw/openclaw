import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { HumanMention } from "../../lib/chat/chat-types.ts";
import { nativeHistoryMessageSourceId } from "../../lib/chat/history-message-identity.ts";
import { updateHumanMentions } from "../../lib/chat/human-mentions.ts";
import { extractText } from "../../lib/chat/message-extract.ts";

export const CHAT_INPUT_HISTORY_LIMIT = 100;

type ChatLocalInputHistoryEntry = {
  text: string;
  ts: number;
};

export type ChatInputHistoryState = {
  sessionKey: string;
  chatLoading: boolean;
  connected?: boolean;
  currentSessionId?: string | null;
  connectionEpoch?: number;
  chatError?: string | null;
  lastError?: string | null;
  recallError?: string;
  chatMessage: string;
  chatMentions?: readonly HumanMention[];
  chatMessages: unknown[];
  chatLocalInputHistoryBySession: Record<string, ChatLocalInputHistoryEntry[]>;
  chatInputHistory?: ChatInputHistoryRound;
};

export type ChatInputHistoryKeyInput = {
  key: "ArrowUp" | "ArrowDown";
  selectionStart: number;
  selectionEnd: number;
  modified?: boolean;
};

// A deferred Up consumes the key synchronously; null leaves it to the browser.
export type ChatInputHistoryKeyResult = "up" | "down" | null | Promise<"up" | null>;

type Prompt = string | { messageId: string | null };
export type ChatInputHistoryRound = {
  pending?: { controller: AbortController; result: Promise<"up" | null>; current(): boolean };
  sessionKey: string;
  items: Prompt[];
  index: number;
  firstMessage: unknown;
  draft: string;
  mentions?: readonly HumanMention[];
  // The paging owner retains its cursor and request; local navigation can only
  // continue it or withdraw the pending Up.
  older?: {
    current(): boolean;
    hasMore(): boolean;
    read(
      consume: typeof import("./input-history-older.ts").recallOlderInput,
      signal: AbortSignal,
      current: () => boolean,
    ): Promise<"up" | null>;
  };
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

function ownsDraft(state: ChatInputHistoryState, round: ChatInputHistoryRound) {
  return (
    state.sessionKey === round.sessionKey &&
    state.chatMessage === (round.items[round.index] ?? round.draft)
  );
}

export function resetChatInputHistoryNavigation(state: ChatInputHistoryState) {
  state.chatInputHistory?.pending?.controller.abort();
  state.chatInputHistory = undefined;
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

// Older rows must not displace a draft or shift the order of an active traversal.
function beginRound(state: ChatInputHistoryState): ChatInputHistoryRound {
  const messages = state.chatMessages;
  const candidates: { text: Prompt; ts: number }[] = [
    ...(state.chatLocalInputHistoryBySession[state.sessionKey] ?? []),
  ];
  const users = new Set<Prompt>();
  for (let i = messages.length - 1; i >= 0 && users.size < CHAT_INPUT_HISTORY_LIMIT; i--) {
    const entry = asOptionalRecord(messages[i]);
    const text = userInput(entry);
    if (text && !users.has(text)) {
      users.add(text);
      candidates.push({ text, ts: typeof entry?.timestamp === "number" ? entry.timestamp : 0 });
    }
  }
  candidates.sort((a, b) => b.ts - a.ts);
  return {
    sessionKey: state.sessionKey,
    items: [...new Set(candidates.map(({ text }) => text))].slice(0, CHAT_INPUT_HISTORY_LIMIT),
    index: -1,
    firstMessage: messages[0],
    draft: state.chatMessage,
    mentions: state.chatMentions,
  };
}

export function userInput(entry: ReturnType<typeof asOptionalRecord>) {
  const text =
    typeof entry?.role === "string" && entry.role.toLowerCase() === "user"
      ? extractText(entry)
      : undefined;
  if (!text?.trim()) {
    return undefined;
  }
  return asOptionalRecord(entry?.["__openclaw"])?.truncated === true
    ? { messageId: nativeHistoryMessageSourceId(entry) }
    : text.replace(/\r\n?/g, "\n");
}

export function selectChatInput(
  state: ChatInputHistoryState,
  round: ChatInputHistoryRound,
  index: number,
  text: string,
): "up" {
  round.items[index] = text;
  round.index = index;
  state.chatMessage = text;
  state.chatMentions = [];
  return "up";
}

export function handleChatInputHistoryKey(
  state: ChatInputHistoryState,
  input: ChatInputHistoryKeyInput,
  read?: (round: ChatInputHistoryRound, index: number) => Promise<"up" | null> | null,
): ChatInputHistoryKeyResult {
  let round = state.chatInputHistory;
  if (
    round &&
    ((round.index < 0 && !round.pending && !round.older?.hasMore()) || !ownsDraft(state, round))
  ) {
    resetChatInputHistoryNavigation(state);
    round = undefined;
  }
  if (state.chatLoading) {
    return null;
  }
  const up = input.key === "ArrowUp";
  if (!up) {
    // A native caret move also withdraws the pending Up.
    round?.pending?.controller.abort();
    if (round) round.pending = undefined;
    if (!round || round.index === -1) {
      resetChatInputHistoryNavigation(state);
      return null;
    }
  }
  if (
    input.modified ||
    input.selectionStart !== input.selectionEnd ||
    (input.selectionStart !== 0 && (up || input.selectionEnd !== state.chatMessage.length))
  ) {
    return null;
  }
  if (round?.pending && up) {
    if (round.pending.current()) return round.pending.result;
    round.pending.controller.abort();
  }
  const active = (state.chatInputHistory ??= beginRound(state));
  const { items, index } = active;
  let nextIndex = index + (up ? 1 : -1);
  if (!up) {
    let next = items[nextIndex];
    while (typeof next === "object") {
      next = items[--nextIndex];
    }
    active.index = nextIndex;
    state.chatMessage = next ?? active.draft;
    state.chatMentions = nextIndex === -1 ? active.mentions : [];
    if (nextIndex === -1) {
      resetChatInputHistoryNavigation(state);
    }
    return "down";
  }
  while (!state.connected && typeof items[nextIndex] === "object") {
    nextIndex++;
  }
  const item = items[nextIndex];
  if (typeof item === "string") return selectChatInput(state, active, nextIndex, item);
  if (item || items.length < CHAT_INPUT_HISTORY_LIMIT) {
    const pending = read?.(active, nextIndex);
    if (pending) return pending;
  }
  if (index === -1) {
    resetChatInputHistoryNavigation(state);
  }
  return null;
}
