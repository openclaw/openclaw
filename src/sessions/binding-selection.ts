import { getSessionBindingService } from "../infra/outbound/session-binding-service.js";
import type { ConversationRef } from "../infra/outbound/session-binding.types.js";
import { isPluginOwnedSessionBindingRecord } from "../plugins/conversation-binding-metadata.js";

export async function readBindingSelection(conversation: ConversationRef) {
  const binding = await getSessionBindingService().resolveByConversationAsync(conversation);
  return binding && !isPluginOwnedSessionBindingRecord(binding)
    ? binding.targetSessionKey
    : undefined;
}
