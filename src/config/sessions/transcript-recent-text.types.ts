export type SessionRecentConversationText = {
  id?: string;
  role: "user" | "assistant";
  text: string;
  timestamp?: number;
  sourceChannel?: string;
};

export type SessionRecentConversationTurn = SessionRecentConversationText & {
  messageId?: string;
  messageIds?: string[];
  isCompletedAnswer?: true;
  isAnswered?: true;
  runId?: string;
  steerTargetRunId?: string;
};
