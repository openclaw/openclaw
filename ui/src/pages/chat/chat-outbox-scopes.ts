import type { GatewayEventFrame } from "../../api/gateway.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import { hasValidQueuedRoutingSessionKey } from "../../lib/chat/outbox-store-codec.ts";
import {
  listStoredChatOutboxes,
  readStoredChatOutbox,
  type StoredChatOutbox,
} from "../../lib/chat/outbox-store-projection.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store.ts";
import {
  visibleDeliverySessionMatches,
  visibleSessionMatches,
  visibleStoredSessionMatches,
} from "../../lib/sessions/navigation.ts";
import {
  areStoredUiSessionKeysEquivalent,
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
  normalizeAgentId,
  resolveStoredUiConversationIdentity,
  resolveUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { readSessionChangedEvent } from "../../lib/sessions/session-row-reconcile.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  chatOutboxOwner,
  chatOutboxPaneBinding,
  type ChatOutboxPaneBinding,
} from "./chat-outbox-owner.ts";
import type { ChatHost } from "./chat-send-contract.ts";

// Storage and wire addresses keep their spelling; FIFO compares the live conversation.
// Invalid provenance has no comparison key and must reach the hold owner.
export function chatOutboxConversationKey(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  item: ChatQueueItem,
): string | undefined {
  return hasValidQueuedRoutingSessionKey(item, scope)
    ? resolveUiConversationIdentity(host, item.routingSessionKey ?? scope.sessionKey, scope.agentId)
        .sessionKey
    : undefined;
}

export function chatOutboxDeliveryTarget(scope: StoredChatOutboxScope, item: ChatQueueItem) {
  const reviewedRetry = item.retryLifecycleRevision !== undefined;
  const storedSelection = item.routingSessionKey === undefined && !reviewedRetry;
  return {
    route: item.routingSessionKey ?? scope.sessionKey,
    reviewedRetry,
    matches: storedSelection ? visibleStoredSessionMatches : visibleSessionMatches,
    keysMatch: storedSelection ? areStoredUiSessionKeysEquivalent : areUiSessionKeysEquivalent,
  };
}

const recoveryPanes = new WeakMap<
  ChatOutboxPaneBinding,
  { host: ChatHost; isCurrent: () => boolean }
>();

export function noteRecoveryPane(host: ChatHost, owner = chatOutboxOwner(host)): void {
  const binding = chatOutboxPaneBinding(host);
  if (binding?.owner === owner && !recoveryPanes.get(binding)?.isCurrent()) {
    recoveryPanes.set(binding, { host, isCurrent: captureChatConnectionOwner(host) });
  }
}

export function findRecoveryPane(
  owner: ReturnType<typeof chatOutboxOwner>,
  matches: (pane: ChatHost) => boolean,
) {
  for (const binding of owner.paneBindings()) {
    const candidate = recoveryPanes.get(binding);
    if (
      candidate?.isCurrent() &&
      outboxOwnerKey(candidate.host) === owner.ownerGatewayKey &&
      matches(candidate.host)
    ) {
      return candidate.host;
    }
  }
  return undefined;
}

export function captureOfflineDelivery(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  routingSessionKey?: string,
) {
  const owner = chatOutboxOwner(host);
  const { ownerGatewayKey } = owner;
  const client = host.client;
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const shows = (pane: ChatHost) => visibleDeliverySessionMatches(pane, scope, routingSessionKey);
  const attached = () =>
    chatOutboxPaneBinding(host) !== null &&
    connectionIsCurrent() &&
    outboxOwnerKey(host) === ownerGatewayKey;
  const ownsView = () => attached() && shows(host);
  const resolve = () => {
    if (ownsView()) {
      return host;
    }
    return findRecoveryPane(owner, (pane) => pane.client === client && shows(pane));
  };
  return {
    isCurrent: shows(host) ? ownsView : () => attached() && !resolve(),
    resolve,
  };
}

export function readChatOutboxLane(
  host: ChatHost,
  scope: StoredChatOutboxScope,
): StoredChatOutbox | null {
  const stored = readStoredChatOutbox(host, scope);
  const queue = chatOutboxOwner(host).snapshot(host, scope, stored?.queue ?? []);
  return queue.length ? { ...scope, queue } : null;
}

export function collectChatOutboxes(host: ChatHost, event?: GatewayEventFrame): StoredChatOutbox[] {
  const owner = chatOutboxOwner(host);
  noteRecoveryPane(host, owner);
  owner.syncHost(host, { notify: false });
  const eventScope = event ? readSessionChangedEvent(event.payload) : undefined;
  if (event && !eventScope) {
    return [];
  }
  const scopes = new Map(
    listStoredChatOutboxes(host).map((outbox) => [storedChatOutboxScopeKey(outbox), outbox]),
  );
  for (const item of owner.allItems(host)) {
    const scope = resolveStoredUiConversationIdentity(
      host,
      item.sessionKey ?? host.sessionKey,
      item.agentId,
    );
    const key = storedChatOutboxScopeKey(scope);
    if (!scopes.has(key)) {
      const outbox = readChatOutboxLane(host, scope);
      if (outbox) {
        scopes.set(key, outbox);
      }
    }
  }
  return [...scopes.values()].filter(
    (outbox) =>
      !eventScope ||
      (areStoredUiSessionKeysEquivalent(outbox.sessionKey, eventScope.key) &&
        (!isUiGlobalSessionKey(outbox.sessionKey) ||
          (eventScope.agentId !== null &&
            outbox.agentId === normalizeAgentId(eventScope.agentId)))),
  );
}
