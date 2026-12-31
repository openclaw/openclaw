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
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { refreshChatBranches } from "./chat-history-branches.ts";
import { setChatError } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { QueuedChatSendOptions, QueuedChatSendResult } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { CHAT_OUTBOX_RETRY_DEFAULT_MS, retryableGatewayDelayMs } from "./chat-outbox-retry.ts";
import { readQueuedMessageById, updateQueuedMessage } from "./chat-queue.ts";
import { isActiveLeafChangedError, isChatSessionBusyError } from "./chat-send-ack.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import {
  type deliveryStateWriter,
  queuedChatRejectionState,
  updateQueuedSendItem,
} from "./chat-send-queue-state.ts";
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

export function settleQueuedChatSendFailure(
  host: ChatHost,
  queued: ChatQueueItem,
  err: unknown,
  options: QueuedChatSendOptions | undefined,
  scheduleRetry: (delayMs: number) => void,
  {
    finishSending,
    isVisible,
    restoreComposer,
    setState,
    reportFailure,
    storageFailed,
  }: {
    finishSending: () => void;
    isVisible: () => boolean;
    restoreComposer: () => boolean;
    setState: ReturnType<typeof deliveryStateWriter>;
    reportFailure: (error: string, display?: { inline?: boolean }) => void;
    storageFailed: () => "storage-failed";
  },
): QueuedChatSendResult {
  const { id } = queued;
  const storageMode = options?.storageMode ?? "durable";
  const rejectionState = queuedChatRejectionState(queued);
  const activeLeafChanged = isActiveLeafChangedError(err);
  const error = activeLeafChanged
    ? t("chat.sendErrors.activeLeafChanged")
    : formatConnectError(err);
  if (readQueuedMessageById(host, id)?.sendState === "held") {
    return "pending";
  }
  if (err instanceof GatewayPayloadLimitError) {
    if (!restoreComposer()) {
      if (!setState(rejectionState, error)) {
        return storageFailed();
      }
    }
    reportFailure(error);
    return "failed";
  }
  if (err instanceof GatewayProtocolRequestTimeoutError) {
    finishSending();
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
  const failedBeforeTransport =
    err instanceof Error &&
    !(err instanceof GatewayRequestError) &&
    err.message === "gateway not connected";
  const retryDelayMs = retryableGatewayDelayMs(err);
  const safelyRejected = failedBeforeTransport || retryDelayMs !== null;
  const rejectedRetry =
    safelyRejected && queued.retryLifecycleRevision !== undefined && !queued.sendAttempts;
  if (recoverable && !rejectedRetry) {
    if (!readQueuedMessageById(host, id)) {
      finishSending();
      return "pending";
    }
    const rollbackAttempt = safelyRejected
      ? {
          offlineTarget: queued.offlineTarget,
          sendAttempts: queued.sendAttempts,
          sendRequestStartedAtMs: queued.sendRequestStartedAtMs,
        }
      : {};
    const memory = storageMode === "memory";
    if (memory && failedBeforeTransport && restoreComposer()) {
      reportFailure(error);
      return "failed";
    }
    const awaitingIdle = !memory && isChatSessionBusyError(err);
    if (awaitingIdle && options?.retryGuard) {
      options.retryGuard.awaitingIdle = true;
    }
    const expectedWait =
      memory ||
      awaitingIdle ||
      isGatewayRestartUnavailableError(err) ||
      isGatewaySuspendUnavailableError(err);
    const waiting = updateQueuedSendItem(host, storageMode, id, (item) => ({
      ...item,
      ...rollbackAttempt,
      sendError: expectedWait ? undefined : error,
      sendState: "waiting-reconnect",
    }));
    if (!waiting) {
      if (!memory && failedBeforeTransport && restoreComposer()) {
        reportFailure(error);
        return "failed";
      }
      return storageFailed();
    }
    if (!expectedWait && isVisible()) {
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
  finishSending();
  const restoreCommand = options?.restoreOnTerminalFailure === true && restoreComposer();
  if (!restoreCommand) {
    if (!setState(rejectionState, error)) {
      return storageFailed();
    }
  }
  if (isVisible() && activeLeafChanged) {
    void Promise.all([
      loadChatHistory(host, { reconcileBeforeSend: true }),
      refreshChatBranches(host),
    ]);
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
  const presentation = { routingSessionKey, presentationSessionKey };
  const storageFailed = () =>
    reportChatQueueStorageFailure(
      host,
      sessionKey,
      queued.agentId,
      chatOfflineQueueStorageError(),
      presentation,
    );
  if (payload.status === "failed") {
    const failed = failOutboxPayload(current, payload.reason);
    if (!updateQueuedMessage(host, id, () => failed)) {
      return storageFailed();
    }
    surfaceChatDeliveryFailure(host, sessionKey, queued.agentId, failed.sendError, presentation);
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
    return hydrated === "storage-failed" || hydrated === "unverified" ? storageFailed() : "pending";
  }
  return hydrated;
}
