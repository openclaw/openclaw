import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  visibleSessionMatches,
  visibleStoredSessionMatches,
} from "../../lib/sessions/navigation.ts";
import {
  isExpiredIncognitoSession,
  isInitialChatHistoryUnavailable,
} from "./chat-history-state.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import {
  getPendingChatPickerPatch,
  getPendingStoredChatPickerPatch,
} from "./chat-settings-patches.ts";
import { isChatBusy } from "./run-lifecycle.ts";

export function reconnectSafeQueuedSendState(
  host: Pick<ChatHost, "client" | "connected" | "gatewayWorkPaused">,
): "waiting-idle" | "waiting-reconnect" {
  return host.connected && host.client && !host.gatewayWorkPaused
    ? "waiting-idle"
    : "waiting-reconnect";
}

export function canSendVolatileQueueItem(
  host: ChatHost,
  item: ChatQueueItem,
  routingSessionKey?: string,
): boolean {
  const route = routingSessionKey ?? item.sessionKey ?? host.sessionKey;
  const routeMatches =
    routingSessionKey === undefined ? visibleStoredSessionMatches : visibleSessionMatches;
  return (
    host.connected &&
    !host.gatewayWorkPaused &&
    Boolean(host.client) &&
    !host.chatLoading &&
    !isInitialChatHistoryUnavailable(host) &&
    !isExpiredIncognitoSession(host, route) &&
    !isChatBusy(host) &&
    !(
      routingSessionKey === undefined ? getPendingStoredChatPickerPatch : getPendingChatPickerPatch
    )(host, route, item.agentId) &&
    routeMatches(host, route, item.agentId) &&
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
