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

export function createRealtimeTalkConversationState(): RealtimeTalkConversationState {
  return {
    entries: [],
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
