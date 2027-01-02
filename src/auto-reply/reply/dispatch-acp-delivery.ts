import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  hasOutboundReplyContent,
  resolveSendableOutboundReplyParts,
} from "openclaw/plugin-sdk/reply-payload";
import { createChannelReplyTransform } from "../../channels/message/reply-transform.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import {
  combineNonStreamingReplyParts,
  trimTextPreservingCode,
} from "../../shared/text/trim-code-text.js";
import {
  buildCaptionedFinalTextFallback,
  cleanDeferredFinalText,
  mergeDeferredFinalText,
} from "../../tts/captioned-final.js";
import {
  appendTtsBlockSource,
  createTtsDirectiveTextStreamCleaner,
} from "../../tts/directive-facts.js";
import { splitReplyPayloadResponsePrefix } from "../../tts/payload-directives.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isReplyPayloadStatusNotice,
  isReplyPayloadTerminalContent,
  isReplyPayloadTtsSupplement,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { createBlockReplySource, setBlockReplyDelivery } from "./block-reply-delivery.js";
import type { BlockReplySource } from "./block-reply-source.types.js";
import type {
  AcpBlockText,
  AcpDispatchDeliveryMeta,
  AcpDispatchDeliveryParams,
  AcpDispatchDeliveryState,
} from "./dispatch-acp-delivery.types.js";
import {
  buildAcpTextContinuation,
  getAcpBlockTranscriptText,
  joinAcpBlockText,
  maybeApplyAcpTts,
  recoverAcpBlockText,
  shouldTreatDeliveredTextAsVisible,
} from "./dispatch-acp-payload.js";
import { normalizeReplyPayloadOutcome } from "./normalize-reply.js";
import {
  resolveRoutedReplyDeliveryOutcome,
  shouldRetryReplyDispatch,
} from "./reply-dispatch-outcome.js";
import {
  attachReplyDispatchUndeliveredFallback,
  captureReplyDispatchDeliveryOutcome,
  prepareReplyPayloadForDispatcher,
  waitForReplyDispatcherIdle,
} from "./reply-dispatcher.js";
import type { ReplyDispatchKind } from "./reply-dispatcher.types.js";
import {
  createReplyDeliveryContext,
  resolveReplyDeliveryAccountId,
  resolveReplyToMode,
} from "./reply-threading.js";
import { resolveRoutedDeliveryThreadId } from "./routed-delivery-thread.js";

const routeReplyRuntimeLoader = createLazyImportLoader(() => import("./route-reply.js"));
const channelPluginRuntimeLoader = createLazyImportLoader(
  () => import("../../channels/plugins/index.js"),
);
const messageActionRuntimeLoader = createLazyImportLoader(
  () => import("../../infra/outbound/message-action-runner.js"),
);

export type AcpDispatchDeliveryCoordinator = Awaited<
  ReturnType<typeof createAcpDispatchDeliveryCoordinator>
>;

export async function createAcpDispatchDeliveryCoordinator(params: AcpDispatchDeliveryParams) {
  const directChannel = normalizeOptionalLowercaseString(params.ctx.Provider ?? params.ctx.Surface);
  const routedChannel = normalizeOptionalLowercaseString(params.originatingChannel);
  const deliverySessionKey = normalizeOptionalString(params.sessionKey) ?? params.ctx.SessionKey;
  const explicitAccountId =
    normalizeOptionalString(params.originatingAccountId) ??
    normalizeOptionalString(params.ctx.AccountId);
  const resolvedAccountId = resolveReplyDeliveryAccountId(
    params.cfg,
    routedChannel ?? directChannel,
    explicitAccountId,
  );
  const routedReplyDelivery = params.originatingChannel
    ? createReplyDeliveryContext(
        resolveReplyToMode(
          params.cfg,
          params.originatingChannel,
          resolvedAccountId,
          params.originatingChatType ?? params.ctx.ChatType,
        ),
        params.originatingChatType ?? params.ctx.ChatType,
      )
    : undefined;
  const state: AcpDispatchDeliveryState = {
    startedReplyLifecycle: false,
    blockTexts: [],
    accumulatedBlockTtsText: "",
    accumulatedFinalText: "",
    accumulatedDeliveredFinalText: "",
    pendingTranscriptOutcomes: [],
    cleanBlockTtsDirectiveText: createTtsDirectiveTextStreamCleaner(),
    deliveredFinalReply: false,
    pendingAnswerDelivery: false,
    pendingFinalTtsMedia: false,
    deliveredAnswerFinalToUser: false,
    deliveredFinalTtsMedia: false,
    deliveredNonTextAnswer: false,
    pendingNonTextAnswer: false,
    deliveredVisibleText: false,
    failedVisibleTextDelivery: false,
    untrackedVisibleText: "none",
    routedCounts: {
      tool: 0,
      block: 0,
      final: 0,
    },
    suppressionReason: undefined,
    toolMessageByCallId: new Map(),
  };
  let hasPendingDirectBlockReplyDelivery = false;
  let pendingBlockSource: BlockReplySource | undefined;
  let drainBlockText: ((text: string) => Promise<boolean>) | undefined;

  const settleDirectVisibleText = async () => {
    await waitForReplyDispatcherIdle(
      {
        waitForIdle: async () => {
          await Promise.all(state.pendingTranscriptOutcomes);
        },
      },
      params.abortSignal,
    );
    if (params.abortSignal?.aborted) {
      return;
    }
    hasPendingDirectBlockReplyDelivery = false;
    if (state.untrackedVisibleText !== "pending") {
      return;
    }
    state.untrackedVisibleText = "settled";
    const receipt = await waitForReplyDispatcherIdle(params.dispatcher, params.abortSignal);
    if (!receipt) {
      return;
    }
    const visibleCounts = [receipt.counts.block, receipt.counts.final];
    state.failedVisibleTextDelivery ||= visibleCounts.some(
      (counts) => counts.failedBeforeSend + counts.failedAfterSend > 0,
    );
    state.deliveredVisibleText ||= visibleCounts.some(
      (counts) => counts.delivered + counts.failedAfterSend > 0,
    );
  };

  const startReplyLifecycleOnce = async () => {
    if (state.startedReplyLifecycle) {
      return;
    }
    state.startedReplyLifecycle = true;
    if (params.suppressReplyLifecycle) {
      return;
    }
    void Promise.resolve(params.onReplyStart?.()).catch((error: unknown) => {
      logVerbose(`dispatch-acp: reply lifecycle start failed: ${formatErrorMessage(error)}`);
    });
  };

  const tryEditToolMessage = async (
    payload: ReplyPayload,
    toolCallId: string,
  ): Promise<boolean> => {
    const handle = state.toolMessageByCallId.get(toolCallId);
    if (!handle?.messageId) {
      return false;
    }
    const message = normalizeOptionalString(payload.text);
    if (!message) {
      return false;
    }

    try {
      const { runMessageAction } = await messageActionRuntimeLoader.load();
      await runMessageAction({
        cfg: params.cfg,
        action: "edit",
        params: {
          channel: handle.channel,
          to: handle.to,
          threadId: handle.threadId,
          messageId: handle.messageId,
          message,
        },
        defaultAccountId: handle.accountId,
        sessionKey: params.ctx.SessionKey,
        requesterAccountId: params.ctx.AccountId,
      });
      state.routedCounts.tool += 1;
      return true;
    } catch (error) {
      logVerbose(
        `dispatch-acp: tool message edit failed for ${toolCallId}: ${formatErrorMessage(error)}`,
      );
      return false;
    }
  };

  const deliver = async (
    kind: ReplyDispatchKind,
    payload: ReplyPayload,
    meta?: AcpDispatchDeliveryMeta,
  ): Promise<boolean> => {
    if (kind === "block") {
      setBlockReplyDelivery(Promise.resolve({ outcome: "cancelled" }));
    }
    const transcriptSource = meta?.transcriptSource;
    const coveredBlocks =
      kind === "final"
        ? state.blockTexts.filter(
            (block) => transcriptSource?.kind === "blocks" || block.needsFinalDelivery,
          )
        : [];
    const coverFinalBlockText = (source: ReplyPayload, blocks = coveredBlocks) => {
      if (
        !source.text?.trim() ||
        source.isCommentary ||
        source.isReasoning ||
        isReplyPayloadStatusNotice(source)
      ) {
        return;
      }
      for (const block of blocks) {
        block.needsFinalDelivery = false;
      }
    };
    let visiblePayload = payload;
    if (!params.suppressUserDelivery) {
      const routed = params.shouldRouteToOriginating && routedChannel !== undefined;
      const messaging = routed
        ? (await channelPluginRuntimeLoader.load()).getChannelPlugin(routedChannel)?.messaging
        : undefined;
      const prepared = routed
        ? normalizeReplyPayloadOutcome(payload, {
            preserveLeadingSourceBoundary:
              kind === "block" && getReplyPayloadMetadata(payload)?.streamedSourceBoundary === true,
            transformReplyPayload: createChannelReplyTransform({
              messaging,
              cfg: params.cfg,
              accountId: resolvedAccountId,
            }),
          })
        : prepareReplyPayloadForDispatcher(params.dispatcher, kind, payload);
      if (prepared.kind === "suppress") {
        if (prepared.reason === "channel_transform") {
          state.suppressionReason = prepared.reason;
          coverFinalBlockText(payload);
          if (kind === "block" && payload.text?.trim()) {
            setBlockReplyDelivery(Promise.resolve({ outcome: "channel-transform" }), payload);
          }
        }
        return false;
      }
      visiblePayload = prepared.payload;
    }
    const isStatusNotice = isReplyPayloadStatusNotice(visiblePayload);
    const rawBlockPayloadText =
      kind === "block" ? normalizeOptionalString(visiblePayload.text) : undefined;
    const rawBlockText = isStatusNotice ? undefined : rawBlockPayloadText;
    let blockSource: BlockReplySource | undefined;
    if (rawBlockText) {
      const { prefix: blockPrefix, body: rawBlockBody } = splitReplyPayloadResponsePrefix(
        visiblePayload,
        visiblePayload.text ?? rawBlockText,
      );
      const hasBlockMedia = resolveSendableOutboundReplyParts(visiblePayload).hasMedia;
      const cleanerInput = rawBlockBody.replace(/^[^\S\r\n]+|[^\S\r\n]+$/g, "");
      if (
        cleanerInput &&
        (!hasBlockMedia ||
          (params.suppressBlockUserDelivery &&
            Boolean(cleanDeferredFinalText(rawBlockBody).trim())))
      ) {
        state.accumulatedBlockTtsText = appendTtsBlockSource(
          state.accumulatedBlockTtsText,
          rawBlockBody.trim(),
          state.cleanBlockTtsDirectiveText,
          cleanerInput,
        );
      }

      if (state.cleanBlockTtsDirectiveText) {
        if (!visiblePayload.isCommentary && !visiblePayload.isReasoning) {
          blockSource = pendingBlockSource ?? createBlockReplySource();
        }
        const cleanedBody = cleanerInput ? state.cleanBlockTtsDirectiveText.push(cleanerInput) : "";
        if (blockSource) {
          const hasPendingText = state.cleanBlockTtsDirectiveText.hasBufferedDirectiveText();
          blockSource.setComplete(!hasPendingText);
          pendingBlockSource = hasPendingText ? blockSource : undefined;
        }
        const cleanedText = cleanedBody.trim()
          ? blockPrefix
            ? `${blockPrefix}${trimTextPreservingCode(cleanedBody, "start")}`
            : cleanedBody
          : undefined;
        visiblePayload = copyReplyPayloadMetadata(visiblePayload, {
          ...visiblePayload,
          text: cleanedText,
        });
        setReplyPayloadMetadata(visiblePayload, { ttsDirectivesParsed: true });
      }
    }
    const rawFinalText =
      kind === "final" && !isStatusNotice
        ? normalizeOptionalString(visiblePayload.text)
        : undefined;
    if (rawFinalText && !transcriptSource) {
      state.accumulatedFinalText += `${state.accumulatedFinalText ? "\n" : ""}${rawFinalText}`;
    }
    const transcriptFinalText = !transcriptSource
      ? rawFinalText
      : transcriptSource.kind === "final"
        ? transcriptSource.text
        : undefined;

    const sendPrepared = async (
      preparedPayload: ReplyPayload,
      deliveredBlock: AcpBlockText | undefined,
      skipTts = meta?.skipTts,
      sendKind = kind,
    ): Promise<boolean> => {
      const recoveringBlock = sendKind === "final" && kind === "block";
      const finalBlocks = recoveringBlock && deliveredBlock ? [deliveredBlock] : coveredBlocks;
      let outgoingPayload = recoveringBlock
        ? deliveredBlock?.delivered || params.suppressBlockUserDelivery
          ? buildAcpTextContinuation(preparedPayload, preparedPayload.text)
          : copyReplyPayloadMetadata(preparedPayload, { ...preparedPayload })
        : preparedPayload;
      if (!hasOutboundReplyContent(outgoingPayload, { trimText: true })) {
        return false;
      }
      await startReplyLifecycleOnce();

      if (params.suppressUserDelivery) {
        return false;
      }
      if (
        sendKind === "block" &&
        params.suppressBlockUserDelivery &&
        !isStatusNotice &&
        !outgoingPayload.isReasoning &&
        !outgoingPayload.isCommentary
      ) {
        const hasNonTextContent = Boolean(
          outgoingPayload.mediaUrl ||
          outgoingPayload.mediaUrls?.length ||
          outgoingPayload.presentation ||
          outgoingPayload.interactive ||
          outgoingPayload.channelData,
        );
        if (!hasNonTextContent) {
          return false;
        }
        outgoingPayload = copyReplyPayloadMetadata(outgoingPayload, {
          ...outgoingPayload,
          text: undefined,
        });
      }

      const appliedTtsPayload = await maybeApplyAcpTts({
        preparedTtsPreferences: params.preparedTtsPreferences,
        payload: outgoingPayload,
        cfg: params.cfg,
        agentId: params.agentId,
        channel: params.ttsChannel,
        accountId: resolvedAccountId,
        kind: sendKind,
        inboundAudio: params.inboundAudio,
        ttsAuto: params.sessionTtsAuto,
        skipTts,
      });
      const finalTextParts =
        sendKind === "final" && params.suppressBlockUserDelivery && state.cleanBlockTtsDirectiveText
          ? (() => {
              const rawFinal = outgoingPayload.text;
              const split =
                typeof rawFinal === "string"
                  ? splitReplyPayloadResponsePrefix(outgoingPayload, rawFinal)
                  : undefined;
              const prefix =
                split?.prefix ?? getReplyPayloadMetadata(outgoingPayload)?.responsePrefix;
              const body =
                skipTts || outgoingPayload.isError || isReplyPayloadTtsSupplement(outgoingPayload)
                  ? split
                    ? split.body
                    : rawFinal
                  : mergeDeferredFinalText(
                      state.accumulatedBlockTtsText,
                      split ? split.body : rawFinal,
                    );
              const cleanedBody = trimTextPreservingCode(cleanDeferredFinalText(body), "both");
              return cleanedBody ? (prefix ? `${prefix}${cleanedBody}` : cleanedBody) : "";
            })()
          : undefined;
      const ttsPayload =
        finalTextParts !== undefined
          ? copyReplyPayloadMetadata(appliedTtsPayload, {
              ...appliedTtsPayload,
              text:
                finalTextParts ||
                (appliedTtsPayload.text?.trim() ? appliedTtsPayload.text : undefined),
            })
          : appliedTtsPayload;
      const hasFinalTtsMedia = sendKind === "final" && isReplyPayloadTtsSupplement(ttsPayload);
      const hasNonTextAnswerContent =
        sendKind !== "tool" &&
        !isStatusNotice &&
        !ttsPayload.isCommentary &&
        !ttsPayload.isReasoning &&
        Boolean(
          resolveSendableOutboundReplyParts(ttsPayload).hasMedia ||
          ttsPayload.presentation ||
          ttsPayload.interactive ||
          ttsPayload.channelData,
        );
      const resolveVisibleText = (channel: string | undefined) =>
        shouldTreatDeliveredTextAsVisible({ channel, kind: sendKind, text: ttsPayload.text });
      const isAnswerBearingFinal =
        sendKind === "final" &&
        (isReplyPayloadTerminalContent(outgoingPayload) ||
          (hasFinalTtsMedia && Boolean(ttsPayload.text?.trim())));

      const recordVisibleBlock = (tracksVisibleText: boolean, confirmed: boolean) => {
        state.deliveredVisibleText ||= tracksVisibleText && confirmed;
        if (deliveredBlock && tracksVisibleText) {
          deliveredBlock.needsFinalDelivery = false;
        }
      };
      const recordPendingDelivery = (tracksVisibleText: boolean, visible = false) => {
        recordVisibleBlock(tracksVisibleText, visible);
        const pendingAnswer =
          (tracksVisibleText || hasNonTextAnswerContent) &&
          sendKind !== "tool" &&
          !isStatusNotice &&
          !ttsPayload.isCommentary &&
          !ttsPayload.isReasoning;
        state.pendingAnswerDelivery ||= pendingAnswer;
        if (hasNonTextAnswerContent) {
          state.pendingNonTextAnswer = true;
        }
        coverFinalBlockText(ttsPayload, finalBlocks);
        state.pendingFinalTtsMedia ||= hasFinalTtsMedia;
      };
      const recordFinalReply = () => {
        if (sendKind === "final") {
          state.deliveredFinalReply = true;
          state.deliveredAnswerFinalToUser ||=
            !recoveringBlock &&
            isAnswerBearingFinal &&
            (!transcriptSource || transcriptSource.kind === "final");
          state.deliveredFinalTtsMedia ||= hasFinalTtsMedia;
          coverFinalBlockText(ttsPayload, finalBlocks);
        }
      };
      const recordDeliveredReply = (tracksVisibleText: boolean) => {
        if (deliveredBlock) {
          deliveredBlock.delivered = sendKind === "final" ? "final" : "block";
        }
        if ((rawFinalText || hasFinalTtsMedia) && transcriptSource?.kind === "blocks") {
          for (const block of finalBlocks) {
            block.delivered = "final";
          }
        } else if (transcriptFinalText) {
          state.accumulatedDeliveredFinalText = state.accumulatedDeliveredFinalText
            ? `${state.accumulatedDeliveredFinalText}\n${transcriptFinalText}`
            : transcriptFinalText;
        }
        if (hasNonTextAnswerContent) {
          state.deliveredNonTextAnswer = true;
        }
        recordFinalReply();
        recordVisibleBlock(tracksVisibleText, true);
      };

      if (params.shouldRouteToOriginating && params.originatingChannel && params.originatingTo) {
        const toolCallId = normalizeOptionalString(meta?.toolCallId);
        if (sendKind === "tool" && meta?.allowEdit === true && toolCallId) {
          const edited = await tryEditToolMessage(ttsPayload, toolCallId);
          if (edited) {
            return true;
          }
        }

        const tracksVisibleText = await resolveVisibleText(routedChannel);
        const { routeReply } = await routeReplyRuntimeLoader.load();
        const threadId =
          params.originatingThreadId ??
          resolveRoutedDeliveryThreadId({
            ctx: params.ctx,
            sessionKey: deliverySessionKey,
          });
        const result = await routeReply({
          payload: ttsPayload,
          channel: params.originatingChannel,
          to: params.originatingTo,
          agentId: params.agentId,
          sessionKey: deliverySessionKey,
          ...(deliverySessionKey !== params.ctx.SessionKey
            ? { policySessionKey: params.ctx.SessionKey }
            : {}),
          accountId: resolvedAccountId,
          requesterSenderId: params.ctx.SenderId,
          requesterSenderName: params.ctx.SenderName,
          requesterSenderUsername: params.ctx.SenderUsername,
          requesterSenderE164: params.ctx.SenderE164,
          threadId,
          replyDelivery: routedReplyDelivery,
          cfg: params.cfg,
          abortSignal: params.abortSignal,
          mirror: false,
          replyKind: sendKind,
          runId: params.runId,
        });
        const outcome = resolveRoutedReplyDeliveryOutcome(result);
        const pending = outcome === "recovery-owned" || outcome === "failed-deliver";
        if (sendKind === "block") {
          setBlockReplyDelivery(Promise.resolve({ outcome, pending }), ttsPayload);
        }
        if (
          deliveredBlock &&
          result.suppressed &&
          (tracksVisibleText || (outcome === "channel-transform" && ttsPayload.text?.trim()))
        ) {
          deliveredBlock.needsFinalDelivery = false;
        }
        if (pending) {
          recordPendingDelivery(tracksVisibleText, result.delivered && !result.ambiguous);
          return true;
        }
        if (shouldRetryReplyDispatch(outcome) && hasFinalTtsMedia && ttsPayload.text?.trim()) {
          if (!result.suppressed) {
            logVerbose(
              `dispatch-acp: route-reply (acp/${sendKind}) failed: ${result.error ?? "unknown error"}`,
            );
          }
          return await deliver(
            "final",
            { text: ttsPayload.text },
            {
              skipTts: true,
              transcriptSource: transcriptSource ?? { kind: "final", text: rawFinalText ?? "" },
            },
          );
        }
        if (!result.delivered && !result.suppressed) {
          if (tracksVisibleText) {
            state.failedVisibleTextDelivery = true;
          }
          logVerbose(
            `dispatch-acp: route-reply (acp/${sendKind}) failed: ${result.error ?? "unknown error"}`,
          );
          return false;
        }
        if (result.suppressed) {
          if (outcome === "channel-transform") {
            coverFinalBlockText(ttsPayload, finalBlocks);
          }
          if (sendKind === "final") {
            state.deliveredFinalReply = true;
          }
          if (tracksVisibleText) {
            state.deliveredVisibleText = true;
          }
          return true;
        }
        if (sendKind === "tool" && meta?.toolCallId && result.messageId) {
          state.toolMessageByCallId.set(meta.toolCallId, {
            channel: params.originatingChannel,
            accountId: resolvedAccountId,
            to: params.originatingTo,
            ...(threadId != null ? { threadId } : {}),
            messageId: result.messageId,
          });
        }
        recordDeliveredReply(tracksVisibleText);
        state.routedCounts[sendKind] += 1;
        return true;
      }

      if (sendKind === "tool" && hasPendingDirectBlockReplyDelivery) {
        hasPendingDirectBlockReplyDelivery = false;
        await waitForReplyDispatcherIdle(params.dispatcher, params.abortSignal);
      }

      const tracksVisibleText = await resolveVisibleText(directChannel);
      const transcriptOutcome =
        sendKind !== "tool" ? captureReplyDispatchDeliveryOutcome(ttsPayload) : undefined;
      if (hasFinalTtsMedia && ttsPayload.text?.trim()) {
        attachReplyDispatchUndeliveredFallback(
          ttsPayload,
          buildCaptionedFinalTextFallback(ttsPayload),
        );
      }
      const delivered =
        sendKind === "tool"
          ? params.dispatcher.sendToolResult(ttsPayload)
          : sendKind === "block"
            ? params.dispatcher.sendBlockReply(ttsPayload)
            : params.dispatcher.sendFinalReply(ttsPayload);
      if (sendKind === "block") {
        setBlockReplyDelivery(
          delivered && transcriptOutcome?.isTracked()
            ? transcriptOutcome.promise.then((outcome) => ({
                outcome,
                pending: transcriptOutcome.hasPendingDelivery(),
              }))
            : Promise.resolve(
                delivered ? { outcome: "failed-deliver", pending: true } : { outcome: "cancelled" },
              ),
          ttsPayload,
        );
      }
      if (delivered && transcriptOutcome?.isTracked()) {
        const settlement = transcriptOutcome.promise.then((outcome) => {
          if (transcriptOutcome.hasPendingDelivery()) {
            recordPendingDelivery(tracksVisibleText);
          } else if (outcome === "delivered") {
            recordDeliveredReply(tracksVisibleText);
          } else {
            if (!shouldRetryReplyDispatch(outcome)) {
              if (deliveredBlock && ttsPayload.text?.trim()) {
                deliveredBlock.needsFinalDelivery = false;
              }
              coverFinalBlockText(ttsPayload, finalBlocks);
            }
            if (tracksVisibleText) {
              state.failedVisibleTextDelivery ||=
                outcome === "failed-before-deliver" || outcome === "failed-deliver";
              state.deliveredVisibleText ||= outcome === "failed-deliver";
            }
          }
        });
        state.pendingTranscriptOutcomes.push(settlement);
        if (sendKind === "final") {
          await settlement;
        }
      } else if (delivered) {
        recordFinalReply();
        if (hasNonTextAnswerContent) {
          state.deliveredNonTextAnswer = true;
        }
        if (tracksVisibleText) {
          state.untrackedVisibleText = "pending";
        }
      } else if (tracksVisibleText) {
        state.failedVisibleTextDelivery = true;
      }
      if (sendKind === "block" && delivered) {
        hasPendingDirectBlockReplyDelivery = true;
      }
      return delivered;
    };
    const sourceRange = getReplyPayloadMetadata(payload)?.acpSourceRange;
    const recordBlock = (preparedPayload: ReplyPayload, transcriptText?: string): AcpBlockText => {
      const block: AcpBlockText = {
        payload: preparedPayload,
        transcriptText,
        sourceRange,
        source: blockSource,
        needsFinalDelivery: Boolean(preparedPayload.text),
        deliver: (sendKind, skipTts) => sendPrepared(block.payload, block, skipTts, sendKind),
      };
      state.blockTexts.push(block);
      return block;
    };
    const blockText = rawBlockPayloadText ? recordBlock(visiblePayload, rawBlockText) : undefined;
    if (state.cleanBlockTtsDirectiveText && rawBlockText) {
      drainBlockText = state.cleanBlockTtsDirectiveText.hasBufferedDirectiveText()
        ? async (text) => {
            const tailPayload = buildAcpTextContinuation(visiblePayload, text);
            const tailBlock = recordBlock(tailPayload);
            const sendTail = async () => {
              setBlockReplyDelivery(Promise.resolve({ outcome: "cancelled" }), tailPayload);
              return params.abortSignal?.aborted ? false : await tailBlock.deliver("block", true);
            };
            return blockSource ? ((await blockSource.run(sendTail)) ?? false) : await sendTail();
          }
        : undefined;
    }
    const send = () =>
      blockText ? blockText.deliver("block") : sendPrepared(visiblePayload, undefined);
    return blockSource ? ((await blockSource.run(send)) ?? false) : await send();
  };

  return {
    startReplyLifecycle: startReplyLifecycleOnce,
    deliver,
    flushBlockText: async () => {
      if (params.abortSignal?.aborted) {
        return;
      }
      const text = state.cleanBlockTtsDirectiveText?.flush();
      const drain = drainBlockText;
      drainBlockText = undefined;
      pendingBlockSource?.setComplete(true);
      pendingBlockSource = undefined;
      if (text?.trim() && drain) {
        await drain(text);
      }
    },
    getAccumulatedVisibleBlockText: () => joinAcpBlockText(state.blockTexts),
    getVisibleBlockDisplayText: () =>
      combineNonStreamingReplyParts(
        state.blockTexts.map((block) => trimTextPreservingCode(block.payload.text ?? "")),
      ),
    recoverBlockText: async (options?: { onlyUndelivered?: boolean }) => {
      if (!params.suppressBlockUserDelivery) {
        await settleDirectVisibleText();
      }
      return await recoverAcpBlockText(state, {
        ...params,
        channel: routedChannel ?? directChannel,
        onlyUndelivered: options?.onlyUndelivered,
      });
    },
    getAccumulatedBlockTtsText: () => state.accumulatedBlockTtsText,
    getAccumulatedTranscriptText: () =>
      state.accumulatedFinalText || getAcpBlockTranscriptText(state.blockTexts, pendingBlockSource),
    resolveAccumulatedDeliveredTranscriptText: async () => {
      await Promise.all(state.pendingTranscriptOutcomes);
      await Promise.all(
        state.blockTexts.flatMap((block) => (block.source ? [block.source.settle()] : [])),
      );
      return (
        state.accumulatedDeliveredFinalText ||
        getAcpBlockTranscriptText(state.blockTexts, pendingBlockSource, true)
      );
    },
    settleVisibleText: settleDirectVisibleText,
    hasDeliveredFinalReply: () => state.deliveredFinalReply,
    hasPendingAnswerDelivery: () => state.pendingAnswerDelivery,
    hasPendingFinalTtsMedia: () => state.pendingFinalTtsMedia,
    hasDeliveredFinalTtsMedia: () => state.deliveredFinalTtsMedia,
    hasDeliveredNonTextAnswer: () => state.deliveredNonTextAnswer,
    hasPendingNonTextAnswer: () => state.pendingNonTextAnswer,
    hasDeliveredVisibleText: () => state.deliveredVisibleText,
    hasFailedVisibleTextDelivery: () => state.failedVisibleTextDelivery,
    getDeliverySuppressionReason: () => state.suppressionReason,
    applyRoutedCounts: (counts: Record<ReplyDispatchKind, number>) => {
      counts.tool += state.routedCounts.tool;
      counts.block += state.routedCounts.block;
      counts.final += state.routedCounts.final;
      return counts;
    },
  };
}
