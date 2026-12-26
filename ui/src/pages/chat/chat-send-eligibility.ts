import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { visibleDeliverySessionMatches } from "../../lib/sessions/navigation.ts";
import {
  isExpiredIncognitoSession,
  isInitialChatHistoryUnavailable,
} from "./chat-history-state.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import {
  getPendingChatPickerPatch,
  getPendingStoredChatPickerPatch,
} from "./chat-settings-patches.ts";
import { hasDirectSessionRun, isChatBusy } from "./run-lifecycle.ts";

export function reconnectSafeQueuedSendState(
  host: Pick<ChatHost, "client" | "connected" | "gatewayWorkPaused">,
): "waiting-idle" | "waiting-reconnect" {
  return host.connected && host.client && !host.gatewayWorkPaused
    ? "waiting-idle"
    : "waiting-reconnect";
}

export function chatSendWaitsInQueue(host: ChatHost, joinsActiveRun = false): boolean {
  return (
    reconnectSafeQueuedSendState(host) === "waiting-reconnect" ||
    (!joinsActiveRun && (isChatBusy(host) || hasDirectSessionRun(host)))
  );
}

export function canSendVolatileQueueItem(
  host: ChatHost,
  item: ChatQueueItem,
  routingSessionKey?: string,
): boolean {
  const route = item.routingSessionKey ?? item.sessionKey ?? host.sessionKey;
  return (
    host.connected &&
    !host.gatewayWorkPaused &&
    Boolean(host.client) &&
    !host.chatLoading &&
    !isInitialChatHistoryUnavailable(host) &&
    !isExpiredIncognitoSession(host, route) &&
    !isChatBusy(host) &&
    !(
      item.routingSessionKey === undefined
        ? getPendingStoredChatPickerPatch
        : getPendingChatPickerPatch
    )(host, route, item.agentId) &&
    visibleDeliverySessionMatches(
      host,
      { sessionKey: item.sessionKey ?? host.sessionKey, agentId: item.agentId },
      item.routingSessionKey,
      routingSessionKey,
    ) &&
    host.chatQueue[0]?.id === item.id
  );
}

export async function waitForPendingChatSettings(
  host: ChatHost,
  sessionKey: string,
  initialPending: Promise<boolean>,
): Promise<boolean> {
  let pending = initialPending;
  while (await pending) {
    const nextPending = getPendingChatPickerPatch(host, sessionKey);
    if (!nextPending || nextPending === pending) {
      return true;
    }
    pending = nextPending;
  }
  return false;
}
