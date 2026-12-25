export type RealtimeTalkConversationRole = "user" | "assistant";

export type RealtimeTalkConversationEntry = {
  id: string;
  role: RealtimeTalkConversationRole;
  text: string;
  isStreaming: boolean;
  isLateFinal?: boolean;
  order?: number;
  transcriptId?: string;
  pendingCall?: symbol;
  pendingDelegationItemId?: string;
  findConsultReply?: (
    messages: readonly unknown[],
    liveAnswerRunId?: string,
  ) => { id: string | undefined; hasSpeech: boolean } | undefined;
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
    for (const {
      id,
      afterMessageId,
      transcriptId,
      pendingCall,
      isStreaming,
      findConsultReply,
    } of ended) {
      if (
        !findConsultReply &&
        afterMessageId !== undefined &&
        (pendingCall || (!isStreaming && transcriptId))
      ) {
        rows.push({
          id,
          afterMessageId,
          transcriptId: isStreaming ? undefined : transcriptId,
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
    entries: state.entries.map((entry, order) => ({
      ...entry,
      pendingDelegationItemId: undefined,
      order,
      isStreaming: false,
    })),
  });
}
