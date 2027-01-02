import {
  GatewayPayloadLimitError,
  GatewayProtocolRequestTimeoutError,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isGatewayRestartUnavailableError,
  isGatewaySuspendUnavailableError,
} from "../../../../packages/gateway-protocol/src/restart-unavailable.ts";
import {
  GatewayRequestError,
  resolveGatewayErrorDetailCode,
} from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { recordingTarget, saveRecording } from "../../lib/chat/recording-target.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { refreshChatBranches } from "./chat-history-branches.ts";
import { setChatError } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { QueuedChatSendOptions, QueuedChatSendResult } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import {
  CHAT_OUTBOX_RETRY_DEFAULT_MS,
  retryableGatewayDelayMs,
} from "./chat-outbox-retry-delay.ts";
import { readQueuedMessageById, updateQueuedMessage } from "./chat-queue.ts";
import { isActiveLeafChangedError } from "./chat-send-ack.ts";
import { restoreRejectedChatDelivery } from "./chat-send-composer.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import {
  deliveryStateWriter,
  queuedChatRejectionState,
  updateQueuedSendItem,
} from "./chat-send-queue-state.ts";
import { PendingChatAdmission } from "./chat-send-request.ts";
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
  prepared: ChatQueueItem,
  err: unknown,
  options: QueuedChatSendOptions | undefined,
  scope: StoredChatOutboxScope,
  scheduleRetry: (delayMs: number) => void,
  {
    finishSending,
    isVisible,
    presentationSessionKey,
  }: {
    finishSending: () => void;
    isVisible: () => boolean;
    presentationSessionKey: string;
  },
): QueuedChatSendResult {
  const id = prepared.id;
  const { sessionKey } = scope;
  const routingSessionKey = prepared.routingSessionKey;
  const restoreComposer = () =>
    !prepared.replacesQueued && isVisible() && restoreRejectedChatDelivery(host, prepared, options);
  const storageMode = options?.storageMode ?? "durable";
  const setState = deliveryStateWriter(host, storageMode, id, queued);
  const reason =
    err instanceof GatewayRequestError ? asOptionalRecord(err.details)?.reason : undefined;
  const refusedFirstMessage =
    err instanceof GatewayRequestError &&
    queued.retryLifecycleRevision === undefined &&
    !queued.expectedLeafEntryId;
  const rejectionState =
    reason === "chat-request-conflict"
      ? "held"
      : refusedFirstMessage
        ? "failed"
        : queuedChatRejectionState(queued);
  const activeLeafChanged = isActiveLeafChangedError(err);
  if (recordingTarget(prepared.attachments) && activeLeafChanged) {
    finishSending();
    return updateQueuedSendItem(host, storageMode, id, (entry) => saveRecording(entry, "local"))
      ? "failed"
      : "storage-failed";
  }
  const originalGone = reason === "queued-message-gone";
  const error = activeLeafChanged
    ? t("chat.sendErrors.activeLeafChanged")
    : formatConnectError(err);
  const reportFailure = (message = error, display?: { inline?: boolean }) => {
    surfaceChatDeliveryFailure(host, sessionKey, prepared.agentId, message, {
      ...display,
      routingSessionKey,
      presentationSessionKey,
    });
  };
  const storageFailed = () =>
    reportChatQueueStorageFailure(
      host,
      sessionKey,
      prepared.agentId,
      chatOfflineQueueStorageError(),
      { routingSessionKey, presentationSessionKey },
    );
  if (readQueuedMessageById(host, id)?.sendState === "held") {
    return "pending";
  }
  if (originalGone) {
    finishSending();
    const failed = updateQueuedSendItem(host, storageMode, id, (item) => ({
      ...item,
      replacesQueued: undefined,
      sendRunId: generateUUID(),
      sendAttempts: 0,
      waitingForInjection: undefined,
      sendError: error,
      sendState: "failed",
    }));
    if (!failed) {
      return storageFailed();
    }
    reportFailure();
    return "failed";
  }
  if (
    err instanceof GatewayRequestError &&
    resolveGatewayErrorDetailCode(err) === "session_actor_reconciliation"
  ) {
    finishSending();
    const held = updateQueuedSendItem(host, storageMode, id, (item) => ({
      ...item,
      sendState: "held",
      sendError: error,
      retryLifecycleRevision: item.retryLifecycleRevision ?? null,
    }));
    if (!held) {
      return storageFailed();
    }
    reportFailure(error, { inline: storageMode === "durable" });
    return "failed";
  }
  if (err instanceof GatewayPayloadLimitError) {
    if (!restoreComposer()) {
      if (!setState(rejectionState, error)) {
        return storageFailed();
      }
    }
    reportFailure();
    return "failed";
  }
  const retryDelayMs = retryableGatewayDelayMs(err);
  if (err instanceof PendingChatAdmission || err instanceof GatewayProtocolRequestTimeoutError) {
    finishSending();
    if (!readQueuedMessageById(host, id)) {
      return "pending";
    }
    const retained =
      err instanceof PendingChatAdmission
        ? updateQueuedSendItem(host, storageMode, id, (item) => ({
            ...item,
            admissionPending: true,
            retryLifecycleRevision:
              item.retryLifecycleRevision !== undefined
                ? item.retryLifecycleRevision
                : err.lifecycleRevision,
            expectedLeafEntryId: err.expectedLeafEntryId,
            sendState: "waiting-reconnect",
            sendError: undefined,
          }))
        : setState("waiting-reconnect");
    if (!retained) {
      return storageFailed();
    }
    scheduleRetry(retryDelayMs ?? CHAT_OUTBOX_RETRY_DEFAULT_MS);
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
          sendAttempts: queued.sendAttempts,
          sendRequestStartedAtMs: queued.sendRequestStartedAtMs,
        }
      : {};
    const expectedWait =
      isGatewayRestartUnavailableError(err) || isGatewaySuspendUnavailableError(err);
    if (storageMode === "memory") {
      const restore = failedBeforeTransport && restoreComposer();
      if (!restore) {
        const waiting = updateQueuedSendItem(host, storageMode, id, (item) => ({
          ...item,
          ...rollbackAttempt,
          sendError: expectedWait ? undefined : error,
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
    const awaitingIdle = reason === "chat-session-busy";
    const guard = options?.retryGuard;
    if (awaitingIdle && guard) {
      guard.awaitingIdle = true;
    } else if (
      options?.interrupted &&
      guard &&
      retryDelayMs !== null &&
      err instanceof GatewayRequestError &&
      err.gatewayCode === "UNAVAILABLE" &&
      asOptionalRecord(err.details)?.method === "chat.send"
    ) {
      guard.interruptDelayMs = retryDelayMs;
    }
    if (options?.interrupted && (awaitingIdle || guard?.interruptDelayMs !== undefined)) {
      const { runId, replyId, branch, busy, revision } = options.interrupted;
      branch.set(id, { runId, replyId, busy: awaitingIdle || busy, revision });
      return setState("failed", error) ? "pending" : storageFailed();
    }
    const waiting = updateQueuedMessage(host, id, (item) => ({
      ...item,
      ...rollbackAttempt,
      sendError: expectedWait ? undefined : error,
      sendState: "waiting-reconnect",
    }));
    if (!waiting) {
      const restore = failedBeforeTransport && restoreComposer();
      if (restore) {
        reportFailure();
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
