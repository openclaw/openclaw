import { normalizeConversationRef } from "./session-binding-normalization.js";
import {
  listSessionBindingsBySessionAsync,
  type ConversationRef,
  type SessionBindingRecord,
} from "./session-binding-service.js";

export async function resolveBoundDeliveryDestination(input: {
  targetSessionKey: string;
  requester?: ConversationRef;
}): Promise<SessionBindingRecord | null> {
  const targetSessionKey = input.targetSessionKey.trim();
  const requester = input.requester ? normalizeConversationRef(input.requester) : undefined;
  if (!targetSessionKey) {
    return null;
  }
  const activeBindings = (await listSessionBindingsBySessionAsync(targetSessionKey)).filter(
    (record) => record.status === "active",
  );
  if (!requester?.channel || !requester.conversationId) {
    return null;
  }
  const matchingBindings = activeBindings
    .map((record) => ({ record, conversation: normalizeConversationRef(record.conversation) }))
    .filter(
      ({ conversation }) =>
        conversation.channel === requester.channel &&
        conversation.accountId === requester.accountId,
    );
  return (
    matchingBindings.find(
      ({ conversation }) => conversation.conversationId === requester.conversationId,
    )?.record ?? (matchingBindings.length === 1 ? matchingBindings[0]!.record : null)
  );
}
