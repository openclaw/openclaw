import type {
  ChannelOutboundAdapter,
  ChannelOutboundContext,
} from "openclaw/plugin-sdk/channel-contract";
import {
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  createMessageReceiptFromOutboundResults,
  createReplyToFanout,
  resolveOutboundSendDep,
  type MessageReceipt,
} from "openclaw/plugin-sdk/channel-outbound";
import { attachChannelToResult } from "openclaw/plugin-sdk/channel-send-result";
import {
  renderPresentationForDelivery,
  renderMessagePresentationFallbackText,
  type MessagePresentation,
} from "openclaw/plugin-sdk/interactive-runtime";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";
import { chunkMarkdownTextWithMode } from "openclaw/plugin-sdk/reply-chunking";
import {
  resolveSendableOutboundReplyParts,
  sendPayloadMediaSequence,
} from "openclaw/plugin-sdk/reply-payload";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { sendMessageMatrix, sendPollMatrix } from "./matrix/send.js";
import {
  MATRIX_MISSING_ATTACHMENT_ERROR,
  MATRIX_MISSING_ATTACHMENT_NOTICE,
  type MatrixExtraContentFields,
} from "./matrix/send/types.js";
import { matrixPresentationCapabilities } from "./presentation-capabilities.js";

const MATRIX_OPENCLAW_PRESENTATION_KEY = "com.openclaw.presentation" as const;
const MATRIX_OPENCLAW_PRESENTATION_TYPE = "message.presentation" as const;
const MATRIX_EMPTY_PRESENTATION_FALLBACK_TEXT = "---";

type MatrixChannelData = {
  extraContent?: MatrixExtraContentFields;
};

function toMatrixOutboundResult<T extends { roomId: string }>(result: T) {
  const { roomId, ...delivery } = result;
  return { ...delivery, target: { kind: "room" as const, id: roomId } };
}

function resolveMatrixChannelData(payload: ReplyPayload): MatrixChannelData {
  const raw = asOptionalRecord(payload.channelData)?.matrix;
  return (asOptionalRecord(raw) as MatrixChannelData | undefined) ?? {};
}

function resolveMatrixPresentationContent(
  payload: ReplyPayload,
): Record<string, unknown> | undefined {
  const extraContent = asOptionalRecord(resolveMatrixChannelData(payload).extraContent);
  const presentation = asOptionalRecord(extraContent?.[MATRIX_OPENCLAW_PRESENTATION_KEY]);
  if (
    !presentation ||
    presentation.version !== 1 ||
    presentation.type !== MATRIX_OPENCLAW_PRESENTATION_TYPE
  ) {
    return undefined;
  }
  return presentation;
}

function renderMatrixPresentationPayload(params: {
  payload: ReplyPayload;
  presentation: MessagePresentation;
}): ReplyPayload {
  const matrixData = resolveMatrixChannelData(params.payload);
  const fallbackText = renderMessagePresentationFallbackText({
    text: params.payload.text,
    presentation: params.presentation,
    emptyFallback: MATRIX_EMPTY_PRESENTATION_FALLBACK_TEXT,
  });
  return {
    ...params.payload,
    text: fallbackText,
    channelData: {
      ...params.payload.channelData,
      matrix: {
        ...matrixData,
        extraContent: {
          [MATRIX_OPENCLAW_PRESENTATION_KEY]: {
            ...params.presentation,
            version: 1,
            type: MATRIX_OPENCLAW_PRESENTATION_TYPE,
          },
        },
      },
    },
  };
}

export function prepareMatrixReplyPayload(payload: ReplyPayload): Promise<ReplyPayload> {
  return renderPresentationForDelivery(
    {
      presentationCapabilities: matrixPresentationCapabilities,
      renderPresentation: (prepared) =>
        renderMatrixPresentationPayload({ payload: prepared, presentation: prepared.presentation }),
    },
    payload,
  );
}

function resolveMatrixPayloadText(payload: ReplyPayload): string {
  const text = payload.text ?? "";
  if (text.trim() || !resolveMatrixPresentationContent(payload)) {
    return text;
  }
  return MATRIX_EMPTY_PRESENTATION_FALLBACK_TEXT;
}

export function resolveMatrixExtraContent(
  payload: ReplyPayload,
): MatrixExtraContentFields | undefined {
  const presentation = resolveMatrixPresentationContent(payload);
  return presentation ? { [MATRIX_OPENCLAW_PRESENTATION_KEY]: presentation } : undefined;
}

function resolveMatrixDeliveryProgress(
  onDeliveryResult: Parameters<
    NonNullable<ChannelOutboundAdapter["sendText"]>
  >[0]["onDeliveryResult"],
) {
  return onDeliveryResult
    ? async (result: Awaited<ReturnType<typeof sendMessageMatrix>>) => {
        await onDeliveryResult(attachChannelToResult("matrix", toMatrixOutboundResult(result)));
      }
    : undefined;
}

async function sendMatrixOutbound(
  ctx: ChannelOutboundContext,
  media?: Pick<
    ChannelOutboundContext,
    "mediaUrl" | "mediaLocalRoots" | "mediaReadFile" | "mediaAccess"
  >,
) {
  const send =
    resolveOutboundSendDep<typeof sendMessageMatrix>(ctx.deps, "matrix") ?? sendMessageMatrix;
  const result = await send(ctx.to, ctx.text, {
    cfg: ctx.cfg,
    ...media,
    replyToId: ctx.replyToId ?? undefined,
    threadId: ctx.threadId != null ? String(ctx.threadId) : undefined,
    accountId: ctx.accountId ?? undefined,
    audioAsVoice: ctx.audioAsVoice,
    deliveryQueueId: ctx.deliveryQueueId,
    deliveryPartIndex: ctx.deliveryPartIndex,
    ...(ctx.deliveryQueueId !== undefined ? { deliveryPartCount: ctx.deliveryPartCount } : {}),
    signal: ctx.signal,
    assertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,
    onPlatformSendDispatch: ctx.onPlatformSendDispatch,
    onDeliveryResult: resolveMatrixDeliveryProgress(ctx.onDeliveryResult),
  });
  return attachChannelToResult("matrix", toMatrixOutboundResult(result));
}

export const matrixOutbound: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  chunker: (text, limit) => chunkMarkdownTextWithMode(text, limit, "length"),
  chunkerMode: "markdown",
  textChunkLimit: 4000,
  presentationCapabilities: matrixPresentationCapabilities,
  renderPresentation: renderMatrixPresentationPayload,
  sendPayload: async ({
    cfg,
    to,
    payload,
    mediaLocalRoots,
    mediaReadFile,
    mediaAccess,
    deps,
    replyToId,
    replyToIdSource,
    replyToMode,
    threadId,
    accountId,
    audioAsVoice,
    deliveryQueueId,
    signal,
    assertDirectAdapterHandoff,
    onPlatformSendDispatch,
    onDeliveryResult,
  }) => {
    const send =
      resolveOutboundSendDep<typeof sendMessageMatrix>(deps, "matrix") ?? sendMessageMatrix;
    const resolvedThreadId =
      threadId !== undefined && threadId !== null ? String(threadId) : undefined;
    const resolveReplyToId = createReplyToFanout({
      ...(replyToId != null ? { replyToId } : {}),
      ...(replyToIdSource !== undefined ? { replyToIdSource } : {}),
      ...(replyToMode !== undefined ? { replyToMode } : {}),
    });
    const urls = resolveSendableOutboundReplyParts(payload).mediaUrls;
    const payloadText = resolveMatrixPayloadText(payload);
    const sendOptions = {
      cfg,
      mediaAccess,
      mediaLocalRoots,
      mediaReadFile,
      threadId: resolvedThreadId,
      accountId: accountId ?? undefined,
      deliveryQueueId,
      signal,
      assertDirectAdapterHandoff,
      onPlatformSendDispatch,
      audioAsVoice: payload.audioAsVoice ?? audioAsVoice,
      onDeliveryResult: resolveMatrixDeliveryProgress(onDeliveryResult),
    };
    const replyToIdByPart = new Map<number, string | undefined>();
    const sendPart = (text: string, index: number, mediaUrl?: string) => {
      if (!replyToIdByPart.has(index)) {
        replyToIdByPart.set(index, resolveReplyToId());
      }
      return send(to, text, {
        ...sendOptions,
        mediaUrl,
        replyToId: replyToIdByPart.get(index),
        deliveryPartIndex: index,
        deliveryPartCount: urls.length || 1,
        extraContent: index === 0 ? resolveMatrixExtraContent(payload) : undefined,
      });
    };
    if (urls.length > 0) {
      const sentResults: Awaited<ReturnType<typeof sendMessageMatrix>>[] = [];
      const receiptResults: Array<{
        receipt?: MessageReceipt;
        messageId?: string;
        content?: string;
      }> = [];
      let missingAttachmentError: unknown;
      const deferredMissingIndexes: number[] = [];
      let deferredMissingError: unknown;
      const recordedResults = new Set<object>();
      const recordResult = (
        result:
          | Awaited<ReturnType<typeof sendMessageMatrix>>
          | { receipt?: MessageReceipt; messageId?: string; content?: string },
      ) => {
        if (recordedResults.has(result)) {
          return;
        }
        recordedResults.add(result);
        receiptResults.push(result);
        if ("roomId" in result) {
          sentResults.push(result);
        }
      };
      const sendMissingNotice = async (index: number) => {
        try {
          return await send(to, MATRIX_MISSING_ATTACHMENT_NOTICE, {
            ...sendOptions,
            replyToId: replyToIdByPart.get(index),
            deliveryPartIndex: index,
            deliveryPartCount: urls.length,
            extraContent: index === 0 ? resolveMatrixExtraContent(payload) : undefined,
            partialDelivery: "missing-attachment",
          });
        } catch (error) {
          if (
            isChannelPartialDeliveryError(error) &&
            error.cause instanceof Error &&
            error.cause.message === MATRIX_MISSING_ATTACHMENT_ERROR
          ) {
            return error.deliveryResult;
          }
          if (isChannelPartialDeliveryError(error)) {
            pendingNoticeResults.push(error.deliveryResult);
            throw error.cause ?? error;
          }
          throw error;
        }
      };
      const pendingNoticeResults: typeof receiptResults = [];
      const flushDeferredNotices = async () => {
        for (const index of deferredMissingIndexes.splice(0)) {
          pendingNoticeResults.push(await sendMissingNotice(index));
        }
      };
      const buildReceipt = () => {
        const receipt = createMessageReceiptFromOutboundResults({ results: receiptResults });
        receipt.parts = receipt.parts.map((part, index) => ({ ...part, index }));
        return receipt;
      };
      const buildContent = () =>
        receiptResults
          .map((result) => result.content)
          .filter(Boolean)
          .join("\n");
      try {
        await sendPayloadMediaSequence({
          text: payloadText,
          mediaUrls: urls,
          send: async ({ text, mediaUrl, index }) => {
            try {
              const result = await sendPart(text, index, mediaUrl);
              recordResult(result);
              await flushDeferredNotices();
              return result;
            } catch (error) {
              if (isChannelPartialDeliveryError(error)) {
                recordResult(error.deliveryResult);
                if (
                  error.cause instanceof Error &&
                  error.cause.message === MATRIX_MISSING_ATTACHMENT_ERROR
                ) {
                  missingAttachmentError ??= error;
                  await flushDeferredNotices();
                  return error.deliveryResult;
                }
                throw error.cause ?? error;
              }
              if (error instanceof MediaFetchError && error.status === 404 && urls.length > 1) {
                missingAttachmentError ??= new Error(MATRIX_MISSING_ATTACHMENT_ERROR);
                if (payloadText.trim() || sentResults.length > 0) {
                  return await sendMissingNotice(index);
                }
                deferredMissingIndexes.push(index);
                deferredMissingError ??= error;
                return {};
              }
              throw error;
            }
          },
          onResult: (result) => {
            recordResult(result);
            for (const noticeResult of pendingNoticeResults.splice(0)) {
              recordResult(noticeResult);
            }
          },
        });
        if (deferredMissingIndexes.length > 0) {
          if (sentResults.length === 0) {
            throw deferredMissingError ?? missingAttachmentError;
          }
          await flushDeferredNotices();
          for (const noticeResult of pendingNoticeResults.splice(0)) {
            recordResult(noticeResult);
          }
        }
      } catch (error) {
        for (const noticeResult of pendingNoticeResults.splice(0)) {
          recordResult(noticeResult);
        }
        const receipt = buildReceipt();
        if (receipt.platformMessageIds.length === 0) {
          throw error;
        }
        throw createChannelPartialDeliveryError(error, {
          messageIds: receipt.platformMessageIds,
          threadId: receipt.threadId ?? resolvedThreadId,
          receipt,
          content: buildContent(),
          visibleReplySent: true,
        });
      }
      const receipt = buildReceipt();
      const content = buildContent();
      if (missingAttachmentError !== undefined) {
        throw createChannelPartialDeliveryError(missingAttachmentError, {
          messageIds: receipt.platformMessageIds,
          threadId: receipt.threadId ?? resolvedThreadId,
          receipt,
          content,
          visibleReplySent: true,
        });
      }
      const lastResult = sentResults.at(-1)!;
      return attachChannelToResult(
        "matrix",
        toMatrixOutboundResult({
          ...lastResult,
          primaryMessageId: receipt.primaryPlatformMessageId,
          receipt,
          content,
        }),
      );
    }
    const result = await sendPart(payloadText, 0);
    return attachChannelToResult("matrix", toMatrixOutboundResult(result));
  },
  sendText: (ctx) => sendMatrixOutbound(ctx),
  sendMedia: (ctx) =>
    sendMatrixOutbound(ctx, {
      mediaUrl: ctx.mediaUrl,
      mediaLocalRoots: ctx.mediaLocalRoots,
      mediaReadFile: ctx.mediaReadFile,
      mediaAccess: ctx.mediaAccess,
    }),
  sendPoll: async ({ cfg, to, poll, threadId, accountId }) => {
    const resolvedThreadId = threadId !== undefined && threadId !== null ? threadId : undefined;
    const result = await sendPollMatrix(to, poll, {
      cfg,
      threadId: resolvedThreadId,
      accountId: accountId ?? undefined,
    });
    return {
      channel: "matrix",
      messageId: result.eventId,
      roomId: result.roomId,
      pollId: result.eventId,
    };
  },
};
