export type RealtimeTalkConversationRole = "user" | "assistant";

export type RealtimeTalkConversationEntry = {
  id: string;
  role: RealtimeTalkConversationRole;
  text: string;
  isStreaming: boolean;
  order?: number;
  transcriptId?: string;
  pendingCall?: symbol;
  afterMessageId?: string | null;
};

export type RealtimeTalkConversationState = {
  // Late corrections replace entries but do not transfer ownership of close errors.
  readonly identity: symbol;
  entries: RealtimeTalkConversationEntry[];
  nextEntryId: number;
  userEntryId: string | null;
  userEntryAwaitingFinalStartedAtMs: number | null;
  assistantEntryId: string | null;
};

export const MAX_CONVERSATION_ENTRIES = 60;

// Show the first unlinked caption immediately. A second one might precede it
// across a missing tool item. Wait for provider order before displaying both.
export function visibleTalkCaptions(entries: readonly RealtimeTalkConversationEntry[]) {
  const first = entries.findIndex((entry) => entry.order === Infinity);
  return first < 0
    ? entries
    : entries.filter((entry, index) => entry.order !== Infinity || index === first);
}

type TalkPlacement = {
  id: string;
  afterMessageId: string | null;
  transcriptId?: string;
  pendingCall?: symbol;
};

// Keep only IDs, never caption text. Chat observes the entries snapshot even
// when End Talk clears it and an earlier transport is still draining.
const placements = new WeakMap<
  readonly RealtimeTalkConversationEntry[],
  { sessionKey: string; rows: readonly TalkPlacement[] }
>();

export function endedTalkPlacements(
  entries: readonly RealtimeTalkConversationEntry[],
  sessionKey: string,
) {
  const ended = placements.get(entries);
  return ended?.sessionKey === sessionKey ? ended.rows : undefined;
}

export function carryTalkPlacements(
  previous: RealtimeTalkConversationState,
  next: RealtimeTalkConversationState,
  rows?: readonly TalkPlacement[],
) {
  const ended = placements.get(previous.entries);
  if (ended) {
    placements.set(next.entries, rows ? { ...ended, rows } : ended);
  }
  return next;
}

export function createRealtimeTalkConversationState(
  ended?: readonly RealtimeTalkConversationEntry[],
  sessionKey = "",
): RealtimeTalkConversationState {
  const entries: RealtimeTalkConversationEntry[] = [];
  if (ended) {
    const rows = [...(endedTalkPlacements(ended, sessionKey) ?? [])];
    for (const { id, afterMessageId, transcriptId, pendingCall } of ended) {
      if (afterMessageId !== undefined && (pendingCall || transcriptId)) {
        rows.push({
          id,
          afterMessageId,
          transcriptId,
          pendingCall,
        });
      }
    }
    if (rows.length) {
      placements.set(entries, { sessionKey, rows: rows.slice(-MAX_CONVERSATION_ENTRIES) });
    }
  }
  return {
    identity: Symbol("Talk"),
    entries,
    nextEntryId: 1,
    userEntryId: null,
    userEntryAwaitingFinalStartedAtMs: null,
    assistantEntryId: null,
  };
}

export function continueRealtimeTalkConversation(
  state: RealtimeTalkConversationState,
): RealtimeTalkConversationState {
  return carryTalkPlacements(state, {
    ...createRealtimeTalkConversationState(),
    nextEntryId: state.nextEntryId,
    entries: state.entries.map((entry, order) => ({ ...entry, order, isStreaming: false })),
  });
}
