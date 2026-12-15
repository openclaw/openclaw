import { createDedupeCache } from "openclaw/plugin-sdk/dedupe-runtime";

const RECENT_SENT_LIMIT = 500;

const recentSentByAccount = new Map<string, ReturnType<typeof createDedupeCache>>();

function recentSentFor(accountId: string): ReturnType<typeof createDedupeCache> {
  const existing = recentSentByAccount.get(accountId);
  if (existing) {
    return existing;
  }
  const created = createDedupeCache({ ttlMs: 0, maxSize: RECENT_SENT_LIMIT });
  recentSentByAccount.set(accountId, created);
  return created;
}

export function recordLineSentMessages(accountId: string, messageIds: readonly string[]): void {
  if (messageIds.length === 0) {
    return;
  }
  const recentSent = recentSentFor(accountId);
  for (const messageId of messageIds) {
    recentSent.check(messageId);
  }
}

export function quotesLineBotMessage(
  accountId: string,
  quotedMessageId: string | undefined,
): boolean {
  return recentSentByAccount.get(accountId)?.peek(quotedMessageId) ?? false;
}
