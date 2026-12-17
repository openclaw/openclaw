export type StoredMessageReactionSummary = {
  emoji: string;
  count: number;
  identities: Array<{ id: string; label?: string }>;
};

export type SetSessionReactionParams = {
  messageId: string;
  emoji: string;
  identityId: string;
  identityLabel?: string;
  remove?: boolean;
  expectedSessionId: string;
};

export type SessionReactionWrite = {
  reactions: StoredMessageReactionSummary[];
  newestRemainingEmoji: string | undefined;
  changed: boolean;
};
