import path from "node:path";
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import {
  createMessageReceiptFromOutboundResults,
  createReplyToFanout,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  attachChannelToResult,
  createAttachedChannelResultAdapter,
} from "openclaw/plugin-sdk/channel-send-result";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import { resolveChunkMode, resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-chunking";
import {
  getReplyPayloadTtsSupplement,
  resolvePayloadMediaUrls,
  sendPayloadMediaSequenceAndFinalize,
  sendTextMediaPayload,
} from "openclaw/plugin-sdk/reply-payload";
import { statRegularFileSync } from "openclaw/plugin-sdk/security-runtime";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
  normalizeStringEntries,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { convertMarkdownTables } from "openclaw/plugin-sdk/text-chunking";
import type { ChannelOutboundAdapter } from "../runtime-api.js";
import { resolveFeishuAccount } from "./accounts.js";
import { sendCommentThreadReply } from "./comment-send.js";
import { parseFeishuCommentTarget } from "./comment-target.js";
import { resolveFeishuIdentityHeaderTitle } from "./identity-header.js";
import {
  chunkFeishuMarkdown,
  shouldUseFeishuCard,
  chunkFeishuPostMarkdown,
  materializeFeishuPostMarkdownSoftBreaks,
} from "./markdown.js";
import { collectNormalizedFeishuMediaEntries } from "./media-entries.js";
import { buildFeishuMediaFallbackText } from "./media-fallback.js";
import {
  sendMediaFeishu,
  shouldSuppressFeishuTextForVoiceMedia,
  type SendMediaResult,
} from "./media.js";
import { readNativeFeishuCardJson } from "./native-card.js";
import type { FeishuOutboundSendMedia } from "./outbound-types.js";
import {
  assertFeishuCardWithinEnvelope,
  buildFeishuPresentationFallback,
  buildFeishuPayloadCard,
  consumeFeishuPresentationFallbackMarker,
  FEISHU_PRESENTATION_CAPABILITIES,
  markRenderedFeishuCard,
  readNativeFeishuCard,
  renderFeishuPresentationPayload,
  renderFeishuPresentationFallbackText,
  resolveFeishuRichReply,
  withinCardTableLimit,
} from "./presentation-card.js";
import {
  createFeishuPartialReplyDeliveryError,
  createFeishuReplyDeliveryResult,
  type FeishuReplyDeliverySource,
} from "./reply-delivery-result.js";
import { withFeishuSendContext } from "./send-context.js";
import {
  chunkFeishuCardMarkdown,
  sendCardFeishu,
  sendMessageFeishu,
  sendStructuredCardFeishu,
  type CardHeaderConfig,
} from "./send.js";

export const FEISHU_PROPAGATE_MEDIA_UPLOAD_FAILURE_MARKER = "__openclawPropagateMediaUploadFailure";
export const FEISHU_DIRECT_FILENAME_MARKER = "__openclawDirectFilename";
const FEISHU_TEXT_CHUNK_LIMIT = 4000;

export function normalizePossibleLocalImagePath(text: string | undefined): string | null {
  const raw = text?.trim();
  if (!raw) {
    return null;
  }

  const hasWhitespace = /\s/.test(raw);
  if (hasWhitespace) {
    return null;
  }

  if (/^(https?:\/\/|data:|file:\/\/)/i.test(raw)) {
    return null;
  }

  const ext = normalizeLowercaseStringOrEmpty(path.extname(raw));
  const isImageExt = [
    ".jpg",
    ".jpeg",
    ".png",
    ".gif",
    ".webp",
    ".bmp",
    ".ico",
    ".heic",
    ".tif",
    ".tiff",
  ].includes(ext);
  if (!isImageExt) {
    return null;
  }

  if (!path.isAbsolute(raw)) {
    return null;
  }
  try {
    const stat = statRegularFileSync(raw);
    if (stat.missing) {
      return null;
    }
  } catch {
    return null;
  }

  return raw;
}

type FeishuOutboundPayload = Parameters<
  NonNullable<ChannelOutboundAdapter["sendPayload"]>
>[0]["payload"];
type FeishuSendPayloadContext = Parameters<NonNullable<ChannelOutboundAdapter["sendPayload"]>>[0];
type FeishuSendTextContext = Parameters<NonNullable<ChannelOutboundAdapter["sendText"]>>[0];

function toFeishuOutboundResult<T extends { chatId: string }>(result: T) {
  const { chatId, ...delivery } = result;
  return { ...delivery, target: { kind: "chat" as const, id: chatId } };
}

async function reportFeishuOutboundDelivery<T extends { messageId: string; chatId: string }>(
  result: T,
  onDeliveryResult: FeishuSendTextContext["onDeliveryResult"],
): Promise<T> {
  await onDeliveryResult?.(attachChannelToResult("feishu", toFeishuOutboundResult(result)));
  return result;
}

function aggregateFeishuSendResult<T extends FeishuReplyDeliverySource>(
  result: T,
  results: readonly FeishuReplyDeliverySource[],
) {
  return {
    ...result,
    receipt: {
      ...createMessageReceiptFromOutboundResults({ results }),
      primaryPlatformMessageId: result.messageId,
    },
  };
}

function partialFeishuSendError(error: unknown, results: readonly FeishuReplyDeliverySource[]) {
  if (results.length === 0 && error instanceof Error) {
    return error;
  }
  const accepted = isChannelPartialDeliveryError(error) ? error.deliveryResult : undefined;
  return createFeishuPartialReplyDeliveryError(error, {
    ...accepted,
    ...createFeishuReplyDeliveryResult({
      results: [...results, accepted],
      visibleReplySent: results.length > 0 || accepted !== undefined,
    }),
  });
}

function readFeishuPropagateMediaUploadFailure(payload: FeishuOutboundPayload): boolean {
  const feishuData = isRecord(payload.channelData?.feishu) ? payload.channelData.feishu : undefined;
  return feishuData?.[FEISHU_PROPAGATE_MEDIA_UPLOAD_FAILURE_MARKER] === true;
}

function isFeishuAttachmentDisplayName(
  payload: FeishuOutboundPayload,
  fileName: string | undefined,
): boolean {
  if (!fileName) {
    return false;
  }
  const feishuData = isRecord(payload.channelData?.feishu) ? payload.channelData.feishu : undefined;
  return feishuData?.[FEISHU_DIRECT_FILENAME_MARKER] !== fileName;
}

type FeishuReplyMode =
  | { normalizedReplyToId: string; replyToMessageId: string; replyInThread: false }
  | { normalizedReplyToId: undefined; replyToMessageId: string; replyInThread: true }
  | { normalizedReplyToId: undefined; replyToMessageId: undefined; replyInThread: false };

export function resolveFeishuReplyMode(params: {
  replyToId?: string | null;
  threadId?: string | number | null;
}): FeishuReplyMode {
  const replyToMessageId = params.replyToId?.trim();
  if (replyToMessageId) {
    return { normalizedReplyToId: replyToMessageId, replyToMessageId, replyInThread: false };
  }

  const threadId = params.threadId == null ? undefined : String(params.threadId).trim();
  return threadId
    ? { normalizedReplyToId: undefined, replyToMessageId: threadId, replyInThread: true }
    : {
        normalizedReplyToId: undefined,
        replyToMessageId: undefined,
        replyInThread: false,
      };
}

function createFeishuReplyFanout(
  ctx: Pick<FeishuSendTextContext, "replyToId" | "threadId" | "replyToIdSource" | "replyToMode">,
) {
  return createReplyToFanout({
    replyToId: resolveFeishuReplyMode(ctx).normalizedReplyToId,
    replyToIdSource: ctx.replyToIdSource,
    replyToMode: ctx.replyToMode,
  });
}

async function sendOutboundText(params: {
  cfg: Parameters<typeof sendMessageFeishu>[0]["cfg"];
  to: string;
  text: string;
  replyToMessageId?: string;
  replyInThread?: boolean;
  accountId?: string;
  replyToIdSource?: FeishuSendTextContext["replyToIdSource"];
  replyToMode?: FeishuSendTextContext["replyToMode"];
  onDeliveryResult?: FeishuSendTextContext["onDeliveryResult"];
  header?: CardHeaderConfig;
}) {
  const { cfg, to, text, accountId, replyToMessageId, replyInThread, onDeliveryResult } = params;
  const commentResult = await sendCommentThreadReply({
    cfg,
    to,
    text,
    replyId: replyToMessageId,
    accountId,
  });
  if (commentResult) {
    return await reportFeishuOutboundDelivery(commentResult, onDeliveryResult);
  }

  const account = resolveFeishuAccount({ cfg, accountId });
  const renderMode = account.config?.renderMode ?? "auto";

  const useCard =
    (renderMode === "card" || (renderMode === "auto" && shouldUseFeishuCard(text))) &&
    withinCardTableLimit(text);

  const tableMode = resolveMarkdownTableMode({ cfg, channel: "feishu" });
  const normalizedText = useCard
    ? text
    : materializeFeishuPostMarkdownSoftBreaks(convertMarkdownTables(text, tableMode));

  const postLimit = resolveTextChunkLimit(cfg, "feishu", accountId, {
    fallbackLimit: FEISHU_TEXT_CHUNK_LIMIT,
  });
  const chunkOptions = {
    text: normalizedText,
    limit: postLimit,
    mode: resolveChunkMode(cfg, "feishu", accountId),
  };
  const subChunks = useCard
    ? chunkFeishuCardMarkdown({ ...chunkOptions, header: params.header })
    : chunkFeishuPostMarkdown(chunkOptions);
  const results: Awaited<ReturnType<typeof sendMessageFeishu>>[] = [];
  const preserveThread = replyInThread === true;
  const nextReplyToMessageId = createReplyToFanout({
    replyToId: replyToMessageId,
    replyToIdSource: params.replyToIdSource,
    replyToMode: params.replyToMode ?? "first",
  });
  for (const [i, chunk] of (subChunks.length ? subChunks : [normalizedText]).entries()) {
    try {
      const sendParams = {
        cfg,
        to,
        text: chunk,
        accountId,
        replyToMessageId: preserveThread ? replyToMessageId : nextReplyToMessageId(),
        replyInThread: preserveThread ? true : i === 0 ? replyInThread : undefined,
      };
      const result = useCard
        ? await sendStructuredCardFeishu({ ...sendParams, header: params.header })
        : await sendMessageFeishu({ ...sendParams, preparedPostText: true });
      results.push(result);
      await reportFeishuOutboundDelivery(result, onDeliveryResult);
    } catch (error) {
      throw partialFeishuSendError(error, results);
    }
  }
  return aggregateFeishuSendResult(results.at(-1)!, results);
}

async function sendFeishuFallbackPayload(params: {
  ctx: FeishuSendPayloadContext;
  payload: FeishuOutboundPayload;
  separateMediaAndText?: boolean;
}) {
  const propagateMediaUploadFailure = readFeishuPropagateMediaUploadFailure(params.payload);
  const mediaUrls = normalizeStringEntries(resolvePayloadMediaUrls(params.payload));
  const normalizedPayload = { ...params.payload, mediaUrls, mediaUrl: undefined };
  const ctx = { ...params.ctx, payload: normalizedPayload };
  const text = params.payload.text ?? "";
  const textChunks = text ? chunkFeishuMarkdown(text, FEISHU_TEXT_CHUNK_LIMIT) : [];
  const shouldSeparate =
    mediaUrls.length > 0 &&
    (propagateMediaUploadFailure || params.separateMediaAndText === true || textChunks.length > 1);
  if (!shouldSeparate) {
    const mediaEntries = collectNormalizedFeishuMediaEntries(params.payload, mediaUrls);
    let mediaEntryIndex = 0;
    return await sendTextMediaPayload({
      channel: "feishu",
      ctx,
      adapter: {
        ...feishuOutbound,
        sendMedia: async (sendCtx) => {
          const fileName = mediaEntries[mediaEntryIndex++]?.attachment?.name?.trim() || undefined;
          const { payload: _payload, ...rest } = sendCtx as typeof sendCtx & {
            payload?: FeishuOutboundPayload;
          };
          return await (feishuOutbound.sendMedia as FeishuOutboundSendMedia)({
            ...rest,
            filename: fileName,
            attachmentDisplayName: isFeishuAttachmentDisplayName(params.payload, fileName),
          });
        },
      },
    });
  }

  const nextReplyToId = createFeishuReplyFanout(ctx);
  const sendMedia: FeishuOutboundSendMedia | undefined = feishuOutbound.sendMedia;
  const sendText = feishuOutbound.sendText;
  if (!sendMedia || !sendText) {
    throw new Error("Feishu fallback delivery is not available.");
  }

  const mediaEntries = collectNormalizedFeishuMediaEntries(params.payload, mediaUrls);
  let lastResult: Awaited<ReturnType<typeof sendText>> | undefined;
  for (const { url: mediaUrl, attachment } of mediaEntries) {
    const fileName = attachment?.name?.trim() || undefined;
    lastResult = await sendMedia({
      ...ctx,
      text: "",
      mediaUrl,
      filename: fileName,
      attachmentDisplayName: isFeishuAttachmentDisplayName(params.payload, fileName),
      replyToId: nextReplyToId(),
      audioAsVoice: params.payload.audioAsVoice ?? ctx.audioAsVoice,
      ...(propagateMediaUploadFailure ? { propagateMediaUploadFailure: true } : {}),
    });
  }
  for (const chunk of textChunks) {
    lastResult = await sendText({
      ...ctx,
      text: chunk,
      replyToId: nextReplyToId(),
    });
  }
  return lastResult!;
}

async function sendFeishuTtsSupplementPayload(params: {
  ctx: FeishuSendPayloadContext;
  payload: FeishuOutboundPayload;
  supplement: NonNullable<ReturnType<typeof getReplyPayloadTtsSupplement>>;
  hasVisiblePresentationFallback?: boolean;
  sendVisiblePayload?: (
    replyToId: string | undefined,
  ) => ReturnType<NonNullable<ChannelOutboundAdapter["sendText"]>>;
}) {
  const sendMedia: FeishuOutboundSendMedia | undefined = feishuOutbound.sendMedia;
  const sendText = feishuOutbound.sendText;
  if (!sendMedia || !sendText) {
    throw new Error("Feishu TTS supplement delivery is not available.");
  }

  const nextReplyToId = createFeishuReplyFanout(params.ctx);
  const ctx = { ...params.ctx, payload: params.payload };
  let lastResult: Awaited<ReturnType<typeof sendText>> | undefined;

  if (params.sendVisiblePayload) {
    lastResult = await params.sendVisiblePayload(nextReplyToId());
    await ctx.onDeliveryResult?.(lastResult);
  } else if (
    params.hasVisiblePresentationFallback ||
    params.supplement.visibleTextAlreadyDelivered !== true
  ) {
    const text = params.payload.text?.trim() ? params.payload.text : params.supplement.spokenText;
    for (const chunk of chunkFeishuMarkdown(text, FEISHU_TEXT_CHUNK_LIMIT)) {
      lastResult = await sendText({
        ...ctx,
        text: chunk,
        replyToId: nextReplyToId(),
      });
    }
  }

  const ttsMediaEntries = collectNormalizedFeishuMediaEntries(
    params.payload,
    normalizeStringEntries(resolvePayloadMediaUrls(params.payload)),
  );
  for (const { url: mediaUrl, attachment } of ttsMediaEntries) {
    const fileName = attachment?.name?.trim() || undefined;
    lastResult = await sendMedia({
      ...ctx,
      text: "",
      mediaUrl,
      filename: fileName,
      attachmentDisplayName: isFeishuAttachmentDisplayName(params.payload, fileName),
      replyToId: nextReplyToId(),
      audioAsVoice: params.payload.audioAsVoice ?? ctx.audioAsVoice,
    });
  }
  return lastResult ?? { channel: "feishu", messageId: "" };
}

function withFeishuOutboundSendContext(adapter: ChannelOutboundAdapter): ChannelOutboundAdapter {
  const { sendText, sendMedia, sendPayload } = adapter;
  return {
    ...adapter,
    ...(sendText
      ? { sendText: async (ctx) => withFeishuSendContext(ctx, () => sendText(ctx)) }
      : {}),
    ...(sendMedia
      ? { sendMedia: async (ctx) => withFeishuSendContext(ctx, () => sendMedia(ctx)) }
      : {}),
    ...(sendPayload
      ? { sendPayload: async (ctx) => withFeishuSendContext(ctx, () => sendPayload(ctx)) }
      : {}),
  };
}

export const feishuOutbound: ChannelOutboundAdapter = withFeishuOutboundSendContext({
  deliveryMode: "direct",
  chunker: chunkFeishuMarkdown,
  chunkerMode: "markdown",
  textChunkLimit: FEISHU_TEXT_CHUNK_LIMIT,
  presentationCapabilities: FEISHU_PRESENTATION_CAPABILITIES,
  renderPresentation: renderFeishuPresentationPayload,
  sendPayload: async (ctx) => {
    const { payload, presentationFallback } = consumeFeishuPresentationFallbackMarker(ctx.payload);
    const ttsSupplement = getReplyPayloadTtsSupplement(payload);
    if (parseFeishuCommentTarget(ctx.to)) {
      const { presentation } = resolveFeishuRichReply(payload);
      const textCard = readNativeFeishuCardJson(payload.text);
      const fallbackSourceText = textCard ? undefined : payload.text;
      const { commentText: text, fallbackText } = buildFeishuPresentationFallback({
        text: fallbackSourceText,
        presentation,
        fallbackHasCommand:
          isRecord(payload.channelData?.feishu) &&
          payload.channelData.feishu.fallbackHasCommand === true,
      });
      const hasFallbackMedia = normalizeStringEntries(resolvePayloadMediaUrls(payload)).length > 0;
      if (
        !fallbackText.trim() &&
        !hasFallbackMedia &&
        (textCard || readNativeFeishuCard(payload))
      ) {
        throw new Error(
          "Feishu native cards cannot be sent to document comments without a text or media fallback.",
        );
      }
      const fallbackPayload = {
        ...payload,
        text,
        interactive: undefined,
        presentation: undefined,
        channelData:
          isRecord(payload.channelData?.feishu) &&
          payload.channelData.feishu[FEISHU_DIRECT_FILENAME_MARKER]
            ? {
                feishu: {
                  [FEISHU_DIRECT_FILENAME_MARKER]:
                    payload.channelData.feishu[FEISHU_DIRECT_FILENAME_MARKER],
                },
              }
            : undefined,
      };
      return await sendFeishuFallbackPayload({
        ctx,
        payload: fallbackPayload,
        separateMediaAndText: true,
      });
    }
    const card = buildFeishuPayloadCard({
      payload,
      text: ctx.text,
      identity: ctx.identity,
    });
    if (!card) {
      const { presentation } = resolveFeishuRichReply(payload);
      const fallbackPayload = presentation
        ? {
            ...payload,
            text: renderFeishuPresentationFallbackText(
              {
                text: readNativeFeishuCardJson(payload.text) ? undefined : payload.text,
                presentation,
              },
              "markdown",
            ),
            presentation: undefined,
            interactive: undefined,
          }
        : payload;
      if (ttsSupplement) {
        return await sendFeishuTtsSupplementPayload({
          ctx,
          payload: fallbackPayload,
          supplement: ttsSupplement,
          hasVisiblePresentationFallback:
            presentationFallback?.hasVisibleContent ??
            Boolean(renderFeishuPresentationFallbackText({ presentation }).trim()),
        });
      }
      return await sendFeishuFallbackPayload({
        ctx,
        payload: fallbackPayload,
        separateMediaAndText: presentationFallback !== undefined || presentation !== undefined,
      });
    }

    if (ttsSupplement) {
      return await sendFeishuTtsSupplementPayload({
        ctx,
        payload,
        supplement: ttsSupplement,
        sendVisiblePayload: async (replyToId) => {
          const { replyToMessageId, replyInThread } = resolveFeishuReplyMode({
            replyToId,
            threadId: ctx.threadId,
          });
          return attachChannelToResult(
            "feishu",
            toFeishuOutboundResult(
              await sendCardFeishu({
                cfg: ctx.cfg,
                to: ctx.to,
                card,
                replyToMessageId,
                replyInThread,
                accountId: ctx.accountId ?? undefined,
              }),
            ),
          );
        },
      });
    }

    const nextReplyToId = createFeishuReplyFanout(ctx);
    const nextReplyMode = () =>
      resolveFeishuReplyMode({
        replyToId: nextReplyToId(),
        threadId: ctx.threadId,
      });
    const mediaUrls = normalizeStringEntries(resolvePayloadMediaUrls(payload));
    const mediaEntries = collectNormalizedFeishuMediaEntries(payload, mediaUrls);
    return attachChannelToResult(
      "feishu",
      toFeishuOutboundResult(
        await sendPayloadMediaSequenceAndFinalize<
          SendMediaResult,
          Awaited<ReturnType<typeof sendCardFeishu>>
        >({
          text: payload.text ?? "",
          mediaUrls,
          onResult: async (deliveryResult) => {
            await ctx.onDeliveryResult?.(
              attachChannelToResult("feishu", toFeishuOutboundResult(deliveryResult)),
            );
          },
          send: async ({ mediaUrl, index }) => {
            const { replyToMessageId, replyInThread } = nextReplyMode();
            const fileName = mediaEntries[index]?.attachment?.name?.trim() || undefined;
            return await sendMediaFeishu({
              cfg: ctx.cfg,
              to: ctx.to,
              mediaUrl,
              ...(fileName
                ? {
                    fileName,
                    attachmentDisplayName: isFeishuAttachmentDisplayName(payload, fileName),
                  }
                : {}),
              accountId: ctx.accountId ?? undefined,
              mediaAccess: ctx.mediaAccess,
              mediaLocalRoots: ctx.mediaLocalRoots,
              mediaReadFile: ctx.mediaReadFile,
              replyToMessageId,
              replyInThread,
              ...(payload.audioAsVoice === true || ctx.audioAsVoice === true
                ? { audioAsVoice: true }
                : {}),
            });
          },
          finalize: async () => {
            const { replyToMessageId, replyInThread } = nextReplyMode();
            return await sendCardFeishu({
              cfg: ctx.cfg,
              to: ctx.to,
              card,
              replyToMessageId,
              replyInThread,
              accountId: ctx.accountId ?? undefined,
            });
          },
        }),
      ),
    );
  },
  ...createAttachedChannelResultAdapter({
    channel: "feishu",
    sendText: async (ctx) => {
      const { cfg, to, text, identity, onDeliveryResult } = ctx;
      const { replyToMessageId, replyInThread } = resolveFeishuReplyMode(ctx);
      const sendParams = {
        cfg,
        to,
        accountId: ctx.accountId ?? undefined,
        replyToMessageId,
        replyInThread,
      };
      const deliveryOptions = {
        replyToIdSource: ctx.replyToIdSource,
        replyToMode: ctx.replyToMode,
        onDeliveryResult,
      };
      const localImagePath = normalizePossibleLocalImagePath(text);
      if (localImagePath) {
        let mediaResult: Awaited<ReturnType<typeof sendMediaFeishu>>;
        try {
          mediaResult = await sendMediaFeishu({
            ...sendParams,
            mediaUrl: localImagePath,
            mediaAccess: ctx.mediaAccess,
            mediaLocalRoots: ctx.mediaLocalRoots,
            mediaReadFile: ctx.mediaReadFile,
          });
        } catch (err) {
          if (isChannelPartialDeliveryError(err)) {
            throw err;
          }
          console.error(`[feishu] local image path auto-send failed:`, err);
          return toFeishuOutboundResult(
            await sendOutboundText({
              ...sendParams,
              text: await buildFeishuMediaFallbackText({}),
              ...deliveryOptions,
            }),
          );
        }
        return toFeishuOutboundResult(
          await reportFeishuOutboundDelivery(mediaResult, onDeliveryResult),
        );
      }

      if (parseFeishuCommentTarget(to)) {
        return toFeishuOutboundResult(
          await sendOutboundText({
            ...sendParams,
            text,
            ...deliveryOptions,
          }),
        );
      }

      const card = readNativeFeishuCardJson(text);
      if (card) {
        assertFeishuCardWithinEnvelope(card);
        return toFeishuOutboundResult(
          await reportFeishuOutboundDelivery(
            await sendCardFeishu({
              ...sendParams,
              card: markRenderedFeishuCard(card),
            }),
            onDeliveryResult,
          ),
        );
      }

      const title = identity ? resolveFeishuIdentityHeaderTitle(identity) : undefined;
      return toFeishuOutboundResult(
        await sendOutboundText({
          ...sendParams,
          text,
          header: title ? { title, template: "blue" } : undefined,
          ...deliveryOptions,
        }),
      );
    },
    sendMedia: async (ctx: Parameters<FeishuOutboundSendMedia>[0]) => {
      const {
        cfg,
        to,
        text,
        mediaUrl,
        audioAsVoice,
        onDeliveryResult,
        threadId,
        mediaAccess,
        mediaLocalRoots,
        mediaReadFile,
        propagateMediaUploadFailure,
        filename: explicitFileName,
        attachmentDisplayName,
      } = ctx;
      const fileName = explicitFileName?.trim() || undefined;
      const sendParams = { cfg, to, accountId: ctx.accountId ?? undefined };
      const nextReplyToId = createFeishuReplyFanout(ctx);
      const nextReplyMode = () => {
        const { replyToMessageId, replyInThread } = resolveFeishuReplyMode({
          replyToId: nextReplyToId(),
          threadId,
        });
        return { replyToMessageId, replyInThread };
      };
      const deliveryOptions = {
        replyToIdSource: ctx.replyToIdSource,
        replyToMode: ctx.replyToMode,
        onDeliveryResult,
      };
      const sendText = (value: string, replyMode = nextReplyMode()) =>
        sendOutboundText({ ...sendParams, text: value, ...replyMode, ...deliveryOptions });
      if (parseFeishuCommentTarget(to)) {
        const commentText = mediaUrl?.trim()
          ? await buildFeishuMediaFallbackText({
              text,
              mediaUrl,
              mediaLinkStyle: "plain",
            })
          : (text?.trim() ?? "");
        return toFeishuOutboundResult(await sendText(commentText));
      }

      if (!mediaUrl) {
        return toFeishuOutboundResult(await sendText(text ?? ""));
      }

      const suppressTextForVoiceMedia = shouldSuppressFeishuTextForVoiceMedia({
        mediaUrl,
        audioAsVoice,
      });
      let captionResult: Awaited<ReturnType<typeof sendOutboundText>> | undefined;

      if (text?.trim() && !suppressTextForVoiceMedia) {
        captionResult = await sendText(text);
      }

      const results: FeishuReplyDeliverySource[] = captionResult ? [captionResult] : [];
      let mediaResult: Awaited<ReturnType<typeof sendMediaFeishu>>;
      const mediaReplyMode = nextReplyMode();
      try {
        mediaResult = await sendMediaFeishu({
          ...sendParams,
          mediaUrl,
          ...(fileName ? { fileName } : {}),
          ...(attachmentDisplayName ? { attachmentDisplayName } : {}),
          mediaAccess,
          mediaLocalRoots,
          mediaReadFile,
          ...mediaReplyMode,
          ...(audioAsVoice === true ? { audioAsVoice: true } : {}),
        });
      } catch (err) {
        if (isChannelPartialDeliveryError(err)) {
          throw partialFeishuSendError(err, results);
        }
        if (propagateMediaUploadFailure) {
          if (captionResult) {
            throw partialFeishuSendError(err, results);
          }
          throw new Error(
            `Feishu send could not deliver the requested media attachment: ${
              err instanceof Error ? err.message : String(err)
            }`,
            { cause: err },
          );
        }
        console.error(`[feishu] sendMediaFeishu failed:`, err);
        const fallbackText = await buildFeishuMediaFallbackText({
          text: captionResult ? undefined : text,
          mediaUrl,
        });
        try {
          const fallbackResult = await sendText(
            fallbackText,
            captionResult ? nextReplyMode() : mediaReplyMode,
          );
          return toFeishuOutboundResult(
            aggregateFeishuSendResult(fallbackResult, [...results, fallbackResult]),
          );
        } catch (error) {
          throw partialFeishuSendError(error, results);
        }
      }

      results.push(mediaResult);
      try {
        await reportFeishuOutboundDelivery(mediaResult, onDeliveryResult);
        if (mediaResult.voiceIntentDegradedToFile && text?.trim()) {
          results.push(await sendText(text));
        }
      } catch (error) {
        throw partialFeishuSendError(error, results);
      }
      return toFeishuOutboundResult(aggregateFeishuSendResult(mediaResult, results));
    },
  }),
});
