import { chatQueueOrderKey } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { hasValidQueuedRoutingSessionKey } from "../../lib/chat/outbox-store-codec.ts";
import {
  outboxPayloadMatchesOwner,
  outboxStorageScope,
} from "../../lib/chat/outbox-store-scope.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { applyStoredChatOutboxScope, type ChatComposerScope } from "../../lib/chat/outbox-store.ts";
import {
  storedUiConversationMatches,
  uiConversationMatches,
} from "../../lib/sessions/session-key.ts";
import type { ChatOutboxReloadBinding } from "./chat-outbox-reload-recovery.ts";

export type ChatOutboxHost = ChatComposerScope & {
  chatQueue: ChatQueueItem[];
  sessionKey: string;
  chatSending?: boolean;
  chatSendingScopeKey?: string | null;
  chatQueuedEdit?: { id: string } | null;
  outboxRecovery?: ChatOutboxReloadBinding;
};

export type ChatOutboxLiveProjection<Host> = {
  item: ChatQueueItem;
  owner: Host;
  expectedDurableVersion?: ChatQueueItem;
  submissionIsCurrent?: () => boolean;
};

export function positionChatOutboxItem(
  host: ChatComposerScope,
  scope: StoredChatOutboxScope,
  item: ChatQueueItem,
  retained: readonly ChatQueueItem[],
): ChatQueueItem {
  const existing = retained.find((entry) => entry.id === item.id);
  const tail = Math.max(...retained.map(chatQueueOrderKey));
  const orderKey = existing
    ? existing.orderKey
    : (item.orderKey ?? (item.createdAt <= tail ? tail + 1 : undefined));
  const positioned = applyStoredChatOutboxScope(
    { ...item, storageScope: item.storageScope ?? outboxStorageScope(host) },
    scope,
  );
  if (outboxPayloadMatchesOwner(host, positioned)) {
    if (orderKey === undefined) {
      delete positioned.orderKey;
    } else {
      positioned.orderKey = orderKey;
    }
  }
  return positioned;
}

export function projectChatOutboxItem(item: ChatQueueItem, local: ChatQueueItem): ChatQueueItem {
  const projected: ChatQueueItem = { ...item };
  if (local.attachments) {
    const presented = new Map(local.attachments.map((attachment) => [attachment.id, attachment]));
    projected.attachments = (item.attachments ?? local.attachments).map((attachment) =>
      Object.assign({}, attachment, presented.get(attachment.id)),
    );
  }
  for (const key of ["sendSubmittedAtMs", "sendRequestStartedAtMs"] as const) {
    if (typeof local[key] === "number") {
      projected[key] = local[key];
    }
  }
  return projected;
}

// Bucket custody is shared with released clients; only foreground presentation uses the recorded route.
// Invalid destinations stay visible for review instead of becoming inaccessible queue entries.
export function chatOutboxItemMatchesPane(
  host: ChatComposerScope & { sessionKey: string },
  scope: StoredChatOutboxScope,
  item: ChatQueueItem,
): boolean {
  return (
    storedUiConversationMatches(host, host.sessionKey, scope.sessionKey, scope.agentId) &&
    (!hasValidQueuedRoutingSessionKey(item, scope) ||
      item.routingSessionKey === undefined ||
      uiConversationMatches(host, host.sessionKey, item.routingSessionKey, scope.agentId))
  );
}
