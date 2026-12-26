import {
  nativeHistoryMessageIdentity,
  nativeHistoryMessageSourceIdentity,
} from "./history-message-source.ts";
export {
  findChatSubmissionMessage,
  nativeHistoryMessageIdentity,
  nativeHistoryMessageSourceId,
  nativeHistoryMessageSourceIdentity,
  oldestNativeHistoryMessage,
  readChatThreadMessageIdentity,
  userTurnRunId,
} from "./history-message-source.ts";

export function prependUniqueNativeMessages(messages: unknown[], current: unknown[]): unknown[] {
  const incomingSources = new Set<string>();
  for (const message of messages) {
    const source = nativeHistoryMessageSourceIdentity(message);
    if (source) {
      incomingSources.add(source);
    }
  }
  const overlappingSources = new Set<string>();
  const duplicateCounts = new Map<string, number>();
  for (const message of current) {
    const source = nativeHistoryMessageSourceIdentity(message);
    if (!source || !incomingSources.has(source)) {
      continue;
    }
    const identity = nativeHistoryMessageIdentity(message);
    if (identity) {
      overlappingSources.add(source);
      duplicateCounts.set(identity, (duplicateCounts.get(identity) ?? 0) + 1);
    }
  }
  const uniqueMessages = messages.filter((message) => {
    const source = nativeHistoryMessageSourceIdentity(message);
    if (!source || !overlappingSources.has(source)) {
      return true;
    }
    const identity = nativeHistoryMessageIdentity(message);
    const remaining = identity ? (duplicateCounts.get(identity) ?? 0) : 0;
    if (!identity || remaining === 0) {
      return true;
    }
    duplicateCounts.set(identity, remaining - 1);
    return false;
  });
  return [...uniqueMessages, ...current];
}
