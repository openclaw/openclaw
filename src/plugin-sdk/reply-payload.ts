import { normalizeLowercaseStringOrEmpty } from "../../packages/normalization-core/src/string-coerce.js";
import {
  getReplyPayloadMetadata,
  hasReplyPayloadSpeechContent,
} from "../auto-reply/reply-payload.js";
import type { ReplyPayload as InternalReplyPayload } from "../auto-reply/reply-payload.js";
import type { ChannelOutboundAdapter } from "../channels/plugins/outbound.types.js";
import { normalizeOutboundReplyPayloadCore as normalizeCoreOutboundReplyPayload } from "../infra/outbound/reply-payload-normalize.js";
import {
  countOutboundMedia,
  hasOutboundMedia,
  hasOutboundText,
  resolveOutboundMediaUrls,
  resolveSendableOutboundReplyParts,
} from "../infra/outbound/reply-payload-parts.js";
import { createReplyToFanout } from "../infra/outbound/reply-policy.js";
import { hasReplyPayloadContent } from "../interactive/payload.js";
import {
  projectMediaFacts,
  type MediaFact,
  type MediaFactLegacyProjection,
} from "../media/media-facts.js";

/** Input media item used by channel outbound payload builders. */
export type MediaPayloadInput = Required<Pick<MediaFact, "path">> & Pick<MediaFact, "contentType">;
/** @deprecated Inbound contexts use `media`; outbound replies use `ReplyPayload.mediaUrl(s)`. */
export type MediaPayload = Omit<MediaFactLegacyProjection, "MediaTranscribedIndexes">;
/** @deprecated Inbound contexts use `media`; outbound replies use `ReplyPayload.mediaUrl(s)`. */
export function buildMediaPayload(
  mediaList: MediaPayloadInput[],
  opts?: { preserveMediaTypeCardinality?: boolean },
): MediaPayload {
  const projected = projectMediaFacts(mediaList, "compact");
  return opts?.preserveMediaTypeCardinality
    ? {
        ...projected,
        MediaTypes: mediaList.map((entry) => entry.contentType ?? ""),
      }
    : projected;
}
/** Plugin-facing reply payload without core-only trusted local media internals. */
export type ReplyPayload = Omit<InternalReplyPayload, "trustedLocalMedia">;

export function hasReplyPayloadFinalDeliveryCapture(payload: ReplyPayload): boolean {
  return getReplyPayloadMetadata(payload)?.finalDeliveryCapture !== undefined;
}

export type AskUserQuestionOptionIndices = ReadonlyMap<string, ReadonlyMap<string, number>>;

export function resolveAskUserQuestionOptionIndices(
  payload: Pick<ReplyPayload, "channelData">,
): AskUserQuestionOptionIndices | undefined {
  const askUser = payload.channelData?.askUser;
  if (!askUser || typeof askUser !== "object" || Array.isArray(askUser)) {
    return undefined;
  }
  // SAFETY: channelData.askUser is an internal record after the object and array checks above.
  const { questionId, optionValues } = askUser as {
    questionId?: unknown;
    optionValues?: unknown;
  };
  if (
    typeof questionId !== "string" ||
    !questionId ||
    !Array.isArray(optionValues) ||
    optionValues.length < 2 ||
    optionValues.length > 4
  ) {
    return undefined;
  }

  const optionIndices = new Map<string, number>();
  for (const [optionIndex, optionValue] of optionValues.entries()) {
    if (typeof optionValue !== "string") {
      return undefined;
    }
    const normalizedOptionValue = optionValue.trim().toLowerCase();
    if (!normalizedOptionValue || optionIndices.has(normalizedOptionValue)) {
      return undefined;
    }
    optionIndices.set(normalizedOptionValue, optionIndex);
  }
  return new Map([[questionId, optionIndices]]);
}

export function resolveAskUserQuestionOptionIndex(params: {
  questionOptionIndices?: AskUserQuestionOptionIndices;
  questionId: string;
  optionValue: string;
}): number | undefined {
  return params.questionOptionIndices
    ?.get(params.questionId)
    ?.get(params.optionValue.trim().toLowerCase());
}
export type { ReplyMediaFailure, ReplyPayloadTtsSupplement } from "../auto-reply/reply-payload.js";
export {
  appendReplyMediaFailures,
  buildTtsSupplementMediaPayload,
  copyReplyPayloadMetadata,
  FAST_MODE_AUTO_PROGRESS_KIND,
  getReplyPayloadTtsSupplement,
  isFastModeAutoProgressPayload,
  isHostNoticePayload,
  isReplyPayloadNonTerminalToolErrorWarning,
  isReplyPayloadTerminalContent,
  isReplyPayloadTtsSupplement,
  markReplyPayloadAsTtsSupplement,
  stripReplyPayloadResponsePrefix,
} from "../auto-reply/reply-payload.js";

export type OutboundReplyPayload = {
  text?: string;
  fallbackText?: {
    text: string;
    replacesPayloadIndex?: number;
  };
  mediaUrls?: string[];
  mediaUrl?: string;
  presentation?: InternalReplyPayload["presentation"];
  /**
   * @deprecated Use presentation. Runtime support remains for legacy producers.
   */
  interactive?: InternalReplyPayload["interactive"];
  channelData?: InternalReplyPayload["channelData"];
  sensitiveMedia?: boolean;
  replyToId?: string;
  location?: InternalReplyPayload["location"];
  videoAsNote?: boolean;
};

export type ReasoningReplyPayload = {
  text?: string;
  isReasoning?: boolean;
  isCommentary?: boolean;
};

export type { SendableOutboundReplyParts } from "../infra/outbound/reply-payload-parts.js";
export {
  countOutboundMedia,
  hasOutboundMedia,
  hasOutboundText,
  resolveOutboundMediaUrls,
  resolveSendableOutboundReplyParts,
};

type SendPayloadContext = Parameters<NonNullable<ChannelOutboundAdapter["sendPayload"]>>[0];
type SendPayloadResult = Awaited<ReturnType<NonNullable<ChannelOutboundAdapter["sendPayload"]>>>;
type SendPayloadAdapter = Pick<
  ChannelOutboundAdapter,
  "sendMedia" | "sendText" | "chunker" | "textChunkLimit"
>;

const REASONING_PREFIX_RE = /^(?:reasoning:|thinking\.{0,3}(?=\s*(?:>\s*)?_))/u;

function trimLeadingMarkdownQuoteMarkers(text: string): string {
  let candidate = text.trimStart();
  while (candidate.startsWith(">")) {
    candidate = candidate.replace(/^(?:>[ \t]?)+/, "").trimStart();
  }
  return candidate;
}

export function isReasoningReplyPayload(payload: ReasoningReplyPayload): boolean {
  if (payload.isReasoning === true) {
    return true;
  }
  const text = payload.text;
  if (typeof text !== "string") {
    return false;
  }
  const normalized = normalizeLowercaseStringOrEmpty(text.trimStart());
  if (REASONING_PREFIX_RE.test(normalized)) {
    return true;
  }
  const unquoted = normalizeLowercaseStringOrEmpty(trimLeadingMarkdownQuoteMarkers(text));
  return REASONING_PREFIX_RE.test(unquoted);
}

export function normalizeOutboundReplyPayload(
  payload: Record<string, unknown>,
): OutboundReplyPayload {
  return normalizeCoreOutboundReplyPayload(payload);
}

export function createNormalizedOutboundDeliverer(
  handler: (payload: OutboundReplyPayload) => Promise<void>,
): (payload: unknown) => Promise<void> {
  return async (payload: unknown) => {
    const normalized =
      payload && typeof payload === "object"
        ? normalizeOutboundReplyPayload(payload as Record<string, unknown>)
        : {};
    await handler(normalized);
  };
}

export function resolvePayloadMediaUrls(payload: SendPayloadContext["payload"]): string[] {
  return resolveOutboundMediaUrls(payload);
}

export function hasOutboundReplyContent(
  payload: {
    text?: string;
    mediaUrls?: string[];
    mediaUrl?: string;
    presentation?: unknown;
    interactive?: unknown;
    channelData?: unknown;
  },
  options?: { trimText?: boolean },
): boolean {
  return (
    hasReplyPayloadContent(payload, { trimText: options?.trimText }) ||
    hasReplyPayloadSpeechContent(payload)
  );
}

export function resolveTextChunksWithFallback(text: string, chunks: readonly string[]): string[] {
  if (chunks.length > 0) {
    return [...chunks];
  }
  if (!text) {
    return [];
  }
  return [text];
}

export async function sendPayloadWithChunkedTextAndMedia<
  TContext extends { payload: object },
  TResult,
>(params: {
  ctx: TContext;
  textChunkLimit?: number;
  chunker?: ((text: string, limit: number) => string[]) | null;
  sendText: (ctx: TContext & { text: string }) => Promise<TResult>;
  sendMedia: (ctx: TContext & { text: string; mediaUrl: string }) => Promise<TResult>;
  emptyResult: TResult;
  onResult?: (result: TResult) => Promise<void> | void;
}): Promise<TResult> {
  const payload = params.ctx.payload as { text?: string; mediaUrls?: string[]; mediaUrl?: string };
  const text = payload.text ?? "";
  const urls = resolveOutboundMediaUrls(payload);
  if (!text && urls.length === 0) {
    return params.emptyResult;
  }
  if (urls.length > 0) {
    // Caption-limited transports get text only on the first media item; the
    // final result still represents the last platform send.
    return (
      (await sendPayloadMediaSequence({
        text,
        mediaUrls: urls,
        send: ({ text: caption, mediaUrl }) =>
          params.sendMedia({
            ...params.ctx,
            text: caption,
            mediaUrl,
          }),
        onResult: params.onResult,
      })) ?? params.emptyResult
    );
  }
  const limit = params.textChunkLimit;
  const chunkedText = limit && params.chunker ? params.chunker(text, limit) : [text];
  return (await sendPayloadTextChunkSequence({
    chunks: resolveTextChunksWithFallback(text, chunkedText),
    send: ({ text: chunk }) => params.sendText({ ...params.ctx, text: chunk }),
    onResult: (result) => params.onResult?.(result),
  }))!;
}

export async function sendPayloadMediaSequence<TResult>(params: {
  text: string;
  mediaUrls: readonly string[];
  send: (input: {
    text: string;
    mediaUrl: string;
    index: number;
    isFirst: boolean;
  }) => Promise<TResult>;
  onResult?: (result: TResult) => Promise<void> | void;
}): Promise<TResult | undefined> {
  let lastResult: TResult | undefined;
  let hasSent = false;
  for (let i = 0; i < params.mediaUrls.length; i += 1) {
    const mediaUrl = params.mediaUrls[i];
    if (!mediaUrl) {
      continue;
    }
    const isFirst = !hasSent;
    lastResult = await params.send({
      text: isFirst ? params.text : "",
      mediaUrl,
      index: i,
      isFirst,
    });
    hasSent = true;
    await params.onResult?.(lastResult);
  }
  return lastResult;
}

export async function sendPayloadTextChunkSequence<TResult>(params: {
  chunks: readonly string[];
  send: (input: { text: string; index: number; isFirst: boolean }) => Promise<TResult>;
  onResult?: (result: TResult) => Promise<void> | void;
}): Promise<TResult | undefined> {
  let lastResult: TResult | undefined;
  for (let index = 0; index < params.chunks.length; index += 1) {
    lastResult = await params.send({
      text: params.chunks[index]!,
      index,
      isFirst: index === 0,
    });
    await params.onResult?.(lastResult);
  }
  return lastResult;
}

export async function sendPayloadMediaSequenceOrFallback<TResult>(params: {
  text: string;
  mediaUrls: readonly string[];
  send: (input: {
    text: string;
    mediaUrl: string;
    index: number;
    isFirst: boolean;
  }) => Promise<TResult>;
  onResult?: (result: TResult) => Promise<void> | void;
  fallbackResult: TResult;
  sendNoMedia?: () => Promise<TResult>;
}): Promise<TResult> {
  let hasSent = false;
  let lastResult = params.fallbackResult;
  await sendPayloadMediaSequence({
    ...params,
    send: async (input) => {
      const result = await params.send(input);
      hasSent = true;
      lastResult = result;
      return result;
    },
  });
  if (hasSent) {
    return lastResult;
  }
  return params.sendNoMedia ? await params.sendNoMedia() : params.fallbackResult;
}

export async function sendPayloadMediaSequenceAndFinalize<TMediaResult, TResult>(params: {
  text: string;
  mediaUrls: readonly string[];
  send: (input: {
    text: string;
    mediaUrl: string;
    index: number;
    isFirst: boolean;
  }) => Promise<TMediaResult>;
  onResult?: (result: TMediaResult) => Promise<void> | void;
  finalize: () => Promise<TResult>;
}): Promise<TResult> {
  if (params.mediaUrls.length > 0) {
    await sendPayloadMediaSequence(params);
  }
  return await params.finalize();
}

export async function sendTextMediaPayload(params: {
  channel: string;
  ctx: SendPayloadContext;
  adapter: SendPayloadAdapter;
}): Promise<SendPayloadResult> {
  const text = params.ctx.payload.text ?? "";
  const urls = resolvePayloadMediaUrls(params.ctx.payload);
  if (!text && urls.length === 0) {
    return { channel: params.channel, messageId: "" };
  }
  const nextReplyToId = createReplyToFanout(params.ctx);
  const sendAndReport = async (
    send: (
      onDeliveryResult: NonNullable<SendPayloadContext["onDeliveryResult"]>,
    ) => Promise<SendPayloadResult>,
  ) => {
    let childReported = false;
    const result = await send(async (deliveryResult) => {
      childReported = true;
      await params.ctx.onDeliveryResult?.(deliveryResult);
    });
    if (!childReported) {
      await params.ctx.onDeliveryResult?.(result);
    }
    return result;
  };
  if (urls.length > 0) {
    const audioAsVoice = params.ctx.payload.audioAsVoice ?? params.ctx.audioAsVoice;
    return (await sendPayloadMediaSequence({
      text,
      mediaUrls: urls,
      send: ({ text: textLocal, mediaUrl }) =>
        sendAndReport((onDeliveryResult) =>
          params.adapter.sendMedia!({
            ...params.ctx,
            text: textLocal,
            mediaUrl,
            ...(audioAsVoice === undefined ? {} : { audioAsVoice }),
            replyToId: nextReplyToId(),
            onDeliveryResult,
          }),
        ),
    }))!;
  }
  const limit = params.adapter.textChunkLimit;
  const chunkedText =
    limit && params.adapter.chunker
      ? params.adapter.chunker(text, limit, { formatting: params.ctx.formatting })
      : [text];
  return (await sendPayloadTextChunkSequence({
    chunks: resolveTextChunksWithFallback(text, chunkedText),
    send: ({ text: chunk }) =>
      sendAndReport((onDeliveryResult) =>
        params.adapter.sendText!({
          ...params.ctx,
          text: chunk,
          replyToId: nextReplyToId(),
          onDeliveryResult,
        }),
      ),
  }))!;
}

export function isNumericTargetId(raw: string): boolean {
  return /^\d{3,}$/.test(raw.trim());
}

export function formatTextWithAttachmentLinks(
  text: string | undefined,
  mediaUrls: string[],
): string {
  const trimmedText = text?.trim() ?? "";
  const mediaBlock = mediaUrls.map((url) => `Attachment: ${url}`).join("\n");
  return [trimmedText, mediaBlock].filter(Boolean).join("\n\n");
}

export async function sendMediaWithLeadingCaption(params: {
  mediaUrls: string[];
  caption: string;
  send: (payload: { mediaUrl: string; caption?: string }) => Promise<void>;
  onError?: (params: {
    error: unknown;
    mediaUrl: string;
    caption?: string;
    index: number;
    isFirst: boolean;
  }) => Promise<void> | void;
}): Promise<boolean> {
  if (params.mediaUrls.length === 0) {
    return false;
  }

  for (const [index, mediaUrl] of params.mediaUrls.entries()) {
    const isFirst = index === 0;
    const caption = isFirst ? params.caption : undefined;
    try {
      await params.send({ mediaUrl, caption });
    } catch (error) {
      if (params.onError) {
        await params.onError({
          error,
          mediaUrl,
          caption,
          index,
          isFirst,
        });
        continue;
      }
      throw error;
    }
  }
  return true;
}

export async function deliverTextOrMediaReply(params: {
  payload: OutboundReplyPayload;
  text: string;
  chunkText?: (text: string) => readonly string[];
  sendText: (text: string) => Promise<void>;
  sendMedia: (payload: { mediaUrl: string; caption?: string }) => Promise<void>;
  onMediaError?: (params: {
    error: unknown;
    mediaUrl: string;
    caption?: string;
    index: number;
    isFirst: boolean;
  }) => Promise<void> | void;
}): Promise<"empty" | "text" | "media"> {
  const { mediaUrls } = resolveSendableOutboundReplyParts(params.payload, {
    text: params.text,
  });
  const sentMedia = await sendMediaWithLeadingCaption({
    mediaUrls,
    caption: params.text,
    send: params.sendMedia,
    onError: params.onMediaError,
  });
  if (sentMedia) {
    return "media";
  }
  if (!params.text) {
    return "empty";
  }
  const chunks = resolveTextChunksWithFallback(
    params.text.trim() ? params.text : "",
    params.chunkText ? params.chunkText(params.text) : [params.text],
  ).filter(Boolean);
  if (chunks.length === 0) {
    return "empty";
  }
  await sendPayloadTextChunkSequence({
    chunks,
    send: ({ text: chunk }) => params.sendText(chunk),
  });
  return "text";
}

export async function deliverFormattedTextWithAttachments(params: {
  payload: OutboundReplyPayload;
  send: (params: { text: string; replyToId?: string }) => Promise<void>;
}): Promise<boolean> {
  const text = formatTextWithAttachmentLinks(
    params.payload.text,
    resolveOutboundMediaUrls(params.payload),
  );
  if (!text) {
    return false;
  }
  await params.send({
    text,
    replyToId: params.payload.replyToId,
  });
  return true;
}
