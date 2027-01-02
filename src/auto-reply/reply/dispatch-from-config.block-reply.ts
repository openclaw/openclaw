import {
  hasOutboundReplyContent,
  resolveSendableOutboundReplyParts,
} from "openclaw/plugin-sdk/reply-payload";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { trimTextPreservingCode } from "../../shared/text/trim-code-text.js";
import {
  buildCaptionedFinalTextFallback,
  cleanDeferredFinalText,
} from "../../tts/captioned-final.js";
import { appendTtsBlockSource } from "../../tts/directive-facts.js";
import { splitReplyPayloadResponsePrefix } from "../../tts/payload-directives.js";
import type { BlockReplyContext } from "../get-reply-options.types.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isReplyPayloadStatusNotice,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import { createBlockReplySource, setBlockReplyDelivery } from "./block-reply-delivery.js";
import type { BlockReplySource } from "./block-reply-source.types.js";
import {
  prepareReplyPayloadForSideEffects as preparePayload,
  shouldDeliverDespiteSourceReplySuppression,
} from "./dispatch-from-config.payloads.js";
import type { PrepareDispatchExecutionReadyState } from "./dispatch-from-config.prepare-execution.js";
import type { ReplyDispatchOperation } from "./reply-dispatcher.types.js";

export function createDispatchBlockReplyHandler(state: PrepareDispatchExecutionReadyState) {
  const {
    cleanBlockTtsDirectiveText,
    commentaryPayloadsEnabled,
    deferFinalTtsText,
    dispatcher,
    flushPendingCommentaryProgress,
    isDispatchOperationAborted,
    markInboundDedupeReplayUnsafe,
    markProgress,
    maybeApplyTtsWithFinalizationLease,
    normalizeReplyMediaPayload,
    params,
    reasoningPayloadsEnabled,
    shouldRouteToOriginating,
    trackDispatchLifecycleWork,
  } = state;
  let pendingBlockSource: BlockReplySource | undefined;
  let drain: ((text: string) => Promise<void>) | undefined;
  const dispatchBlockReply = (operation: ReplyDispatchOperation, context?: BlockReplyContext) => {
    const inputPayload = operation.kind === "prepared" ? operation.plan.payload : operation.payload;
    setBlockReplyDelivery(Promise.resolve({ outcome: "cancelled" }));
    markProgress();
    const run = async () => {
      if (isDispatchOperationAborted()) {
        return;
      }
      await flushPendingCommentaryProgress();
      const independentDurableBlock = context?.deliveryIntentId !== undefined;
      if (independentDurableBlock && state.suppressAcpChildUserDelivery) {
        return;
      }
      if (
        state.suppressDelivery &&
        !shouldDeliverDespiteSourceReplySuppression(inputPayload, state)
      ) {
        return;
      }
      if (
        (inputPayload.isReasoning === true && !reasoningPayloadsEnabled) ||
        (inputPayload.isCommentary === true && !commentaryPayloadsEnabled)
      ) {
        return;
      }
      const payload = preparePayload(
        dispatcher,
        "block",
        inputPayload,
        state.progressState,
        markInboundDedupeReplayUnsafe,
      );
      if (!payload) {
        return;
      }
      const isStatusNotice = isReplyPayloadStatusNotice(payload);
      const contributesToFinalReply =
        !isStatusNotice &&
        !independentDurableBlock &&
        payload.isReasoning !== true &&
        payload.isCommentary !== true;
      const hasBlockMedia = resolveSendableOutboundReplyParts(payload).hasMedia;
      const { prefix: blockPrefix, body: rawBlockBody } =
        typeof payload.text === "string"
          ? splitReplyPayloadResponsePrefix(payload, payload.text)
          : { prefix: undefined, body: undefined };
      if (rawBlockBody && contributesToFinalReply) {
        if (state.progressState.accumulatedBlockText.length > 0) {
          state.progressState.accumulatedBlockText += "\n";
        }
        state.progressState.accumulatedBlockText += rawBlockBody;
        if (
          !hasBlockMedia ||
          (deferFinalTtsText && Boolean(cleanDeferredFinalText(rawBlockBody).trim()))
        ) {
          state.progressState.accumulatedBlockTtsText = appendTtsBlockSource(
            state.progressState.accumulatedBlockTtsText,
            rawBlockBody,
            cleanBlockTtsDirectiveText,
          );
        }
      }
      let source: BlockReplySource | undefined;
      let cleanedPayload = payload;
      if (rawBlockBody && cleanBlockTtsDirectiveText && contributesToFinalReply) {
        if (!deferFinalTtsText) {
          source = pendingBlockSource ?? createBlockReplySource();
        }
        const cleanedBody = cleanBlockTtsDirectiveText.push(rawBlockBody);
        const buffered = cleanBlockTtsDirectiveText.hasBufferedDirectiveText();
        source?.setComplete(!buffered);
        pendingBlockSource = buffered ? source : undefined;
        const cleanedText = cleanedBody.trim()
          ? blockPrefix
            ? `${blockPrefix}${trimTextPreservingCode(cleanedBody, "start")}`
            : cleanedBody
          : undefined;
        cleanedPayload = copyReplyPayloadMetadata(payload, {
          ...payload,
          text: cleanedText,
        });
        setReplyPayloadMetadata(cleanedPayload, { ttsDirectivesParsed: true });
      }
      const sendPrepared = async (preparedPayload: ReplyPayload, terminal = false) => {
        let visiblePayload = preparedPayload;
        if (terminal) {
          setBlockReplyDelivery(Promise.resolve({ outcome: "cancelled" }), visiblePayload);
        }
        const deferThisBlock = deferFinalTtsText && contributesToFinalReply;
        if (deferThisBlock) {
          const hasNonTextContent = Boolean(
            visiblePayload.mediaUrl ||
            visiblePayload.mediaUrls?.length ||
            visiblePayload.presentation ||
            visiblePayload.interactive ||
            visiblePayload.channelData,
          );
          if (!hasNonTextContent) {
            return;
          }
          visiblePayload = copyReplyPayloadMetadata(visiblePayload, {
            ...visiblePayload,
            text: undefined,
          });
        }
        if (!hasOutboundReplyContent(visiblePayload, { trimText: true })) {
          return;
        }

        const payloadMetadata = getReplyPayloadMetadata(payload);
        const queuedContext =
          payloadMetadata?.assistantMessageIndex !== undefined
            ? {
                ...context,
                assistantMessageIndex: payloadMetadata.assistantMessageIndex,
              }
            : context;
        if (isDispatchOperationAborted()) {
          return;
        }
        const ttsPayload =
          terminal || payload.isReasoning === true || payload.isCommentary === true
            ? visiblePayload
            : await maybeApplyTtsWithFinalizationLease(visiblePayload, "block");
        const normalizedPayload = await normalizeReplyMediaPayload(ttsPayload);
        const hasVisibleMedia = resolveSendableOutboundReplyParts(normalizedPayload).hasMedia;
        const hasVisibleNonTextContent = Boolean(
          hasVisibleMedia ||
          normalizedPayload.presentation ||
          normalizedPayload.interactive ||
          normalizedPayload.channelData,
        );
        let deliveryOperation: ReplyDispatchOperation = { kind: "raw", payload: normalizedPayload };
        if (operation.kind === "prepared") {
          const plan = createStructuredOutboundPayloadPlan([normalizedPayload])[0];
          if (!plan) {
            return;
          }
          deliveryOperation = { kind: "prepared", plan };
        }
        if (isDispatchOperationAborted()) {
          return;
        }
        if (
          shouldRouteToOriginating ||
          (independentDurableBlock && state.canRouteDurableBlockReply)
        ) {
          const result = await state.sendReplyOperationAsync(
            deliveryOperation,
            context?.abortSignal,
            "block",
            context?.deliveryIntentId,
          );
          const outcome = state.recordRoutedBlockReplyDelivery(normalizedPayload, result);
          if (contributesToFinalReply && hasVisibleNonTextContent) {
            const pending = result?.queueCustody === "held" || result?.ambiguous === true;
            const deliveredOrPending =
              pending ||
              outcome === "delivered" ||
              outcome === "recovery-owned" ||
              outcome === "failed-deliver";
            state.progressState.streamedBlockNonTextOutcomes.push(
              Promise.resolve({ deliveredOrPending, hasMedia: hasVisibleMedia }),
            );
          }
          if (outcome === "delivered" && !state.suppressAutomaticSourceDelivery) {
            await params.replyOptions?.onBlockReplyQueued?.(visiblePayload, queuedContext);
          }
        } else {
          markInboundDedupeReplayUnsafe();
          const delivery = state.sendTrackedBlockReply(deliveryOperation);
          state.observeDeliveryProgress(delivery.outcome, "reply:block_delivered");
          if (contributesToFinalReply && hasVisibleNonTextContent) {
            const outcomePromise = !delivery.queued
              ? Promise.resolve({ deliveredOrPending: false, hasMedia: hasVisibleMedia })
              : delivery.outcome
                ? delivery.outcome.then(
                    (outcome) => ({
                      deliveredOrPending:
                        Boolean(delivery.hasPendingDelivery?.()) ||
                        outcome === "delivered" ||
                        outcome === "recovery-owned" ||
                        outcome === "failed-deliver",
                      hasMedia: hasVisibleMedia,
                    }),
                    () => ({ deliveredOrPending: false, hasMedia: hasVisibleMedia }),
                  )
                : Promise.resolve({ deliveredOrPending: true, hasMedia: hasVisibleMedia });
            state.progressState.streamedBlockNonTextOutcomes.push(outcomePromise);
          }
          if (delivery.queued) {
            const pending = (delivery.outcome ?? dispatcher.waitForIdle()).then(() => undefined);
            void pending.catch(() => undefined);
            state.progressState.pendingDirectBlockReplyDelivery = pending;
          }
          if (
            delivery.queued &&
            !state.suppressAutomaticSourceDelivery &&
            params.replyOptions?.onBlockReplyQueued
          ) {
            trackDispatchLifecycleWork(
              (delivery.outcome ?? Promise.resolve("delivered")).then(async (outcome) => {
                if (outcome === "delivered" && !context?.abortSignal?.aborted) {
                  await params.replyOptions?.onBlockReplyQueued?.(visiblePayload, queuedContext);
                }
              }),
              "delivery",
            );
          }
        }
      };
      const sendWithSource = (sourcePayload: ReplyPayload, terminal = false) => {
        const send = () => sendPrepared(sourcePayload, terminal);
        return source ? source.run(send) : send();
      };
      if (cleanBlockTtsDirectiveText && contributesToFinalReply && payload.text) {
        drain = async (text) => {
          if (!text || deferFinalTtsText) {
            source?.setComplete(true);
            return;
          }
          if (isDispatchOperationAborted()) {
            return;
          }
          const tail = buildCaptionedFinalTextFallback(cleanedPayload);
          tail.text = blockPrefix ? `${blockPrefix}${trimTextPreservingCode(text, "start")}` : text;
          source?.setComplete(true);
          await sendWithSource(tail, true);
        };
      }
      await sendWithSource(cleanedPayload);
    };
    return run();
  };
  const onBlockReply: NonNullable<GetReplyOptions["onBlockReply"]> = (payload, context) =>
    dispatchBlockReply({ kind: "raw", payload }, context);
  const onPreparedBlockReply: NonNullable<GetReplyOptions["onPreparedBlockReply"]> = (
    plan,
    context,
  ) => dispatchBlockReply({ kind: "prepared", plan }, context);
  return {
    onBlockReply,
    onPreparedBlockReply,
    flush: async () => {
      if (!cleanBlockTtsDirectiveText?.hasBufferedDirectiveText()) {
        return;
      }
      const text = cleanBlockTtsDirectiveText.flush();
      const finish = drain;
      drain = undefined;
      pendingBlockSource = undefined;
      await finish?.(text);
    },
  };
}
