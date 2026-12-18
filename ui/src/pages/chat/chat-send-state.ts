import {
  storedChatOutboxScopeKey,
  type StoredChatOutboxScope,
} from "../../lib/chat/outbox-store-scope.ts";

type SendingState = { chatSending: boolean; chatSendingScopeKey?: string | null };
const sendingOwners = new WeakMap<SendingState, symbol>();

export function resetChatSending(host: SendingState): void {
  sendingOwners.delete(host);
  host.chatSendingScopeKey = null;
  host.chatSending = false;
}

export function beginChatSending(host: SendingState, scope?: StoredChatOutboxScope): () => void {
  const owner = Symbol();
  sendingOwners.set(host, owner);
  host.chatSendingScopeKey = scope ? storedChatOutboxScopeKey(scope) : null;
  host.chatSending = true;
  return () => {
    // Navigation can hide this request; a newer operation can reuse its stored scope.
    // Only the operation that set the flag may clear it, even after route changes.
    if (sendingOwners.get(host) === owner) {
      resetChatSending(host);
    }
  };
}
