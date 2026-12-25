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
  entries: RealtimeTalkConversationEntry[];
  nextEntryId: number;
  userEntryId: string | null;
  userEntryAwaitingFinalStartedAtMs: number | null;
  assistantEntryId: string | null;
};

// End Talk clears the visible entries while finalized writes drain. Scope
// only their IDs to that empty snapshot so a reset or new call drops them.
const endedPlacements = new WeakMap<
  readonly RealtimeTalkConversationEntry[],
  ReadonlyMap<string, string | null>
>();

export function endedTalkPlacements(entries: readonly RealtimeTalkConversationEntry[]) {
  return endedPlacements.get(entries);
}

export function createRealtimeTalkConversationState(
  ended?: readonly RealtimeTalkConversationEntry[],
): RealtimeTalkConversationState {
  const entries: RealtimeTalkConversationEntry[] = [];
  if (ended?.length) {
    const positions = new Map<string, string | null>();
    for (const entry of ended) {
      if (
        !entry.isStreaming &&
        !entry.findConsultReply &&
        entry.transcriptId &&
        entry.afterMessageId !== undefined
      ) {
        positions.set(entry.transcriptId, entry.afterMessageId);
      }
    }
    endedPlacements.set(entries, positions);
  }
  return {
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
  return {
    ...createRealtimeTalkConversationState(),
    nextEntryId: state.nextEntryId,
    entries: state.entries.map((entry, order) => ({
      ...entry,
      pendingDelegationItemId: undefined,
      order,
      isStreaming: false,
    })),
  };
}
