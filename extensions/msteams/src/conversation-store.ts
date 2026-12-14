export type StoredConversationReference = {
  lastSeenAt?: string;
  activityId?: string;
  threadId?: string;
  user?: { id?: string; name?: string; aadObjectId?: string };
  agent?: { id?: string; name?: string; aadObjectId?: string } | null;
  bot?: { id?: string; name?: string };
  conversation?: { id?: string; conversationType?: string; tenantId?: string };
  tenantId?: string;
  aadObjectId?: string;
  teamId?: string;
  channelId?: string;
  serviceUrl?: string;
  locale?: string;
  timezone?: string;
};

export type MSTeamsConversationStoreEntry = {
  conversationId: string;
  reference: StoredConversationReference;
};

export type MSTeamsConversationStore = {
  upsert: (conversationId: string, reference: StoredConversationReference) => Promise<void>;
  get: (conversationId: string) => Promise<StoredConversationReference | null>;
  list: () => Promise<MSTeamsConversationStoreEntry[]>;
  remove: (conversationId: string) => Promise<boolean>;
  findPreferredDmByUserId: (id: string) => Promise<MSTeamsConversationStoreEntry | null>;
};
