import { resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import {
  dispatchChannelInboundTurn,
  readAgentRunTerminalOutcome,
  hasVisibleInboundReplyDispatch,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  createMessageReceiptFromOutboundResults,
  type LivePreviewDeliveryResult,
} from "openclaw/plugin-sdk/channel-outbound";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import {
  buildTtsSupplementMediaPayload,
  getReplyPayloadTtsSupplement,
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
  resolveSendableOutboundReplyParts,
} from "openclaw/plugin-sdk/reply-payload";
import { stripImplicitReplyToId } from "openclaw/plugin-sdk/reply-reference";
import type { ReplyPayload, ReplyDispatchRuntimeInfo } from "openclaw/plugin-sdk/reply-runtime";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveSlackMarkdownOptions } from "../../accounts.js";
import { formatSlackError } from "../../errors.js";
import { markdownToSlackMessages, normalizeSlackOutboundText } from "../../format.js";
import { SLACK_EDIT_TEXT_MAX_BYTES } from "../../limits.js";
import { emitSlackMessageSentHooks } from "../../message-sent-hook.js";
import { resolveSlackReplyRenderPlan } from "../../reply-blocks.js";
import { recordSlackThreadParticipation } from "../../sent-thread-cache.js";
import { resolveSlackReplyThreadTs } from "../../thread-ts.js";
import { countSlackTextUtf8Bytes } from "../../truncate.js";
import { registerSlackSessionRun } from "../session-run-targets.js";
import { resolveSlackBotLoopProtection } from "./dispatch-helpers.js";
import { createSlackProgressRuntime } from "./dispatch-progress.js";
import { createSlackDispatchSetup, type SlackDispatchSetup } from "./dispatch-setup.js";
import { createSlackStreamingDeliveryRuntime } from "./dispatch-streaming.js";
import {
  createSlackFailureNoticePolicy,
  createSlackQueuedFailureNoticePolicy,
  isSlackTurnExplicitlyAddressed,
} from "./failure-notice.js";
import { finalizeSlackPreviewEdit } from "./preview-finalize.js";
import type { PreparedSlackMessage } from "./types.js";

function formatSlackGroupThreadReply(text: string, participant: { name: string }): string {
  const name = participant.name.replace(/[\\`*_{}[\]()<>#!|]/g, "\\$&").replace(/\s+/g, " ");
  return `**${name}**\n${text}`;
}

export async function dispatchPreparedSlackMessage(prepared: PreparedSlackMessage) {
  const setup = await createSlackDispatchSetup(prepared);
  const explicitlyAddressed =
    prepared.ctxPayload.ChatType === "channel" &&
    isSlackTurnExplicitlyAddressed(prepared.ctxPayload);
  const beginSessionRun = (addressed = explicitlyAddressed) =>
    registerSlackSessionRun(
      prepared.ctx,
      {
        channelId: prepared.message.channel,
        threadTs: setup.streamThreadHint,
        requestRootTs:
          (prepared.ctxPayload.ChatType === "group" ||
            prepared.ctxPayload.ChatType === "channel") &&
          !setup.isThreadReply
            ? prepared.message.ts
            : undefined,
        eventScope: prepared.eventScope,
      },
      {
        ...prepared.route,
        sessionKey: prepared.ctxPayload.SessionKey ?? prepared.route.sessionKey,
      },
      addressed,
    );
  const upstreamLifecycle = prepared.turnAdoptionLifecycle;
  const { ThreadStarterBody, ThreadHistoryBodyForReusedSession, ThreadHistoryBody } =
    prepared.ctxPayload;
  const queuedBody =
    ThreadStarterBody ?? ThreadHistoryBodyForReusedSession?.body ?? ThreadHistoryBody;
  let releaseDeferred: (() => void) | undefined;
  const turnAdoptionLifecycle = upstreamLifecycle && {
    ...upstreamLifecycle,
    queuedThreadStarter:
      prepared.readQueuedThreadStarter && queuedBody !== undefined
        ? {
            body: queuedBody,
            history: !ThreadStarterBody,
            label: prepared.ctxPayload.ThreadLabel,
            read: prepared.readQueuedThreadStarter,
          }
        : undefined,
    onDeferred: () => {
      const accepted = upstreamLifecycle.onDeferred?.();
      if (accepted !== false) {
        releaseDeferred ??= beginSessionRun(false);
      }
      return accepted;
    },
    onSettled: () => {
      releaseDeferred?.();
      return upstreamLifecycle.onSettled?.();
    },
  };
  const release = beginSessionRun();
  await dispatchSlackMessageWithSetup(setup, beginSessionRun, turnAdoptionLifecycle).finally(
    release,
  );
}

async function dispatchSlackMessageWithSetup(
  setup: SlackDispatchSetup,
  beginSessionRun: () => () => void,
  turnAdoptionLifecycle: PreparedSlackMessage["turnAdoptionLifecycle"],
) {
  const { prepared } = setup;
  const { account, ctx, message, route } = prepared;
  const markdownOptions = resolveSlackMarkdownOptions({
    cfg: ctx.cfg,
    accountId: account.accountId,
  });
  const {
    cfg,
    disableBlockStreaming,
    hasSlackCustomIdentity,
    hasRepliedRef,
    messageSentHookContext,
    messageSentHookTarget,
    onModelSelected,
    previewStreamingEnabled,
    replyPipeline,
    replyPlan,
    runtime,
    slackClient,
    slackStreaming,
    sourceReplyDeliveryMode,
    statusReactions,
    statusReactionsEnabled,
    statusThreadTs,
    suppressRoomEventTyping,
    useStreaming,
  } = setup;
  let dispatchError: unknown;
  const delivery = createSlackStreamingDeliveryRuntime(setup);
  const progress = createSlackProgressRuntime({ setup, delivery });
  let shouldYieldDraftProgress = async () => false;
  let turnCommentaryVisible = false;
  const { draftStream, previewLifecycle } = progress;
  setup.threadStatusGate.hasVisibleOutput = () =>
    delivery.observedReplyDelivery ||
    previewLifecycle.previewFinalized ||
    Boolean(draftStream?.messageId());
  const failurePolicyParams = {
    context: prepared.ctxPayload,
    accountId: account.accountId,
    channelId: message.channel,
    failureNoticeThreadTs: message.thread_ts,
    failureNoticeTeamId: prepared.eventScope?.teamId,
    statusThreadTs,
  };
  const failurePolicy = createSlackFailureNoticePolicy(
    failurePolicyParams,
    () => delivery.observedReplyDelivery || previewLifecycle.previewFinalized,
  );

  const deliverSlackPayload = async (
    incomingPayload: ReplyPayload,
    info: ReplyDispatchRuntimeInfo,
  ): Promise<LivePreviewDeliveryResult> => {
    let payload =
      setup.replyDeliveryMode === "first"
        ? stripImplicitReplyToId(incomingPayload)
        : incomingPayload;
    if (info.participant && (payload.text || payload.mediaUrl || payload.mediaUrls?.length)) {
      payload = {
        ...payload,
        text: formatSlackGroupThreadReply(payload.text ?? "", info.participant),
      };
    }
    if (await progress.adoptProgressDraft(incomingPayload, info)) {
      return { visibleReplySent: true };
    }
    if (
      info.kind === "final" &&
      slackStreaming.mode === "progress" &&
      (!progress.useNativeProgressStreaming ||
        incomingPayload.isError === true ||
        (isReplyPayloadTerminalContent(incomingPayload) && !isHostNoticePayload(incomingPayload)))
    ) {
      const supplement = getReplyPayloadTtsSupplement(payload);
      const finalPayload =
        !progress.useDraftProgressCard &&
        !progress.useNativeProgressStreaming &&
        supplement &&
        !supplement.visibleTextAlreadyDelivered &&
        !payload.text?.trim()
          ? { ...payload, text: supplement.spokenText }
          : payload;
      const result = await previewLifecycle.deliver({
        kind: info.kind,
        payload: finalPayload,
        isError: payload.isError === true,
        deliverNormally: (reply) =>
          progress.useNativeProgressStreaming
            ? progress.deliverNativeFinal(reply, info.kind)
            : delivery.deliverNormally({
                payload: reply,
                kind: info.kind,
                forcedThreadTs:
                  setup.replyDeliveryMode === "first" ? undefined : delivery.usedReplyThreadTs,
              }),
        onNormalDelivered: progress.useDraftProgressCard
          ? async () => {
              const finalized = await progress.finalizeDraftProgressCard(
                payload.isError === true ? "error" : "success",
              );
              if (!finalized) {
                await draftStream?.clear();
              }
            }
          : undefined,
      });
      return result.deliveryResult ?? { visibleReplySent: false };
    }
    if (progress.useNativeProgressStreaming) {
      if (
        info.kind !== "final" &&
        payload.isError !== true &&
        delivery.isStreamingEligible(payload)
      ) {
        return await progress.appendNativeNarration(payload, info.kind);
      }
      return await delivery.deliverNormally({
        payload,
        kind: info.kind,
        forcedThreadTs: delivery.streamSession?.threadTs ?? delivery.nativeProgressStreamThreadTs,
      });
    }
    if (useStreaming) {
      const result = await previewLifecycle.deliver({
        kind: info.kind,
        payload,
        isError: payload.isError === true,
        deliverNormally: (reply) =>
          delivery.deliverWithStreaming({ payload: reply, kind: info.kind }),
      });
      return result.deliveryResult ?? { visibleReplySent: false };
    }

    const reply = resolveSendableOutboundReplyParts(payload);
    const ttsSupplement = getReplyPayloadTtsSupplement(payload);
    const replySourceText = payload.text ?? ttsSupplement?.spokenText;
    const replyRenderPlan = resolveSlackReplyRenderPlan(payload, replySourceText, markdownOptions);
    const slackBlocks =
      replyRenderPlan.mode === "single"
        ? replyRenderPlan.blocks
        : replyRenderPlan.blockPart?.blocks;
    const requiresSeparateFallbackDelivery =
      replyRenderPlan.mode === "split" || replyRenderPlan.textIsSlackPlainText === true;
    const trimmedFinalText =
      replyRenderPlan.mode === "single"
        ? replyRenderPlan.text.trim()
        : replyRenderPlan.fallbackText.trim();
    const nativeListBlocks =
      !slackBlocks?.length && !requiresSeparateFallbackDelivery && replySourceText
        ? markdownToSlackMessages(
            replySourceText.trim(),
            Number.POSITIVE_INFINITY,
            markdownOptions,
          )[0]?.blocks
        : undefined;
    const previewFinalText =
      replyRenderPlan.mode === "single" && replyRenderPlan.textIsSlackMrkdwn
        ? trimmedFinalText
        : normalizeSlackOutboundText((replySourceText ?? "").trim(), markdownOptions);
    const previewFinalTextFitsEdit =
      countSlackTextUtf8Bytes(previewFinalText) <= SLACK_EDIT_TEXT_MAX_BYTES;
    const shouldRestoreTtsSupplementTextForPreviewFallback =
      Boolean(ttsSupplement) &&
      ttsSupplement?.visibleTextAlreadyDelivered !== true &&
      Boolean(draftStream) &&
      !previewLifecycle.previewFinalized &&
      !previewLifecycle.finalDelivered &&
      previewStreamingEnabled &&
      !payload.text?.trim();

    let ttsPreviewFinalization: { threadTs: string | undefined } | undefined;
    const result = await previewLifecycle.deliver({
      kind: info.kind,
      payload,
      isError: payload.isError === true,
      adapter: {
        buildFinalEdit: () => {
          const threadTs = delivery.usedReplyThreadTs ?? statusThreadTs;
          const finalThreadTs = resolveSlackReplyThreadTs({
            replyToMode: setup.replyDeliveryMode,
            replyToId: payload.replyToId,
            threadId: replyPlan.peekThreadTs(),
            replyToCurrent: payload.replyToCurrent,
          });
          if (
            hasSlackCustomIdentity ||
            finalThreadTs !== threadTs ||
            !previewStreamingEnabled ||
            (reply.hasMedia && !ttsSupplement) ||
            payload.isError ||
            requiresSeparateFallbackDelivery ||
            !previewFinalTextFitsEdit ||
            (trimmedFinalText.length === 0 && !slackBlocks?.length)
          ) {
            return undefined;
          }
          return {
            text: previewFinalText,
            blocks: slackBlocks,
            nativeListBlocks,
            threadTs,
          };
        },
        editFinal: async (preview, edit) => {
          if (ttsSupplement) {
            ttsPreviewFinalization = { threadTs: edit.threadTs };
          }
          const finalized = await draftStream?.finalizeMessage(preview.messageId, async () => {
            await finalizeSlackPreviewEdit({
              client: slackClient,
              token: ctx.botToken,
              accountId: account.accountId,
              channelId: preview.channelId,
              messageId: preview.messageId,
              text: edit.text,
              ...(edit.blocks?.length ? { blocks: edit.blocks } : {}),
              ...(edit.nativeListBlocks?.length ? { nativeListBlocks: edit.nativeListBlocks } : {}),
              threadTs: edit.threadTs,
            });
          });
          if (!finalized) {
            throw new Error("Slack preview moved below a newer conversation message");
          }
        },
        createPreviewReceipt: (preview, edit) =>
          createMessageReceiptFromOutboundResults({
            results: [
              { channel: "slack", channelId: preview.channelId, messageId: preview.messageId },
            ],
            threadId: edit.threadTs,
            kind: "text",
          }),
        onPreviewFinalized: (preview) => {
          const finalThreadTs = delivery.usedReplyThreadTs ?? statusThreadTs;
          delivery.observedReplyDelivery = true;
          replyPlan.markSent();
          if (!ttsSupplement) {
            delivery.markPreviewPayloadDelivered({
              kind: info.kind,
              payload,
              threadTs: finalThreadTs,
            });
            emitSlackMessageSentHooks({
              ...messageSentHookContext,
              to: messageSentHookTarget,
              accountId: account.accountId,
              content: trimmedFinalText,
              success: true,
              messageId: preview.messageId,
            });
          }
        },
        buildSupplementalPayload: () =>
          ttsSupplement ? buildTtsSupplementMediaPayload(payload) : undefined,
        deliverSupplemental: async (supplementalPayload) => {
          const previewThreadTs = delivery.usedReplyThreadTs ?? statusThreadTs;
          const supplementalResult = await delivery.deliverNormally({
            payload: supplementalPayload,
            kind: info.kind,
            forcedThreadTs: previewThreadTs,
          });
          if (supplementalResult.visibleReplySent) {
            delivery.markPreviewPayloadDelivered({
              kind: info.kind,
              payload,
              threadTs: supplementalResult.threadId,
            });
          }
          return supplementalResult;
        },
        logPreviewEditFailure: (err) => {
          logVerbose(
            `slack: preview final edit failed; falling back to standard send (${formatSlackError(err)})`,
          );
        },
      },
      deliverNormally: async (normalPayload) => {
        return await delivery.deliverNormally({
          payload:
            normalPayload === payload &&
            (shouldRestoreTtsSupplementTextForPreviewFallback ||
              (ttsPreviewFinalization && !payload.text?.trim()))
              ? { ...normalPayload, text: ttsSupplement?.spokenText }
              : normalPayload,
          kind: info.kind,
          ...(ttsPreviewFinalization?.threadTs
            ? { forcedThreadTs: ttsPreviewFinalization.threadTs }
            : {}),
        });
      },
    });
    return result.deliveryResult ?? { visibleReplySent: false };
  };
  let joinedActiveRun = false;
  let agentRunOutcome: ReturnType<typeof readAgentRunTerminalOutcome>;
  let settledDispatchResult: Parameters<typeof hasVisibleInboundReplyDispatch>[0];
  try {
    const turnResult = await dispatchChannelInboundTurn({
      cfg,
      channel: "slack",
      accountId: route.accountId,
      route: { agentId: route.agentId, sessionKey: route.sessionKey },
      ctxPayload: prepared.ctxPayload,
      dispatchReplyFromConfig: ctx.dispatchReplyFromConfig,
      dispatcherOptions: {
        ...replyPipeline,
        transformReplyPayload: (payload) => {
          const transformed = replyPipeline.transformReplyPayload
            ? replyPipeline.transformReplyPayload(payload)
            : payload;
          return transformed ? failurePolicy.filter(transformed) : null;
        },
        humanDelay: resolveHumanDelayConfig(cfg, route.agentId),
      },
      delivery: {
        deliver: deliverSlackPayload,
        onError: (err, info) => {
          dispatchError ??= err;
          runtime.error?.(danger(`slack ${info.kind} reply failed: ${formatSlackError(err)}`));
          replyPipeline.typingCallbacks?.onIdle?.();
        },
      },
      record: prepared.turn.record,
      botLoopProtection: resolveSlackBotLoopProtection(prepared),
      replyOptions: {
        onVisibleWorkSessions: progress.onVisibleWorkSessions,
        groupThreadReplyFormatter: formatSlackGroupThreadReply,
        queuedDeliveryCorrelations: [
          createSlackQueuedFailureNoticePolicy(failurePolicyParams, beginSessionRun),
        ],
        ...(turnAdoptionLifecycle ? { turnAdoptionLifecycle } : {}),
        skillFilter: prepared.channelConfig?.skills,
        sourceReplyDeliveryMode,
        suppressTyping: suppressRoomEventTyping ? true : undefined,
        hasRepliedRef,
        disableBlockStreaming,
        onModelSelected,
        suppressDefaultToolProgressMessages: progress.suppressDefaultToolProgressMessages
          ? true
          : undefined,
        commentaryProgressEnabled: progress.commentaryProgressEnabled ? true : undefined,
        progressPreambleEnabled:
          progress.progressDraftActive && slackStreaming.mode === "progress" ? true : undefined,
        commentaryPayloadsEnabled: progress.commentaryProgressEnabled ? true : undefined,
        shouldDeliverCommentaryPayloads: progress.commentaryProgressEnabled
          ? () => turnCommentaryVisible
          : undefined,
        onVerboseProgressVisibilityAsync: progress.commentaryProgressEnabled
          ? async (isActive) => {
              shouldYieldDraftProgress = isActive;
              turnCommentaryVisible = await isActive();
            }
          : undefined,
        allowProgressCallbacksWhenSourceDeliverySuppressed:
          sourceReplyDeliveryMode === "message_tool_only" && statusReactionsEnabled
            ? true
            : undefined,
        allowToolLifecycleWhenProgressHidden: statusReactionsEnabled ? true : undefined,
        onPartialReply:
          !useStreaming && previewStreamingEnabled
            ? async (payload) => progress.updateDraftFromPartial(payload.text)
            : undefined,
        onAssistantMessageStart: progress.onDraftBoundary
          ? async () => {
              await progress.onDraftBoundary?.();
              return false;
            }
          : undefined,
        onReasoningEnd: async () => {
          await progress.reasoningCards.seal();
          await progress.onDraftBoundary?.();
          return false;
        },
        onReplyPending: progress.onReplyPending,
        onQueuedFollowupAdmitted: progress.onQueuedFollowupAdmitted,
        onQueuedFollowupSettled: progress.onQueuedFollowupSettled,
        adoptQueuedFollowupProgressDraft: (payload, adopt) =>
          progress.adoptProgressDraft(payload, { kind: "final", adoptProgressDraft: adopt }),
        onReasoningStream: async (payload) => {
          const visible = await progress.pushReasoningProgress(payload);
          if (statusReactionsEnabled) {
            await statusReactions.setThinking();
          }
          return visible;
        },
        onToolStart: async (payload) => {
          if (statusReactionsEnabled) {
            await statusReactions.setTool(payload.name);
          }
          if (payload.phase === "start") {
            await progress.reasoningCards.noteToolCall();
          }
          return await progress.progressDraft.pushToolEvent(payload);
        },
        onItemEvent: async (payload) => {
          if (payload.hideFromChannelProgress || payload.suppressChannelProgress) {
            return progress.preambleOnlyProgress
              ? false
              : progress.progressDraft.pushItemEvent(payload);
          }
          if (payload.kind === "preamble" && (await shouldYieldDraftProgress())) {
            return false;
          }
          if (prepared.turnAdoptionLifecycle?.abortSignal?.aborted) {
            return false;
          }
          progress.progressWorkCounter.noteItem(payload);
          progress.noteItemActivity(payload);
          return progress.preambleOnlyProgress &&
            payload.kind !== "preamble" &&
            payload.kind !== "model-wait"
            ? await progress.progressDraft.noteActivity()
            : await progress.progressDraft.pushItemEvent(payload);
        },
        onPlanUpdate: progress.canRenderPlanProgress
          ? async (payload) => {
              if (payload.phase !== "update") {
                return false;
              }
              return await progress.pushPlanProgress(
                payload.steps,
                payload.explanation,
                payload.explanationFormat,
              );
            }
          : undefined,
        onApprovalEvent: (payload) => progress.progressDraft.pushApprovalEvent(payload),
      },
    });
    if (turnResult.dispatched) {
      const result = turnResult.dispatchResult;
      settledDispatchResult = result;
      agentRunOutcome = readAgentRunTerminalOutcome(result);
      if (agentRunOutcome === "completed") {
        failurePolicy.complete();
      }
      joinedActiveRun =
        result.deferredToActiveRun === "steer" &&
        prepared.ctxPayload.InboundEventKind !== "room_event" &&
        !result.sendPolicyDenied &&
        result.sourceReplyDeliveryMode !== "message_tool_only";
    }
  } catch (err) {
    dispatchError ??= err;
  } finally {
    await progress.cancel();
    if (!progress.useDraftProgressCard) {
      await draftStream?.stop();
    }
  }

  await progress.drainNativeProgressBeforeClose();
  const agentRunFailed = agentRunOutcome === "failed";
  const completionChunks = progress.useNativeProgressStreaming
    ? progress.terminalChunks(
        dispatchError ? "failed" : agentRunOutcome,
        settledDispatchResult?.observedReplyDelivery === true,
      )
    : undefined;
  const closedSession = delivery.streamSession;
  const closeout = await delivery.finishStream(completionChunks);
  if (completionChunks?.length && closeout.landed) {
    progress.markNativeProgressCompletionSent();
  }
  const nativeCardLeftRunning =
    Boolean(completionChunks?.length) &&
    Boolean(closedSession) &&
    !closeout.landed &&
    !closedSession?.stoppedBySlack;

  const anyReplyDelivered = hasVisibleInboundReplyDispatch(settledDispatchResult, {
    observedReplyDelivery: delivery.observedReplyDelivery || previewLifecycle.finalDelivered,
  });

  if (anyReplyDelivered && !previewLifecycle.finalStarted && !dispatchError && !agentRunFailed) {
    if (hasVisibleInboundReplyDispatch(settledDispatchResult)) {
      await previewLifecycle.observeDelivery({ visibleReplySent: true });
    }
    if (progress.useDraftProgressCard) {
      await progress.finalizeDraftProgressCard("success");
    }
  }
  await previewLifecycle.cleanup({ failed: Boolean(dispatchError || agentRunFailed) });

  if (anyReplyDelivered) {
    failurePolicy.recordDelivered();
  }

  if (
    dispatchError ||
    agentRunFailed ||
    (nativeCardLeftRunning && progress.nativeProgressTerminalStatus === "error")
  ) {
    await progress.finalizeDraftProgressCard("error", {
      postIfMissing: progress.useNativeProgressStreaming
        ? nativeCardLeftRunning
        : !anyReplyDelivered,
    });
  }
  await progress.dropDetachedProgressCards();

  if (statusReactionsEnabled) {
    if (dispatchError || agentRunFailed) {
      await statusReactions.setError();
      void statusReactions.restoreInitial();
    } else if (anyReplyDelivered) {
      await statusReactions.setDone();
      void statusReactions.restoreInitial();
    } else {
      await statusReactions.restoreInitial();
    }
  }
  if (joinedActiveRun) {
    void setup.showJoinedReaction();
  }

  const participationThreadTs = delivery.usedReplyThreadTs ?? statusThreadTs;
  if (anyReplyDelivered && participationThreadTs) {
    recordSlackThreadParticipation(account.accountId, message.channel, participationThreadTs, {
      agentId: route.agentId,
      teamId: prepared.eventScope?.teamId,
    });
  }
  if (dispatchError) {
    throw toErrorObject(dispatchError, "Slack dispatch failed");
  }
  if (
    !anyReplyDelivered &&
    !previewLifecycle.previewFinalized &&
    !(agentRunFailed && progress.useDraftProgressCard)
  ) {
    if (progress.useDraftProgressCard) {
      await draftStream?.clear();
    }
  }
}
