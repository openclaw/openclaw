import { resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import { logTypingFailure, resolveAckReaction } from "openclaw/plugin-sdk/channel-feedback";
import {
  hasVisibleInboundReplyDispatch,
  readAgentRunTerminalOutcome,
  runChannelInboundEvent,
  type ChannelInboundTurnPlan,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  createChannelMessageReplyPipeline,
  resolveChannelStreamingPreviewToolProgress,
} from "openclaw/plugin-sdk/channel-outbound";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import { PLUGIN_COMMAND_DISPATCH } from "openclaw/plugin-sdk/plugin-command-runtime";
import { isFastModeAutoProgressPayload } from "openclaw/plugin-sdk/reply-payload";
import { logVerbose, warn } from "openclaw/plugin-sdk/runtime-env";
import { resolveTelegramBotLoopProtection } from "./bot-loop-protection.js";
import { deliverQueuedNotice, sendPayload } from "./bot-message-dispatch-delivery.js";
import {
  beginDraftQueuedFollowup,
  cleanupDrafts,
  enqueueDraftEvent,
  dropQueuedAnswerBlockRotation,
  ingestDraftLaneSegments,
  prepareQueuedAnswerBlock,
  repositionLaneForNewMessage,
  resetLaneState,
  rotateLaneForNewMessage,
} from "./bot-message-dispatch-draft.js";
import {
  createQueuedQuoteReplyPreparer,
  formatTelegramGroupThreadReply,
} from "./bot-message-dispatch-payload.js";
import {
  canPushToolProgress,
  handleCompactionEnd,
  handleCompactionStart,
  handleItemEvent,
  handlePlanUpdate,
  handleToolStart,
  pushThinkingTokenProgress,
  pushToolProgress,
} from "./bot-message-dispatch-progress.js";
import {
  adoptProgressDraft,
  deliverReply,
  deliverPreparedReply,
  handleReplyError,
  handleReplySkip,
  resetReasoningStepState,
} from "./bot-message-dispatch-reply.js";
import type { TelegramDispatchTurn as Turn } from "./bot-message-dispatch.types.js";
import { buildTypingThreadParams } from "./bot/helpers.js";
import { TELEGRAM_CHAT_ACTION_INTERVAL_MS } from "./chat-action-timing.js";
import { telegramInboundEventDelivery } from "./inbound-event-delivery.js";
import { holdTelegramQueuedNotice } from "./queued-notice.js";
import { resolveTelegramReactionLevel } from "./reaction-level.js";

const TELEGRAM_MAX_CONSECUTIVE_TYPING_FAILURES = 5;

export async function runTelegramDispatchTurn(
  turn: Turn,
  topic?: {
    afterRecord: () => Promise<void>;
    onSessionPrepared: NonNullable<DispatchReplyOptions["onSessionPrepared"]>;
    onMediaTitleSource: (source: string) => void;
  },
) {
  const { context } = turn;
  const hasRepliedRef = { value: false };
  const isRoomEvent = context.ctxPayload.InboundEventKind === "room_event";
  const toolProgressEnabled =
    turn.streamMode !== "off" &&
    resolveChannelStreamingPreviewToolProgress(turn.telegramCfg, true, turn.streamMode);
  const beginDeliveryCorrelation = () =>
    telegramInboundEventDelivery.begin(
      context.ctxPayload.SessionKey,
      {
        outboundTo: context.historyKey || String(context.chatId),
        outboundAccountId: context.route.accountId,
        markInboundEventDelivered: turn.deliveryState.markDelivered,
      },
      { inboundEventKind: context.ctxPayload.InboundEventKind },
    );
  const titles =
    topic &&
    resolveGlobalSingleton(
      Symbol.for("openclaw.inboundMediaTitles"),
      () => new WeakMap<object, (source: string) => void>(),
    );
  const endDeliveryCorrelation = beginDeliveryCorrelation();
  const queueWait = { ended: false, release: () => {} };
  const endQueueWait = () => {
    queueWait.ended = true;
    queueWait.release();
  };

  try {
    const { onModelSelected, ...replyPipeline } = createChannelMessageReplyPipeline({
      cfg: turn.cfg,
      agentId: context.route.agentId,
      channel: "telegram",
      accountId: context.route.accountId,
      typing: {
        start: context.sendTyping,
        keepaliveIntervalMs: TELEGRAM_CHAT_ACTION_INTERVAL_MS,
        resolveNextKeepaliveDelayMs: () =>
          context.sendChatActionHandler.getNextAllowedDelayMs?.(
            context.chatId,
            "typing",
            buildTypingThreadParams(context.replyThreadId),
          ),
        maxDurationMs: 0,
        maxConsecutiveFailures: TELEGRAM_MAX_CONSECUTIVE_TYPING_FAILURES,
        onStartError: (err) => {
          logTypingFailure({
            log: logVerbose,
            channel: "telegram",
            target: String(context.chatId),
            error: err,
          });
        },
      },
    });
    if (topic) {
      titles?.set(context.ctxPayload, topic.onMediaTitleSource);
    }
    const turnResult = await runChannelInboundEvent({
      channel: "telegram",
      accountId: context.route.accountId,
      raw: context,
      adapter: {
        ingest: () => ({
          id: context.ctxPayload.MessageSid ?? `${context.chatId}:${Date.now()}`,
          timestamp:
            typeof context.ctxPayload.Timestamp === "number"
              ? context.ctxPayload.Timestamp
              : undefined,
          rawText: context.ctxPayload.RawBody ?? "",
          textForAgent: context.ctxPayload.BodyForAgent,
          textForCommands: context.ctxPayload.CommandBody,
          raw: context,
        }),
        resolveTurn: (): ChannelInboundTurnPlan<"provider_message_sending"> => ({
          cfg: turn.cfg,
          channel: "telegram",
          accountId: context.route.accountId,
          route: {
            agentId: context.route.agentId,
            sessionKey: context.route.sessionKey,
          },
          ctxPayload: context.ctxPayload,
          record: context.turn.record,
          afterRecord: topic?.afterRecord,
          botLoopProtection: resolveTelegramBotLoopProtection({
            cfg: turn.cfg,
            accountId: context.route.accountId,
            msg: context.msg,
            botUserId: context.primaryCtx.me?.id,
          }),
          dispatchReplyFromConfig: turn.opts.dispatchReplyFromConfig,
          delivery: {
            deliverWithProviderMessageSending: (payload, info) =>
              enqueueDraftEvent(turn, () => deliverReply(turn, payload, info), "delivery"),
            deliverPreparedWithProviderMessageSending: (plan, info) =>
              enqueueDraftEvent(turn, () => deliverPreparedReply(turn, plan, info), "delivery"),
            onError: (err, info) => handleReplyError(turn, err, info),
            onDelivered: (_payload, info, result) => {
              const reason = result?.suppression?.reason;
              if (
                info.kind === "final" &&
                !turn.previewLifecycle.finalFailed &&
                (reason === "cancelled_by_reply_payload_sending_hook" ||
                  reason === "empty_after_reply_payload_sending_hook")
              ) {
                turn.previewLifecycle.observeSuppression();
              }
            },
          },
          dispatcherOptions: {
            ...replyPipeline,
            humanDelay: resolveHumanDelayConfig(turn.cfg, context.route.agentId),
            beforeDeliver: async (payload) => payload,
            handlesFinalDeliveryFailure: true,
            onBeforeDeliverCancelled: (payload, info) =>
              info.kind === "block"
                ? enqueueDraftEvent(turn, async () => {
                    dropQueuedAnswerBlockRotation(turn, payload, info.assistantMessageIndex);
                  })
                : undefined,
            onSkip: (payload, info) => handleReplySkip(turn, payload, info),
          },
          replyOptions: {
            onSessionPrepared: topic?.onSessionPrepared,
            ...createTelegramDispatchReplyOptions(turn, {
              hasRepliedRef,
              isRoomEvent,
              toolProgressEnabled,
              beginDeliveryCorrelation,
              onModelSelected,
              endQueueWait,
            }),
          },
        }),
      },
    });
    if (!turnResult.dispatched) {
      if (
        turnResult.admission.kind === "drop" &&
        turnResult.admission.reason === "bot-loop-protection"
      ) {
        turn.runtime.log?.(
          warn(
            `telegram: bot-loop protection dropped message ${context.msg.message_id} from bot ${context.msg.from?.id} in chat ${context.chatId} (account ${context.route.accountId})`,
          ),
        );
      }
      return false;
    }
    turn.finalDispatchClaimed ||=
      turnResult.dispatchResult.queuedFinal ||
      (turnResult.dispatchResult.settledReceipt?.counts.final.failedAfterSend ?? 0) > 0;
    turn.agentRunFailed = readAgentRunTerminalOutcome(turnResult.dispatchResult) === "failed";
    turn.sendPolicyDenied = turnResult.dispatchResult.sendPolicyDenied === true;
    turn.noVisibleReplyFallbackEligible =
      turnResult.dispatchResult.noVisibleReplyFallbackEligible === true;
    turn.suppressSilentReplyFallback ||=
      turnResult.dispatchResult.sourceReplyDeliveryMode === "message_tool_only";
    if (turnResult.dispatchResult.deliberateSilentTerminalReply) {
      turn.previewLifecycle.observeSuppression();
    }
    turn.deferredToActiveRun = turnResult.dispatchResult.deferredToActiveRun;
    const canShowSign =
      !isRoomEvent &&
      !turn.sendPolicyDenied &&
      turnResult.dispatchResult.sourceReplyDeliveryMode !== "message_tool_only";
    if (canShowSign && turn.deferredToActiveRun === "steer") {
      void showJoinedReaction(turn);
    } else if (
      canShowSign &&
      turn.deferredToActiveRun === "followup" &&
      turn.turnAdoptionLifecycle &&
      !queueWait.ended &&
      !hasVisibleInboundReplyDispatch(turnResult.dispatchResult)
    ) {
      queueWait.release = holdQueuedNotice(turn);
    }
    return true;
  } finally {
    titles?.delete(context.ctxPayload);
    endDeliveryCorrelation();
  }
}

async function showJoinedReaction(turn: Turn): Promise<void> {
  const { cfg, context } = turn;
  const { accountId, agentId } = context.route;
  const ackScope = cfg.messages?.ackReactionScope ?? "group-mentions";
  if (
    context.statusReactionController ||
    ackScope !== "group-mentions" ||
    !resolveAckReaction(cfg, agentId, { channel: "telegram", accountId }) ||
    resolveTelegramReactionLevel({ cfg, accountId }).level === "off" ||
    (await context.ackReactionPromise)
  ) {
    return;
  }
  try {
    await turn.bot.api.setMessageReaction(context.chatId, context.msg.message_id, [
      { type: "emoji", emoji: "👍" },
    ]);
  } catch (err) {
    logVerbose(`telegram: joined reaction failed for chat ${context.chatId}: ${String(err)}`);
  }
}

function holdQueuedNotice(turn: Turn): () => void {
  const { chatId, route, threadSpec } = turn.context;
  return holdTelegramQueuedNotice({
    key: `${route.accountId}:${chatId}:${threadSpec.id ?? ""}`,
    send: () => deliverQueuedNotice(turn, "Queued. I'll start when the current task ends."),
    remove: (messageId) => turn.bot.api.deleteMessage(chatId, Number(messageId)),
  });
}

type DispatchReplyOptions = NonNullable<
  ChannelInboundTurnPlan<"provider_message_sending">["replyOptions"]
>;

function createTelegramDispatchReplyOptions(
  turn: Turn,
  {
    hasRepliedRef,
    isRoomEvent,
    toolProgressEnabled,
    beginDeliveryCorrelation,
    onModelSelected,
    endQueueWait,
  }: {
    hasRepliedRef: { value: boolean };
    isRoomEvent: boolean;
    toolProgressEnabled: boolean;
    endQueueWait: () => void;
    beginDeliveryCorrelation: () => () => void;
    onModelSelected: DispatchReplyOptions["onModelSelected"];
  },
): DispatchReplyOptions {
  const { context } = turn;
  const queueDraftProgress = (task: () => Promise<void>) =>
    enqueueDraftEvent(turn, task).then(() => false);

  return {
    hasRepliedRef,
    onRestartResumeSaved: turn.onRestartResumeSaved,
    onPreparedAgentRunStart: ({ runId, transcriptStart }) => {
      turn.transcriptMirrorRunId = runId;
      turn.restartResumeTarget = transcriptStart;
    },
    ...(context.pluginCommandDispatch
      ? { [PLUGIN_COMMAND_DISPATCH]: context.pluginCommandDispatch }
      : context.ctxPayload.CommandSource === "native"
        ? { [PLUGIN_COMMAND_DISPATCH]: { kind: "non-plugin" as const } }
        : {}),
    groupThreadReplyFormatter: formatTelegramGroupThreadReply,
    skillFilter: context.skillFilter,
    disableBlockStreaming: turn.disableBlockStreaming,
    preserveProgressCallbackStartOrder: true,
    abortSignal: turn.turnAdoptionLifecycle?.abortSignal,
    turnAdoptionLifecycle: turn.turnAdoptionLifecycle
      ? {
          ...turn.turnAdoptionLifecycle,
          admission: turn.turnAdoptionLifecycle.admission ?? "exclusive",
          onAdopted: async () => {
            await turn.turnAdoptionLifecycle?.onAdopted();
            endQueueWait();
          },
          onSettled: async () => {
            endQueueWait();
            await turn.turnAdoptionLifecycle?.onSettled?.();
          },
        }
      : undefined,
    sourceReplyDeliveryMode: isRoomEvent ? "message_tool_only" : undefined,
    prepareQueuedOriginReply: createQueuedQuoteReplyPreparer(turn),
    queuedDeliveryCorrelations: isRoomEvent ? [{ begin: beginDeliveryCorrelation }] : undefined,
    suppressTyping: isRoomEvent,
    onObservedReplyDelivery: async () => {
      turn.previewLifecycle.beginFinalDelivery();
      await turn.draftEventQueue;
      turn.deliveryState.markDelivered();
      await turn.previewLifecycle.observeDelivery({ visibleReplySent: true });
    },
    onPartialReply:
      turn.answerLane.stream || turn.reasoningLane.stream
        ? (payload) => {
            const queued = enqueueDraftEvent(turn, async () => {
              await ingestDraftLaneSegments(turn, payload);
            });
            return queued.then(async () => {
              const answerStream = turn.answerLane.stream;
              if (answerStream && answerStream.messageId() === undefined) {
                await answerStream.waitForInFlight();
              }
              const providerMessageId = answerStream?.messageId();
              return typeof providerMessageId === "number" && Number.isFinite(providerMessageId);
            });
          }
        : undefined,
    onBlockReplyQueued: turn.answerLane.stream
      ? (payload, blockContext) =>
          queueDraftProgress(() => prepareQueuedAnswerBlock(turn, payload, blockContext))
      : undefined,
    onReasoningStream: turn.reasoningLane.stream
      ? (payload) =>
          queueDraftProgress(async () => {
            if (turn.splitReasoningOnNextStream) {
              repositionLaneForNewMessage(turn, turn.reasoningLane);
              turn.splitReasoningOnNextStream = false;
            }
            await ingestDraftLaneSegments(turn, payload, true);
          })
      : turn.streamReasoningInProgressDraft
        ? (payload) =>
            queueDraftProgress(async () => {
              await turn.progressCompositor.pushReasoningProgress(payload.text, {
                snapshot: payload.isReasoningSnapshot === true,
              });
            })
        : undefined,
    onReasoningProgress: turn.answerLane.stream
      ? (payload) =>
          enqueueDraftEvent(turn, async () => {
            await pushThinkingTokenProgress(turn, payload.progressTokens);
          })
      : undefined,
    onAssistantMessageStart: () =>
      queueDraftProgress(async () => {
        turn.pendingQuestionContext = undefined;
        if (!turn.answerLane.stream) {
          return;
        }
        resetReasoningStepState(turn);
        const previousAnswerDelivered = turn.previewLifecycle.finalDelivered;
        turn.previewLifecycle.reset();
        turn.finalDispatchClaimed = false;
        turn.progressCompositor.beginAssistantMessage();
        if (turn.answerLane.finalized) {
          await rotateLaneForNewMessage(turn, turn.answerLane);
          turn.rotateAnswerLaneWhenQueuedBlocksSettle = false;
        } else if (previousAnswerDelivered) {
          turn.answerLane.stream.forceNewMessage();
          resetLaneState(turn, turn.answerLane);
          turn.rotateAnswerLaneWhenQueuedBlocksSettle = false;
        } else if (
          turn.answerLane.hasStreamedMessage &&
          !turn.activeAnswerDraftIsToolProgressOnly &&
          (turn.activeAnswerBlockDelivery || turn.queuedAnswerBlockRotations.length > 0)
        ) {
          turn.rotateAnswerLaneWhenQueuedBlocksSettle = true;
        }
      }),
    onReasoningEnd: turn.reasoningLane.stream
      ? () =>
          queueDraftProgress(async () => {
            turn.splitReasoningOnNextStream = turn.reasoningLane.hasStreamedMessage;
            turn.progressCompositor.resetReasoningProgress();
          })
      : () => false,
    onQueuedFollowupAdmitted: () => {
      hasRepliedRef.value = false;
      turn.pendingQuestionContext = undefined;
      beginDraftQueuedFollowup(turn);
      turn.previewLifecycle.reset();
      turn.finalDispatchClaimed = false;
      turn.progressCompositor.beginNewTurn({ force: true });
    },
    adoptQueuedFollowupProgressDraft: (payload, adopt) =>
      adoptProgressDraft(turn, payload, { kind: "final", adoptProgressDraft: adopt }),
    adoptContinuationProgressDraft: async (adopt) =>
      (await enqueueDraftEvent(turn, () =>
        adoptProgressDraft(turn, undefined, { kind: "final", adoptProgressDraft: adopt }),
      )) === true,
    onQueuedFollowupSettled: async () => {
      turn.progressCompositor.cancel();
      await turn.draftEventQueue;
      await cleanupDrafts(turn, turn.isSuperseded());
    },
    suppressDefaultToolProgressMessages:
      !turn.streamDeliveryEnabled || Boolean(turn.answerLane.stream),
    progressRequiresReply: turn.streamMode === "progress" ? true : undefined,
    suppressToolProgressMessages: !toolProgressEnabled,
    allowProgressCallbacksWhenSourceDeliverySuppressed:
      !isRoomEvent && Boolean(turn.answerLane.stream),
    onVerboseProgressVisibilityAsync: (isActive) => {
      turn.verboseProgressActive = isActive;
    },
    commentaryProgressEnabled:
      turn.streamMode === "progress" ? turn.commentaryProgressEnabled : undefined,
    progressPreambleEnabled: true,
    commentaryPayloadsEnabled: turn.progressPreambleEnabled,
    shouldDeliverCommentaryPayloads:
      turn.progressPreambleEnabled === true ? () => false : undefined,
    reasoningPayloadsEnabled: turn.durableReasoningPayloadsEnabled,
    onToolStart: (payload) => enqueueDraftEvent(turn, () => handleToolStart(turn, payload)),
    onItemEvent: (payload) => handleItemEvent(turn, payload),
    onPlanUpdate: turn.answerLane.stream
      ? (payload) => enqueueDraftEvent(turn, () => handlePlanUpdate(turn, payload))
      : undefined,
    onApprovalEvent: (payload) =>
      enqueueDraftEvent(turn, async () =>
        (await canPushToolProgress(turn))
          ? await turn.progressCompositor.pushApprovalEvent(payload)
          : false,
      ),
    onToolResult: (payload) =>
      enqueueDraftEvent(turn, async () => {
        const text = payload.text?.trim();
        if (!text) {
          return false;
        }
        const progressId = payload.channelData?.openclawToolProgressId;
        const updatedDraft = await pushToolProgress(turn, text, {
          startImmediately: true,
          id: typeof progressId === "string" ? progressId : undefined,
        });
        if (updatedDraft) {
          return true;
        }
        if (isFastModeAutoProgressPayload(payload) && !(await canPushToolProgress(turn))) {
          return (await sendPayload(turn, payload)).visibleReplySent;
        }
        return false;
      }),
    onCompactionStart: isRoomEvent
      ? undefined
      : () => enqueueDraftEvent(turn, () => handleCompactionStart(turn)),
    onCompactionEnd: isRoomEvent
      ? undefined
      : (payload) => enqueueDraftEvent(turn, () => handleCompactionEnd(turn, payload)),
    onModelSelected,
  };
}
