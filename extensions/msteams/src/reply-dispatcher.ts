import { resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import {
  createChannelPartialDeliveryError,
  type ChannelInboundTurnPlan,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  resolveChannelPreviewStreamMode,
  resolveChannelStreamingBlockEnabled,
} from "openclaw/plugin-sdk/channel-outbound";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { renderPresentationForDelivery } from "openclaw/plugin-sdk/interactive-runtime";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-runtime";
import { resolveOutboundMediaAccessForConfig } from "openclaw/plugin-sdk/outbound-media";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { normalizeOptionalLowercaseString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  createChannelMessageReplyPipeline,
  logTypingFailure,
  resolveChannelMediaMaxBytes,
  type OpenClawConfig,
  type MSTeamsReplyStyle,
  type ReplyPayload,
} from "../runtime-api.js";
import { resolveMSTeamsAccountConfig } from "./accounts.js";
import type { MSTeamsAccessTokenProvider } from "./attachments/types.js";
import { resolveMSTeamsSdkCloudOptions } from "./cloud.js";
import type { StoredConversationReference } from "./conversation-store.js";
import {
  classifyMSTeamsSendError,
  formatMSTeamsDeliveryFailureGuidance,
  formatMSTeamsSendErrorHint,
  formatUnknownError,
} from "./errors.js";
import {
  type MSTeamsRenderedMessage,
  renderReplyPayloadsToMessages,
  sendMSTeamsMessages,
} from "./messenger.js";
import type { MSTeamsMonitorLogger } from "./monitor-types.js";
import { hasOnlyFallbackMSTeamsCharts, MSTEAMS_PRESENTATION_CAPABILITIES } from "./presentation.js";
import { createTeamsReplyStreamController } from "./reply-stream-controller.js";
import { getMSTeamsRuntime } from "./runtime.js";
import type { MSTeamsTurnContext } from "./sdk-types.js";
import type { MSTeamsApp } from "./sdk.js";

export function createMSTeamsReplyDispatcher(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  accountId?: string;
  log: MSTeamsMonitorLogger;
  app: MSTeamsApp;
  conversationRef: StoredConversationReference;
  context: MSTeamsTurnContext;
  replyStyle: MSTeamsReplyStyle;
  textLimit: number;
  onSentMessageIds?: (ids: string[]) => void;
  tokenProvider?: MSTeamsAccessTokenProvider;
  sharePointSiteId?: string;
}) {
  const core = getMSTeamsRuntime();
  const msteamsCfg = resolveMSTeamsAccountConfig(params.cfg, params.accountId);
  const mediaMaxBytes = resolveChannelMediaMaxBytes({
    cfg: params.cfg,
    resolveChannelLimitMb: () => msteamsCfg.mediaMaxMb,
  });
  const mediaLocalRoots = getAgentScopedMediaLocalRoots(params.cfg, params.agentId);
  const mediaAccess = resolveOutboundMediaAccessForConfig(params.cfg);
  const feedbackLoopEnabled = msteamsCfg.feedbackEnabled !== false;
  const conversationType = normalizeOptionalLowercaseString(
    params.conversationRef.conversation?.conversationType,
  );
  const isTypingSupported = conversationType === "personal" || conversationType === "groupchat";

  const TYPING_KEEPALIVE_INTERVAL_MS = 8_000;

  const TYPING_KEEPALIVE_MAX_DURATION_MS = 10 * 60_000;

  const sendTypingIndicator = async () => {
    if (!isTypingSupported || streamController.isStreamActive() || streamController.wasCanceled()) {
      return;
    }
    await params.context.sendActivity({ type: "typing" });
  };

  const { onModelSelected, typingCallbacks, ...replyPipeline } = createChannelMessageReplyPipeline({
    cfg: params.cfg,
    agentId: params.agentId,
    channel: "msteams",
    accountId: params.accountId,
    typing: {
      start: sendTypingIndicator,
      keepaliveIntervalMs: TYPING_KEEPALIVE_INTERVAL_MS,
      maxDurationMs: TYPING_KEEPALIVE_MAX_DURATION_MS,
      onStartError: (err: unknown) => {
        logTypingFailure({
          log: (message) => params.log.debug?.(message),
          channel: "msteams",
          action: "start",
          error: err,
        });
      },
    },
  });

  const chunkMode = core.channel.text.resolveChunkMode(params.cfg, "msteams", params.accountId);
  const tableMode = core.channel.text.resolveMarkdownTableMode({
    cfg: params.cfg,
    channel: "msteams",
    accountId: params.accountId,
  });
  const hookRunner = getGlobalHookRunner();
  const allowProviderPreview = !(
    (hookRunner?.hasHooks("reply_payload_sending") ?? false) ||
    (hookRunner?.hasHooks("message_sending") ?? false)
  );
  const streamController = createTeamsReplyStreamController({
    tableMode,
    allowProviderPreview,
    conversationType,
    context: params.context,
    feedbackLoopEnabled,
    log: params.log,
    msteamsConfig: msteamsCfg,
    progressSeed: `${params.accountId ?? "default"}:${params.conversationRef.conversation?.id ?? ""}`,
  });

  const teamsStreamMode = resolveChannelPreviewStreamMode(msteamsCfg, "partial");
  const blockStreamingResolved =
    teamsStreamMode === "block" ? true : resolveChannelStreamingBlockEnabled(msteamsCfg);
  const blockStreamingEnabled = blockStreamingResolved ?? false;
  const typingIndicatorEnabled =
    typeof msteamsCfg?.typingIndicator === "boolean" ? msteamsCfg.typingIndicator : true;

  type DeliveryOutcome = {
    messageIds?: string[];
    visibleReplySent: boolean;
    content?: string;
  };

  type AcceptedDeliveryPart = {
    messageIds: string[];
    content?: string;
  };

  type PendingDelivery = {
    messages: MSTeamsRenderedMessage[];
    finalization: ReturnType<typeof createDeferred<DeliveryOutcome>>;
    content?: string;
    nativeResult?: AcceptedDeliveryPart;
    blockResults: AcceptedDeliveryPart[];
    waitForStream: boolean;
    nativeSettled: boolean;
    blockSettled: boolean;
    settled: boolean;
    errors: unknown[];
  };

  const recordSentIds = (ids: string[]) => {
    if (ids.length === 0) {
      return;
    }
    try {
      params.onSentMessageIds?.(ids);
    } catch (error) {
      params.log.warn?.("failed to record sent Teams message ids", {
        error: formatUnknownError(error),
      });
    }
  };

  // Stop can leave a real preview receipt even though the stream is no longer
  // active. The native delivery and the terminal hook share that one receipt.
  let streamIdRecorded = false;
  const recordStreamId = (id: string | undefined) => {
    if (id && !streamIdRecorded) {
      streamIdRecorded = true;
      recordSentIds([id]);
    }
  };

  const pendingDeliveries: PendingDelivery[] = [];
  let pendingSettlement: Promise<void> | undefined;
  const findPendingNativeDelivery = () =>
    pendingDeliveries.find((candidate) => !candidate.nativeSettled);

  const queueDeliveryFailureSystemEvent = (failure: {
    failed: number;
    total: number;
    error: unknown;
  }) => {
    const classification = classifyMSTeamsSendError(failure.error);
    const errorText = formatUnknownError(failure.error);
    const failedAll = failure.failed >= failure.total;
    const ambiguous = classification.kind === "ambiguous";
    const summary = ambiguous
      ? failedAll
        ? "the delivery outcome is unknown for the previous reply"
        : `the delivery outcome is unknown for ${failure.failed} of ${failure.total} message blocks`
      : failedAll
        ? "the previous reply was not delivered"
        : `${failure.failed} of ${failure.total} message blocks were not delivered`;
    const sentences = [
      `Microsoft Teams delivery failed: ${summary}.`,
      ambiguous
        ? undefined
        : `The user may not have received ${failedAll ? "that reply" : "the full reply"}.`,
      `Error: ${errorText}.`,
      classification.statusCode != null ? `Status: ${classification.statusCode}.` : undefined,
      formatMSTeamsDeliveryFailureGuidance(classification),
    ].filter(Boolean);
    core.system.enqueueSystemEvent(sentences.join(" "), {
      sessionKey: params.sessionKey,
      contextKey: `msteams:delivery-failure:${params.conversationRef.conversation?.id ?? "unknown"}`,
    });
  };

  const renderReplyPayload = (payload: ReplyPayload) => {
    return renderReplyPayloadsToMessages([payload], {
      textChunkLimit: params.textLimit,
      tableMode,
      chunkMode,
    });
  };

  const settlePendingDelivery = (delivery: PendingDelivery) => {
    if (delivery.settled || !delivery.blockSettled || !delivery.nativeSettled) {
      return;
    }
    delivery.settled = true;
    const acceptedParts = [
      ...(delivery.nativeResult ? [delivery.nativeResult] : []),
      ...delivery.blockResults,
    ];
    const messageIds = acceptedParts.flatMap((part) => part.messageIds);
    const content =
      delivery.errors.length > 0
        ? acceptedParts
            .map((part) => part.content)
            .filter(Boolean)
            .join("\n")
        : delivery.content;
    const outcome: DeliveryOutcome = {
      visibleReplySent: acceptedParts.length > 0,
      ...(messageIds.length > 0 ? { messageIds } : {}),
      ...(acceptedParts.length > 0 && content !== undefined ? { content } : {}),
    };
    if (delivery.errors.length === 0) {
      delivery.finalization.resolve(outcome);
      return;
    }

    const error =
      delivery.errors.find(
        (candidate) => !(candidate instanceof PlatformMessageNotDispatchedError),
      ) ?? delivery.errors[0];
    delivery.finalization.reject(
      outcome.visibleReplySent
        ? createChannelPartialDeliveryError(error, {
            ...outcome,
            visibleReplySent: true,
          })
        : error,
    );
  };

  const flushPendingMessages = async (afterStream = false) => {
    for (const delivery of pendingDeliveries) {
      if (delivery.blockSettled || (delivery.waitForStream && !afterStream)) {
        continue;
      }
      const toSend = delivery.messages.splice(0);
      if (delivery.waitForStream && streamController.wasCanceled()) {
        delivery.blockSettled = true;
        settlePendingDelivery(delivery);
        continue;
      }
      const total = toSend.length;
      let failed = 0;
      let lastFailedError: unknown;
      const sentIds: string[] = [];
      for (const msg of toSend) {
        try {
          const msgIds = await sendMSTeamsMessages({
            accountId: params.accountId,
            replyStyle: params.replyStyle,
            app: params.app,
            conversationRef: params.conversationRef,
            context: params.context,
            messages: [msg],
            onRetry: (event) => {
              params.log.debug?.("retrying send", {
                replyStyle: params.replyStyle,
                ...event,
              });
            },
            tokenProvider: params.tokenProvider,
            sharePointSiteId: params.sharePointSiteId,
            mediaMaxBytes,
            mediaAccess,
            mediaLocalRoots,
            feedbackLoopEnabled,
            serviceUrlBoundary: resolveMSTeamsSdkCloudOptions(msteamsCfg),
          });
          const validIds = msgIds.filter((id) => id.trim() && id !== "unknown");
          if (msgIds.length > 0) {
            delivery.blockResults.push({
              messageIds: validIds,
              ...(msg.text ? { content: msg.text } : {}),
            });
          }
          sentIds.push(...validIds);
        } catch (msgError) {
          failed += 1;
          lastFailedError = msgError;
          delivery.errors.push(msgError);
          params.log.debug?.("individual message send failed, continuing with remaining blocks");
        }
      }
      if (failed > 0) {
        const classification = classifyMSTeamsSendError(lastFailedError);
        const hint = formatMSTeamsSendErrorHint(classification);
        params.log.warn?.(`failed to deliver ${failed} of ${total} message blocks`, {
          failed,
          total,
          error: formatUnknownError(lastFailedError),
          classification,
          ...(hint ? { hint } : {}),
        });
        queueDeliveryFailureSystemEvent({
          failed,
          total,
          error: lastFailedError,
        });
      }
      delivery.blockSettled = true;
      settlePendingDelivery(delivery);
      recordSentIds(sentIds);
    }
  };

  const dispatcherOptions: NonNullable<ChannelInboundTurnPlan["dispatcherOptions"]> = {
    ...replyPipeline,
    humanDelay: resolveHumanDelayConfig(params.cfg, params.agentId),
    onReplyStart: async () => {
      if (typingIndicatorEnabled) {
        await typingCallbacks?.onReplyStart?.();
      }
    },
    typingCallbacks,
  };
  const delivery: ChannelInboundTurnPlan["delivery"] = {
    observeMessageSent: true,
    deliver: async (payload, info) => {
      if (pendingSettlement) {
        await pendingSettlement;
      }
      let resolvedPayload = payload;
      if (payload.presentation) {
        let nativePayload: ReplyPayload | undefined;
        const fallbackPayload = await renderPresentationForDelivery(
          {
            presentationCapabilities: MSTEAMS_PRESENTATION_CAPABILITIES,
            renderPresentation: (adapted, sourcePresentation) => {
              if (
                adapted.presentationTextMode === "fallback" &&
                hasOnlyFallbackMSTeamsCharts(sourcePresentation ?? adapted.presentation)
              ) {
                return null;
              }
              nativePayload = adapted;
              return adapted;
            },
          },
          payload,
        );
        resolvedPayload = nativePayload ?? fallbackPayload;
      }
      const separateTool =
        info.kind === "tool" &&
        teamsStreamMode === "partial" &&
        streamController.hasStream() &&
        !streamController.wasCanceled();
      // A replacement can still discover Stop on close. Keep tools behind that decision,
      // without letting their captions take the place of the assistant's final text.
      const holdTool = separateTool && streamController.isReplacementPending();
      const preview =
        info.kind !== "tool"
          ? streamController.takeSettledPreview(resolvedPayload, info.assistantMessageIndex)
          : undefined;
      const preparedPayload = separateTool
        ? resolvedPayload
        : preview
          ? preview.remaining
          : streamController.preparePayload(resolvedPayload);
      const native = !separateTool && streamController.claimNativeDelivery();
      if (preparedPayload && !native && !holdTool && findPendingNativeDelivery()) {
        await settleDelivery();
      }
      const messages =
        preparedPayload && !streamController.wasCanceled()
          ? renderReplyPayload(preparedPayload)
          : [];
      if (!native && !preview && messages.length === 0) {
        return {
          visibleReplySent: false,
          suppression: { reason: "no_visible_result" },
        };
      }

      const pending: PendingDelivery = {
        messages,
        finalization: createDeferred<DeliveryOutcome>(),
        content:
          !native && !preview && preparedPayload !== resolvedPayload
            ? preparedPayload?.text
            : payload.text,
        nativeResult: preview?.receipt,
        waitForStream: native || holdTool,
        blockResults: [],
        nativeSettled: !native,
        blockSettled: messages.length === 0,
        settled: false,
        errors: [],
      };
      pendingDeliveries.push(pending);

      if (blockStreamingEnabled || separateTool) {
        await flushPendingMessages();
      }
      settlePendingDelivery(pending);
      if (separateTool && !holdTool) {
        return pending.finalization.promise;
      }
      return {
        visibleReplySent: false,
        finalization: pending.finalization.promise,
      };
    },
    onError: (err, info) => {
      const errMsg = formatUnknownError(err);
      const classification = classifyMSTeamsSendError(err);
      const hint = formatMSTeamsSendErrorHint(classification);
      params.log.error("reply failed", {
        kind: info.kind,
        error: errMsg,
        classification,
        hint,
      });
    },
  };

  const settleDelivery = (): Promise<void> =>
    (pendingSettlement ??= Promise.resolve()
      .then(async () => {
        await flushPendingMessages();

        // Prefer an actual final from the same batch. If the producer is waiting for its
        // tool before continuing, the first held tool must settle the native stream.
        const waitingTool = pendingDeliveries.find(
          (item) => item.waitForStream && !item.blockSettled,
        );
        const nativeDelivery =
          findPendingNativeDelivery() ??
          (waitingTool && streamController.claimNativeDelivery() ? waitingTool : undefined);
        if (!nativeDelivery) {
          // Idle can mean an earlier batch drained while a tool is still running.
          // Keep the preview and its acknowledgement listener for the eventual answer.
          return;
        }
        nativeDelivery.nativeSettled = false;
        let nativeResult;
        try {
          nativeResult = await streamController.finalize();
        } catch (error) {
          nativeDelivery.errors.push(error);
          nativeDelivery.nativeSettled = true;
          await flushPendingMessages(true);
          settlePendingDelivery(nativeDelivery);
          return;
        }

        if (nativeResult.visibleReplySent) {
          nativeDelivery.nativeResult = {
            messageIds: nativeResult.messageId ? [nativeResult.messageId] : [],
            ...(nativeResult.content !== undefined ? { content: nativeResult.content } : {}),
          };
        }
        const hasPostNativePayloads = Boolean(nativeResult.postNativePayloads?.length);
        if (nativeResult.logicalContent !== undefined) {
          nativeDelivery.content = nativeResult.logicalContent;
        } else if (
          nativeResult.content !== undefined &&
          ((!nativeResult.fallbackPayload && !hasPostNativePayloads) ||
            nativeDelivery.content === undefined)
        ) {
          nativeDelivery.content = nativeResult.content;
        }
        const afterNativePayloads = [
          ...(nativeResult.fallbackPayload ? [nativeResult.fallbackPayload] : []),
          ...(nativeResult.postNativePayloads ?? []),
        ];
        if (afterNativePayloads.length > 0) {
          nativeDelivery.messages.push(
            ...afterNativePayloads.flatMap((payload) => renderReplyPayload(payload)),
          );
          nativeDelivery.blockSettled = nativeDelivery.messages.length === 0;
        }
        nativeDelivery.nativeSettled = true;
        await flushPendingMessages(true);
        settlePendingDelivery(nativeDelivery);
        recordStreamId(nativeResult.messageId ?? nativeResult.previewMessageId);
      })
      .finally(() => {
        pendingSettlement = undefined;
      }));

  const shouldSuppressDefaultToolProgressMessages =
    streamController.hasStream() && teamsStreamMode === "progress";

  const progressCallbacks: Pick<
    GetReplyOptions,
    | "onReasoningStream"
    | "onReasoningEnd"
    | "onToolStart"
    | "onItemEvent"
    | "onPlanUpdate"
    | "onApprovalEvent"
  > = streamController.hasStream()
    ? {
        onReasoningStream: async (payload) => {
          await streamController.pushReasoningProgress(payload.text, {
            snapshot: payload.isReasoningSnapshot === true,
          });
          return false;
        },
        onReasoningEnd: () => {
          streamController.resetReasoningProgress();
          return false;
        },
        onToolStart: streamController.pushToolEvent,
        onItemEvent: streamController.pushItemEvent,
        onPlanUpdate: async (payload) => {
          if (payload.phase !== "update") {
            return false;
          }
          await streamController.pushPlanProgress(payload.steps, payload);
          return false;
        },
        onApprovalEvent: async (payload) => {
          await streamController.pushApprovalEvent(payload);
          return false;
        },
      }
    : {};

  return {
    finishStream: async () => {
      await pendingSettlement;
      const result = await streamController.finalize();
      recordStreamId(result.messageId ?? result.previewMessageId);
    },
    dispatcherOptions: {
      ...dispatcherOptions,
      onSettled: settleDelivery,
    },
    delivery,
    replyOptions: {
      progressPreambleEnabled: shouldSuppressDefaultToolProgressMessages,
      commentaryProgressEnabled: shouldSuppressDefaultToolProgressMessages,
      ...(streamController.hasStream()
        ? {
            // Keep an earlier partial ahead of the next segment even if typing is pending.
            preserveProgressCallbackStartOrder: teamsStreamMode === "partial" ? true : undefined,
            onAssistantMessageStart: (index?: number) => {
              streamController.onAssistantMessageStart(index);
              return false;
            },
            onPartialReply: (payload: { text?: string }) => {
              streamController.onPartialReply(payload);
              return false;
            },
          }
        : {}),
      ...progressCallbacks,
      ...(shouldSuppressDefaultToolProgressMessages
        ? { suppressDefaultToolProgressMessages: true }
        : {}),
      disableBlockStreaming: blockStreamingResolved == null ? undefined : !blockStreamingResolved,
      onModelSelected,
    },
  };
}
