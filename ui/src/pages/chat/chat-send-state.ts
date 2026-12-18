import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import type { SessionScopeHostWithKey } from "../../lib/sessions/navigation.ts";
import type { ChatOutboxHost } from "./chat-outbox-owner.projection.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";

type SendingState = ChatOutboxHost & { chatSending: boolean };

export function syncChatSending(host: SendingState): void {
  chatOutboxOwner(host).syncSending(host);
}

export function resetChatSending(host: SendingState): void {
  chatOutboxOwner(host).resetSending(host);
}

export function beginChatSending(
  host: SendingState,
  matchesSelection: (selection: SessionScopeHostWithKey) => boolean,
  scope?: StoredChatOutboxScope,
): () => void {
  return chatOutboxOwner(host).beginSending(host, matchesSelection, scope);
}
