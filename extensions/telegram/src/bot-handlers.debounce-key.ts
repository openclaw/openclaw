function normalizeDebounceAccountId(accountId?: string | null): string {
  return accountId?.trim() || "default";
}

export function buildTelegramInboundDebounceKey(params: {
  accountId?: string | null;
  conversationKey: string;
  senderId: string;
}): string {
  return `telegram:${normalizeDebounceAccountId(params.accountId)}:${params.conversationKey}:${params.senderId}`;
}

export function buildTelegramOfflineBacklogDebounceKey(params: {
  accountId?: string | null;
  conversationKey: string;
}): string {
  return `telegram-backlog:${normalizeDebounceAccountId(params.accountId)}:${params.conversationKey}`;
}

export function matchesTelegramConversationDebounceKey(params: {
  accountId?: string | null;
  conversationKey: string;
  key: string;
}): boolean {
  const normalizedAccountId = normalizeDebounceAccountId(params.accountId);
  const perSenderPrefix = `telegram:${normalizedAccountId}:${params.conversationKey}:`;
  if (params.key.startsWith(perSenderPrefix)) {
    return !params.key.slice(perSenderPrefix.length).includes(":");
  }
  return params.key === buildTelegramOfflineBacklogDebounceKey(params);
}
