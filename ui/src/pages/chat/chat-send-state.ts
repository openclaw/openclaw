import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import type { SessionSelectionHost } from "../../lib/sessions/navigation.ts";
import type { ChatOutboxHost } from "./chat-outbox-owner.projection.ts";
import {
  chatOutboxOwner,
  chatOutboxOwnerForSync,
  chatOutboxPaneBinding,
} from "./chat-outbox-owner.ts";
import type { ChatState } from "./chat-state-contract.ts";

type SendingState = ChatOutboxHost & { chatSending: boolean };

export function syncChatSending(host: SendingState & Pick<ChatState, "hello">): void {
  chatOutboxOwnerForSync(host)?.syncSending(host);
}

export function resetChatSending(host: SendingState): void {
  const owner = chatOutboxPaneBinding(host)?.owner ?? chatOutboxOwner(host);
  owner.resetSending(host);
}

export function beginChatSending(
  host: SendingState,
  matchesSelection: (selection: SessionSelectionHost) => boolean,
  scope?: StoredChatOutboxScope,
): () => void {
  return chatOutboxOwner(host).beginSending(host, matchesSelection, scope);
}
