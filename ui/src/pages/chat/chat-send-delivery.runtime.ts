import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import {
  classifyControlUiErrorOutcome,
  getControlUiSendTiming,
  rekeyControlUiSendTiming,
} from "../../app/interaction-timing.ts";
import { t } from "../../i18n/index.ts";
import { chatQueueOrderKey } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { trimHumanMentions } from "../../lib/chat/human-mentions.ts";
import {
  INTERRUPTED_SETTINGS_WAIT_ERROR,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import { chatOutboxDeliveryKey } from "../../lib/chat/outbox-store.ts";
import { isAgentRuntimeRestrictionErrorDetails } from "../../lib/protocol-validators.generated/session-input.js";
import {
  scopedAgentIdForSession,
  visibleDeliverySessionMatches,
} from "../../lib/sessions/navigation.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { discardChatAttachmentDataUrls } from "./attachment-payload-store.ts";
import { readChatCommandTargetAccess, reserveSteerOrder } from "./chat-commands.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  chatHistoryRequests,
  pendingChatBranchChange,
  resolveChatRefreshSendLeaf,
  setChatError,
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
  chatSendDisplayTarget,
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

export { scheduleStoredChatOutboxDrain } from "./chat-outbox-drain.ts";
export { chatOutboxDrainDependencies } from "./chat-send-delivery.ts";
export { canSteerSessionTurn } from "./chat-send-queue-state.ts";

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
    if (!retryOwnerIsCurrent()) {
      return "failed";
    }
    queued = prepared;
  }
  const checkRetry =
    queued.retryLifecycleRevision !== undefined && !options?.verifyBackgroundRetry
      ? retryOwnerIsCurrent
      : undefined;
  const queueSessionKey = queued.sessionKey ?? queuedSessionKey;
  const { routingSessionKey } = queued;
  const route = routingSessionKey ?? queueSessionKey;
  const presentation = { routingSessionKey, presentationSessionKey };
  let settingsPrepared = false;
  return settleDeliverySettings(
    host,
    queued,
    storageMode,
    queueSessionKey,
    options,
    async function deliver(settledItem, backgroundRetryLeaf): Promise<QueuedChatSendResult> {
      const refreshTarget = options?.refreshTarget;
      if (
        (refreshTarget && pendingChatBranchChange(host)) ||
        (host.chatLoading &&
          (checkRetry ||
            options?.resumeGoal ||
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
            : initialLeafEntryId;
      let prepared = finishChatDeliveryAdmission(host, settledItem, storageMode, options);
      if (typeof prepared === "string") {
        return prepared;
      }
      if ((refreshTarget || options?.resumeGoal) && !settingsPrepared) {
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
          presentation,
        );
      }
      if (queued.attachmentPayload) {
        prepared = { ...prepared, attachments: queued.attachments };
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
      const attachments = prepared.attachments ?? [];
      if (!message && attachments.length === 0) {
        return chatOutboxOwner(host).remove(host, id)
          ? "sent"
          : reportChatQueueStorageFailure(
              host,
              queueSessionKey,
              prepared.agentId,
              chatOfflineQueueStorageError(),
              presentation,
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
          ...presentation,
        });
      const setState = deliveryStateWriter(host, storageMode, id, queued);
      const storageFailed = (error = chatOfflineQueueStorageError()) =>
        reportChatQueueStorageFailure(host, sessionKey, prepared.agentId, error, presentation);
      if (options?.target) {
        const access = readChatCommandTargetAccess(host, options.target);
        if (!access.allowed) {
          if (!setState("failed", access.reason)) {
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

      const unboundRecording = attachments.some(
        (clip) => clip.recordedAudio && !clip.recordingRevision,
      );
      if (!options?.userInitiated && unboundRecording) {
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

      const requestConnectionIsCurrent = captureChatConnectionOwner(host);
      const ownsRetry = (prepared.sendAttempts ?? 0) > 0 && captureOutboxPayloadOwner(host, scope);
      const runId = prepared.sendRunId ?? generateUUID();
      const startedAt = Date.now();
      const requestStartedAtMs = performance.now();
      const { displayTargetRunId, waitingForInjection } = prepared.sendAttempts
        ? prepared
        : chatSendDisplayTarget(
            host,
            runId,
            isVisible() &&
              (prepared.queueMode === "steer" ||
                (!prepared.queueMode && options?.allowActiveRunSend === true)),
          );
      const sendingItem = updateQueuedSendItem(host, storageMode, id, (item) => ({
        ...item,
        sendAttempts: (item.sendAttempts ?? 0) + 1,
        displayTargetRunId,
        waitingForInjection,
        ...(options?.offlineAdmission?.mode === "guarded"
          ? { offlineTarget: "guarded" as const }
          : {}),
        sendError: undefined,
        retryAbortedAttempt: options?.retryAbortedAttempt,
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
      let steerSubmission: ReturnType<ChatHost["chatSubmissions"]["retain"]>;
      const buildSubmittedUserMessage = () =>
        buildLocalUserMessage(
          {
            ...prepared,
            text: message,
            mentions: submitted.mentions,
            attachments,
            createdAt: startedAt,
            runId,
            displayTargetRunId,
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
      const steering =
        isVisible() &&
        hasDirectSessionRun(host) &&
        (prepared.queueMode === "steer" || (prepared.intent && waitingForInjection === true));
      const finishTiming = (outcome: ReturnType<typeof classifyControlUiErrorOutcome>) => {
        if (outcome && isVisible()) {
          sendTiming?.finish(outcome);
        } else {
          sendTiming?.cancel();
        }
      };
      try {
        if (options?.canDispatch && !options.canDispatch()) {
          if (!setState("failed", INTERRUPTED_SETTINGS_WAIT_ERROR)) {
            sendTiming?.cancel();
            return storageFailed();
          }
          reportFailure(INTERRUPTED_SETTINGS_WAIT_ERROR);
          finishTiming("error");
          return "failed";
        }
        const deliveryLeafEntryId =
          prepared.intent || prepared.offlineTarget
            ? prepared.expectedLeafEntryId
            : expectedLeafEntryId === undefined && sendingItem.sessionId
              ? null
              : expectedLeafEntryId;
        const steersSessionRun = steering && !host.chatRunId;
        if (steering && isVisible()) {
          const projectedMessage = buildSubmittedUserMessage();
          if (projectedMessage) {
            steerSubmission = host.chatSubmissions.retain({
              kind: "delivered",
              deliveryKey: chatOutboxDeliveryKey(host, scope, runId),
              requestOrder: reserveSteerOrder(host),
              owner: host.client!,
              sessionKey: route,
              agentId: prepared.agentId,
              sessionId: prepared.sessionId ?? host.currentSessionId ?? undefined,
              pendingRunId: runId,
              message: projectedMessage,
            });
            reduceChatSessionProjection(
              host,
              { type: "sendPending", runId, message: projectedMessage },
              {
                scope: readChatSessionProjectionScope(host, {
                  sessionKey: route,
                  agentId: prepared.agentId,
                }),
              },
            );
          }
        }
        const request = routingSessionKey === undefined ? requestStoredChatSend : requestChatSend;
        const guarded = sendingItem.offlineTarget === "guarded";
        const ack = await request(host, {
          message,
          workContext: prepared.workContext,
          appContext: prepared.appContext,
          mentions: submitted.mentions,
          attachments: attachments.length ? attachments : undefined,
          runId,
          sessionKey: route,
          agentId: prepared.agentId,
          requireIdle: guarded || undefined,
          retryAbortedAttempt: guarded ? options?.retryAbortedAttempt : undefined,
          resentOnReconnect:
            (!guarded || !options?.retryAbortedAttempt) &&
            !unboundRecording &&
            sendingItem.localCommandName !== "reset" &&
            (sendingItem.sessionId || sendingItem.localCommandName || sendingItem.intent)
              ? true
              : undefined,
          retryLifecycleRevision: sendingItem.retryLifecycleRevision,
          settingsPrepared,
          expectedSessionId: sendingItem.offlineTarget ? sendingItem.sessionId : undefined,
          sessionId: prepared.intent ? prepared.sessionId : sendingItem.sessionId || undefined,
          intent: prepared.intent,
          queueMode: prepared.queueMode,
          widgetPrompt: prepared.widgetPrompt,
          expectedLeafEntryId: prepared.queueMode === "steer" ? undefined : deliveryLeafEntryId,
          replyToId: prepared.replyToId,
        });
        if (!requestConnectionIsCurrent() || (ownsRetry && !ownsRetry())) {
          return "pending";
        }
        if (isTerminalFailureChatSendAck(ack)) {
          if (guarded) {
            const current = readQueuedMessageById(host, id);
            if (!current || !sameQueuedDeliveryVersion(current, sendingItem)) {
              return "pending";
            }
          }
          if (
            ack.stopReason === "restart" &&
            storageMode === "durable" &&
            !options?.retryAbortedAttempt
          ) {
            return setState("waiting-reconnect") ? "pending" : storageFailed();
          }
          const error = formatTerminalChatSendAckError(ack, "chat");
          if (steerSubmission) {
            steerSubmission.pending = false;
          }
          finishSending();
          const restoreCommand = options?.restoreOnTerminalFailure === true && restoreComposer();
          const attempted =
            queued.sendAttempts && !options?.retryAbortedAttempt ? queued : sendingItem;
          const failureSaved =
            restoreCommand ||
            Boolean(
              deliveryStateWriter(
                host,
                storageMode,
                id,
                attempted,
              )("failed", error, ack.retryAbortedAttempt),
            );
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
              armLocalTerminalReconcile:
                !(guarded && ack.status === "timeout" && ack.messageSeq === undefined) &&
                (!host.chatRunId || ownsLocalRun) &&
                ack.runId === runId,
            });
          }
          if (!failureSaved) {
            return storageFailed();
          }
          reportFailure(error, {
            inline: storageMode === "durable" && !restoreCommand,
          });
          finishTiming(ack.status);
          return "failed";
        }
        const completed = ack.status === "ok";
        if (!completed && isVisible()) {
          if ((!host.chatRunId && !steersSessionRun) || prepared.queueMode === "interrupt") {
            adoptStartedChatRun(host, ack.runId, startedAt);
          }
          if (host.chatRunId === ack.runId && !steering) {
            chatOutboxOwner(host).admissions.rememberQueuedReply(host, {
              runId: ack.runId,
              sessionId: sendingItem.sessionId,
              order: chatQueueOrderKey(sendingItem),
              route,
              agentId: sendingItem.agentId,
              generation: host.client.connectionGeneration,
            });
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
        if (retirement === "retained") {
          return "pending";
        }
        finishTiming(retirementFailed ? "error" : "ok");
        return retirementFailed ? storageFailed(chatQueueCleanupError()) : "sent";
      } catch (err) {
        if (!requestConnectionIsCurrent()) {
          return "pending";
        }
        if (options?.retryAbortedAttempt) {
          const current = readQueuedMessageById(host, id);
          if (current && sameQueuedDeliveryVersion(current, sendingItem)) {
            const error = formatConnectError(err);
            const held = deliveryStateWriter(
              host,
              storageMode,
              id,
              sendingItem,
            )("failed", error, options.retryAbortedAttempt);
            if (!held) {
              return storageFailed();
            }
            reportFailure(error, { inline: true });
          }
          return "failed";
        }
        if (steerSubmission) {
          steerSubmission.pending = false;
        }
        if ((prepared.queueMode === "steer" || steerSubmission) && isVisible()) {
          reduceChatSessionProjection(
            host,
            { type: "sendFailed", runId },
            {
              scope: readChatSessionProjectionScope(host, {
                sessionKey: route,
                agentId: prepared.agentId,
              }),
            },
          );
        }
        const restriction =
          err instanceof GatewayRequestError && isAgentRuntimeRestrictionErrorDetails(err.details)
            ? err.details
            : undefined;
        if (restriction && queued.offlineTarget !== "guarded") {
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
              {
                ...options,
                resumeGoal: undefined,
                canDispatch: canRetry,
                allowActiveRunSend: true,
              },
              queuedSessionKey,
              false,
            );
          }
          const restored = restoreComposer();
          reportFailure((isVisible() && host.chatError) || error, {
            inline: storageMode === "durable" && !restored,
          });
          finishTiming(classifyControlUiErrorOutcome(err));
          return "failed";
        }
        const failureResult = settleQueuedChatSendFailure(
          host,
          queued,
          err,
          options,
          (retryDelayMs) =>
            scheduleStoredChatOutboxRetry(
              host,
              scope,
              retryDelayMs,
              chatOutboxDrainDependencies,
              options?.retryGuard,
            ),
          { finishSending, isVisible, restoreComposer, setState, reportFailure, storageFailed },
        );
        if (failureResult === "failed") {
          finishTiming(classifyControlUiErrorOutcome(err));
        }
        return failureResult;
      } finally {
        finishSending();
      }
    },
    checkRetry,
  );
}
