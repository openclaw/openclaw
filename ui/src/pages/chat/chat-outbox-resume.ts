import type { GatewayEventFrame } from "../../api/gateway.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { visibleStoredSessionMatches } from "../../lib/sessions/navigation.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { captureOfflineDelivery, collectChatOutboxes } from "./chat-outbox-scopes.ts";
import type { ChatHost } from "./chat-send-contract.ts";

export async function resumeStoredChatOutboxes(host: ChatHost, event?: GatewayEventFrame) {
  if (!host.connected || !host.client || collectChatOutboxes(host, event).length === 0) {
    return;
  }
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const { resumeStoredChatOutboxes: resume, chatOutboxDrainDependencies } =
    await import("./chat-send-delivery.runtime.ts");
  if (connectionIsCurrent()) {
    await resume(host, chatOutboxDrainDependencies, event);
  }
}

export async function flushChatQueueForEvent(host: ChatHost) {
  if (
    !listStoredChatOutboxes(host).some((outbox) =>
      visibleStoredSessionMatches(host, outbox.sessionKey, outbox.agentId),
    )
  ) {
    return;
  }
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const { flushStoredChatOutbox, chatOutboxDrainDependencies } =
    await import("./chat-send-delivery.runtime.ts");
  if (connectionIsCurrent()) {
    await flushStoredChatOutbox(host, chatOutboxDrainDependencies);
  }
}

export function deferResumedChatQueueItem(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  item: ChatQueueItem,
): boolean {
  const predecessor = chatOutboxOwner(host).admissions.resumedPredecessor(item.id);
  if (!predecessor) {
    return false;
  }
  const delivery = captureOfflineDelivery(host, scope, item.routingSessionKey);
  predecessor.wake = () => {
    const next = delivery.resolve();
    if (next) {
      void flushChatQueueForEvent(next);
    } else if (delivery.isCurrent()) {
      void resumeStoredChatOutboxes(host);
    }
  };
  return true;
}
