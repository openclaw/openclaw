import { hasOutboundReplyContent } from "openclaw/plugin-sdk/reply-payload";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { buildCaptionedFinalTextFallback } from "../../tts/captioned-final.js";
import { appendTtsBlockSource } from "../../tts/directive-facts.js";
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
      // Buffered commentary preceded this block; deliver it first.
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
      // Channels opt in to durable reasoning and commentary independently.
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
      // Notices and display lanes are not part of the final spoken answer.
      const isStatusNotice = isReplyPayloadStatusNotice(payload);
      const contributesToFinalReply =
        !isStatusNotice &&
        !independentDurableBlock &&
        payload.isReasoning !== true &&
        payload.isCommentary !== true;
      // A channel that cannot trust block text as answer text keeps it out of the final's
      // caption and speech; the block then delivers on its own, where the channel decides.
      const joinsFinalReply =
        contributesToFinalReply && params.replyOptions?.blockRepliesJoinFinalReply?.() !== false;
      const deferThisBlock = deferFinalTtsText && joinsFinalReply;
      if (payload.text && joinsFinalReply) {
        if (state.progressState.accumulatedBlockText.length > 0) {
          state.progressState.accumulatedBlockText += "\n";
        }
        state.progressState.accumulatedBlockText += payload.text;
        state.progressState.accumulatedBlockTtsText = appendTtsBlockSource(
          state.progressState.accumulatedBlockTtsText,
          payload.text,
          cleanBlockTtsDirectiveText,
        );
      }
      let source: BlockReplySource | undefined;
      let cleanedPayload = payload;
      if (payload.text && cleanBlockTtsDirectiveText && contributesToFinalReply) {
        if (!deferThisBlock) {
          source = pendingBlockSource ?? createBlockReplySource();
        }
        const text = cleanBlockTtsDirectiveText.push(payload.text);
        const buffered = cleanBlockTtsDirectiveText.hasBufferedDirectiveText();
        source?.setComplete(!buffered);
        pendingBlockSource = buffered ? source : undefined;
        cleanedPayload = copyReplyPayloadMetadata(payload, {
          ...payload,
          text: text.trim() ? text : undefined,
        });
        setReplyPayloadMetadata(cleanedPayload, { ttsDirectivesParsed: true });
      }
      const sendPrepared = async (preparedPayload: ReplyPayload, terminal = false) => {
        let visiblePayload = preparedPayload;
        if (terminal) {
          setBlockReplyDelivery(Promise.resolve({ outcome: "cancelled" }), visiblePayload);
        }
        if (deferFinalTtsText && contributesToFinalReply) {
          const hasNonTextContent = Boolean(
            visiblePayload.mediaUrl ||
            visiblePayload.mediaUrls?.length ||
            visiblePayload.presentation ||
            visiblePayload.interactive ||
            visiblePayload.channelData,
          );
          if (hasNonTextContent) {
            // Block media goes without its text in final-mode speech. Joined text moves to
            // the final; held text must not become this block's caption either.
            visiblePayload = copyReplyPayloadMetadata(visiblePayload, {
              ...visiblePayload,
              text: undefined,
            });
          } else if (deferThisBlock) {
            return;
          }
        }
        if (!hasOutboundReplyContent(visiblePayload, { trimText: true })) {
          return;
        }

        // Channels that keep a live draft preview may need to rotate their
        // preview state at the logical block boundary before queued block
        // delivery drains asynchronously through the dispatcher.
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
          if (outcome === "delivered" && !state.suppressAutomaticSourceDelivery) {
            await params.replyOptions?.onBlockReplyQueued?.(visiblePayload, queuedContext);
          }
        } else {
          markInboundDedupeReplayUnsafe();
          const delivery = state.sendTrackedBlockReply(deliveryOperation);
          state.observeDeliveryProgress(delivery.outcome, "reply:block_delivered");
          if (delivery.queued) {
            // This block's receipt owns its settlement. A turn-wide no-send
            // verdict is premature while a recovery final can still arrive.
            const pending = (delivery.outcome ?? dispatcher.waitForIdle()).then(() => undefined);
            void pending.catch(() => undefined);
            state.progressState.pendingDirectBlockReplyDelivery = pending;
          }
          if (
            delivery.queued &&
            !state.suppressAutomaticSourceDelivery &&
            params.replyOptions?.onBlockReplyQueued
          ) {
            // Settled dispatchers notify on this block's confirmed delivery.
            // Receipt-less dispatchers retain their admission-time boundary
            // notification; its callback is not delivery evidence.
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
          if (!text || deferThisBlock) {
            source?.setComplete(true);
            return;
          }
          if (isDispatchOperationAborted()) {
            return;
          }
          const tail = buildCaptionedFinalTextFallback(cleanedPayload);
          tail.text = text;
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
