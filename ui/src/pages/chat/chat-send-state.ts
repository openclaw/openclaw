import {
  storedChatOutboxScopeKey,
  type StoredChatOutboxScope,
} from "../../lib/chat/outbox-store-scope.ts";

type SendingState = { chatSending: boolean; chatSendingScopeKey?: string | null };
type PendingSend = { matchesSelection: () => boolean; scopeKey: string | null };
const pendingSends = new WeakMap<SendingState, Set<PendingSend>>();

export function syncChatSending(host: SendingState): void {
  let sending = false;
  let scopeKey: string | null = null;
  for (const pending of pendingSends.get(host) ?? []) {
    if (pending.matchesSelection()) {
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

export function beginChatSending(
  host: SendingState,
  matchesSelection: () => boolean,
  scope?: StoredChatOutboxScope,
): () => void {
  const pending = pendingSends.get(host) ?? new Set<PendingSend>();
  const receipt = {
    matchesSelection,
    scopeKey: scope ? storedChatOutboxScopeKey(scope) : null,
  };
  pending.add(receipt);
  pendingSends.set(host, pending);
  syncChatSending(host);
  return () => {
    // Keep the caller’s visibility contract, including captured legacy Retry hints.
    // Retire only this receipt, then project the remaining operations.
    if (pendingSends.get(host) !== pending || !pending.delete(receipt)) {
      return;
    }
    if (!pending.size) {
      pendingSends.delete(host);
    }
    syncChatSending(host);
  };
}
