import type { AnyChunk } from "@slack/types";
import type { LivePreviewDeliveryResult } from "openclaw/plugin-sdk/channel-outbound";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import type { ReplyDispatchKind, ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveSlackMarkdownOptions } from "../../accounts.js";
import { trackSlackDraftMessage } from "../../draft-message-boundaries.js";
import { formatSlackError, getSlackWebApiErrorData } from "../../errors.js";
import { SLACK_EDIT_TEXT_MAX_BYTES } from "../../limits.js";
import { emitSlackMessageSentHooks } from "../../message-sent-hook.js";
import { isSlackUnansweredTitle } from "../../progress-blocks.js";
import {
  prepareSlackReply,
  resolveSlackReplyBlocks,
  resolveSlackReplyRenderPlan,
} from "../../reply-blocks.js";
import { SlackStreamMessageLedger } from "../../stream-size.js";
import {
  appendSlackStream,
  markSlackStreamFallbackDelivered,
  SlackStreamMessageTooLongError,
  SlackStreamNotDeliveredError,
  startSlackStream,
  stopSlackStream,
  type SlackStreamSession,
} from "../../streaming.js";
import { resolveSlackReplyThreadTs } from "../../thread-ts.js";
import { countSlackTextUtf8Bytes } from "../../truncate.js";
import { deliverReplies } from "../replies.js";
import {
  buildSlackEventDeliveryKey,
  resolveSlackNativeMessageRowLimit,
  resolveSlackStreamRecipientTeamId,
} from "./dispatch-helpers.js";
import type { SlackDispatchSetup } from "./dispatch-setup.js";

export function createSlackStreamingDeliveryRuntime(setup: SlackDispatchSetup) {
  const {
    isThreadReply,
    messageSentHookContext,
    messageSentHookTarget,
    prepared,
    replyDeliveryMode,
    replyPlan,
    runtime,
    slackClient,
    slackClientOptions,
    slackIdentity,
    slackStreamFallbackTeamId,
  } = setup;
  const { account, ctx, forcedReplyThreadTs, message, slackMessageMetadata } = prepared;
  const markdownOptions = resolveSlackMarkdownOptions({
    cfg: ctx.cfg,
    accountId: account.accountId,
  });
  const boundaryState: {
    streamBoundary: ReturnType<typeof trackSlackDraftMessage> | null;
    interruptedThreadTs: string | undefined;
  } = { streamBoundary: null, interruptedThreadTs: undefined };
  // Rows per message: an explicit progress.maxLines, else Slack's 50.
  const streamRowLimit = resolveSlackNativeMessageRowLimit(account.config);
  const state = {
    streamSession: null as SlackStreamSession | null,
    streamRowLimit,
    // Content on the current stream message; replaced whenever a stream starts.
    streamLedger: new SlackStreamMessageLedger(streamRowLimit),
    ...boundaryState,
    streamInterrupted: false,
    nativeProgressStreamStartPromise: null as Promise<SlackStreamSession | null> | null,
    nativeProgressStreamThreadTs: undefined as string | undefined,
    streamFailed: false,
    pendingTextIsProgress: false,
    usedReplyThreadTs: undefined as string | undefined,
    usedBlockReplyThreadTs: undefined as string | undefined,
    observedReplyDelivery: false,
  };
  const startStream = async (
    params: Pick<
      Parameters<typeof startSlackStream>[0],
      "threadTs" | "text" | "chunks" | "taskDisplayMode"
    >,
  ) => {
    const boundary = trackSlackDraftMessage({
      accountId: account.accountId,
      teamId: prepared.eventScope?.teamId,
      channelId: message.channel,
      // A channel-root mention can be interrupted in the channel or under its progress card.
      threadTs: message.thread_ts,
      deliveryThreadTs: params.threadTs,
      onInterveningMessage: () => {
        state.streamInterrupted = true;
      },
    });
    state.streamBoundary = boundary;
    try {
      const session = await startSlackStream({
        client: slackClient,
        clientOptions: slackClientOptions,
        channel: message.channel,
        ...params,
        ...(slackIdentity ? { identity: slackIdentity } : {}),
        teamId: await resolveSlackStreamRecipientTeamId({
          client: slackClient,
          token: ctx.botToken,
          userId: message.user,
          fallbackTeamId: slackStreamFallbackTeamId,
        }),
        userId: message.user,
      });
      state.streamSession = session;
      state.streamLedger = new SlackStreamMessageLedger(streamRowLimit);
      state.streamLedger.record(params);
      state.interruptedThreadTs = undefined;
      if (session.streamer.ts) {
        boundary.setMessageTs(session.streamer.ts);
      }
      return session;
    } catch (error) {
      boundary.stop();
      if (state.streamBoundary === boundary) {
        state.streamBoundary = null;
      }
      throw error;
    }
  };
  const deliverPreparedReply = (
    reply: ReturnType<typeof prepareSlackReply>,
    replyThreadTs: string | undefined,
    deferMessageSentHooks = false,
  ) =>
    deliverReplies({
      cfg: ctx.cfg,
      replies: [reply],
      target: prepared.replyTarget,
      token: ctx.botToken,
      accountId: account.accountId,
      runtime,
      textLimit: ctx.textLimit,
      mediaMaxBytes: ctx.mediaMaxBytes,
      replyThreadTs,
      replyToMode: replyDeliveryMode,
      ...(slackIdentity ? { identity: slackIdentity } : {}),
      ...(slackMessageMetadata ? { metadata: slackMessageMetadata } : {}),
      ...messageSentHookContext,
      messageSentHookTarget,
      ...(deferMessageSentHooks ? { deferMessageSentHooks: true } : {}),
      eventScope: prepared.eventScope,
    });
  const emitStreamedDelivery = (
    content: string,
    result: { success: boolean; messageId?: string; error?: string },
  ) => {
    emitSlackMessageSentHooks({
      ...messageSentHookContext,
      to: messageSentHookTarget,
      accountId: account.accountId,
      content,
      ...result,
    });
  };
  const deliveredKeys = new Set<string>();
  const markDelivered = (key: string | null) => {
    if (key) {
      deliveredKeys.add(key);
    }
  };
  const markPreviewPayloadDelivered = (params: {
    kind: ReplyDispatchKind;
    payload: ReplyPayload;
    threadTs: string | undefined;
  }) => {
    const preparedReply = prepareSlackReply(params.payload, markdownOptions);
    markDelivered(buildSlackEventDeliveryKey(params, preparedReply));
    // Single-use reply modes move later same-turn payloads off the preview
    // thread, so protect both delivery keys from duplicates.
    const nextThreadTs = replyPlan.peekThreadTs();
    if (nextThreadTs !== params.threadTs) {
      markDelivered(
        buildSlackEventDeliveryKey({ ...params, threadTs: nextThreadTs }, preparedReply),
      );
    }
  };
  const resolveDeliveryThreadTs = (params: {
    kind: ReplyDispatchKind;
    forcedThreadTs?: string;
  }): string | undefined => {
    const plannedThreadTs = params.forcedThreadTs ? undefined : replyPlan.nextThreadTs();
    return (
      params.forcedThreadTs ??
      plannedThreadTs ??
      (params.kind === "block" ? state.usedBlockReplyThreadTs : undefined)
    );
  };
  const rememberDeliveredThreadTs = (
    kind: ReplyDispatchKind,
    deliveredThreadTs: string | undefined,
  ) => {
    if (!deliveredThreadTs) {
      return;
    }
    state.usedReplyThreadTs ??= deliveredThreadTs;
    if (kind === "block") {
      state.usedBlockReplyThreadTs = deliveredThreadTs;
    }
  };
  const stopStream = (session: SlackStreamSession, chunks?: AnyChunk[]) =>
    stopSlackStream({
      session,
      ...(chunks?.length ? { chunks } : {}),
      ...(slackMessageMetadata ? { metadata: slackMessageMetadata } : {}),
    });
  const deliverRejectedText = async (
    session: SlackStreamSession,
    fallbackError: SlackStreamNotDeliveredError,
  ) => {
    if (session.stoppedBySlack) {
      return undefined;
    }
    // The SDK retains definitely rejected text. Use the normal chunked sender;
    // one chat.postMessage cannot carry a tail beyond Slack's text limit.
    const fallbackText = fallbackError.pendingText.trim();
    if (!fallbackText) {
      return undefined;
    }
    const sent = await deliverPreparedReply(
      prepareSlackReply({ text: fallbackText }, markdownOptions),
      session.threadTs,
      true,
    );
    if (!sent?.receipt.platformMessageIds.length) {
      return undefined;
    }
    state.observedReplyDelivery = true;
    state.usedReplyThreadTs ??= session.threadTs;
    logVerbose(
      `slack-stream: streamed delivery failed (${fallbackError.slackCode}); delivered ${fallbackText.length} chars via deliverReplies fallback`,
    );
    return {
      visibleReplySent: true,
      messageIds: sent.receipt.platformMessageIds,
      receipt: sent.receipt,
      threadId: sent.threadTs ?? session.threadTs,
    };
  };

  const deliverPendingStreamFallback = async (
    session: SlackStreamSession,
    err: SlackStreamNotDeliveredError,
  ): Promise<LivePreviewDeliveryResult | undefined> => {
    if (session.stoppedBySlack) {
      return undefined;
    }
    let fallbackError = err;
    // A stop would flush the rejected text again and fail the same way.
    if (!session.stopped && !(err instanceof SlackStreamMessageTooLongError)) {
      try {
        const stopResult = await stopStream(session);
        if (session.stoppedBySlack) {
          return undefined;
        }
        state.observedReplyDelivery = true;
        state.usedReplyThreadTs ??= session.threadTs;
        return {
          visibleReplySent: session.delivered,
          ...(stopResult.messageId ? { messageIds: [stopResult.messageId] } : {}),
          threadId: session.threadTs,
        };
      } catch (stopErr) {
        if (stopErr instanceof SlackStreamNotDeliveredError) {
          fallbackError = stopErr;
        } else {
          throw stopErr;
        }
      }
    }
    const result = await deliverRejectedText(session, fallbackError);
    if (!result) {
      return undefined;
    }
    if (fallbackError.slackCode !== "message_not_in_streaming_state") {
      markSlackStreamFallbackDelivered(session);
    }
    if (!session.stopped) {
      try {
        await stopStream(session);
      } catch (finalizeErr) {
        runtime.error?.(
          danger(
            `slack-stream: failed to finalize native stream after fallback delivery: ${formatSlackError(finalizeErr)}`,
          ),
        );
      }
    }
    return result;
  };

  const unansweredTitle = (chunks?: AnyChunk[]) => {
    const title = chunks?.find((chunk) => chunk.type === "plan_update");
    return title && isSlackUnansweredTitle(title.title) ? title : undefined;
  };

  const recoverRejectedCompletion = async (
    session: SlackStreamSession,
    chunks: AnyChunk[] | undefined,
    error: unknown,
  ) => {
    if (session.stoppedBySlack) {
      return;
    }
    const title = unansweredTitle(chunks);
    if (error instanceof SlackStreamNotDeliveredError) {
      await deliverPendingStreamFallback(session, error).catch((err: unknown) => {
        state.streamFailed = true;
        runtime.error?.(danger(`slack-stream: buffered delivery failed: ${formatSlackError(err)}`));
      });
    } else if (
      error !== null &&
      getSlackWebApiErrorData(error)?.error !== "message_not_in_streaming_state"
    ) {
      return;
    }
    if (title && !session.stoppedBySlack) {
      await deliverPreparedReply(
        prepareSlackReply({ text: title.title }, markdownOptions),
        session.threadTs,
      ).catch((err: unknown) => {
        state.streamFailed = true;
        runtime.error?.(danger(`slack-stream: status delivery failed: ${formatSlackError(err)}`));
      });
    }
  };

  /**
   * Stops the current stream message, with the closeout chunks when given.
   * `landed`: Slack stopped the message with its closeout. False when there
   * was no open stream to stop (Slack expired it, an append failure retired
   * it, Slack's Stop cancelled it) or Slack refused the stop; the message
   * then still shows its last streamed state. `chunksRejected`: closeout
   * chunks did not reach the message, so the caller still owns that content.
   */
  const finishStream = async (chunks?: AnyChunk[], continuing = false) => {
    state.streamBoundary?.stop();
    state.streamBoundary = null;
    const session = state.streamSession;
    let landed = false;
    if (session && !session.stopped) {
      const finalChunks = continuing ? undefined : chunks;
      const unanswered = unansweredTitle(finalChunks);
      let rejection: SlackStreamNotDeliveredError | null = null;
      try {
        try {
          landed = !(await stopStream(session, chunks)).rejected;
        } catch (error) {
          if (error instanceof SlackStreamMessageTooLongError && chunks?.length) {
            if (session.stoppedBySlack) {
              return { landed: false, chunksRejected: true };
            }
            if (error.pendingText.trim()) {
              const delivered = await deliverRejectedText(session, error).catch((err: unknown) => {
                runtime.error?.(
                  danger(`slack-stream: buffered delivery failed: ${formatSlackError(err)}`),
                );
              });
              if (!delivered) {
                state.streamFailed = true;
                await recoverRejectedCompletion(session, finalChunks, null);
                return { landed: false, chunksRejected: true };
              }
            }
            markSlackStreamFallbackDelivered(session);
            if (unanswered && chunks.length > 1) {
              try {
                landed = !(await stopStream(session, [unanswered])).rejected;
              } catch (retryError) {
                if (!(retryError instanceof SlackStreamMessageTooLongError)) {
                  throw retryError;
                }
                markSlackStreamFallbackDelivered(session);
              }
            }
            if (!landed && !session.stopped && !session.stoppedBySlack) {
              await stopStream(session);
            }
          } else if (error instanceof SlackStreamNotDeliveredError) {
            rejection = error;
          } else {
            throw error;
          }
        }
        state.observedReplyDelivery ||= session.delivered;
        if (!landed) {
          await recoverRejectedCompletion(session, finalChunks, rejection);
        }
      } catch (error) {
        state.streamFailed = true;
        runtime.error?.(danger(`slack-stream: failed to stop stream: ${formatSlackError(error)}`));
      }
    }
    landed &&= !session?.stoppedBySlack;
    return { landed, chunksRejected: Boolean(chunks?.length) && !landed };
  };

  /**
   * Finishes the current message and keeps its thread for the next one: a
   * human interruption seals it, a full message continues below it. Undefined
   * when Slack's Stop cancelled the turn; the stopped session then stays
   * current so every later delivery path stays suppressed.
   */
  const sealStream = async (chunks?: AnyChunk[]) => {
    const threadTs = state.streamSession?.threadTs ?? state.nativeProgressStreamThreadTs;
    const finished = await finishStream(chunks, true);
    if (state.streamSession?.stoppedBySlack) {
      return undefined;
    }
    state.streamSession = null;
    state.interruptedThreadTs = threadTs;
    return { threadTs, chunksRejected: finished.chunksRejected };
  };

  const rotateInterruptedStream = async (): Promise<string | undefined> => {
    if (!state.streamInterrupted) {
      return undefined;
    }
    // A human can arrive before Slack returns the first message timestamp.
    // Wait for that receipt so the old stream can be sealed before replacement.
    await state.nativeProgressStreamStartPromise?.catch(() => null);
    if (!state.streamInterrupted) {
      return undefined;
    }
    state.streamInterrupted = false;
    if (state.streamSession?.stoppedBySlack) {
      // A native Stop belongs to the turn, not just the old message identity.
      // Retain the stopped session so all late progress and finals stay suppressed.
      state.streamBoundary?.stop();
      state.streamBoundary = null;
      return undefined;
    }
    // Finalize the visible pre-boundary message exactly once before any later
    // output is admitted to a fresh Slack message in the same thread. Slack can
    // Stop the stream while the sealing request is in flight.
    return (await sealStream())?.threadTs;
  };

  const deliverNormally = async (params: {
    payload: ReplyPayload;
    supersedesProgress?: boolean;
    kind: ReplyDispatchKind;
    forcedThreadTs?: string;
  }): Promise<LivePreviewDeliveryResult> => {
    if (state.streamSession?.stoppedBySlack) {
      return { visibleReplySent: false };
    }
    await rotateInterruptedStream();
    if (state.streamSession?.stoppedBySlack) {
      return { visibleReplySent: false };
    }
    const replyThreadTs =
      params.forcedThreadTs ?? state.interruptedThreadTs ?? resolveDeliveryThreadTs(params);
    const deliveryReplyThreadTs =
      replyDeliveryMode === "off" && !forcedReplyThreadTs && !isThreadReply
        ? undefined
        : replyThreadTs;
    const preparedReply = prepareSlackReply(params.payload, markdownOptions);
    const deliveryKey = buildSlackEventDeliveryKey(
      {
        kind: params.kind,
        payload: params.payload,
        threadTs: deliveryReplyThreadTs,
      },
      preparedReply,
    );
    if (deliveryKey && deliveredKeys.has(deliveryKey)) {
      return { visibleReplySent: false };
    }
    const session = state.streamSession;
    const discardProgress = params.supersedesProgress && state.pendingTextIsProgress;
    const sent = await deliverPreparedReply(preparedReply, deliveryReplyThreadTs);
    if (!sent?.receipt.platformMessageIds.length) {
      return { visibleReplySent: false };
    }
    // A confirmed final supersedes optional progress, never unacknowledged answer text.
    if (discardProgress && session?.pendingText && !session.stopped) {
      markSlackStreamFallbackDelivered(session);
    }
    state.observedReplyDelivery = true;
    const deliveredThreadTs = resolveSlackReplyThreadTs({
      replyToMode: replyDeliveryMode,
      replyToId: params.payload.replyToId,
      threadId: deliveryReplyThreadTs,
      replyToCurrent: params.payload.replyToCurrent,
    });
    // Record the thread ts only after confirmed delivery success.
    rememberDeliveredThreadTs(params.kind, deliveredThreadTs);
    replyPlan.markSent();
    markDelivered(deliveryKey);
    return {
      visibleReplySent: true,
      messageIds: sent.receipt.platformMessageIds,
      receipt: sent.receipt,
      threadId: sent.threadTs ?? deliveredThreadTs,
    };
  };

  const isStreamingEligible = (payload: ReplyPayload, options?: { maxTextBytes?: number }) => {
    const reply = resolveSendableOutboundReplyParts(payload);
    const renderPlan = resolveSlackReplyRenderPlan(payload, payload.text, markdownOptions);
    const plannedBlocks =
      renderPlan.mode === "single" ? renderPlan.blocks : renderPlan.blockPart?.blocks;
    const previewThreadTs =
      state.streamSession?.threadTs ??
      state.interruptedThreadTs ??
      state.nativeProgressStreamThreadTs;
    const finalThreadTs = resolveSlackReplyThreadTs({
      replyToMode: replyDeliveryMode,
      replyToId: payload.replyToId,
      threadId: previewThreadTs,
      replyToCurrent: payload.replyToCurrent,
    });
    return (
      !state.streamFailed &&
      (!previewThreadTs || finalThreadTs === previewThreadTs) &&
      !reply.hasMedia &&
      renderPlan.mode !== "split" &&
      !renderPlan.textIsSlackPlainText &&
      !plannedBlocks?.length &&
      !resolveSlackReplyBlocks(payload)?.length &&
      reply.hasText &&
      (!options?.maxTextBytes || countSlackTextUtf8Bytes(reply.trimmedText) <= options.maxTextBytes)
    );
  };

  const deliverWithStreaming = async (params: {
    payload: ReplyPayload;
    kind: ReplyDispatchKind;
    streamText?: string;
    appendSeparator?: boolean;
    taskDisplayMode?: "plan" | "timeline";
    /**
     * Slack answered msg_too_long for this text. True once the caller finished
     * the full message (opening a continuation, or leaving no session so the
     * retry starts one in the same thread); the text is then sent once more.
     */
    onMessageTooLong?: (session: SlackStreamSession) => Promise<boolean>;
  }): Promise<LivePreviewDeliveryResult> => {
    if (state.streamSession?.stoppedBySlack) {
      return { visibleReplySent: false };
    }
    if (!isStreamingEligible(params.payload)) {
      return await deliverNormally({
        payload: params.payload,
        kind: params.kind,
        forcedThreadTs: state.streamSession?.threadTs ?? state.nativeProgressStreamThreadTs,
      });
    }
    if (!state.streamSession && state.nativeProgressStreamStartPromise) {
      await state.nativeProgressStreamStartPromise;
    }
    await rotateInterruptedStream();
    if (state.streamSession?.stoppedBySlack) {
      return { visibleReplySent: false };
    }
    let session = state.streamSession;
    const threadTs = resolveSlackReplyThreadTs({
      replyToMode: replyDeliveryMode,
      replyToId: params.payload.replyToId,
      threadId: session?.threadTs ?? state.interruptedThreadTs ?? replyPlan.nextThreadTs(),
      replyToCurrent: params.payload.replyToCurrent,
    });
    if (state.streamFailed || !threadTs) {
      state.streamFailed = true;
      return await deliverNormally({
        payload: params.payload,
        kind: params.kind,
        forcedThreadTs: threadTs ?? state.nativeProgressStreamThreadTs,
      });
    }
    const hookContent = resolveSendableOutboundReplyParts(params.payload).trimmedText;
    const text = params.streamText ?? hookContent;
    const deliveryKey = buildSlackEventDeliveryKey(
      { ...params, threadTs, textOverride: text },
      prepareSlackReply(params.payload, markdownOptions),
    );
    if (deliveryKey && deliveredKeys.has(deliveryKey)) {
      return { visibleReplySent: false };
    }
    let messageId: string | undefined;
    let fallbackDelivery: LivePreviewDeliveryResult | undefined;
    state.pendingTextIsProgress = false;
    const sendText = async () => {
      // Each logical reply owns an acknowledged send. Empty chunks flush short
      // SDK buffers before core settles the reply, including queued fallbacks.
      if (session) {
        const streamText = `${params.appendSeparator === false ? "" : "\n"}${text}`;
        state.streamLedger.record({ text: streamText });
        await appendSlackStream({ session, text: streamText, chunks: [] });
      } else {
        session = await startStream({
          threadTs,
          text,
          chunks: [],
          ...(params.taskDisplayMode ? { taskDisplayMode: params.taskDisplayMode } : {}),
        });
      }
      messageId = session.streamer.ts;
    };
    try {
      try {
        await sendText();
      } catch (error) {
        // Slack sized the message, not this text: once the caller finished
        // that message, send the same text once more on the next one.
        if (
          !(error instanceof SlackStreamMessageTooLongError) ||
          !session ||
          !(await params.onMessageTooLong?.(session))
        ) {
          throw error;
        }
        session = state.streamSession;
        await sendText();
      }
    } catch (error) {
      state.streamFailed = true;
      if (!(error instanceof SlackStreamNotDeliveredError)) {
        emitStreamedDelivery(hookContent, { success: false, error: formatErrorMessage(error) });
        throw error;
      }
      if (!session) {
        // Normal delivery owns the outcome of a definitely rejected start.
        return await deliverNormally({
          payload: params.payload,
          kind: params.kind,
          forcedThreadTs: threadTs,
        });
      }
      try {
        const fallback = await deliverPendingStreamFallback(session, error);
        if (!fallback && !session.stoppedBySlack) {
          throw error;
        }
        fallbackDelivery = fallback;
        // Chunked fallback has no single message ID for its logical hook.
        messageId = fallback?.receipt ? undefined : fallback?.messageIds?.[0];
      } catch (fallbackError) {
        emitStreamedDelivery(hookContent, {
          success: false,
          error: formatErrorMessage(fallbackError),
        });
        throw fallbackError;
      }
    }
    if (!session) {
      // Unreachable: sendText assigned the session it used, and a rejected
      // start returned above. The closure hides that from narrowing.
      return { visibleReplySent: false };
    }
    if (session.stoppedBySlack && session.pendingText) {
      emitStreamedDelivery(hookContent, { success: false, error: "Stopped by Slack user" });
      return { visibleReplySent: false };
    }
    if (!fallbackDelivery?.visibleReplySent && (!session.delivered || session.pendingText)) {
      return { visibleReplySent: false };
    }
    state.observedReplyDelivery = true;
    rememberDeliveredThreadTs(params.kind, threadTs);
    replyPlan.markSent();
    markDelivered(deliveryKey);
    emitStreamedDelivery(hookContent, { success: true, ...(messageId ? { messageId } : {}) });
    return (
      fallbackDelivery ?? {
        visibleReplySent: true,
        ...(messageId ? { messageIds: [messageId] } : {}),
        threadId: threadTs,
      }
    );
  };

  const nativeFinalThreadTs = () =>
    state.streamSession?.threadTs ??
    state.interruptedThreadTs ??
    state.nativeProgressStreamThreadTs;
  const canFinishNativeFinal = (payload: ReplyPayload, streamReady: boolean) =>
    payload.isError !== true &&
    streamReady &&
    Boolean(state.streamSession || state.interruptedThreadTs) &&
    isStreamingEligible(payload, { maxTextBytes: SLACK_EDIT_TEXT_MAX_BYTES });

  return Object.assign(state, {
    canFinishNativeFinal,
    recoverRejectedCompletion,
    sealStream,
    deliverNormally,
    deliverWithStreaming,
    finishStream,
    isStreamingEligible,
    markPreviewPayloadDelivered,
    nativeFinalThreadTs,
    rememberDeliveredThreadTs,
    rotateInterruptedStream,
    startStream,
    resetDeliveryTracker: () => deliveredKeys.clear(),
  });
}

export type SlackStreamingDeliveryRuntime = ReturnType<typeof createSlackStreamingDeliveryRuntime>;
