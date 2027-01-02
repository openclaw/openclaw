import { resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import {
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
  type BuiltChannelInboundEventContext,
  type ChannelBotLoopProtectionFacts,
  type ChannelInboundTurnPlan,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  bindIngressLifecycleToReplyOptions,
  createMessageReceiptFromOutboundResults,
  createChannelProgressDraftCompositor,
  createLivePreviewLifecycle,
  listMessageReceiptPlatformIds,
} from "openclaw/plugin-sdk/channel-outbound";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import type { createChannelHistoryWindow } from "openclaw/plugin-sdk/reply-history";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { resolveInboundLastRouteSessionKey } from "openclaw/plugin-sdk/routing";
import type { MattermostPost } from "./client.js";
import { createMattermostDraftStream } from "./draft-stream.js";
import { normalizeMattermostAllowEntry } from "./ingress-identity.js";
import {
  formatMattermostFinalDeliveryOutcomeLog,
  resolveMattermostReplyRootId,
  shouldUpdateMattermostDraftToolProgress,
} from "./monitor-context.js";
import {
  deliverMattermostReplyWithDraftPreview,
  type MattermostPreviewFinalResolution,
} from "./monitor-draft-delivery.js";
import type { MattermostEventPlan } from "./monitor-event-plan.js";
import type { MattermostIngressLifecycle } from "./monitor-ingress.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import { deliverMattermostReplyPayload, joinMattermostVisibleContent } from "./reply-delivery.js";
import type { HistoryEntry, ReplyPayload } from "./runtime-api.js";
import { createChannelMessageReplyPipeline } from "./runtime-api.js";
import { sendMessageMattermost } from "./send.js";
import { recordMattermostThreadParticipation } from "./thread-participation.js";

type MattermostInboundTurnParams = {
  post: MattermostPost;
  rawText: string;
  ctxPayload: BuiltChannelInboundEventContext;
  eventPlan: MattermostEventPlan;
  historyKey: string | null;
  historyLimit: number;
  channelHistories: Map<string, HistoryEntry[]>;
  capturedHistory: Readonly<ReturnType<ReturnType<typeof createChannelHistoryWindow>["capture"]>>;
  pinnedMainDmOwner: string | null;
  botLoopProtection?: ChannelBotLoopProtectionFacts;
  turnAdoptionLifecycle?: MattermostIngressLifecycle;
  pendingGroupHistory?: GetReplyOptions["pendingGroupHistory"];
  queuedMessage?: NonNullable<GetReplyOptions["turnAdoptionLifecycle"]>["queuedMessage"];
};

export async function dispatchMattermostInboundTurn(
  monitor: MattermostMonitorContext,
  params: MattermostInboundTurnParams,
): Promise<void> {
  const { account, client, core, runtime } = monitor;
  const {
    botLoopProtection,
    channelHistories,
    ctxPayload,
    eventPlan,
    historyKey,
    historyLimit,
    pinnedMainDmOwner,
    post,
    rawText,
    turnAdoptionLifecycle,
  } = params;
  const { cfg, channelId, kind, route, senderId, thread, to } = eventPlan;
  const { effectiveReplyToId } = thread;
  const {
    replyOptions,
    replyPipeline: baseReplyPipeline,
    tableMode,
    textLimit,
  } = eventPlan.createReplyPlan();
  const chunkMode = core.channel.text.resolveChunkMode(cfg, "mattermost", account.accountId);
  const { onModelSelected, typingCallbacks, resolveResponsePrefix, ...dispatcherPipeline } =
    createChannelMessageReplyPipeline({
      cfg,
      agentId: route.agentId,
      channel: "mattermost",
      accountId: account.accountId,
      typing: baseReplyPipeline.typing,
    });
  const hookRunner = getGlobalHookRunner();
  const allowProviderPreview = !(
    (hookRunner?.hasHooks("reply_payload_sending") ?? false) ||
    (hookRunner?.hasHooks("message_sending") ?? false)
  );
  const draftPreviewEnabled = allowProviderPreview && account.streamingMode !== "off";
  const draftProgressEnabled =
    draftPreviewEnabled &&
    (account.streamingMode === "progress" || shouldUpdateMattermostDraftToolProgress(account));
  const draftStream = draftPreviewEnabled
    ? createMattermostDraftStream({
        client,
        channelId,
        rootId: effectiveReplyToId,
        chunkText: (value) =>
          core.channel.text.chunkMarkdownTextWithMode(
            core.channel.text.convertMarkdownTables(value, tableMode),
            textLimit,
            chunkMode,
          ),
        log: monitor.logVerboseMessage,
        warn: monitor.logVerboseMessage,
      })
    : undefined;
  let hasStreamedPreview = false;
  let lastPartialText = "";
  let firstAssistantPreviewPrefix: string | undefined;
  let firstAssistantPreviewPrefixPending = true;
  let currentAssistantPreviewUsesPrefix = false;
  let blockPreviewActivity: "none" | "reasoning" | "text" | "tool" = "none";
  let blockPreviewAssistantMessagePending = false;
  const progressDraft = createChannelProgressDraftCompositor({
    preparedItems: true,
    entry: account.config,
    mode: account.streamingMode,
    active: draftPreviewEnabled,
    seed: `${account.accountId}:${channelId}`,
    shouldStartNow: (line) => typeof line === "object" && line.kind === "item",
    update: async (previewText, options) => {
      draftStream?.update(previewText);
      if (options?.flush) {
        await draftStream?.flush();
      }
    },
    deleteCurrent: () => draftStream?.deleteCurrentMessage(),
  });
  const enterBlockPreviewActivity = (activity: "reasoning" | "text" | "tool") => {
    if (account.streamingMode !== "block") {
      return undefined;
    }
    const continuingToolActivity = activity === "tool" && blockPreviewActivity === "tool";
    const continuingTextActivity =
      activity === "text" &&
      blockPreviewActivity === "text" &&
      !blockPreviewAssistantMessagePending;
    const continuingReasoningActivity =
      activity === "reasoning" && blockPreviewActivity === "reasoning";
    const continuesCurrentActivity =
      continuingToolActivity || continuingTextActivity || continuingReasoningActivity;
    const startsNewGeneration = !continuesCurrentActivity && blockPreviewActivity !== "reasoning";
    if (startsNewGeneration) {
      currentAssistantPreviewUsesPrefix = false;
    }
    let boundarySettled: Promise<void> | undefined;
    if (startsNewGeneration && draftStream && hasStreamedPreview) {
      hasStreamedPreview = false;
      boundarySettled = draftStream.forceNewMessage();
    }
    if (!continuesCurrentActivity) {
      progressDraft.resetActivity();
    }
    blockPreviewActivity = activity;
    blockPreviewAssistantMessagePending = false;
    if (activity === "tool") {
      lastPartialText = "";
    }
    return boundarySettled;
  };
  const previewLifecycle = createLivePreviewLifecycle<ReplyPayload, string>({
    draft: draftStream
      ? {
          flush: draftStream.flush,
          id: draftStream.postId,
          seal: draftStream.seal,
          discardPending: draftStream.discardPending,
          clear: draftStream.clear,
        }
      : undefined,
    onFinalStarted: () => progressDraft.markFinalReplyStarted(),
    onFinalDelivered: () => progressDraft.markFinalReplyDelivered(),
    onCleanupFailure: (err) =>
      monitor.logVerboseMessage(`mattermost draft preview cleanup failed: ${String(err)}`),
  });

  const resolvePreviewFinalText = (text?: string): MattermostPreviewFinalResolution | undefined => {
    const finalText = text ?? "";
    const resolution = draftStream?.resolveFinalText(finalText) ?? {
      kind: "full",
      text: finalText,
      publishedParts: [],
    };
    const confirmedDelivery =
      resolution.publishedParts.length > 0
        ? (() => {
            const receipt = createMessageReceiptFromOutboundResults({
              results: resolution.publishedParts.map((part) => ({
                channel: "mattermost",
                messageId: part.messageId,
                channelId,
              })),
              kind: "preview",
              ...(effectiveReplyToId ? { replyToId: effectiveReplyToId } : {}),
            });
            return {
              outcome: "text" as const,
              messageIds: listMessageReceiptPlatformIds(receipt),
              receipt,
              visibleReplySent: true,
              content: joinMattermostVisibleContent(
                resolution.publishedParts.map((part) => part.content),
              ),
            };
          })()
        : undefined;
    const deliveryText = resolution.kind === "already-delivered" ? "" : resolution.text;
    const formatted = core.channel.text.convertMarkdownTables(deliveryText, tableMode);
    const chunks = core.channel.text.chunkMarkdownTextWithMode(formatted, textLimit, chunkMode);
    if (!chunks.length && formatted) {
      chunks.push(formatted);
    }
    const trimmed = chunks.length === 1 ? chunks[0]?.trim() : undefined;
    if (!trimmed) {
      return {
        deliveryText,
        confirmedDelivery,
        alreadyDelivered: resolution.kind === "already-delivered",
      };
    }
    if (
      lastPartialText &&
      lastPartialText.startsWith(trimmed) &&
      trimmed.length < lastPartialText.length
    ) {
      return { deliveryText, confirmedDelivery, alreadyDelivered: false };
    }
    return {
      editText: trimmed,
      deliveryText,
      confirmedDelivery,
      alreadyDelivered: false,
    };
  };

  const updateDraftFromPartial = (text?: string) => {
    const cleaned = text?.trim();
    if (!cleaned || cleaned === lastPartialText) {
      return undefined;
    }
    if (
      lastPartialText &&
      lastPartialText.startsWith(cleaned) &&
      cleaned.length < lastPartialText.length
    ) {
      return undefined;
    }
    const boundarySettled = enterBlockPreviewActivity("text");
    progressDraft.resetActivity({ suppressed: true });
    lastPartialText = cleaned;
    if (firstAssistantPreviewPrefixPending) {
      firstAssistantPreviewPrefix = resolveResponsePrefix?.();
      firstAssistantPreviewPrefixPending = false;
      currentAssistantPreviewUsesPrefix = Boolean(firstAssistantPreviewPrefix);
    }
    const previewText =
      currentAssistantPreviewUsesPrefix && firstAssistantPreviewPrefix
        ? cleaned.startsWith(firstAssistantPreviewPrefix)
          ? cleaned
          : `${firstAssistantPreviewPrefix} ${cleaned}`
        : cleaned;
    draftStream?.updateAssistantText(previewText);
    hasStreamedPreview = true;
    return boundarySettled;
  };

  const dispatcherOptions: NonNullable<ChannelInboundTurnPlan["dispatcherOptions"]> = {
    ...dispatcherPipeline,
    humanDelay: resolveHumanDelayConfig(cfg, route.agentId),
    typingCallbacks,
  };
  const delivery: ChannelInboundTurnPlan["delivery"] = {
    observeMessageSent: true,
    deliver: async (payloadEntry: ReplyPayload, info) => {
      const retireCompletedAnswerPreview =
        account.streamingMode !== "progress" &&
        info.kind === "block" &&
        info.completedReply === true;
      const retirePreview = async () => {
        await draftStream?.deleteCurrentMessage();
        hasStreamedPreview = false;
      };
      if (info.kind === "final") {
        await enterBlockPreviewActivity("text");
        await draftStream?.settleBoundaries();
      }
      let threadParticipationRecorded = false;
      const markThreadParticipation = async () => {
        if (!threadParticipationRecorded && kind !== "direct" && effectiveReplyToId) {
          threadParticipationRecorded = true;
          await recordMattermostThreadParticipation(
            account.accountId,
            channelId,
            effectiveReplyToId,
          );
        }
      };
      const result = await deliverMattermostReplyWithDraftPreview({
        payload: payloadEntry,
        info,
        kind,
        client,
        previewLifecycle,
        effectiveReplyToId,
        resolvePreviewFinalText,
        logVerboseMessage: monitor.logVerboseMessage,
        recordThreadParticipation: markThreadParticipation,
        findPostAfterPreview: draftStream?.findPostAfter,
        deliverPayload: async (payloadToDeliver) => {
          const finalTextResolution =
            info.kind === "final" &&
            !payloadToDeliver.isError &&
            payloadToDeliver.text !== undefined
              ? draftStream?.resolveFinalText(payloadToDeliver.text)
              : undefined;
          const resolvedPayload = finalTextResolution
            ? {
                ...payloadToDeliver,
                text:
                  finalTextResolution.kind === "already-delivered" ? "" : finalTextResolution.text,
              }
            : payloadToDeliver;
          const deliveryResult = await deliverMattermostReplyPayload({
            core,
            cfg,
            payload: resolvedPayload,
            channelId,
            accountId: account.accountId,
            agentId: route.agentId,
            replyToId: resolveMattermostReplyRootId({
              kind,
              threadRootId: effectiveReplyToId,
              replyToId: payloadToDeliver.replyToId,
            }),
            textLimit,
            tableMode,
            sendMessage: sendMessageMattermost,
          });
          const deliveryLog = formatMattermostFinalDeliveryOutcomeLog({
            outcome: deliveryResult.outcome,
            payload: resolvedPayload,
            to,
            accountId: account.accountId,
            agentId: route.agentId,
          });
          if (deliveryLog) {
            runtime.log?.(deliveryLog);
          }
          return deliveryResult;
        },
      }).catch(async (error: unknown) => {
        if (isChannelPartialDeliveryError(error)) {
          await markThreadParticipation();
          if (retireCompletedAnswerPreview) {
            try {
              await retirePreview();
            } catch {
              monitor.logVerboseMessage("mattermost preview cleanup failed after partial delivery");
            }
          }
        }
        throw error;
      });
      if (result.visibleReplySent) {
        await markThreadParticipation();
        if (retireCompletedAnswerPreview) {
          try {
            await retirePreview();
          } catch (error) {
            throw createChannelPartialDeliveryError(error, { ...result, visibleReplySent: true });
          }
        }
      }
      return result;
    },
    onError: (err, info) => {
      runtime.error?.(`mattermost ${info.kind} reply failed: ${String(err)}`);
    },
  };
  const inboundLastRouteSessionKey = resolveInboundLastRouteSessionKey({
    route,
    sessionKey: route.sessionKey,
  });

  try {
    await core.channel.inbound.run({
      channel: "mattermost",
      accountId: route.accountId,
      raw: post,
      log: (event) => {
        if (event.reason === "bot-loop-protection") {
          runtime.log?.(
            `mattermost: drop bot post (bot-loop-protection channel=${channelId} sender=${senderId})`,
          );
        }
      },
      adapter: {
        ingest: () => ({
          id: post.id ?? `${to}:${Date.now()}`,
          timestamp: post.create_at ?? undefined,
          rawText,
          textForAgent: ctxPayload.BodyForAgent,
          textForCommands: ctxPayload.CommandBody,
          raw: post,
        }),
        resolveTurn: () => ({
          cfg,
          channel: "mattermost",
          accountId: route.accountId,
          route: {
            agentId: route.agentId,
            dmScope: route.dmScope,
            sessionKey: route.sessionKey,
          },
          ctxPayload,
          botLoopProtection,
          record: {
            updateLastRoute:
              kind === "direct"
                ? {
                    sessionKey: inboundLastRouteSessionKey,
                    channel: "mattermost",
                    to,
                    accountId: route.accountId,
                    mainDmOwnerPin:
                      inboundLastRouteSessionKey === route.mainSessionKey && pinnedMainDmOwner
                        ? {
                            ownerRecipient: pinnedMainDmOwner,
                            senderRecipient: normalizeMattermostAllowEntry(senderId),
                            onSkip: ({ ownerRecipient, senderRecipient }) => {
                              monitor.logVerboseMessage(
                                `mattermost: skip main-session last route for ${senderRecipient} (pinned owner ${ownerRecipient})`,
                              );
                            },
                          }
                        : undefined,
                  }
                : undefined,
            onRecordError: (err) => {
              monitor.logVerboseMessage(
                `mattermost: failed updating session meta id=${post.id ?? "unknown"}: ${String(err)}`,
              );
            },
          },
          history: {
            isGroup: Boolean(historyKey),
            historyKey: historyKey ?? undefined,
            historyMap: channelHistories,
            capturedEntries: params.capturedHistory,
            limit: historyLimit,
          },
          dispatcherOptions,
          delivery,
          replyOptions: {
            pendingGroupHistory: params.pendingGroupHistory,
            progressPreambleEnabled: draftProgressEnabled,
            commentaryProgressEnabled: progressDraft.commentaryProgressEnabled,
            ...(turnAdoptionLifecycle
              ? {
                  turnAdoptionLifecycle: {
                    ...bindIngressLifecycleToReplyOptions(turnAdoptionLifecycle)
                      .turnAdoptionLifecycle,
                    queuedMessage: params.queuedMessage,
                  },
                }
              : {}),
            allowProgressCallbacksWhenSourceDeliverySuppressed: draftProgressEnabled
              ? true
              : undefined,
            preserveProgressCallbackStartOrder: draftPreviewEnabled ? true : undefined,
            onObservedReplyDelivery: draftPreviewEnabled
              ? () => previewLifecycle.observeDelivery({ visibleReplySent: true })
              : undefined,
            disableBlockStreaming: draftPreviewEnabled ? true : replyOptions.disableBlockStreaming,
            ...(draftPreviewEnabled ? { suppressDefaultToolProgressMessages: true } : {}),
            onModelSelected,
            onPartialReply: (payloadResult) =>
              account.streamingMode === "progress"
                ? false
                : updateDraftFromPartial(payloadResult.text),
            onAssistantMessageStart: () => {
              lastPartialText = "";
              progressDraft.beginAssistantMessage();
              if (account.streamingMode === "block") {
                blockPreviewAssistantMessagePending = true;
              }
              return false;
            },
            onReasoningEnd: () => {
              lastPartialText = "";
              progressDraft.resetReasoningProgress();
              return false;
            },
            onReasoningStream: async (payloadResult) => {
              if (account.streamingMode === "progress") {
                return await progressDraft.pushReasoningProgress(
                  payloadResult.text || "Thinking…",
                  {
                    snapshot: payloadResult.isReasoningSnapshot === true,
                  },
                );
              }
              if (!lastPartialText) {
                const boundarySettled = enterBlockPreviewActivity("reasoning");
                draftStream?.update("Thinking…");
                hasStreamedPreview = true;
                await boundarySettled;
              }
              return false;
            },
            onPlanUpdate: draftProgressEnabled
              ? async (payloadValue) => {
                  if (payloadValue.phase !== "update") {
                    return false;
                  }
                  const boundarySettled = enterBlockPreviewActivity("tool");
                  const progressSettled = progressDraft.pushPlanProgress(payloadValue.steps, {
                    explanation: payloadValue.explanation,
                    explanationFormat: payloadValue.explanationFormat,
                  });
                  hasStreamedPreview = true;
                  const [, visible] = await Promise.all([boundarySettled, progressSettled]);
                  return visible;
                }
              : undefined,
            onToolStart: (payload) => progressDraft.pushToolEvent(payload),
            onItemEvent: async (payloadLocal) => {
              if (!draftProgressEnabled) {
                return false;
              }
              if (payloadLocal.hideFromChannelProgress || payloadLocal.suppressChannelProgress) {
                return progressDraft.pushItemEvent(payloadLocal);
              }
              const boundarySettled = enterBlockPreviewActivity("tool");
              const progressSettled = progressDraft.pushItemEvent(payloadLocal);
              hasStreamedPreview = true;
              const [, visible] = await Promise.all([boundarySettled, progressSettled]);
              return visible;
            },
          },
        }),
      },
    });
  } finally {
    try {
      await draftStream?.stop();
      await previewLifecycle.cleanup();
    } catch (err) {
      monitor.logVerboseMessage(`mattermost draft preview cleanup failed: ${String(err)}`);
    }
  }
}
