import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import {
  classifyControlUiErrorOutcome,
  getControlUiSendTiming,
  rekeyControlUiSendTiming,
} from "../../app/interaction-timing.ts";
import { t } from "../../i18n/index.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { trimHumanMentions } from "../../lib/chat/human-mentions.ts";
import { persistRecordingOutcome } from "../../lib/chat/outbox-payload-store.runtime.ts";
import {
  INTERRUPTED_SETTINGS_WAIT_ERROR,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import {
  recordingTarget,
  currentRecordingTarget,
  saveRecording,
} from "../../lib/chat/recording-target.ts";
import { isAgentRuntimeRestrictionErrorDetails } from "../../lib/protocol-validators.generated/session-input.js";
import {
  scopedAgentIdForSession,
  visibleDeliverySessionMatches,
} from "../../lib/sessions/navigation.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { discardChatAttachmentDataUrls } from "./attachment-payload-store.ts";
import { readChatCommandTargetAccess } from "./chat-commands.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  chatHistoryRequests,
  pendingChatBranchChange,
  resolveChatRefreshSendLeaf,
  setChatError,
  startLocalTurn,
} from "./chat-history-state.ts";
import { loadChatHistory, refreshChatHistoryAfterRetry } from "./chat-history.ts";
import { captureChatNativeRuntimeRecovery } from "./chat-model-recovery.runtime.ts";
import {
  flushStoredChatOutbox,
  scheduleStoredChatOutboxRetry,
  type QueuedChatSendOptions,
  type QueuedChatSendResult,
} from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { adoptQueuedEdit } from "./chat-pending-inputs.ts";
import { excludeComposerAttachments, readQueuedMessageById } from "./chat-queue.ts";
import { formatTerminalChatSendAckError, isTerminalFailureChatSendAck } from "./chat-send-ack.ts";
import { restoreRejectedChatDelivery } from "./chat-send-composer.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { chatOutboxDrainDependencies, sendQueuedChatMessage } from "./chat-send-delivery.ts";
import {
  prepareQueuedChatPayload,
  settleQueuedChatSendFailure,
} from "./chat-send-queue-runtime.ts";
import {
  chatSendJoinsRun,
  deliveryStateWriter,
  finishChatDeliveryAdmission,
  queuedChatRejectionState,
  resolveQueuedChatLeaf,
  settleDeliverySettings,
  updateQueuedSendItem,
  waitForQueuedChatHistory,
} from "./chat-send-queue-state.ts";
import {
  prepareChatSendSettings,
  requestChatSend,
  requestStoredChatSend,
} from "./chat-send-request.ts";
import { beginChatSending } from "./chat-send-state.ts";
import {
  acceptsChatAmbientContext,
  chatOfflineQueueStorageError,
  chatQueueCleanupError,
  reportChatQueueStorageFailure,
  retireDeliveredQueuedUserTurn,
  surfaceChatDeliveryFailure,
} from "./chat-send-support.ts";
import { refreshChatSessionListForTarget } from "./chat-session.ts";
import { attachmentBatchRejection } from "./components/chat-attachment-admission.ts";
import { formatConnectError } from "./connect-error.ts";
import { readChatSessionProjectionScope, reduceChatSessionProjection } from "./history-merge.ts";
import { captureOutboxPayloadOwner } from "./outbox-payloads.ts";
import {
  adoptStartedChatRun,
  hasDirectSessionRun,
  reconcileChatRunLifecycle,
} from "./run-lifecycle.ts";
import { resetToolStream } from "./tool-stream-state.ts";
import { buildLocalUserMessage } from "./user-message-content.ts";

export {
  flushStoredChatOutbox,
  resumeStoredChatOutboxes,
  scheduleStoredChatOutboxDrain,
} from "./chat-outbox-drain.ts";
export { chatOutboxDrainDependencies } from "./chat-send-delivery.ts";

export async function sendPreparedChatQueueItem(
  host: ChatHost,
  preparedItem: ChatQueueItem,
  initialLeafEntryId: string | null | undefined,
  options: QueuedChatSendOptions | undefined,
  queuedSessionKey: string,
  allowNativeRecovery: boolean,
  retryOwnerIsCurrent: () => boolean,
): Promise<QueuedChatSendResult> {
  let queued = preparedItem;
  const id = queued.id;
  // A Retry hint owns presentation only; automatic delivery follows its wire route.
  const presentationSessionKey =
    options?.routingSessionKey ?? queued.routingSessionKey ?? queued.sessionKey ?? queuedSessionKey;
  const storageMode = options?.storageMode ?? "durable";
  const approvedCommand = options?.target ? queued.localCommandName : undefined;
  if (
    storageMode === "durable" &&
    (queued.attachments?.length || queued.attachmentPayload || queued.attachmentStorageError)
  ) {
    const prepared = await prepareQueuedChatPayload(
      host,
      queued,
      queuedSessionKey,
      queued.routingSessionKey,
      presentationSessionKey,
    );
    if (typeof prepared === "string") {
      return prepared;
    }
    if ((!options?.interrupted || host.chatRunId) && !retryOwnerIsCurrent()) {
      return "failed";
    }
    queued = prepared;
  }
  const checkRetry =
    queued.retryLifecycleRevision !== undefined && !options?.verifyBackgroundRetry
      ? retryOwnerIsCurrent
      : undefined;
  let verifiedLeaf = initialLeafEntryId;
  const replacedSubscription = () =>
    options?.interrupted &&
    options.interrupted.subscription !== chatHistoryRequests(host).subscriptionReady;
  let settingsPrepared = false;
  return settleDeliverySettings(
    host,
    queued,
    storageMode,
    queued.sessionKey ?? queuedSessionKey,
    options,
    async function deliver(settledItem, backgroundRetryLeaf): Promise<QueuedChatSendResult> {
      const queueSessionKey = queued.sessionKey ?? queuedSessionKey;
      const refreshTarget = options?.refreshTarget;
      const reverify = replacedSubscription();
      const verifySettledInterrupt =
        options?.interrupted && !host.chatRunId && !options.canDispatch?.();
      if (reverify && !verifySettledInterrupt && !retryOwnerIsCurrent()) {
        return "pending";
      }
      if (
        reverify ||
        verifySettledInterrupt ||
        (refreshTarget && pendingChatBranchChange(host)) ||
        (host.chatLoading &&
          (checkRetry ||
            (refreshTarget && resolveChatRefreshSendLeaf(host, refreshTarget) === undefined)))
      ) {
        const ready = await waitForQueuedChatHistory(host, settledItem, queueSessionKey, options);
        if (ready === "storage-failed") {
          return ready;
        }
        if (!retryOwnerIsCurrent()) {
          return "failed";
        }
        if (!ready) {
          return "pending";
        }
        if (options?.interrupted) {
          verifiedLeaf = ready.expectedLeafEntryId;
        }
        return settleDeliverySettings(
          host,
          ready.item,
          storageMode,
          queueSessionKey,
          options,
          deliver,
          checkRetry,
        );
      }
      if (!retryOwnerIsCurrent()) {
        return "failed";
      }
      const expectedLeafEntryId =
        backgroundRetryLeaf !== undefined
          ? backgroundRetryLeaf
          : checkRetry || refreshTarget
            ? resolveQueuedChatLeaf(host, settledItem, options)
            : verifiedLeaf;
      const routingSessionKey = queued.routingSessionKey;
      const route = routingSessionKey ?? queueSessionKey;
      let prepared = finishChatDeliveryAdmission(host, settledItem, storageMode, options);
      if (typeof prepared !== "string" && queued.attachmentPayload) {
        prepared = { ...prepared, attachments: queued.attachments };
      }
      if (typeof prepared === "string") {
        return prepared;
      }
      if ((refreshTarget || options?.interrupted) && !settingsPrepared) {
        const repair = prepareChatSendSettings(host, route, prepared.agentId, prepared.sessionId);
        settingsPrepared = true;
        if (repair) {
          return settleDeliverySettings(
            host,
            settledItem,
            storageMode,
            queueSessionKey,
            options,
            deliver,
            checkRetry,
            repair,
          );
        }
      }
      if (!prepared.sendRunId || !prepared.sendState) {
        const sessionKey = prepared.sessionKey ?? queuedSessionKey;
        prepared =
          updateQueuedSendItem(host, storageMode, prepared.id, (item) => ({
            ...item,
            sendAttempts: item.sendAttempts ?? 0,
            sendRunId: item.sendRunId ?? generateUUID(),
            sendState: host.connected && host.client ? "sending" : "waiting-reconnect",
            sessionKey,
            agentId: item.agentId ?? scopedAgentIdForSession(host, sessionKey),
          })) ?? "storage-failed";
      }
      if (typeof prepared === "string") {
        return reportChatQueueStorageFailure(
          host,
          queueSessionKey,
          queued.agentId,
          chatOfflineQueueStorageError(),
          { routingSessionKey, presentationSessionKey },
        );
      }
      if (approvedCommand) {
        prepared = {
          ...prepared,
          refreshSessions: true,
          text: prepared.localCommandArgs
            ? `/${approvedCommand} ${prepared.localCommandArgs}`
            : `/${approvedCommand}`,
        };
      }
      const submitted = trimHumanMentions(prepared.text, prepared.mentions);
      const message = prepared.intent ? prepared.text : submitted.text;
      const attachments =
        (queued.attachmentPayload ? queued.attachments : prepared.attachments) ?? [];
      if (!message && attachments.length === 0) {
        return chatOutboxOwner(host).remove(host, id)
          ? "sent"
          : reportChatQueueStorageFailure(
              host,
              queueSessionKey,
              prepared.agentId,
              chatOfflineQueueStorageError(),
              { routingSessionKey, presentationSessionKey },
            );
      }
      const sessionKey = prepared.sessionKey ?? host.sessionKey;
      const scope = { sessionKey, ...(prepared.agentId ? { agentId: prepared.agentId } : {}) };
      const matchesSelection = (selection: Parameters<typeof visibleDeliverySessionMatches>[0]) =>
        visibleDeliverySessionMatches(selection, scope, routingSessionKey, presentationSessionKey);
      const isVisible = () => matchesSelection(host);
      const restoreComposer = () =>
        isVisible() && restoreRejectedChatDelivery(host, prepared, options);
      const reportFailure = (error: string, display?: { inline?: boolean }) =>
        surfaceChatDeliveryFailure(host, sessionKey, prepared.agentId, error, {
          ...display,
          routingSessionKey,
          presentationSessionKey,
        });
      const setState = deliveryStateWriter(host, storageMode, id, queued);
      const storageFailed = (error = chatOfflineQueueStorageError()) =>
        reportChatQueueStorageFailure(host, sessionKey, prepared.agentId, error, {
          routingSessionKey,
          presentationSessionKey,
        });
      const settledInterrupt = options?.interrupted && !host.chatRunId;
      if (settledInterrupt && !acceptsChatAmbientContext(message)) {
        return setState("held", t("chat.sendErrors.reviewDraft")) ? "failed" : storageFailed();
      }
      if (options?.target) {
        const access = readChatCommandTargetAccess(host, options.target);
        if (!access.allowed) {
          if (!setState(queuedChatRejectionState(queued), access.reason)) {
            return storageFailed();
          }
          reportFailure(access.reason);
          return "failed";
        }
      }
      if (!host.connected || !host.client) {
        const waiting = setState("waiting-reconnect");
        if (!waiting && restoreComposer()) {
          return "failed";
        }
        if (!waiting) {
          return storageFailed();
        }
        return "pending";
      }

      if (
        !options?.userInitiated &&
        attachments.some((clip) => clip.recordedAudio && !clip.recordingRevision)
      ) {
        return setState(
          queuedChatRejectionState(queued),
          t("chat.queue.recordingDestinationUnknown"),
        )
          ? "failed"
          : storageFailed();
      }
      const attachmentError = attachmentBatchRejection(attachments, host.hello?.policy);
      if (attachmentError !== undefined) {
        if (!restoreComposer()) {
          if (!setState(queuedChatRejectionState(queued), attachmentError)) {
            return storageFailed();
          }
        }
        reportFailure(attachmentError);
        return "failed";
      }

      const recording = recordingTarget(attachments);
      if (
        recording &&
        (prepared.savedRecording ||
          (isVisible() && !host.chatLoading && !currentRecordingTarget(host, recording)))
      ) {
        return updateQueuedSendItem(host, storageMode, id, (entry) => saveRecording(entry, "local"))
          ? "failed"
          : storageFailed();
      }
      const requestConnectionIsCurrent = captureChatConnectionOwner(host);
      const ownsRetry = (prepared.sendAttempts ?? 0) > 0 && captureOutboxPayloadOwner(host, scope);
      const runId = prepared.sendRunId ?? generateUUID();
      const startedAt = Date.now();
      const requestStartedAtMs = performance.now();
      const waitingForInjection =
        prepared.sendAttempts || prepared.replacesQueued
          ? prepared.waitingForInjection
          : chatSendJoinsRun(
              host,
              runId,
              isVisible() &&
                prepared.queueMode !== "interrupt" &&
                Boolean(prepared.queueMode || options?.allowActiveRunSend),
            );
      const sendingItem = updateQueuedSendItem(host, storageMode, id, (item) => ({
        ...item,
        sendAttempts: (item.sendAttempts ?? 0) + 1,
        retryLifecycleRevision:
          item.retryLifecycleRevision !== undefined
            ? item.retryLifecycleRevision
            : options?.backgroundRevision,
        waitingForInjection,
        ...(!item.sendAttempts && !item.offlineTarget && options?.backgroundRevision !== undefined
          ? { offlineTarget: "captured" as const, expectedLeafEntryId: expectedLeafEntryId ?? null }
          : {}),
        sendError: undefined,
        sendRunId: runId,
        sendState: "sending",
        sendRequestStartedAtMs: requestStartedAtMs,
        sessionKey,
        sessionId:
          item.sessionId ?? (isVisible() ? (host.currentSessionId ?? undefined) : undefined),
        agentId: prepared.agentId,
      }));
      if (!sendingItem) {
        return storageFailed();
      }
      const recoverNativeRuntime =
        allowNativeRecovery && isVisible()
          ? captureChatNativeRuntimeRecovery(host, route)
          : undefined;
      const buildSubmittedUserMessage = () =>
        buildLocalUserMessage(
          {
            ...prepared,
            text: message,
            mentions: submitted.mentions,
            attachments,
            createdAt: startedAt,
            runId,
            waitingForInjection,
          },
          "complete",
        );
      const finishSending = beginChatSending(host, matchesSelection, scope);
      if (isVisible()) {
        if (!host.chatRunId) {
          resetToolStream(host, { preserveResults: true });
          host.providerPolicyNotice = null;
        }
        setChatError(host, null);
        reconcileChatRunLifecycle(host, {
          clearRunStatus: true,
          clearIndicators: !host.chatRunId,
        });
      }

      const sendTiming = getControlUiSendTiming(runId);
      const settleRecording = async (next: string | null): Promise<QueuedChatSendResult> => {
        const renewed = await persistRecordingOutcome(sendingItem, next).catch(() => false);
        const current = readQueuedMessageById(host, id);
        if (
          !requestConnectionIsCurrent() ||
          !current ||
          !sameQueuedDeliveryVersion(current, sendingItem)
        ) {
          return "pending";
        }
        const retained = updateQueuedSendItem(host, storageMode, id, (entry) =>
          next && renewed
            ? {
                ...saveRecording(entry, "send"),
                savedRecording: undefined,
                sendRunId: next,
                sendAttempts: 0,
                sendRequestStartedAtMs: undefined,
              }
            : saveRecording(entry, "local"),
        );
        return retained ? "failed" : storageFailed();
      };
      const requests = chatHistoryRequests(host);
      let turn: typeof requests.localTurn;
      try {
        if (replacedSubscription() || (options?.canDispatch && !options.canDispatch())) {
          if (!setState(queuedChatRejectionState(queued), INTERRUPTED_SETTINGS_WAIT_ERROR)) {
            sendTiming?.cancel();
            return storageFailed();
          }
          reportFailure(INTERRUPTED_SETTINGS_WAIT_ERROR);
          if (isVisible()) {
            sendTiming?.finish("error");
          } else {
            sendTiming?.cancel();
          }
          return "failed";
        }
        const deliveryLeafEntryId =
          prepared.intent ||
          prepared.admissionPending ||
          (prepared.offlineTarget && !options?.interrupted)
            ? prepared.expectedLeafEntryId
            : expectedLeafEntryId === undefined && sendingItem.sessionId
              ? null
              : expectedLeafEntryId;
        const steering = prepared.queueMode === "steer" && isVisible() && hasDirectSessionRun(host);
        const joinsSessionRun = (steering || waitingForInjection) && !host.chatRunId;
        const request = routingSessionKey === undefined ? requestStoredChatSend : requestChatSend;
        const { currentSessionId: sessionId, sessions } = host;
        const resuming = sessionId && host.reconnectResumeSessionId === sessionId;
        const ordinary =
          !prepared.queueMode && !prepared.intent && !sendingItem.offlineTarget && !joinsSessionRun;
        const ownsPane = () =>
          requestConnectionIsCurrent() && host.sessions === sessions && isVisible();
        const beginTurn = () => startLocalTurn(host, runId, requestStartedAtMs, ownsPane);
        if (ordinary && !ownsRetry && !resuming && !host.chatRunId && isVisible()) {
          turn = requests.localTurn = beginTurn();
        }
        const ack = await request(host, {
          message,
          workContext: prepared.workContext,
          appContext: prepared.appContext,
          mentions: submitted.mentions,
          attachments: attachments.length ? attachments : undefined,
          runId,
          sessionKey: route,
          agentId: prepared.agentId,
          ...(!attachments.some((clip) => clip.recordedAudio && !clip.recordingRevision) &&
          sendingItem.localCommandName !== "reset" &&
          (sendingItem.sessionId || sendingItem.localCommandName || sendingItem.intent)
            ? { resentOnReconnect: true }
            : {}),
          retryLifecycleRevision: sendingItem.retryLifecycleRevision,
          settingsPrepared,
          ...(recording || sendingItem.offlineTarget
            ? { expectedSessionId: recording?.sessionId ?? sendingItem.sessionId }
            : {}),
          ...(sendingItem.sessionId ? { sessionId: sendingItem.sessionId } : {}),
          ...(prepared.intent ? { intent: prepared.intent, sessionId: prepared.sessionId } : {}),
          ...(settledInterrupt ? { requireIdle: true } : { queueMode: prepared.queueMode }),
          ...(prepared.replacesQueued ? { replacesQueued: prepared.replacesQueued } : {}),
          ...(prepared.widgetPrompt ? { widgetPrompt: true } : {}),
          ...(recording
            ? { expectedLeafEntryId: recording.leaf }
            : prepared.queueMode !== "steer" && deliveryLeafEntryId !== undefined
              ? { expectedLeafEntryId: deliveryLeafEntryId }
              : {}),
          ...(prepared.replyToId ? { replyToId: prepared.replyToId } : {}),
        });
        if (!requestConnectionIsCurrent() || (ownsRetry && !ownsRetry())) {
          return "pending";
        }
        if (isTerminalFailureChatSendAck(ack)) {
          if (ack.stopReason === "restart" && storageMode === "durable") {
            return setState("waiting-reconnect") ? "pending" : storageFailed();
          }
          if (recording && ack.status === "timeout") {
            return await settleRecording(ack.retryAbortedAttempt ? `retry:${runId}` : null);
          }
          const error = formatTerminalChatSendAckError(ack, "chat");
          finishSending();
          const restoreCommand = options?.restoreOnTerminalFailure === true && restoreComposer();
          const failureSaved =
            restoreCommand || Boolean(setState(options?.interrupted ? "held" : "failed", error));
          if (isVisible()) {
            const projectionScope = readChatSessionProjectionScope(host, {
              sessionKey: route,
              agentId: prepared.agentId,
            });
            reduceChatSessionProjection(
              host,
              { type: "sendFailed", runId },
              { scope: projectionScope },
            );
            const ownsLocalRun = host.chatRunId === ack.runId;
            reconcileChatRunLifecycle(host, {
              outcome: "interrupted",
              sessionStatus: ack.status === "error" ? "failed" : "killed",
              runId: ack.runId,
              sessionKey: route,
              clearIndicators: ownsLocalRun,
              clearLocalRun: ownsLocalRun,
              clearToolStreamForRun: ownsLocalRun,
              publishRunStatus: false,
              armLocalTerminalReconcile: (!host.chatRunId || ownsLocalRun) && ack.runId === runId,
            });
          }
          if (!failureSaved) {
            return storageFailed();
          }
          reportFailure(error, {
            inline: storageMode === "durable" && !restoreCommand,
          });
          if (isVisible()) {
            sendTiming?.finish(ack.status === "timeout" ? "timeout" : "error");
          } else {
            sendTiming?.cancel();
          }
          return "failed";
        }
        const completed = ack.status === "ok";
        const interrupted = options?.interrupted;
        if (
          !completed &&
          interrupted &&
          ack.runId !== interrupted.runId &&
          requests.interruptRetries === interrupted.branch &&
          host.currentSessionId === sessionId &&
          ownsPane()
        ) {
          const previous = requests.localTurn;
          turn = requests.localTurn = beginTurn();
          if (previous?.deferred && previous.runId === interrupted.runId && previous.isCurrent()) {
            turn.deferred = true;
          }
        }
        if (turn && requests.localTurn === turn) {
          const acknowledged = { runId: ack.runId, acked: true };
          requests.localTurn = completed ? undefined : Object.assign(turn, acknowledged);
        }
        if (!completed && isVisible()) {
          if ((!host.chatRunId && !joinsSessionRun) || prepared.queueMode === "interrupt") {
            adoptStartedChatRun(host, ack.runId, startedAt);
          }
          const acknowledgedAt = performance.now();
          if (
            acknowledgedAt - requestStartedAtMs >= 5_000 &&
            ack.runId === runId &&
            host.chatRunId === runId &&
            sendingItem.sessionId &&
            sendingItem.sessionId === host.currentSessionId
          ) {
            chatHistoryRequests(host).delayedAck = {
              runId,
              sessionId: sendingItem.sessionId,
              connectionEpoch: host.connectionEpoch,
              readAfter: acknowledgedAt + 5_000,
            };
          }
        }
        if (prepared.replacesQueued && isVisible()) {
          adoptQueuedEdit(host, { ...prepared, sendRunId: ack.runId });
        }
        const inputConsumed = completed && ack.messageSeq !== undefined;
        const projectedMessage =
          storageMode === "memory" && !inputConsumed ? buildSubmittedUserMessage() : null;
        let retirement: Awaited<ReturnType<typeof retireDeliveredQueuedUserTurn>> = "retired";
        if (storageMode === "durable" || inputConsumed) {
          retirement = await retireDeliveredQueuedUserTurn(host, runId, scope, {
            inputConsumed,
            routingSessionKey,
            storageMode,
          });
          if (retirement === "stale" || !requestConnectionIsCurrent()) {
            return "pending";
          }
          chatOutboxOwner(host).syncHost(host);
        }
        if (storageMode === "memory") {
          chatOutboxOwner(host).remove(host, id);
        }
        const retirementFailed = retirement === "storage-failed";
        if (isVisible()) {
          const projectionScope = readChatSessionProjectionScope(host, {
            sessionKey: route,
            agentId: prepared.agentId,
          });
          if (projectedMessage) {
            reduceChatSessionProjection(
              host,
              { type: "sendPending", runId, message: projectedMessage },
              { scope: projectionScope },
            );
          }
          if (ack.runId !== runId) {
            reduceChatSessionProjection(
              host,
              { type: "sendAcknowledged", previousRunId: runId, runId: ack.runId },
              { scope: projectionScope },
            );
          }
          if (completed) {
            const ownsLocalRun = host.chatRunId === ack.runId;
            reconcileChatRunLifecycle(host, {
              outcome: "done",
              sessionStatus: "done",
              runId: ack.runId,
              sessionKey: route,
              clearIndicators: ownsLocalRun,
              clearLocalRun: ownsLocalRun,
              clearToolStreamForRun: true,
              publishRunStatus: false,
              armLocalTerminalReconcile: (!host.chatRunId || ownsLocalRun) && ack.runId === runId,
            });
            // A failed retirement must not schedule a new pass behind the drain's global stop.
            if (retirement === "retired") {
              const history =
                ownsRetry &&
                ack.runId === runId &&
                sendingItem.sessionId &&
                sendingItem.sessionId === host.currentSessionId
                  ? refreshChatHistoryAfterRetry(host, sendingItem.sessionId, runId, ownsRetry)
                  : loadChatHistory(host, { fresh: true });
              void history.then(() => flushStoredChatOutbox(host, chatOutboxDrainDependencies));
            }
          } else {
            const setupHeld =
              prepared.sessionId &&
              host.sessionsResult?.sessions.some(
                (row) =>
                  row.sessionId === prepared.sessionId &&
                  ["requested", "provisioning", "syncing", "starting"].includes(
                    row.placement?.state ?? "",
                  ),
              );
            if (prepared.queueMode !== "steer" && ack.messageSeq === undefined && setupHeld) {
              void loadChatHistory(host, { deferBranches: true, reconcileBeforeSend: true });
            }
          }
        }
        if (prepared.refreshSessions) {
          const target = { sessionKey: route, agentId: prepared.agentId };
          if (completed) {
            void refreshChatSessionListForTarget(host, target);
          } else {
            host.refreshSessionsAfterChat.set(ack.runId, target);
          }
        }
        discardChatAttachmentDataUrls(excludeComposerAttachments(host, attachments));
        if (retirementFailed) {
          if (isVisible()) {
            sendTiming?.finish("error");
          } else {
            sendTiming?.cancel();
          }
          return storageFailed(chatQueueCleanupError());
        }
        if (retirement !== "retained") {
          if (isVisible()) {
            sendTiming?.finish("ok");
          } else {
            sendTiming?.cancel();
          }
        }
        return retirement === "retained" ? "pending" : "sent";
      } catch (err) {
        if (!requestConnectionIsCurrent()) {
          return "pending";
        }
        const details =
          err instanceof GatewayRequestError ? asOptionalRecord(err.details) : undefined;
        if (
          recording &&
          (details?.reason === "chat-input-cancelled" ||
            details?.code === "session_actor_reconciliation")
        ) {
          return await settleRecording(
            details.reason === "chat-input-cancelled" ? `retry:${runId}` : null,
          );
        }
        const restriction =
          err instanceof GatewayRequestError && isAgentRuntimeRestrictionErrorDetails(err.details)
            ? err.details
            : undefined;
        if (restriction && !options?.interrupted) {
          const error = formatConnectError(err);
          finishSending();
          const failed = setState("failed", error);
          if (!failed) {
            return storageFailed();
          }
          const canRetry = allowNativeRecovery
            ? await recoverNativeRuntime?.(restriction)
            : undefined;
          if (canRetry?.() && requestConnectionIsCurrent() && isVisible()) {
            const current = readQueuedMessageById(host, id);
            if (!current || !sameQueuedDeliveryVersion(failed, current)) {
              return "failed";
            }
            const retryRunId = generateUUID();
            const retry = updateQueuedSendItem(host, storageMode, id, (item) => ({
              ...item,
              sendRunId: retryRunId,
              sendError: undefined,
              sessionId: restriction.recovery?.sessionId,
              sendState: "sending",
            }));
            if (!retry) {
              sendTiming?.cancel();
              return storageFailed();
            }
            rekeyControlUiSendTiming(runId, retryRunId);
            return await sendQueuedChatMessage(
              host,
              id,
              { ...options, canDispatch: canRetry, allowActiveRunSend: true },
              queuedSessionKey,
              false,
            );
          }
          const restored = restoreComposer();
          reportFailure((isVisible() && host.chatError) || error, {
            inline: storageMode === "durable" && !restored,
          });
          if (isVisible()) {
            const outcome = classifyControlUiErrorOutcome(err);
            if (outcome) {
              sendTiming?.finish(outcome);
            } else {
              sendTiming?.cancel();
            }
          } else {
            sendTiming?.cancel();
          }
          return "failed";
        }
        const failureResult = settleQueuedChatSendFailure(
          host,
          queued,
          prepared,
          err,
          options,
          scope,
          (retryDelayMs) =>
            scheduleStoredChatOutboxRetry(
              host,
              scope,
              retryDelayMs,
              chatOutboxDrainDependencies,
              options?.retryGuard,
            ),
          { finishSending, isVisible, presentationSessionKey },
        );
        if (failureResult === "failed") {
          if (isVisible()) {
            const outcome = classifyControlUiErrorOutcome(err);
            if (outcome) {
              sendTiming?.finish(outcome);
            } else {
              sendTiming?.cancel();
            }
          } else {
            sendTiming?.cancel();
          }
        }
        return failureResult;
      } finally {
        finishSending();
        if (turn && requests.localTurn === turn && (!turn.acked || host.chatRunId !== turn.runId)) {
          delete requests.localTurn;
          if (turn.deferred && turn.isCurrent()) {
            void loadChatHistory(host, { reconcileBeforeSend: true, deferBranches: true });
          }
        }
      }
    },
    checkRetry,
  );
}
