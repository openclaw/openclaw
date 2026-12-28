import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { chatOutboxOwner, chatOutboxPaneBinding } from "./chat-outbox-owner.ts";
import { captureOfflineDelivery } from "./chat-outbox-scopes.ts";
import type { ChatHost } from "./chat-send-contract.ts";

export function deferResumedChatQueueItem(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  item: ChatQueueItem,
): boolean {
  const predecessor = chatOutboxOwner(host).admissions.resumedPredecessor(item.id);
  if (!predecessor) {
    return false;
  }
  if (chatOutboxPaneBinding(host) === null) {
    return true;
  }
  const delivery = captureOfflineDelivery(host, scope, item.routingSessionKey);
  predecessor.wake = () => {
    void import("./chat-send-delivery.runtime.ts").then(
      ({ scheduleStoredChatOutboxDrain, chatOutboxDrainDependencies }) => {
        const next = delivery.resolve() ?? (delivery.isCurrent() ? host : undefined);
        if (next) {
          void scheduleStoredChatOutboxDrain(next, scope, chatOutboxDrainDependencies);
        }
      },
    );
  };
  return true;
}
