import { performance } from "node:perf_hooks";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { ChatEvent } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { isAgentLifecycleYieldedWaiting } from "../agents/agent-lifecycle-parent-state.js";
import {
  AGENT_RUN_TERMINAL_RETRY_GRACE_MS,
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  classifyAgentRunTerminalOutcome,
  isDefinitiveRunLifecycle,
} from "../agents/agent-run-terminal-outcome.js";
import { normalizeAgentRunTerminalReplySnapshot } from "../agents/agent-run-terminal-reply.js";
import { isActiveEmbeddedRunId } from "../agents/embedded-agent-runner/runs.js";
import { renderCodexAppServerFailureCopy } from "../agents/failover/user-copy.js";
import { readToolValidationErrorSummary } from "../agents/tool-error-summary.js";
import { normalizeVerboseLevel } from "../auto-reply/thinking.js";
import { normalizeAgentPlanSteps } from "../channels/streaming.js";
import { getRuntimeConfig } from "../config/io.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { AgentEventPayload, AgentEventRuntimePayload } from "../infra/agent-events.js";
import { getAgentRunContext, getAgentRunContextOwnerStatus } from "../infra/agent-run-registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { boundedJsonUtf8Bytes } from "../infra/json-utf8-bytes.js";
import { logError, logWarn } from "../logger.js";
import { STALLED_TURN_NOTICE_TEXT } from "../sessions/session-controller.watchdog-error.js";
import type { InternalSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { resolvePublicLifecycleErrorNotice } from "../shared/assistant-error-format.js";
import {
  isProviderErrorDetailsEnabled,
  renderProviderErrorWithoutDetails,
  stripProviderErrorDetails,
} from "../shared/provider-run-failure-presentation.js";
import { setSafeTimeout } from "../utils/timer-delay.js";
import { resolveAssistantTextInput } from "./agent-event-assistant-text.js";
import {
  appendChatCanvasBlocks,
  appendChatCanvasBlocksToMessage,
  extractChatToolResultCanvasPreview,
} from "./chat-display-projection.canvas.js";
import { shouldSuppressAssistantEventForLiveChat } from "./live-chat-projector.js";
import { captureNotificationRunFacts, markMediaReply } from "./notification-run-facts.js";
import type {
  GatewayBroadcastFn,
  GatewayBroadcastOpts,
  GatewayBroadcastToConnIdsFn,
} from "./server-broadcast-types.js";
import { createAgentTextDelivery, type LivePayloadOptions } from "./server-chat-agent-text.js";
import { retireTerminalReply } from "./server-chat-buffer.js";
import {
  projectLifecycleChatErrorDetail,
  readChatErrorKind,
  resolveChatErrorKindFromError,
} from "./server-chat-error-kind.js";
import {
  createAgentEventAdmission,
  shouldMirrorAgentEventToHiddenSessionMessages,
} from "./server-chat-event-admission.js";
import {
  createSessionLifecyclePublisher,
  type SessionEventSnapshotDependencies,
} from "./server-chat-lifecycle-publication.js";
import { resolveChatSessionSpawnedBy } from "./server-chat-lineage.js";
import {
  mergeChatTextPayload,
  cancelPendingLiveTextFlush,
  chatWireProjection,
  liveTextDelivery,
  prepareAgentWirePayload,
  projectChatStatusEvent,
  projectChatTerminalMessage,
  scheduleLiveTextFlush,
} from "./server-chat-live-text.js";
import { createNodeToolPayloadSender } from "./server-chat-node-tool-payload.js";
import { isChatAbortMarkerCurrent } from "./server-chat-state.js";
import type {
  ChatRunEntry,
  ChatRunState,
  SessionEventSubscriberRegistry,
  SessionMessageSubscriberRegistry,
} from "./server-chat-state.js";
import { createAgentToolEventDelivery } from "./server-chat-tool-delivery.js";
import type { ToolEventRecipientRegistry } from "./server-chat-tool-recipients.js";
import { createChatTranscriptPublication } from "./server-chat-transcript-publication.js";
import { roundedChatSendTimingMs } from "./server-methods/chat-server-timing.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import {
  tryResolveRunLookupAgentId,
  tryResolveSessionCompatibilityOwnerAgentId,
} from "./session-request-agent.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { resolveSessionSubscriptionKeys } from "./session-subscription-keys.js";
import { formatForLog } from "./ws-log.js";

export {
  createChatAbortMarker,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createSessionMessageSubscriberRegistry,
} from "./server-chat-state.js";
const CHAT_STATE_BY_TERMINAL_CLASSIFICATION = {
  success: "done",
  timeout: "error",
  cancellation: "aborted",
  failure: "error",
} as const;
const MAX_LIVE_CANVAS_BLOCKS = 32;
const MAX_LIVE_CANVAS_BYTES = 64 * 1024;

const LIVE_TEXT_PACING_MS = 75;

export type NodeSendToSession = (
  sessionKey: string,
  event: string,
  payload: unknown,
  opts?: GatewayBroadcastOpts,
) => void;

export type AgentEventHandlerOptions = {
  broadcast: GatewayBroadcastFn;
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
  nodeSendToSession: NodeSendToSession;
  nodeHasSessionSubscribers: (sessionKey: string) => boolean;
  agentRunSeq: Map<string, number>;
  chatRunState: ChatRunState;
  resolveSessionKeyForRun: (runId: string, options?: { agentId?: string }) => string | undefined;
  clearAgentRunContext: (
    runId: string,
    lifecycleGeneration?: string,
    contextClaimId?: string,
  ) => void;
  toolEventRecipients: ToolEventRecipientRegistry;
  sessionEventSubscribers: SessionEventSubscriberRegistry;
  sessionMessageSubscribers: SessionMessageSubscriberRegistry;
  loadGatewaySessionLifecycleSnapshotForEvent?: SessionEventSnapshotDependencies["loadGatewaySessionLifecycleSnapshotForEvent"];
  getSessionRowProjection?: () => SessionRowProjection | undefined;
  getIncognitoRowReader?: (event: AgentEventRuntimePayload) => ChatDelivery["readIncognitoRow"];
  persistGatewaySessionLifecycleEventForEvent?: typeof persistGatewaySessionLifecycleEvent;
  lifecycleErrorRetryGraceMs?: number;
  delegateChatError?: (
    runId: string,
    event: AgentEventRuntimePayload,
    linked: boolean,
  ) => boolean | Promise<string | null | undefined>;
  clearTrackedActiveRun?: (params: {
    runId: string;
    clientRunId: string;
    sessionKey: string;
  }) => void;
  settleTrackedTerminal?: (params: {
    runId: string;
    clientRunId: string;
    sessionKey: string;
  }) => void;
  trackTrackedRunTerminalPersistence?: (params: {
    runId: string;
    clientRunId: string;
    sessionKey: string;
    sessionId?: string;
    persistence: Promise<void>;
  }) => void;
  resolveActiveLifecycleGenerationForRun?: (runId: string) => string | undefined;
  updateRunToolErrorSummary?: (params: {
    runId: string;
    clientRunId: string;
    summary: string | undefined;
  }) => void;
  resolveSessionActiveRunState?: SessionEventSnapshotDependencies["resolveSessionActiveRunState"];
};

type AgentEventHandler = ((event: AgentEventRuntimePayload) => void | Promise<void>) & {
  retireTranscript: (
    event: InternalSessionTranscriptUpdate,
    publication?: Promise<boolean>,
  ) => void;
  dispose: () => Promise<void>;
};

type ChatDelivery = {
  sessionKey: string;
  agentId?: string;
  clientRunId: string;
  sourceRunId: string;
  seq: number;
  controlUiVisible?: boolean;
  firstAssistantTimingEntry?: ChatRunEntry;
  readIncognitoRow?: () => ReturnType<SessionRowProjection["capture"]>;
};

// A terminal event must settle the run even if its original session is gone.
// Only the captured private occurrence may receive the buffered text or final.
function canPublishToSession(delivery?: Pick<ChatDelivery, "readIncognitoRow">): boolean {
  return !delivery?.readIncognitoRow || Boolean(delivery.readIncognitoRow());
}

export function createAgentEventHandler({
  broadcast,
  broadcastToConnIds,
  nodeSendToSession,
  nodeHasSessionSubscribers,
  agentRunSeq,
  chatRunState,
  resolveSessionKeyForRun,
  clearAgentRunContext,
  toolEventRecipients,
  sessionEventSubscribers,
  sessionMessageSubscribers,
  loadGatewaySessionLifecycleSnapshotForEvent = () => ({ row: null }),
  getSessionRowProjection,
  getIncognitoRowReader,
  persistGatewaySessionLifecycleEventForEvent = persistGatewaySessionLifecycleEvent,
  lifecycleErrorRetryGraceMs = AGENT_RUN_TERMINAL_RETRY_GRACE_MS,
  delegateChatError = () => false,
  clearTrackedActiveRun,
  settleTrackedTerminal,
  trackTrackedRunTerminalPersistence,
  resolveActiveLifecycleGenerationForRun = () => undefined,
  updateRunToolErrorSummary,
  resolveSessionActiveRunState,
}: AgentEventHandlerOptions): AgentEventHandler {
  const shouldProcessOwnedEvent = (
    runId: string,
    claimId: string | undefined,
    lifecycleGeneration: string | undefined,
  ): boolean =>
    !claimId ||
    Boolean(
      lifecycleGeneration &&
      getAgentRunContextOwnerStatus(runId, claimId, lifecycleGeneration) === "active",
    );
  const resolveEventSession = (evt: AgentEventRuntimePayload) => {
    const chatLink = evt.contextClaimId ? undefined : chatRunState.registry.peek(evt.runId);
    const runContext = getAgentRunContext(evt.runId);
    const sessionAgentId = chatLink?.agentId ?? evt.agentId;
    let sessionKey =
      chatLink?.sessionKey ??
      evt.deliverySessionKey ??
      (typeof evt.sessionKey === "string" && evt.sessionKey.trim() ? evt.sessionKey : undefined) ??
      runContext?.sessionKey;
    const unownedStatus =
      evt.stream === "run_status" &&
      sessionKey === undefined &&
      !sessionAgentId?.trim() &&
      !runContext &&
      !tryResolveRunLookupAgentId(getRuntimeConfig());
    if (sessionKey === undefined && !unownedStatus) {
      sessionKey = resolveSessionKeyForRun(
        evt.runId,
        sessionAgentId ? { agentId: sessionAgentId } : undefined,
      );
    }
    const clientRunId = chatLink?.clientRunId ?? evt.runId;
    const isControlUiVisible =
      (evt.controlUiVisible ?? runContext?.isControlUiVisible ?? true) ||
      (runContext?.projectNodePermissionNotices === true &&
        evt.stream === "notice" &&
        evt.data.kind === "permission_missing");
    const chatDelivery = sessionKey
      ? {
          sessionKey,
          agentId: sessionAgentId,
          clientRunId,
          sourceRunId: evt.runId,
          seq: evt.seq,
          controlUiVisible: isControlUiVisible,
          readIncognitoRow: evt.stream === "lifecycle" ? getIncognitoRowReader?.(evt) : undefined,
        }
      : undefined;
    return {
      chatLink,
      runContext,
      sessionAgentId,
      sessionKey,
      clientRunId,
      chatDelivery,
      isControlUiVisible,
      unownedStatus,
      projectSessionLifecycle:
        evt.projectSessionLifecycle ?? runContext?.projectSessionLifecycle ?? true,
      projectSessionMessages:
        evt.projectSessionMessages ?? runContext?.projectSessionMessages ?? true,
      isAborted:
        isChatAbortMarkerCurrent(chatRunState.runs.get(clientRunId)?.abortMarker, chatLink) ||
        isChatAbortMarkerCurrent(chatRunState.runs.get(evt.runId)?.abortMarker, chatLink),
    };
  };

  const terminalOutcomeFor = (evt: AgentEventRuntimePayload, phase: "end" | "error") =>
    buildAgentRunTerminalOutcomeFromLifecycleEvent({
      phase,
      data: evt.data,
      endedAt: evt.data.endedAt ?? evt.ts,
    });
  type TerminalLifecycleOptions = {
    publishLifecycle: boolean;
    terminalOutcome?: ReturnType<typeof terminalOutcomeFor>;
    skipChatErrorFinal?: boolean;
    failureNotice?: Promise<string | null | undefined>;
  };
  type PendingTerminalLifecycleError = {
    timer: NodeJS.Timeout;
    event: AgentEventRuntimePayload;
    opts: TerminalLifecycleOptions;
  };

  const pendingTerminalLifecycleErrors = new Map<string, PendingTerminalLifecycleError>();

  const clearPendingTerminalLifecycleError = (runId: string, lifecycleGeneration?: string) => {
    const pending = pendingTerminalLifecycleErrors.get(runId);
    if (!pending) {
      return;
    }
    if (
      lifecycleGeneration &&
      pending.event.lifecycleGeneration &&
      lifecycleGeneration !== pending.event.lifecycleGeneration
    ) {
      return;
    }
    clearTimeout(pending.timer);
    pendingTerminalLifecycleErrors.delete(runId);
  };

  const sessionLifecyclePublisher = createSessionLifecyclePublisher({
    broadcastToConnIds,
    sessionEventSubscribers,
    getSessionRowProjection,
    persistGatewaySessionLifecycleEventForEvent,
    loadGatewaySessionLifecycleSnapshotForEvent,
    resolveSessionActiveRunState,
  });

  const resolveSessionDeliveryKeys = (sessionKey: string, agentId?: string) => {
    if (sessionKey.trim().toLowerCase() !== "global") {
      return [sessionKey];
    }
    const compatibilityOwnerAgentId = tryResolveSessionCompatibilityOwnerAgentId(
      getRuntimeConfig(),
      sessionKey,
    );
    const deliveryAgentId = agentId ?? compatibilityOwnerAgentId;
    return deliveryAgentId
      ? resolveSessionSubscriptionKeys(sessionKey, deliveryAgentId, compatibilityOwnerAgentId)
      : [];
  };
  const hasMessageSubscribers = ({ sessionKey, agentId }: ChatDelivery) =>
    resolveSessionDeliveryKeys(sessionKey, agentId).some(
      (key) => sessionMessageSubscribers.get(key).size > 0,
    );
  const emitFirstAssistantChatSendTiming = (chatLink: ChatRunEntry | undefined) => {
    const timing = chatLink?.chatSendTiming;
    if (!timing || timing.firstAssistantEventSent) {
      return;
    }
    timing.firstAssistantEventSent = true;
    const nowMs = performance.now();
    broadcastToConnIds(
      "chat.send_timing",
      {
        phase: "first-assistant-event",
        runId: chatLink.clientRunId,
        sessionKey: chatLink.sessionKey,
        ...(chatLink.agentId ? { agentId: chatLink.agentId } : {}),
        ackToPhaseMs: roundedChatSendTimingMs(nowMs - timing.ackedAtMs),
        receivedToPhaseMs: roundedChatSendTimingMs(nowMs - timing.receivedAtMs),
        ...(timing.dispatchStartedAtMs !== undefined
          ? {
              dispatchStartedToPhaseMs: roundedChatSendTimingMs(nowMs - timing.dispatchStartedAtMs),
            }
          : {}),
      },
      new Set([timing.connId]),
      { dropIfSlow: true },
    );
  };

  const finalizeLifecycleEvent = (
    evt: AgentEventRuntimePayload,
    lifecyclePhase: "end" | "error",
    opts: TerminalLifecycleOptions,
  ) => {
    if (!shouldProcessOwnedEvent(evt.runId, evt.contextClaimId, evt.lifecycleGeneration)) {
      return;
    }
    const {
      runContext,
      chatLink,
      sessionAgentId,
      sessionKey,
      clientRunId,
      chatDelivery,
      isControlUiVisible,
      projectSessionLifecycle,
      projectSessionMessages,
      isAborted,
    } = resolveEventSession(evt);
    const notificationRun = captureNotificationRunFacts(evt.runId);
    const currentLifecycleGeneration =
      resolveActiveLifecycleGenerationForRun(evt.runId) ?? runContext?.lifecycleGeneration;
    const replyDispatchOwnsCompletion = evt.data.completionSource === "reply-dispatch";
    if (
      evt.lifecycleGeneration &&
      currentLifecycleGeneration &&
      evt.lifecycleGeneration !== currentLifecycleGeneration
    ) {
      return;
    }
    clearPendingTerminalLifecycleError(evt.runId, evt.lifecycleGeneration);
    const shouldPublish = () => opts.publishLifecycle && canPublishToSession(chatDelivery);
    const terminalPersistence =
      sessionKey && projectSessionLifecycle
        ? sessionLifecyclePublisher.persist({
            sessionKey,
            agentId: sessionAgentId,
            event: evt,
            clientRunId,
          })
        : undefined;
    if (!replyDispatchOwnsCompletion) {
      if (chatLink) {
        chatRunState.registry.shift(evt.runId);
      }
      if (
        shouldPublish() &&
        !isAborted &&
        chatDelivery &&
        (isControlUiVisible || (projectSessionMessages && hasMessageSubscribers(chatDelivery)))
      ) {
        const {
          sessionKey: terminalSessionKey,
          clientRunId: terminalRunId,
          agentId: terminalAgentId,
        } = chatDelivery;
        const terminalOutcome = opts.terminalOutcome ?? terminalOutcomeFor(evt, lifecyclePhase);
        const yieldedWaiting = isAgentLifecycleYieldedWaiting({
          phase: lifecyclePhase,
          yielded: evt.data.yielded,
          livenessState: evt.data.livenessState,
          stopReason: terminalOutcome.stopReason,
          aborted: evt.data.aborted === true,
          status: evt.data.status,
          timeoutPhase: evt.data.timeoutPhase,
          error: evt.data.error,
        });
        const terminalClassification = classifyAgentRunTerminalOutcome(terminalOutcome);
        const terminalState = CHAT_STATE_BY_TERMINAL_CLASSIFICATION[terminalClassification];
        if (!(opts.skipChatErrorFinal && terminalState === "error")) {
          const terminalDelivery = {
            ...chatDelivery,
            firstAssistantTimingEntry: chatLink,
            readTerminalParent: () =>
              resolveChatSessionSpawnedBy(
                terminalSessionKey,
                getSessionRowProjection,
                chatDelivery.readIncognitoRow,
              ),
            ...(notificationRun ? { notificationRun } : {}),
          };
          const terminalError = terminalOutcome.error ?? evt.data.error;
          const terminalStopReason = terminalOutcome.stopReason;
          const terminalErrorKind =
            terminalClassification === "timeout"
              ? "timeout"
              : (readChatErrorKind(evt.data.errorKind) ??
                resolveChatErrorKindFromError(evt.data.error));
          const terminalAbortErrorMessage =
            readToolValidationErrorSummary(evt.data.toolErrorSummary) ??
            (evt.data.errorNotice === STALLED_TURN_NOTICE_TEXT
              ? STALLED_TURN_NOTICE_TEXT
              : undefined);
          const terminalSuppressErrorNotice = evt.data.suppressErrorNotice === true;
          const lifecycleKey = readStringValue(evt.data.assistantTranscriptIdempotencyKey);
          const terminalReply = normalizeAgentRunTerminalReplySnapshot(evt.data.terminalReply);
          const terminalIsCurrent = () =>
            shouldProcessOwnedEvent(evt.runId, evt.contextClaimId, evt.lifecycleGeneration);

          const earlySenderConnId =
            terminalState === "error" &&
            terminalPersistence &&
            isControlUiVisible &&
            chatLink?.chatSend &&
            evt.data.executionSettled === true &&
            !evt.replayAdmissionConflict &&
            !opts.failureNotice &&
            !terminalSuppressErrorNotice
              ? chatLink.senderConnId
              : undefined;
          const publishAfterPersistence = (publish: () => void) => {
            void terminalPersistence?.then(publish, publish).catch((publicationError: unknown) => {
              logError(
                `gateway: terminal chat publication failed: ${formatErrorMessage(publicationError)}`,
              );
            });
          };

          const readBuffer = chatRunState.captureFinalBuffer(terminalRunId);
          const run = chatRunState.runs.get(terminalRunId);
          const canvasBlocks = run?.canvasBlocks ?? [];
          const canvasOnly =
            terminalState === "done" &&
            canvasBlocks.length > 0 &&
            !(run?.rawBuffer ?? run?.buffer ?? "").trim();
          const timestamp = Date.now();
          const terminalAssistantTranscriptIdempotencyKey =
            lifecycleKey && run?.supersededReceipts?.has(lifecycleKey) ? undefined : lifecycleKey;
          const acceptsReceipt = (key?: string) =>
            terminalState === "done" &&
            evt.data.yielded !== true &&
            (!terminalReply || terminalReply.disposition === "visible") &&
            (!terminalAssistantTranscriptIdempotencyKey ||
              terminalAssistantTranscriptIdempotencyKey === key);
          const saved = run?.liveTextEpoch?.terminalReply;
          const matching = acceptsReceipt(saved?.idempotencyKey) ? saved : undefined;
          const occurrence = run?.assistantOccurrenceId;
          const lastItem = run?.assistantItems?.get(occurrence);
          broadcastBufferedChatDelta(terminalDelivery, !matching);
          const publishTerminal = (targetConnIds?: ReadonlySet<string>) => {
            const handoff =
              matching ??
              (typeof occurrence === "string" &&
              lastItem?.committed &&
              lastItem.published === false &&
              lastItem.revision !== "pre-tool" &&
              acceptsReceipt(lastItem.receiptKey)
                ? { occurrence, idempotencyKey: lastItem.receiptKey }
                : undefined);
            const terminalBuffer = readBuffer(handoff?.occurrence);
            const text = terminalBuffer.text;
            const shouldSuppressSilent = terminalReply?.disposition === "silent";
            const hasDisplayContent = Boolean(text || terminalBuffer.displayText);
            const terminalPayload = {
              runId: terminalRunId,
              sessionKey: terminalSessionKey,
              ...(terminalAgentId ? { agentId: terminalAgentId } : {}),
              seq: terminalDelivery.seq,
            };
            const unowned =
              terminalState === "done" &&
              !handoff &&
              lastItem?.committed &&
              lastItem.published !== false &&
              terminalBuffer.displayText !== undefined &&
              (terminalBuffer.displayText.trim() || canvasBlocks.length);
            const receiptKey = unowned
              ? lastItem.receiptKey
              : (terminalAssistantTranscriptIdempotencyKey ?? handoff?.idempotencyKey);
            const receiptId = !receiptKey && (unowned || handoff) ? lastItem?.receiptId : undefined;
            const receiptStart =
              !receiptKey && !receiptId
                ? undefined
                : unowned
                  ? "after"
                  : handoff
                    ? (terminalBuffer.receiptStart ?? (canvasBlocks.length ? 0 : undefined))
                    : undefined;
            const independentCorrection =
              terminalState === "done" &&
              !receiptKey &&
              !handoff &&
              (lastItem?.revision === "replacement" || run?.supersededReceipts?.size);
            const message =
              (hasDisplayContent && !shouldSuppressSilent) || canvasOnly
                ? projectChatTerminalMessage({
                    runId: terminalRunId,
                    text,
                    displayText:
                      terminalBuffer.displayText ?? (independentCorrection ? text : undefined),
                    receiptStart,
                    receiptId,
                    timestamp,
                    canvasBlocks,
                    idempotencyKey: receiptKey,
                  })
                : undefined;
            if (terminalState !== "error") {
              const payload = {
                ...terminalPayload,
                state: terminalState === "done" ? ("final" as const) : ("aborted" as const),
                ...(terminalState === "aborted" && terminalAbortErrorMessage
                  ? { errorMessage: terminalAbortErrorMessage }
                  : {}),
                ...(terminalStopReason && { stopReason: terminalStopReason }),
                ...(terminalState === "done" && yieldedWaiting ? { yielded: true as const } : {}),
                message,
              };
              if (payload.message) {
                emitFirstAssistantChatSendTiming(terminalDelivery.firstAssistantTimingEntry);
              }
              sendLivePayload("chat", terminalSessionKey, payload, {
                ...terminalDelivery,
                wholeReceipt:
                  message && handoff && receiptKey && receiptStart === undefined
                    ? {
                        ...message,
                        __openclaw: {
                          runId: terminalRunId,
                          idempotencyKey: receiptKey,
                          receiptStart: 0,
                        },
                      }
                    : undefined,
                legacyMessage:
                  !message || (receiptStart === undefined && !receiptId)
                    ? undefined
                    : projectChatTerminalMessage({
                        runId: terminalRunId,
                        text,
                        displayText:
                          !unowned && receiptStart !== undefined
                            ? readBuffer().displayText
                            : terminalBuffer.displayText,
                        idempotencyKey: terminalAssistantTranscriptIdempotencyKey,
                        timestamp,
                        canvasBlocks,
                      }),
                notificationRun: markMediaReply(
                  notificationRun,
                  !payload.message &&
                    terminalState === "done" &&
                    Boolean(run?.managedMediaUrls?.size),
                ),
              });
              return;
            }
            const publicNotice = resolvePublicLifecycleErrorNotice(evt.data);
            const errorDetail = projectLifecycleChatErrorDetail(evt.data, publicNotice);
            const errorMessage =
              publicNotice?.text ?? (terminalError ? formatForLog(terminalError) : undefined);
            const showProviderDetails = isProviderErrorDetailsEnabled(
              getRuntimeConfigSnapshot() ?? undefined,
              "direct",
            );
            if (!showProviderDetails && errorDetail) {
              delete errorDetail.providerErrorMessagePreview;
            }
            const payload = {
              ...terminalPayload,
              state: "error" as const,
              ...(terminalAssistantTranscriptIdempotencyKey &&
              hasDisplayContent &&
              !shouldSuppressSilent
                ? {
                    message,
                  }
                : {}),
              errorMessage: errorMessage
                ? (renderCodexAppServerFailureCopy(errorMessage) ??
                  (showProviderDetails
                    ? errorMessage
                    : publicNotice
                      ? stripProviderErrorDetails(errorMessage)
                      : typeof evt.data.errorNotice === "string"
                        ? stripProviderErrorDetails(evt.data.errorNotice)
                        : renderProviderErrorWithoutDetails(errorMessage, errorDetail)))
                : undefined,
              ...(terminalErrorKind && { errorKind: terminalErrorKind }),
              ...(terminalSuppressErrorNotice ? { suppressErrorNotice: true } : {}),
              ...(errorDetail ? { errorDetail } : {}),
              ...(terminalStopReason && { stopReason: terminalStopReason }),
            };
            const failureNotice = opts.failureNotice;
            if (!failureNotice) {
              if (targetConnIds) {
                sendLivePayload(
                  "agent",
                  terminalSessionKey,
                  {
                    ...terminalPayload,
                    ts: timestamp,
                    stream: "notice",
                    data: {
                      phase: "chat_error",
                      message: payload.errorMessage,
                      error: {
                        errorKind: payload.errorKind,
                        errorDetail: payload.errorDetail,
                        stopReason: payload.stopReason,
                      },
                    },
                  },
                  { ...terminalDelivery, targetConnIds },
                );
                return;
              }
              sendLivePayload("chat", terminalSessionKey, payload, terminalDelivery);
              return;
            }
            void failureNotice.then((notice) => {
              if (notice === null) {
                return;
              }
              if (notice !== undefined) {
                payload.errorMessage = showProviderDetails
                  ? notice
                  : stripProviderErrorDetails(notice);
                delete payload.errorDetail?.providerErrorMessagePreview;
              }
              sendLivePayload("chat", terminalSessionKey, payload, terminalDelivery);
            });
          };
          const publish = () => {
            if (
              terminalIsCurrent() &&
              !transcriptPublication.holdTerminal(terminalRunId, publishTerminal)
            ) {
              publishTerminal();
            }
          };
          const publishReplayConflictEarly =
            chatLink?.chatSend === true &&
            evt.replayAdmissionConflict === true &&
            evt.data.executionSettled === true &&
            !opts.failureNotice &&
            !terminalSuppressErrorNotice;
          if (terminalState === "error" && terminalPersistence && !publishReplayConflictEarly) {
            if (earlySenderConnId) {
              publishTerminal(new Set([earlySenderConnId]));
            }
            publishAfterPersistence(publish);
          } else {
            publish();
          }
        }
      }
    }

    toolEventRecipients.markFinal(evt.runId);
    if (!replyDispatchOwnsCompletion) {
      chatRunState.clearRun(clientRunId);
      if (!evt.contextClaimId) {
        clearAgentRunContext(evt.runId);
      }
      agentRunSeq.delete(evt.runId);
      agentRunSeq.delete(clientRunId);
    }

    if (sessionKey) {
      clearTrackedActiveRun?.({ runId: evt.runId, clientRunId, sessionKey });
      if (terminalPersistence) {
        const projection = getSessionRowProjection?.();
        trackTrackedRunTerminalPersistence?.({
          runId: evt.runId,
          clientRunId,
          sessionKey,
          sessionId: evt.sessionId,
          persistence: terminalPersistence,
        });
        sessionLifecyclePublisher.publish({
          event: evt,
          phase: lifecyclePhase,
          sessionKey,
          agentId: sessionAgentId,
          clientRunId,
          persistence: terminalPersistence,
          projection,
          shouldPublish,
        });
      } else {
        settleTrackedTerminal?.({
          runId: evt.runId,
          clientRunId,
          sessionKey,
        });
      }
    }
    if (!replyDispatchOwnsCompletion && evt.contextClaimId) {
      const clearOwnedRunContext = () =>
        clearAgentRunContext(evt.runId, evt.lifecycleGeneration, evt.contextClaimId);
      if (terminalPersistence) {
        void terminalPersistence.then(clearOwnedRunContext, clearOwnedRunContext);
      } else {
        clearOwnedRunContext();
      }
    }
  };

  const scheduleTerminalLifecycleError = (
    evt: AgentEventRuntimePayload,
    opts: TerminalLifecycleOptions,
  ) => {
    clearPendingTerminalLifecycleError(evt.runId);
    const timer = setSafeTimeout(() => {
      const pending = pendingTerminalLifecycleErrors.get(evt.runId);
      if (pending?.timer !== timer) {
        return;
      }
      pendingTerminalLifecycleErrors.delete(evt.runId);
      finalizeLifecycleEvent(pending.event, "error", pending.opts);
    }, lifecycleErrorRetryGraceMs).unref();
    pendingTerminalLifecycleErrors.set(evt.runId, { timer, event: evt, opts });
  };

  const broadcastBufferedChatDelta = (delivery: ChatDelivery, forceClear = false) => {
    if (!canPublishToSession(delivery)) {
      return;
    }
    const { sessionKey, agentId, clientRunId, sourceRunId, seq } = delivery;
    cancelPendingLiveTextFlush(chatRunState.runs.get(clientRunId), "chat");
    const run = chatRunState.getOrCreate(clientRunId);
    const saved = run.liveTextEpoch?.terminalReply;
    const fallback = saved && run.assistantItems?.get(saved.occurrence)?.published === false;
    if (
      transcriptPublication.holdDelta(clientRunId, () =>
        broadcastBufferedChatDelta(
          { ...delivery, seq: agentRunSeq.get(sourceRunId) ?? seq },
          forceClear || fallback,
        ),
      ) ||
      (saved && !forceClear && !fallback)
    ) {
      return;
    }
    const projected = chatRunState.resolveBuffer(clientRunId);
    const text = projected.suppress ? "" : projected.text;
    const broadcastDelta = chatRunState.takeBufferDelta(clientRunId, text);
    if (!broadcastDelta) {
      return;
    }
    const now = Date.now();
    const first = run.deltaSentAt === undefined;
    run.deltaSentAt = now;
    const spawnedBy = resolveChatSessionSpawnedBy(
      sessionKey,
      getSessionRowProjection,
      delivery.readIncognitoRow,
    );
    const deliveryKey = JSON.stringify([
      "chat",
      sessionKey,
      agentId,
      delivery.controlUiVisible ?? true,
    ]);
    const canvasBlocks = run.canvasBlocks;
    const payload = {
      runId: clientRunId,
      sessionKey,
      ...(agentId ? { agentId } : {}),
      ...(spawnedBy && { spawnedBy }),
      seq,
      state: "delta" as const,
      ...broadcastDelta,
      message: appendChatCanvasBlocksToMessage(
        { role: "assistant", content: [{ type: "text", text }], timestamp: now },
        canvasBlocks ?? [],
      ),
    };
    emitFirstAssistantChatSendTiming(
      delivery.firstAssistantTimingEntry ?? chatRunState.registry.peek(sourceRunId),
    );
    sendLivePayload("chat", sessionKey, payload, {
      agentId,
      controlUiVisible: delivery.controlUiVisible ?? true,
      dropIfSlow: true,
      liveText: liveTextDelivery(
        chatRunState,
        clientRunId,
        first || !text
          ? undefined
          : {
              key: deliveryKey,
              merge: mergeChatTextPayload,
            },
        run.bufferIsCurrent,
        chatWireProjection({
          key: deliveryKey,
          text,
          now,
          canvasBlocks,
          replace: broadcastDelta.replace,
        }),
      ),
    });
  };

  const transcriptPublication = createChatTranscriptPublication({
    chatRunState,
    agentRunSeq,
    flush: (sessionKey, agentId, clientRunId, sourceRunId, seq, options) =>
      broadcastBufferedChatDelta({
        sessionKey,
        agentId,
        clientRunId,
        sourceRunId,
        seq,
        ...options,
      }),
  });

  const sendLivePayload = (
    event: "agent" | "chat",
    sessionKey: string | undefined,
    pending: ChatEvent | AgentEventPayload,
    opts?: LivePayloadOptions &
      Pick<ChatDelivery, "readIncognitoRow"> & {
        readTerminalParent?: () => string | null;
        wholeReceipt?: ReturnType<typeof projectChatTerminalMessage>;
        legacyMessage?: ReturnType<typeof projectChatTerminalMessage>;
      },
  ) => {
    const state = event === "chat" && "state" in pending ? pending.state : undefined;
    const settle = state === "final" || state === "error";
    if (
      (settle || state === "aborted") &&
      transcriptPublication.holdTerminal(pending.runId, () =>
        sendLivePayload(event, sessionKey, pending, opts),
      )
    ) {
      return;
    }
    // Persistence, transcript publication or a failure notice can outlive the
    // original session. Recheck the recipient when the frame can actually go out.
    if (!canPublishToSession(opts)) {
      return;
    }
    const spawnedBy = opts?.readTerminalParent?.();
    const payload = spawnedBy ? { ...pending, spawnedBy } : pending;
    const visible = opts?.controlUiVisible ?? true;
    const deliverySessionKeys = sessionKey
      ? resolveSessionDeliveryKeys(sessionKey, opts?.agentId)
      : undefined;
    const liveText = opts?.liveText ?? liveTextDelivery(chatRunState, payload.runId);
    const precisePayload = opts?.wholeReceipt
      ? { ...payload, message: opts.wholeReceipt }
      : payload;
    const nodeMessage = opts?.legacyMessage;
    const legacyPayload = nodeMessage && {
      ...payload,
      message: {
        ...nodeMessage,
        __openclaw: nodeMessage["__openclaw"] && { runId: nodeMessage["__openclaw"].runId },
      },
    };
    const broadcastOpts: GatewayBroadcastOpts = {
      ...(legacyPayload || opts?.wholeReceipt
        ? {
            prepareSessionProjection: () => (client) => ({
              payload: hasGatewayClientCap(
                client.connect.caps,
                GATEWAY_CLIENT_CAPS.CHAT_RECEIPT_BOUNDARY,
              )
                ? precisePayload
                : (legacyPayload ?? payload),
            }),
          }
        : {}),
      dropIfSlow: event === "agent" && visible ? undefined : opts?.dropIfSlow,
      excludeClientCapability:
        event === "agent" &&
        "stream" in payload &&
        payload.stream === "assistant" &&
        (typeof payload.data.text === "string" || typeof payload.data.delta === "string")
          ? GATEWAY_CLIENT_CAPS.CHAT_ONLY_ASSISTANT_TEXT
          : undefined,
      sessionKeys: deliverySessionKeys,
      ...(opts?.notificationRun ? { notificationRun: opts.notificationRun } : {}),
      liveText: liveText && settle ? { ...liveText, settle: true } : liveText,
    };
    if (opts?.targetConnIds) {
      broadcastToConnIds(event, payload, opts.targetConnIds, broadcastOpts);
      return;
    }
    if (visible) {
      broadcast(event, payload, broadcastOpts);
      if (deliverySessionKeys?.[0]) {
        nodeSendToSession(
          deliverySessionKeys[0],
          event,
          nodeMessage ? { ...payload, message: nodeMessage } : payload,
          broadcastOpts,
        );
      }
      return;
    }
    const recipients = new Set<string>();
    for (const deliveryKey of deliverySessionKeys ?? []) {
      for (const connId of sessionMessageSubscribers.get(deliveryKey)) {
        recipients.add(connId);
      }
    }
    if (recipients.size > 0) {
      broadcastToConnIds(event, payload, recipients, {
        ...broadcastOpts,
        sessionSubscriptionVerified: true,
      });
    }
  };

  const { sendAgentPayload, flushBufferedAgentDeltaIfNeeded, sendOrBufferAgentTextEvent } =
    createAgentTextDelivery({
      chatRunState,
      pacingMs: LIVE_TEXT_PACING_MS,
      send: (sessionKey, payload, opts) => sendLivePayload("agent", sessionKey, payload, opts),
    });

  const deliverToolEvent = createAgentToolEventDelivery({
    broadcastToConnIds,
    chatRunState,
    toolEventRecipients,
    sessionEventSubscribers,
    sessionMessageSubscribers,
    resolveSessionDeliveryKeys,
    buildSessionEventSnapshot: sessionLifecyclePublisher.buildSnapshot,
    sendAgentPayload,
  });

  const resolveToolVerboseLevel = (
    event: AgentEventRuntimePayload,
    sessionKey: string,
    agentId: string | undefined,
  ) => {
    const runContext = getAgentRunContext(event.runId);
    const runVerbose = normalizeVerboseLevel(runContext?.verboseLevel ?? event.verboseLevel);
    const registeredAt = runContext?.registeredAt ?? event.registeredAt;
    try {
      const cfg = getRuntimeConfig();
      const ownerAgentId = agentId ?? tryResolveSessionCompatibilityOwnerAgentId(cfg, sessionKey);
      const entry = ownerAgentId
        ? getSessionRowProjection?.()?.sharingTarget({ key: sessionKey, agentId: ownerAgentId })
            ?.entry
        : undefined;
      const sessionVerbose = normalizeVerboseLevel(entry?.verboseLevel);
      const sessionUpdatedAt = typeof entry?.updatedAt === "number" ? entry.updatedAt : undefined;
      const sessionChangedAfterRunStarted =
        sessionUpdatedAt !== undefined &&
        registeredAt !== undefined &&
        sessionUpdatedAt >= registeredAt;
      if (sessionVerbose && (!runVerbose || sessionChangedAfterRunStarted)) {
        return sessionVerbose;
      }
      return runVerbose ?? normalizeVerboseLevel(cfg.agents?.defaults?.verboseDefault) ?? "off";
    } catch {
      return runVerbose ?? "off";
    }
  };

  const sendNodeToolPayload = createNodeToolPayloadSender({
    resolveSessionDeliveryKeys,
    nodeHasSessionSubscribers,
    resolveToolVerboseLevel,
    buildSessionEventSnapshot: sessionLifecyclePublisher.buildSnapshot,
    nodeSendToSession,
  });

  const preambleClears = new WeakMap<
    ReturnType<typeof chatRunState.getOrCreate>,
    { event: AgentEventRuntimePayload; sessionKey: string; agentId?: string }
  >();
  const handleEvent = (evt: AgentEventRuntimePayload) => {
    const isCurrent = shouldProcessOwnedEvent.bind(
      null,
      evt.runId,
      evt.contextClaimId,
      evt.lifecycleGeneration,
    );
    const lifecyclePhase =
      evt.stream === "lifecycle" && typeof evt.data.phase === "string" ? evt.data.phase : null;

    const {
      runContext,
      chatLink,
      sessionAgentId,
      sessionKey,
      clientRunId,
      chatDelivery,
      isControlUiVisible,
      projectSessionLifecycle,
      projectSessionMessages,
      isAborted,
      unownedStatus,
    } = resolveEventSession(evt);
    const generation = lifecyclePhase !== null && resolveActiveLifecycleGenerationForRun(evt.runId);
    transcriptPublication.observeAgentEvent(evt, clientRunId, isCurrent);
    const eventForClients = prepareAgentWirePayload(
      evt,
      clientRunId,
      chatRunState,
      isCurrent,
      evt.stream !== "lifecycle" ||
        isProviderErrorDetailsEnabled(getRuntimeConfigSnapshot() ?? undefined, "direct"),
    );
    if (
      evt.stream === "item" &&
      evt.data.kind === "preamble" &&
      evt.data.source === "codex-app-server" &&
      evt.assistantSource?.itemId &&
      !evt.assistantProjection &&
      isControlUiVisible &&
      !isAborted
    ) {
      const run = chatRunState.runs.get(clientRunId);
      const clear = run && preambleClears.get(run);
      if (run && clear) {
        preambleClears.delete(run);
        const occurrence = evt.assistantSource.itemId;
        if (
          clear.event.seq + 1 === evt.seq &&
          clear.event.runId === evt.runId &&
          clear.event.contextClaimId === evt.contextClaimId &&
          clear.event.lifecycleGeneration === evt.lifecycleGeneration &&
          clear.sessionKey === sessionKey &&
          clear.agentId === sessionAgentId &&
          clear.event.data.occurrenceId === occurrence &&
          run.assistantOccurrenceId === occurrence &&
          run.assistantScope?.itemId === evt.data.itemId &&
          run.assistantSnapshot === "" &&
          !run.rawOffset &&
          !run.managedMediaUrls?.size &&
          !run.canvasBlocks?.length &&
          !run.liveTextGroup?.signal.aborted &&
          run.bufferIsCurrent?.() !== false &&
          isCurrent() &&
          !run.assistantItems?.get(occurrence)?.committed
        ) {
          const retained = chatRunState.resolveBuffer(clientRunId);
          if (!retained.suppress || run.rawBuffer === "") {
            eventForClients.preamble = { retainedText: retained.suppress ? "" : retained.text };
          }
        }
      }
    }
    const recordsInFlightProgress = chatLink
      ? isControlUiVisible
      : isActiveEmbeddedRunId(evt.runId);

    if (evt.lifecycleGeneration && generation && evt.lifecycleGeneration !== generation) {
      clearPendingTerminalLifecycleError(evt.runId, evt.lifecycleGeneration);
      return;
    }
    if (lifecyclePhase !== null && lifecyclePhase !== "error") {
      clearPendingTerminalLifecycleError(evt.runId);
    }
    const publishLifecycle =
      (evt.admitLifecyclePublication?.() ?? true) && canPublishToSession(chatDelivery);
    const last = unownedStatus ? 0 : (agentRunSeq.get(evt.runId) ?? 0);
    const hasSequenceGap = publishLifecycle && last > 0 && evt.seq !== last + 1;
    const isToolEvent = evt.stream === "tool";
    const isItemEvent = evt.stream === "item";
    const outputOnly = isToolEvent && evt.data.phase === "update" && evt.data.outputOnly === true;

    const spawnedBy =
      sessionKey && (!outputOnly || hasSequenceGap)
        ? resolveChatSessionSpawnedBy(
            sessionKey,
            getSessionRowProjection,
            chatDelivery?.readIncognitoRow,
          )
        : null;
    const agentPayload = {
      ...eventForClients,
      ...(evt.stream === "compaction" &&
        evt.data.phase === "context_bounded" &&
        runContext?.webchatCompactionNotices && {
          data: { ...eventForClients.data, webchatNotice: true },
        }),
      ...(!isControlUiVisible && {
        sessionId: eventForClients.sessionId ?? runContext?.sessionId,
      }),
      ...(sessionKey
        ? {
            sessionKey,
            ...(sessionAgentId ? { agentId: sessionAgentId } : {}),
            ...(spawnedBy && { spawnedBy }),
          }
        : {}),
    };
    const hasSessionMessageSubscribers =
      projectSessionMessages && chatDelivery !== undefined && hasMessageSubscribers(chatDelivery);
    const hasAudience = isControlUiVisible || hasSessionMessageSubscribers;
    if (hasSequenceGap) {
      flushBufferedAgentDeltaIfNeeded(clientRunId);
      if (isControlUiVisible) {
        broadcast(
          "agent",
          {
            runId: clientRunId,
            stream: "error",
            ts: Date.now(),
            sessionKey,
            ...(spawnedBy && { spawnedBy }),
            data: {
              reason: "seq gap",
              expected: last + 1,
              received: evt.seq,
            },
          },
          {
            sessionKeys: sessionKey
              ? resolveSessionDeliveryKeys(sessionKey, sessionAgentId)
              : undefined,
            liveText: liveTextDelivery(chatRunState, clientRunId),
          },
        );
      }
      const run = chatRunState.runs.get(clientRunId);
      if (run) {
        run.liveTextEpoch = {};
      }
    }
    if (!unownedStatus) {
      agentRunSeq.set(evt.runId, evt.seq);
    }
    if (evt.stream === "assistant") {
      updateRunToolErrorSummary?.({ runId: evt.runId, clientRunId, summary: undefined });
    }
    if (evt.stream === "plan" && evt.data.phase === "update") {
      const steps = normalizeAgentPlanSteps(evt.data.steps) ?? [];
      const explanation =
        typeof evt.data.explanation === "string" ? evt.data.explanation.trim() : "";
      chatRunState.getOrCreate(clientRunId).planSnapshot = {
        steps,
        ...(explanation ? { explanation } : {}),
      };
    }
    if (recordsInFlightProgress && !isAborted && publishLifecycle) {
      chatRunState.recordProgressEvent(clientRunId, agentPayload, chatLink ? "full" : "summary");
    }
    if (evt.stream === "run_status" && chatLink && isControlUiVisible && sessionKey && !isAborted) {
      const payload = projectChatStatusEvent(evt, {
        runId: clientRunId,
        sessionKey,
        agentId: sessionAgentId,
        spawnedBy,
      });
      if (payload) {
        sendLivePayload("chat", sessionKey, payload, {
          agentId: sessionAgentId,
          controlUiVisible: true,
          dropIfSlow: true,
        });
      }
    }
    const emitAssistantChatProjection = () => {
      if (!chatDelivery || isAborted) {
        return;
      }
      const assistantLiveChatInput = evt.assistantProjection
        ? resolveAssistantTextInput(evt.assistantProjection, evt.data.managedMediaUrls)
        : evt.stream === "assistant"
          ? resolveAssistantTextInput(evt.data)
          : undefined;
      if (!assistantLiveChatInput) {
        return;
      }
      const suppressAssistant = shouldSuppressAssistantEventForLiveChat(evt.data);
      if (suppressAssistant && !assistantLiveChatInput.itemId) {
        return;
      }
      const input = suppressAssistant
        ? { ...assistantLiveChatInput, text: "", delta: "" }
        : assistantLiveChatInput;
      const appendBase =
        !suppressAssistant && !evt.assistantProjection ? evt.assistantAppendBase : undefined;
      const run = chatRunState.getOrCreate(clientRunId);
      const hadRawText = Boolean(run.rawBuffer);
      preambleClears.delete(run);
      const clearing =
        isControlUiVisible &&
        evt.stream === "assistant" &&
        !evt.assistantProjection &&
        !evt.assistantSource &&
        input.replace &&
        input.text === "" &&
        input.delta === "" &&
        input.itemId &&
        run.assistantScope?.itemId === input.itemId &&
        input.occurrenceId &&
        run.assistantOccurrenceId === input.occurrenceId &&
        run.assistantItems?.get(input.occurrenceId);
      const hadPreview =
        clearing &&
        !clearing.committed &&
        typeof clearing.start === "number" &&
        clearing.start < (clearing.end ?? 0) &&
        clearing.end === run.rawBuffer?.length &&
        !run.rawOffset &&
        run.display?.textScope === run.assistantScope &&
        run.display?.current.suppress === false &&
        run.display.current.text.length > 0 &&
        run.display.sentText === run.display.current.text;
      const hasRawText =
        chatRunState.updateBuffer(clientRunId, input, evt.assistantSource, appendBase) > 0;
      if (hadPreview && sessionKey && input.itemId && input.occurrenceId && hasAudience) {
        preambleClears.set(run, { event: evt, sessionKey, agentId: sessionAgentId });
      }
      if (!hasAudience) {
        run.bufferIsCurrent = isCurrent;
        return;
      }
      if (!hasRawText && !hadRawText) {
        return;
      }
      run.bufferIsCurrent = isCurrent;
      if (!hasRawText) {
        broadcastBufferedChatDelta(chatDelivery, true);
      } else if (run.deltaSentAt !== undefined && !input.replace) {
        scheduleLiveTextFlush(
          run,
          "chat",
          LIVE_TEXT_PACING_MS - (Date.now() - run.deltaSentAt),
          () => {
            if (run.bufferIsCurrent?.() === false) {
              chatRunState.clearRun(clientRunId);
              agentRunSeq.delete(chatDelivery.sourceRunId);
              return;
            }
            broadcastBufferedChatDelta(chatDelivery);
          },
        );
      } else {
        broadcastBufferedChatDelta(chatDelivery);
      }
    };
    if (isItemEvent) {
      emitAssistantChatProjection();
    }
    if (isToolEvent) {
      const toolPhase = evt.data.phase;
      if (toolPhase === "widget_preview" && (isAborted || !isControlUiVisible)) {
        return;
      }
      if (toolPhase === "start") {
        const run = chatRunState.runs.get(clientRunId);
        const current = run?.assistantItems?.get(run.assistantOccurrenceId);
        if (current) {
          current.revision = "pre-tool";
        }
        if (run) {
          retireTerminalReply(run);
        }
        updateRunToolErrorSummary?.({ runId: evt.runId, clientRunId, summary: undefined });
      } else if (toolPhase === "result") {
        updateRunToolErrorSummary?.({
          runId: evt.runId,
          clientRunId,
          summary: readToolValidationErrorSummary(evt.data.toolErrorSummary),
        });
      }
      if (toolPhase === "start" && hasAudience && chatDelivery && !isAborted) {
        broadcastBufferedChatDelta(chatDelivery);
        flushBufferedAgentDeltaIfNeeded(clientRunId);
      }
      deliverToolEvent({
        evt,
        clientRunId,
        sessionKey,
        sessionAgentId,
        agentPayload,
        isControlUiVisible,
        hasSessionMessageSubscribers,
      });
      if (hasAudience && sessionKey && toolPhase === "result" && !evt.data.isError && !isAborted) {
        const result = extractChatToolResultCanvasPreview(evt.data.result);
        if (result?.preview.surface === "assistant_message") {
          const blocks = appendChatCanvasBlocks(
            chatRunState.runs.get(clientRunId)?.canvasBlocks ?? [],
            [{ preview: result.preview, rawText: null }],
          ).slice(-MAX_LIVE_CANVAS_BLOCKS);
          const initialCount = blocks.length;
          while (
            blocks.length > 0 &&
            !boundedJsonUtf8Bytes(blocks, MAX_LIVE_CANVAS_BYTES).complete
          ) {
            blocks.shift();
          }
          if (blocks.length < initialCount) {
            logWarn(
              "Live chat canvas preview omitted: display descriptors exceed the 64 KiB limit.",
            );
          }
          const run = chatRunState.getOrCreate(clientRunId);
          run.canvasBlocks = blocks;
          run.bufferIsCurrent = isCurrent;
        }
      }
      if (isControlUiVisible && sessionKey) {
        sendNodeToolPayload(evt, sessionKey, sessionAgentId, agentPayload);
      }
    } else if (
      publishLifecycle &&
      (isControlUiVisible ||
        (hasSessionMessageSubscribers &&
          shouldMirrorAgentEventToHiddenSessionMessages(evt, isAborted)))
    ) {
      if (
        chatDelivery &&
        !isAborted &&
        ((isItemEvent && evt.data.phase === "start") ||
          (lifecyclePhase === "error" && evt.data.completionSource !== "reply-dispatch"))
      ) {
        broadcastBufferedChatDelta(chatDelivery);
      }
      sendOrBufferAgentTextEvent(
        clientRunId,
        {
          sessionKey,
          agentId: sessionAgentId,
          controlUiVisible: isControlUiVisible,
          payload: agentPayload,
          isCurrent,
        },
        lifecyclePhase === "end" && !isAborted && evt.data.aborted !== true ? true : undefined,
      );
    }
    if (!isItemEvent) {
      emitAssistantChatProjection();
    }

    if (lifecyclePhase === "error") {
      const terminalOutcome = terminalOutcomeFor(evt, lifecyclePhase);
      const delegate =
        classifyAgentRunTerminalOutcome(terminalOutcome) !== "cancellation" &&
        delegateChatError(evt.runId, evt, Boolean(chatLink));
      const options = {
        publishLifecycle,
        terminalOutcome,
        skipChatErrorFinal: !chatLink && delegate === true,
        failureNotice: typeof delegate === "boolean" ? undefined : delegate,
      };
      const definitiveTerminal = isDefinitiveRunLifecycle({
        phase: lifecyclePhase,
        data: evt.data,
      });
      if (isAborted || definitiveTerminal || lifecycleErrorRetryGraceMs <= 0) {
        finalizeLifecycleEvent(evt, lifecyclePhase, options);
      } else {
        if (evt.data.completionSource !== "reply-dispatch") {
          chatRunState.clearRun(clientRunId);
        }
        scheduleTerminalLifecycleError(evt, options);
      }
      return;
    }

    if (lifecyclePhase === "end") {
      finalizeLifecycleEvent(evt, lifecyclePhase, { publishLifecycle });
      return;
    }

    if (
      publishLifecycle &&
      projectSessionLifecycle &&
      sessionKey &&
      (lifecyclePhase === "start" ||
        (lifecyclePhase === "model" && runContext && isControlUiVisible))
    ) {
      sessionLifecyclePublisher.publish({
        event: evt,
        phase: lifecyclePhase,
        sessionKey,
        agentId: sessionAgentId,
        clientRunId,
        runContext,
      });
    }
  };

  const handler = createAgentEventAdmission({
    handleEvent,
    isCurrent: (evt) =>
      shouldProcessOwnedEvent(evt.runId, evt.contextClaimId, evt.lifecycleGeneration),
    dispose: () => {
      for (const pending of pendingTerminalLifecycleErrors.values()) {
        clearTimeout(pending.timer);
      }
      pendingTerminalLifecycleErrors.clear();
    },
  });
  const dispose = handler.dispose;
  return Object.assign(handler, {
    dispose: async () => {
      await dispose();
      await transcriptPublication.drain();
    },
    retireTranscript: transcriptPublication.retireTranscript,
  });
}
