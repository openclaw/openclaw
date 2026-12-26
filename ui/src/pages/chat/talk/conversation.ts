import { commonPrefixLength } from "@openclaw/normalization-core/string-normalization";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  carryTalkPlacements,
  endedTalkPlacements,
  MAX_CONVERSATION_ENTRIES,
} from "./conversation-state.ts";
import type {
  RealtimeTalkConversationEntry,
  RealtimeTalkConversationRole,
  RealtimeTalkConversationState,
} from "./conversation-state.ts";
import type { RealtimeTalkTranscript, RealtimeTalkTranscriptOrder } from "./shared.ts";

type RealtimeTalkTranscriptUpdate = RealtimeTalkTranscript & {
  nowMs?: number;
  pendingCall?: symbol;
  afterMessageId?: string | null;
};

const MAX_CONVERSATION_ENTRY_CHARS = 8_000;
const CONVERSATION_ENTRY_PREFIX_CHARS = 256;
const CONVERSATION_ENTRY_TRUNCATION_MARKER = "\n…\n";
const USER_FINAL_REWRITE_GRACE_MS = 1_500;

// A Duplex final can arrive after another call has reused its item ID.
export function bindEndedTalkPlacement(
  state: RealtimeTalkConversationState,
  sessionKey: string,
  pendingCall: symbol,
  itemId: string,
  transcriptId: string,
) {
  const ended = endedTalkPlacements(state.entries, sessionKey);
  if (!ended) {
    return undefined;
  }
  const index = ended.findIndex(
    (row) => row.pendingCall === pendingCall && row.id === `item-${itemId}`,
  );
  if (index === -1) {
    return undefined;
  }
  const rows = ended.with(index, { ...ended[index]!, pendingCall: undefined, transcriptId });
  return carryTalkPlacements(state, { ...state, entries: state.entries.slice() }, rows);
}

export function updateRealtimeTalkConversation(
  state: RealtimeTalkConversationState,
  update: RealtimeTalkTranscriptUpdate,
): RealtimeTalkConversationState {
  if (
    update.itemId === undefined &&
    update.transcriptId &&
    state.entries.some((entry) => !entry.isStreaming && entry.transcriptId === update.transcriptId)
  ) {
    return state;
  }
  const applied = applyRealtimeTalkTranscript(state, update);
  let next = applied;
  if (applied !== state) {
    const known = new Set(state.entries.map((entry) => entry.id));
    const entries = applied.entries.slice();
    let following: RealtimeTalkConversationEntry | undefined;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (known.has(entry.id)) {
        following = entry;
      } else {
        const afterMessageId = following ? following.afterMessageId : update.afterMessageId;
        entries[index] = { ...entry, afterMessageId };
      }
    }
    next = { ...applied, entries };
  }
  if (!update.transcriptId || next === state) {
    return next;
  }
  const entryIndex =
    update.itemId !== undefined
      ? next.entries.findIndex((entry) => entry.id === `item-${update.itemId}`)
      : next.entries.findLastIndex((entry) => entry.role === update.role);
  if (entryIndex < 0) {
    return next;
  }
  const entries = next.entries.slice();
  entries[entryIndex] = { ...entries[entryIndex]!, transcriptId: update.transcriptId };
  return { ...next, entries };
}

function applyRealtimeTalkTranscript(
  state: RealtimeTalkConversationState,
  update: RealtimeTalkTranscriptUpdate,
): RealtimeTalkConversationState {
  const text = update.text;
  if (update.final ? text.trim() === "" : text === "") {
    // An interrupted output can end with a whitespace-only snapshot. Keep
    // what was heard, but never append the next answer to the abandoned turn.
    if (
      update.final &&
      update.itemId === undefined &&
      update.textMode === "snapshot" &&
      update.role === "assistant"
    ) {
      return finishRealtimeConversationEntry(state, "assistant");
    }
    if (update.final && update.itemId !== undefined && update.textMode === "snapshot") {
      const id = `item-${update.itemId}`;
      const entries = state.entries.filter(
        (entry) => entry.id !== id || (!entry.isStreaming && !entry.pendingCall),
      );
      if (entries.length !== state.entries.length) {
        return { ...state, entries };
      }
    }
    return state;
  }
  if (update.itemId !== undefined) {
    const id = `item-${update.itemId}`;
    const index = state.entries.findIndex((entry) => entry.id === id);
    const previous = state.entries[index];
    const entry = {
      id,
      role: update.role,
      order: update.order ?? previous?.order,
      text: boundRealtimeConversationText(
        update.final || update.textMode === "snapshot" ? text : (previous?.text ?? "") + text,
      ),
      isStreaming: !update.final,
      pendingCall: update.final ? undefined : update.pendingCall,
      afterMessageId: previous?.afterMessageId,
    };
    // Only place new captions. Moving an existing item to the tail on each
    // delta lets an unfinished reply and an interruption swap positions.
    if (previous) {
      return { ...state, entries: state.entries.with(index, entry) };
    }
    const order = entry.order ?? Infinity;
    const before = state.entries.findIndex((candidate) => (candidate.order ?? Infinity) > order);
    const entries = state.entries.slice();
    entries.splice(before < 0 ? entries.length : before, 0, entry);
    return { ...state, entries: entries.slice(-MAX_CONVERSATION_ENTRIES) };
  }
  const nowMs = update.nowMs ?? Date.now();
  if (update.textMode === "verbatim" || update.textMode === "snapshot") {
    return upsertRealtimeConversationEntry(
      state,
      update.role,
      update.role === "user" ? state.userEntryId : state.assistantEntryId,
      text,
      update.final,
      update.textMode,
    );
  }
  if (update.role === "assistant") {
    const preparedState = finishRealtimeConversationEntry(state, "user", nowMs);
    return upsertRealtimeConversationEntry(
      preparedState,
      update.role,
      preparedState.assistantEntryId,
      text,
      update.final,
    );
  }
  const entryId = state.userEntryId;
  const shouldStartNewUserEntry =
    entryId !== null && shouldStartNewRealtimeUserEntry(state, entryId, text, update.final, nowMs);
  const assistantClosedState =
    entryId === null || shouldStartNewUserEntry
      ? finishRealtimeConversationEntry(state, "assistant", nowMs)
      : state;
  const nextState = shouldStartNewUserEntry
    ? {
        ...finishRealtimeConversationEntry(assistantClosedState, "user", nowMs),
        userEntryId: null,
        userEntryAwaitingFinalStartedAtMs: null,
      }
    : assistantClosedState;
  return upsertRealtimeConversationEntry(
    nextState,
    update.role,
    shouldStartNewUserEntry ? null : entryId,
    text,
    update.final,
  );
}

export function orderRealtimeTalkConversation(
  state: RealtimeTalkConversationState,
  orders: ReadonlyArray<RealtimeTalkTranscriptOrder> = [],
): RealtimeTalkConversationState {
  const byId = new Map(orders.map(({ itemId, ...update }) => [`item-${itemId}`, update]));
  const visible = state.entries.find((entry) => entry.order === Infinity);
  const limit = visible ? (byId.get(visible.id)?.order ?? Infinity) : 0;
  const entries = state.entries.map((entry) => {
    const update = byId.get(entry.id);
    if (!update) {
      return entry;
    }
    // A hidden predecessor belongs beside its visible successor even if a
    // typed message saved between their first fragments.
    const afterMessageId =
      visible && entry.order === Infinity && update.order < limit
        ? visible.afterMessageId
        : entry.afterMessageId;
    return { ...entry, ...update, afterMessageId };
  });
  if (visible) {
    entries.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }
  return { ...state, entries };
}

function upsertRealtimeConversationEntry(
  state: RealtimeTalkConversationState,
  role: RealtimeTalkConversationRole,
  entryId: string | null,
  text: string,
  isFinal: boolean,
  textMode?: RealtimeTalkTranscript["textMode"],
): RealtimeTalkConversationState {
  const targetIndex =
    entryId === null ? -1 : state.entries.findIndex((entry) => entry.id === entryId);
  const entry = state.entries[targetIndex];
  if (!entry) {
    const id = `rt-${state.nextEntryId}`;
    const entries = [
      ...state.entries,
      {
        id,
        role,
        text: boundRealtimeConversationText(textMode ? text : text.trimStart()),
        isStreaming: !isFinal,
      },
    ].slice(-MAX_CONVERSATION_ENTRIES);
    return rememberRealtimeConversationEntry(
      { ...state, entries, nextEntryId: state.nextEntryId + 1 },
      role,
      id,
      isFinal,
    );
  }

  const mergedText =
    textMode === "snapshot"
      ? text
      : textMode === "verbatim"
        ? entry.text + text
        : mergeRealtimeTranscriptText(entry.text, text, isFinal, role);
  const updatedText = boundRealtimeConversationText(mergedText);
  const entries =
    entry.text === updatedText && entry.isStreaming === !isFinal
      ? state.entries
      : state.entries.map((candidate, index) =>
          index === targetIndex
            ? { ...candidate, text: updatedText, isStreaming: !isFinal }
            : candidate,
        );
  return rememberRealtimeConversationEntry({ ...state, entries }, role, entry.id, isFinal);
}

function rememberRealtimeConversationEntry(
  state: RealtimeTalkConversationState,
  role: RealtimeTalkConversationRole,
  entryId: string,
  isFinal: boolean,
): RealtimeTalkConversationState {
  if (role === "user") {
    return {
      ...state,
      userEntryId: isFinal ? null : entryId,
      userEntryAwaitingFinalStartedAtMs: null,
    };
  }
  return { ...state, assistantEntryId: isFinal ? null : entryId };
}

function finishRealtimeConversationEntry(
  state: RealtimeTalkConversationState,
  role: RealtimeTalkConversationRole,
  nowMs: number = Date.now(),
): RealtimeTalkConversationState {
  const entryId = role === "user" ? state.userEntryId : state.assistantEntryId;
  if (entryId === null) {
    return state;
  }
  const entries = state.entries.map((entry) =>
    entry.id === entryId && entry.isStreaming ? { ...entry, isStreaming: false } : entry,
  );
  if (role === "user") {
    return {
      ...state,
      entries,
      userEntryAwaitingFinalStartedAtMs: nowMs,
    };
  }
  return { ...state, entries, assistantEntryId: null };
}

function shouldStartNewRealtimeUserEntry(
  state: RealtimeTalkConversationState,
  entryId: string,
  incoming: string,
  isFinal: boolean,
  nowMs: number,
): boolean {
  const entry = state.entries.find((candidate) => candidate.id === entryId);
  if (!entry || entry.isStreaming) {
    return false;
  }
  const existing = entry.text;
  if (existing.trim() === "" || incoming.trim() === "") {
    return false;
  }
  if (incoming[0] && /\s/.test(incoming[0])) {
    return false;
  }
  if (incoming === existing || incoming.startsWith(existing) || existing.endsWith(incoming)) {
    return false;
  }
  if (isFinal && state.userEntryAwaitingFinalStartedAtMs !== null) {
    const elapsed = nowMs - state.userEntryAwaitingFinalStartedAtMs;
    if (
      elapsed <= USER_FINAL_REWRITE_GRACE_MS &&
      looksLikeTranscriptReplacement(existing, incoming)
    ) {
      return false;
    }
  }
  return true;
}

function mergeRealtimeTranscriptText(
  existing: string,
  incoming: string,
  isFinal: boolean,
  role: RealtimeTalkConversationRole,
): string {
  if (existing.trim() === "") {
    return incoming.trimStart();
  }
  if (role === "assistant") {
    return isFinal &&
      (incoming.startsWith(existing) || looksLikeTranscriptReplacement(existing, incoming))
      ? incoming
      : `${existing}${incoming}`;
  }
  if (existing.endsWith(incoming)) {
    return existing;
  }
  if (incoming.startsWith(existing)) {
    return incoming;
  }
  if (incoming[0] && /\s/.test(incoming[0])) {
    return `${existing}${incoming}`;
  }
  if (isFinal && looksLikeTranscriptReplacement(existing, incoming)) {
    return incoming;
  }
  const overlap = findTextOverlap(existing, incoming);
  const suffix = overlap > 0 ? incoming.slice(overlap) : incoming;
  if (suffix === "") {
    return existing;
  }
  const separator = overlap > 0 || !shouldInsertTranscriptSpace(existing, suffix) ? "" : " ";
  return `${existing}${separator}${suffix}`;
}

function boundRealtimeConversationText(text: string): string {
  if (text.length <= MAX_CONVERSATION_ENTRY_CHARS) {
    return text;
  }
  const markerIndex = text.indexOf(CONVERSATION_ENTRY_TRUNCATION_MARKER);
  const hasBoundedPrefix =
    markerIndex >= CONVERSATION_ENTRY_PREFIX_CHARS - 1 &&
    markerIndex <= CONVERSATION_ENTRY_PREFIX_CHARS;
  const prefixEnd = hasBoundedPrefix ? markerIndex : CONVERSATION_ENTRY_PREFIX_CHARS;
  const prefix = sliceUtf16Safe(text, 0, prefixEnd).replace(/[\uD800-\uDBFF]$/, "");
  const tailChars =
    MAX_CONVERSATION_ENTRY_CHARS - prefix.length - CONVERSATION_ENTRY_TRUNCATION_MARKER.length;
  const tail = sliceUtf16Safe(text, -tailChars);
  return `${prefix}${CONVERSATION_ENTRY_TRUNCATION_MARKER}${tail}`;
}

function looksLikeTranscriptReplacement(existing: string, incoming: string): boolean {
  const existingWords = transcriptWords(existing);
  const incomingWords = transcriptWords(incoming);
  if (existingWords.length === 0 || incomingWords.length === 0) {
    return false;
  }
  if (existingWords[0] !== incomingWords[0]) {
    return false;
  }
  if (
    existingWords.length > 1 &&
    incomingWords.length > 1 &&
    existingWords[1] === incomingWords[1]
  ) {
    return true;
  }
  const existingText = normalizeTranscriptText(existing);
  const incomingText = normalizeTranscriptText(incoming);
  const commonPrefix = commonPrefixLength(existingText, incomingText);
  const shortest = Math.min(existingText.length, incomingText.length);
  return commonPrefix >= 6 && commonPrefix / Math.max(1, shortest) >= 0.45;
}

function transcriptWords(value: string): string[] {
  return [...value.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)].map((match) => match[0]);
}

function normalizeTranscriptText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function findTextOverlap(base: string, next: string): number {
  const normalizedBase = base.toLowerCase();
  const normalizedNext = next.toLowerCase();
  const max = Math.min(normalizedBase.length, normalizedNext.length);
  for (let length = max; length >= 3; length -= 1) {
    if (normalizedBase.endsWith(normalizedNext.slice(0, length))) {
      let originalLength = 0;
      let foldedLength = 0;
      for (const character of next) {
        originalLength += character.length;
        foldedLength += character.toLowerCase().length;
        if (foldedLength === length) {
          return originalLength;
        }
        if (foldedLength > length) {
          break;
        }
      }
    }
  }
  return 0;
}

function shouldInsertTranscriptSpace(base: string, next: string): boolean {
  const last = base.at(-1);
  const first = next[0];
  if (!last || !first || /\s/.test(last) || /\s/.test(first)) {
    return false;
  }
  return /[\p{L}\p{N}.!?,:;)\]}"'’”]/u.test(last) && /[\p{L}\p{N}]/u.test(first);
}
