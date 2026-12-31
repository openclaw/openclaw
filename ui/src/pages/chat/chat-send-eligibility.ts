import { sessionParticipationBlocked } from "../../app/operator-access.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import {
  readSessionMethodAccess,
  readSessionMethodScopeAccess,
} from "../../lib/session-method-access.ts";
import {
  visibleDeliverySessionMatches,
  visibleSessionMatches,
} from "../../lib/sessions/navigation.ts";
import { currentSessionAccessSnapshot } from "./chat-commands.ts";
import {
  isExpiredIncognitoSession,
  isInitialChatHistoryUnavailable,
  isChatSessionProvenAbsent,
} from "./chat-history-state.ts";
import { chatProviderReviewRow, storedChatProviderReviewRow } from "./chat-provider-review.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import {
  getPendingChatPickerPatch,
  getPendingStoredChatPickerPatch,
} from "./chat-settings-patches.ts";
import { isChatBusy } from "./run-lifecycle.ts";

function chatSaveContext(
  pane: ChatHost,
  { sessionKey, agentId }: StoredChatOutboxScope,
  originalConnection: boolean,
) {
  const snapshot = pane.outboxRecovery?.gateway.snapshot ?? currentSessionAccessSnapshot(pane);
  if (snapshot.client !== pane.client || !visibleSessionMatches(pane, sessionKey, agentId)) {
    return undefined;
  }
  const session = originalConnection ? undefined : chatProviderReviewRow(pane, sessionKey, agentId);
  if (
    !originalConnection &&
    (!pane.connected ||
      pane.gatewayWorkPaused ||
      pane.client?.recoveryScopeReady !== true ||
      snapshot.phase !== "connected" ||
      isGatewayMethodAdvertised(snapshot, "chat.send") !== true ||
      (session && sessionParticipationBlocked(session)))
  ) {
    return undefined;
  }
  return { snapshot, session };
}

export function canSettleChatSave(
  pane: ChatHost,
  scope: StoredChatOutboxScope,
  originalConnection = false,
) {
  return chatSaveContext(pane, scope, originalConnection) !== undefined;
}

export function canVerifyChatSave(
  pane: ChatHost,
  scope: StoredChatOutboxScope,
  originalConnection = false,
) {
  const context = chatSaveContext(pane, scope, originalConnection);
  return (
    context !== undefined &&
    (originalConnection ||
      readSessionMethodAccess(context.snapshot, {
        method: "chat.send",
        requiredScope: "operator.write",
        sessionScope: true,
        session: context.session,
        sessionAbsent: !context.session && isChatSessionProvenAbsent(pane),
      }).allowed)
  );
}

export function canAdmitQueuedChatDelivery(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  item: ChatQueueItem,
) {
  const route = item.routingSessionKey ?? scope.sessionKey;
  const review = (
    item.routingSessionKey === undefined ? storedChatProviderReviewRow : chatProviderReviewRow
  )(host, route, scope.agentId);
  const snapshot = currentSessionAccessSnapshot(host);
  return (
    Boolean(snapshot.client) &&
    snapshot.phase === "connected" &&
    !(review && sessionParticipationBlocked(review)) &&
    readSessionMethodScopeAccess(snapshot.hello?.auth, {
      method: "chat.send",
      requiredScope: "operator.write",
      sessionScope: true,
      session: review,
      sessionAbsent:
        !review &&
        visibleDeliverySessionMatches(host, scope, item.routingSessionKey) &&
        isChatSessionProvenAbsent(host),
    }).allowed
  );
}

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
