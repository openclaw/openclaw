import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store-scope.ts";
import {
  resolveUiConversationIdentity,
  resolveStoredUiConversationIdentity,
  type UiSessionDefaultsHost,
} from "../../lib/sessions/session-key.ts";

type SendingState = UiSessionDefaultsHost & {
  sessionKey: string;
  chatSending: boolean;
  chatSendingScopeKey?: string | null;
};
type Conversation = ReturnType<typeof resolveUiConversationIdentity>;
type PendingSend = { conversation: Conversation; scopeKey: string | null };
const pendingSends = new WeakMap<SendingState, Set<PendingSend>>();

export function syncChatSending(host: SendingState): void {
  const selected = resolveUiConversationIdentity(host, host.sessionKey);
  let sending = false;
  let scopeKey: string | null = null;
  for (const pending of pendingSends.get(host) ?? []) {
    if (
      pending.conversation.sessionKey === selected.sessionKey &&
      pending.conversation.agentId === selected.agentId
    ) {
      sending = true;
      scopeKey = pending.scopeKey ?? scopeKey;
    }
  }
  host.chatSendingScopeKey = scopeKey;
  host.chatSending = sending;
}

export function resetChatSending(host: SendingState): void {
  pendingSends.get(host)?.clear();
  pendingSends.delete(host);
  host.chatSendingScopeKey = null;
  host.chatSending = false;
}

export function beginChatSending(host: SendingState, target?: Conversation): () => void {
  const pending = pendingSends.get(host) ?? new Set<PendingSend>();
  // Catalog continuation has no outbox scope, but still belongs to its source route.
  const conversation = resolveUiConversationIdentity(
    host,
    target?.sessionKey ?? host.sessionKey,
    target?.agentId,
  );
  const receipt = {
    conversation,
    scopeKey: target
      ? storedChatOutboxScopeKey(
          resolveStoredUiConversationIdentity(host, target.sessionKey, target.agentId),
        )
      : null,
  };
  pending.add(receipt);
  pendingSends.set(host, pending);
  syncChatSending(host);
  return () => {
    // A hidden request can become selected again while a newer request is pending.
    // Retire its own receipt, then project every remaining request for the selection.
    if (pendingSends.get(host) !== pending || !pending.delete(receipt)) {
      return;
    }
    if (!pending.size) {
      pendingSends.delete(host);
    }
    syncChatSending(host);
  };
}
