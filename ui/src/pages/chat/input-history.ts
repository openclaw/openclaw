import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  readSessionMessageIdentity,
  sameTranscriptIdentity,
} from "../../../../packages/gateway-client/src/session-projection-message-identity.js";
import type { ChatInputDraft, HumanMention } from "../../lib/chat/chat-types.ts";
import { nativeHistoryMessageSourceId } from "../../lib/chat/history-message-identity.ts";
import { readHumanMentions, updateHumanMentions } from "../../lib/chat/human-mentions.ts";
import { extractText } from "../../lib/chat/message-extract.ts";

export const CHAT_INPUT_HISTORY_LIMIT = 100;

type ChatLocalInputHistoryEntry = {
  text: string;
  ts: number;
  canRecall?: () => boolean;
};

export function captureChatInputDraft(
  chatMessage: string,
  chatMentions?: readonly HumanMention[],
): ChatInputDraft {
  return { chatMessage, chatMentions: readHumanMentions(chatMessage, chatMentions) };
}

export type ChatInputRecall = {
  canRecall?: (state: ChatDraftWithRecall) => boolean;
  firstMessage?: unknown;
  sessionKey: string;
  sessionId?: string | null;
  items: Array<string | { messageId: string | null }>;
  index: number;
  draft: ChatInputDraft;
  pending?: { controller: AbortController; result: Promise<boolean>; current(): boolean };
};

export function recallPrefixEnd(state: ChatInputHistoryState, round: ChatInputRecall): number {
  const { chatMessages: rows, currentSessionId } = state;
  const reference = rows.indexOf(round.firstMessage);
  if (reference >= 0 || !currentSessionId?.trim()) {
    return reference;
  }
  const source = readSessionMessageIdentity(round.firstMessage);
  // A separately hydrated row needs a durable identity, never just a sequence number.
  return (source?.isImported ? source.externalSource : source?.id)
    ? rows.findIndex((row) => sameTranscriptIdentity(source, readSessionMessageIdentity(row)))
    : -1;
}

type HistoryItem = ChatInputRecall["items"][number];

export type ChatDraftWithRecall = ChatInputDraft & {
  sessionKey: string;
  chatInputRecall?: ChatInputRecall;
};

export type ChatInputHistoryState = ChatDraftWithRecall & {
  connected: boolean;
  connectionEpoch?: number;
  currentSessionId?: string | null;
  chatLoading: boolean;
  chatMessages: unknown[];
  chatLocalInputHistoryBySession: Record<string, ChatLocalInputHistoryEntry[]>;
};

export function activeChatInputRecall(state: ChatDraftWithRecall) {
  const recall = state.chatInputRecall;
  const text = recall?.index === -1 ? recall.draft.chatMessage : recall?.items[recall.index];
  return recall?.sessionKey === state.sessionKey &&
    text === state.chatMessage &&
    recall.canRecall?.(state) !== false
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
  modified?: boolean;
};

export function recordNonTranscriptInputHistory(
  state: ChatInputHistoryState,
  text: string,
  recovery?: { sessionKey: string; canRecall: () => boolean },
) {
  const trimmed = text.trim();
  if (!trimmed) {
    return;
  }
  const key = recovery?.sessionKey ?? state.sessionKey;
  const sessionEntries = state.chatLocalInputHistoryBySession[key] ?? [];
  if (!recovery && sessionEntries[0]?.text === trimmed && !sessionEntries[0].canRecall) {
    return;
  }
  state.chatLocalInputHistoryBySession[key] = [
    { text: trimmed, ts: Date.now(), ...(recovery && { canRecall: recovery.canRecall }) },
    ...sessionEntries,
  ].slice(0, CHAT_INPUT_HISTORY_LIMIT);
}

export function resetChatInputHistoryNavigation(state: ChatDraftWithRecall) {
  state.chatInputRecall?.pending?.controller.abort();
  state.chatInputRecall = undefined;
}

export function cancelChatInputRecall(state: ChatInputHistoryState) {
  const recall = activeChatInputRecall(state);
  if (recall && (recall.sessionId ?? null) === (state.currentSessionId ?? null)) {
    Object.assign(state, recall.draft);
  }
  resetChatInputHistoryNavigation(state);
}

export function clearSubmittedChatInput(state: ChatDraftWithRecall) {
  const recall = activeChatInputRecall(state);
  const previousRecall = recall && recall.index >= 0 ? recall : undefined;
  Object.assign(state, previousRecall?.draft ?? { chatMessage: "", chatMentions: [] });
  resetChatInputHistoryNavigation(state);
  return previousRecall;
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

export function userInput(message: unknown): HistoryItem | undefined {
  const entry = asOptionalRecord(message);
  if (typeof entry?.role !== "string" || entry.role.toLowerCase() !== "user") {
    return undefined;
  }
  const text = extractText(message);
  if (!text?.trim()) {
    return undefined;
  }
  return asOptionalRecord(entry["__openclaw"])?.truncated === true
    ? { messageId: nativeHistoryMessageSourceId(message) }
    : text.replace(/\r\n?/g, "\n");
}

export function inputIdentity(item: HistoryItem) {
  return typeof item === "string" ? "text:" + item : "id:" + item.messageId;
}

function collectChatInputHistory(state: ChatInputHistoryState) {
  const local = (state.chatLocalInputHistoryBySession[state.sessionKey] ?? []).filter(
    (entry) => entry.canRecall?.() !== false,
  );
  const scoped = local.flatMap((entry) => entry.canRecall ?? []);
  const candidates: { input: HistoryItem; ts: number }[] = local.map(({ text, ts }) => ({
    input: text.replace(/\r\n?/g, "\n"),
    ts,
  }));
  const seen = new Set<string>();
  const distinct = (input: HistoryItem) => {
    const id = inputIdentity(input);
    if (seen.has(id)) {
      return false;
    }
    seen.add(id);
    return true;
  };
  let complete = 0;
  for (let i = state.chatMessages.length - 1; i >= 0 && complete < CHAT_INPUT_HISTORY_LIMIT; i--) {
    const msg = asOptionalRecord(state.chatMessages[i]);
    const input = userInput(msg);
    if (input !== undefined && distinct(input)) {
      if (typeof input === "string") {
        complete++;
      }
      candidates.push({ input, ts: typeof msg?.timestamp === "number" ? msg.timestamp : 0 });
    }
  }
  seen.clear();
  return {
    items: candidates
      .toSorted((a, b) => b.ts - a.ts)
      .map(({ input }) => input)
      .filter(distinct),
    // A pane handoff can copy this round, but it does not transfer the source's local history.
    ...(scoped.length
      ? {
          canRecall: (target: ChatDraftWithRecall) =>
            target === state && scoped.every((current) => current()),
        }
      : {}),
  };
}

export function selectChatInput(
  state: ChatInputHistoryState,
  round: ChatInputRecall,
  index: number,
  text: string,
) {
  round.items[index] = text;
  round.index = index;
  state.chatInputRecall = round;
  state.chatMessage = text;
  state.chatMentions = [];
  return true;
}

export function handleChatInputHistoryKey(
  state: ChatInputHistoryState,
  input: ChatInputHistoryKeyInput,
  read?: (round: ChatInputRecall, index: number) => Promise<boolean> | null,
  canRecall = !state.chatLoading,
): boolean | Promise<boolean> {
  const recall = activeChatInputRecall(state);
  if (recall !== state.chatInputRecall) {
    resetChatInputHistoryNavigation(state);
  }
  const up = input.key === "ArrowUp";
  const pending = recall?.pending;
  if (!up && pending) {
    pending.controller.abort();
    recall.pending = undefined;
  }
  if (
    !canRecall ||
    input.modified ||
    input.selectionStart !== input.selectionEnd ||
    (input.selectionStart !== 0 && (up || input.selectionEnd !== state.chatMessage.length)) ||
    (!up && !recall)
  ) {
    return false;
  }
  if (up && pending) {
    if (pending.current()) {
      return pending.result;
    }
    pending.controller.abort();
  }
  const round = recall ?? {
    sessionKey: state.sessionKey,
    sessionId: state.currentSessionId,
    firstMessage: state.chatMessages[0],
    ...collectChatInputHistory(state),
    index: -1,
    draft: captureChatInputDraft(state.chatMessage, state.chatMentions),
  };
  let index = round.index + (up ? 1 : -1);
  if (!up || !state.connected) {
    while (typeof round.items[index] === "object") {
      index += up ? 1 : -1;
    }
  }
  if (index < 0) {
    Object.assign(state, round.draft);
    resetChatInputHistoryNavigation(state);
    return true;
  }
  // An offline pass may have skipped references without selecting a full prompt.
  if (
    up &&
    index >= CHAT_INPUT_HISTORY_LIMIT &&
    round.items.slice(0, index).filter((item) => typeof item === "string").length >=
      CHAT_INPUT_HISTORY_LIMIT
  ) {
    return false;
  }
  const item = round.items[index];
  if (typeof item === "string") {
    return selectChatInput(state, round, index, item);
  }
  if (!read) {
    return false;
  }
  state.chatInputRecall = round;
  const result = read(round, index);
  if (!result && round.index === -1) {
    resetChatInputHistoryNavigation(state);
  }
  return result ?? false;
}
