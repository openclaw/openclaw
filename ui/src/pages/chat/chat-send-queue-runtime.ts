import {
  GatewayPayloadLimitError,
  GatewayProtocolRequestTimeoutError,
} from "@openclaw/gateway-client/browser";
import {
  isGatewayRestartUnavailableError,
  isGatewaySuspendUnavailableError,
} from "../../../../packages/gateway-protocol/src/restart-unavailable.ts";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store.ts";
import { visibleDeliverySessionMatches } from "../../lib/sessions/navigation.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { refreshChatBranches } from "./chat-history-branches.ts";
import { setChatError } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { QueuedChatSendOptions, QueuedChatSendResult } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { CHAT_OUTBOX_RETRY_DEFAULT_MS, retryableGatewayDelayMs } from "./chat-outbox-retry.ts";
import { readQueuedMessageById, updateQueuedMessage } from "./chat-queue.ts";
import { isActiveLeafChangedError } from "./chat-send-ack.ts";
import { restoreRejectedChatDelivery } from "./chat-send-composer.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { deliveryStateWriter, updateQueuedSendItem } from "./chat-send-queue-state.ts";
import {
  surfaceChatDeliveryFailure,
  chatOfflineQueueStorageError,
  reportChatQueueStorageFailure,
} from "./chat-send-support.ts";
import { formatConnectError } from "./connect-error.ts";
import {
  captureOutboxPayloadOwner,
  failOutboxPayload,
  prepareOutboxPayload,
  retireOutboxPayload,
} from "./outbox-payloads.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";

export function finishScopedChatSending(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  isVisible: () => boolean,
): void {
  if (host.chatSendingScopeKey !== storedChatOutboxScopeKey(scope) || !isVisible()) {
    return;
  }
  host.chatSendingScopeKey = null;
  host.chatSending = false;
}

export function settleQueuedChatSendFailure(
  host: ChatHost,
  queued: ChatQueueItem,
  prepared: ChatQueueItem,
  err: unknown,
  options: QueuedChatSendOptions | undefined,
  scope: StoredChatOutboxScope,
  scheduleRetry: (delayMs: number) => void,
): QueuedChatSendResult {
  const id = prepared.id;
  const { sessionKey } = scope;
  const routingSessionKey = prepared.routingSessionKey;
  const isVisible = () =>
    visibleDeliverySessionMatches(host, scope, routingSessionKey, options?.routingSessionKey);
  const storageMode = options?.storageMode ?? "durable";
  const setState = deliveryStateWriter(host, storageMode, id);
  const activeLeafChanged = isActiveLeafChangedError(err);
  const error = activeLeafChanged
    ? t("chat.sendErrors.activeLeafChanged")
    : formatConnectError(err);
  const reportFailure = (message = error, display?: { inline?: boolean }) => {
    surfaceChatDeliveryFailure(host, sessionKey, prepared.agentId, message, {
      ...display,
      routingSessionKey,
      presentationSessionKey: options?.routingSessionKey,
    });
  };
  const storageFailed = () =>
    reportChatQueueStorageFailure(
      host,
      sessionKey,
      prepared.agentId,
      chatOfflineQueueStorageError(),
      { routingSessionKey, presentationSessionKey: options?.routingSessionKey },
    );
  if (readQueuedMessageById(host, id)?.sendState === "held") {
    return "pending";
  }
  if (err instanceof GatewayPayloadLimitError) {
    if (!restoreRejectedChatDelivery(host, prepared, options)) {
      if (!setState("failed", error)) {
        return storageFailed();
      }
    }
    reportFailure();
    return "failed";
  }
  if (err instanceof GatewayProtocolRequestTimeoutError) {
    finishScopedChatSending(host, scope, isVisible);
    if (!readQueuedMessageById(host, id)) {
      return "pending";
    }
    const retained = setState("waiting-reconnect");
    if (!retained) {
      return storageFailed();
    }
    scheduleRetry(CHAT_OUTBOX_RETRY_DEFAULT_MS);
    return "pending";
  }
  const recoverable =
    !activeLeafChanged &&
    (err instanceof GatewayRequestError
      ? err.retryable
      : /gateway (?:not connected|closed)|websocket|disconnected/i.test(error));
  if (recoverable) {
    const failedBeforeTransport =
      err instanceof Error &&
      !(err instanceof GatewayRequestError) &&
      err.message === "gateway not connected";
    const retryDelayMs = retryableGatewayDelayMs(err);
    const safelyRejected = failedBeforeTransport || retryDelayMs !== null;
    if (!readQueuedMessageById(host, id)) {
      finishScopedChatSending(host, scope, isVisible);
      return "pending";
    }
    const rollbackAttempt = safelyRejected
      ? {
          sendAttempts: queued.sendAttempts,
          sendRequestStartedAtMs: queued.sendRequestStartedAtMs,
        }
      : {};
    if (storageMode === "memory") {
      const restore = failedBeforeTransport && restoreRejectedChatDelivery(host, prepared, options);
      if (!restore) {
        const waiting = updateQueuedSendItem(host, storageMode, id, (item) => ({
          ...item,
          ...rollbackAttempt,
          sendError: undefined,
          sendState: "waiting-reconnect",
        }));
        if (!waiting) {
          return storageFailed();
        }
        if (retryDelayMs !== null) {
          scheduleRetry(retryDelayMs);
        }
      }
      if (restore) {
        reportFailure(error);
      }
      return restore ? "failed" : "pending";
    }
    const awaitingGateway =
      isGatewayRestartUnavailableError(err) || isGatewaySuspendUnavailableError(err);
    const waiting = updateQueuedMessage(host, id, (item) => ({
      ...item,
      ...rollbackAttempt,
      sendError: awaitingGateway ? undefined : error,
      sendState: "waiting-reconnect",
    }));
    if (!waiting) {
      const restore = failedBeforeTransport && restoreRejectedChatDelivery(host, prepared, options);
      if (restore) {
        reportFailure();
        return "failed";
      }
      return storageFailed();
    }
    if (!awaitingGateway && isVisible()) {
      setChatError(
        host,
        retryDelayMs === null
          ? "Message will send when the Gateway reconnects."
          : "The Gateway asked us to retry this message shortly.",
      );
    }
    if (retryDelayMs !== null) {
      scheduleRetry(retryDelayMs);
    }
    return "pending";
  }
  finishScopedChatSending(host, scope, isVisible);
  const restoreCommand =
    options?.restoreOnTerminalFailure === true &&
    restoreRejectedChatDelivery(host, prepared, options);
  if (!restoreCommand) {
    if (!setState("failed", error)) {
      return storageFailed();
    }
  }
  if (isVisible() && activeLeafChanged) {
    void Promise.all([loadChatHistory(host), refreshChatBranches(host)]);
  }
  reportFailure(error, { inline: storageMode === "durable" && !restoreCommand });
  return "failed";
}

export async function prepareQueuedChatPayload(
  host: ChatHost,
  queued: ChatQueueItem,
  queuedSessionKey: string,
  routingSessionKey?: string,
  presentationSessionKey?: string,
): Promise<ChatQueueItem | QueuedChatSendResult> {
  const id = queued.id;
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const sessionKey = queued.sessionKey ?? queuedSessionKey;
  const ownerIsCurrent = captureOutboxPayloadOwner(
    host,
    resolveStoredUiConversationIdentity(host, sessionKey, queued.agentId),
  );
  const payload = await prepareOutboxPayload(host, { ...queued, sessionKey });
  const current = readQueuedMessageById(host, id);
  if (
    !connectionIsCurrent() ||
    !ownerIsCurrent() ||
    !current ||
    !sameQueuedDeliveryVersion(current, queued) ||
    isQueuedMessageBeingEdited(host, id)
  ) {
    if (
      payload.status === "ready" &&
      payload.update.attachmentPayload?.key !== queued.attachmentPayload?.key
    ) {
      retireOutboxPayload(payload.update);
    }
    return "pending";
  }
  if (payload.status === "failed") {
    const failed = failOutboxPayload(current, payload.reason);
    if (!updateQueuedMessage(host, id, () => failed)) {
      return reportChatQueueStorageFailure(
        host,
        sessionKey,
        queued.agentId,
        chatOfflineQueueStorageError(),
        { routingSessionKey, presentationSessionKey },
      );
    }
    surfaceChatDeliveryFailure(host, sessionKey, queued.agentId, failed.sendError, {
      routingSessionKey,
      presentationSessionKey,
    });
    return "failed";
  }
  const hydrated = chatOutboxOwner(host).adoptPayload(host, queued, payload.update);
  if (!hydrated || typeof hydrated === "string") {
    // Once adoption commits, the queue owns those bytes even if a listener replaces the input.
    if (
      payload.update.attachmentPayload?.key !== queued.attachmentPayload?.key &&
      hydrated !== "superseded" &&
      hydrated !== "unverified"
    ) {
      retireOutboxPayload(payload.update);
    }
    return hydrated === "storage-failed" || hydrated === "unverified"
      ? reportChatQueueStorageFailure(
          host,
          sessionKey,
          queued.agentId,
          chatOfflineQueueStorageError(),
          { routingSessionKey, presentationSessionKey },
        )
      : "pending";
  }
  return hydrated;
}
