import type { messagingApi } from "@line/bot-sdk";
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { createChannelMessageAdapterFromOutbound } from "openclaw/plugin-sdk/channel-outbound";
import {
  createAttachedChannelResultAdapter,
  createEmptyChannelResult,
} from "openclaw/plugin-sdk/channel-send-result";
import type { ChannelPlugin, OpenClawConfig } from "openclaw/plugin-sdk/core";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { resolveOutboundMediaAccess } from "openclaw/plugin-sdk/outbound-media";
import { resolveChunkMode } from "openclaw/plugin-sdk/reply-chunking";
import { resolveOutboundMediaUrls } from "openclaw/plugin-sdk/reply-payload";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { sanitizeAssistantVisibleText } from "openclaw/plugin-sdk/text-chunking";
import { resolveDefaultLineAccountId } from "./accounts.js";
import { normalizeLineMessagingTarget } from "./messaging-target.js";
import { buildLineMediaMessage } from "./outbound-media.js";
import { deliverLinePushBatches } from "./push-recovery.js";
import { buildLineQuickReplyFallbackMessages } from "./quick-reply-fallback.js";
import { applyLineQuoteToken, resolveLineQuoteToken } from "./quote-tokens.js";
import { claimLineReplyToken } from "./reply-tokens.js";
import {
  createLineQuickReply,
  LINE_PRESENTATION_CAPABILITIES,
  renderLineCard,
  renderLinePresentation,
} from "./rich-messages.js";
import { getLineRuntime } from "./runtime.js";
import { explainLineRefusal, lineReplyFailureAction } from "./send-retry.js";
import { LINE_TEXT_LIMIT, resolveLineTextLimit } from "./text-limit.js";
import type { LineChannelData, LineSendResult, ResolvedLineAccount } from "./types.js";

const loadLineOutboundRuntime = createLazyRuntimeModule(() => import("./outbound.runtime.js"));

export const lineOutboundAdapter: NonNullable<ChannelPlugin<ResolvedLineAccount>["outbound"]> = {
  deliveryMode: "direct",
  textChunkLimit: LINE_TEXT_LIMIT,
  resolveEffectiveTextChunkLimit: resolveLineTextLimit,
  sanitizeText: ({ text }) => sanitizeAssistantVisibleText(text),
  presentationCapabilities: LINE_PRESENTATION_CAPABILITIES,
  renderPresentation: ({ payload, presentation, sourcePresentation, ctx }) =>
    renderLinePresentation(payload, presentation, ctx.to, sourcePresentation),
  sendPayload: async ({
    to,
    payload,
    accountId,
    cfg,
    formatting,
    mediaAccess,
    mediaLocalRoots,
    mediaReadFile,
    replyToId,
    onDeliveryResult,
    assertDirectAdapterHandoff,
  }) => {
    const runtime = getLineRuntime();
    const outboundRuntime = await loadLineOutboundRuntime();
    const rawLineData = (payload.channelData?.line as LineChannelData | undefined) ?? {};
    const lineData =
      rawLineData.card && !rawLineData.flexMessage
        ? { ...rawLineData, flexMessage: renderLineCard(rawLineData.card) }
        : rawLineData;
    const authorize = assertDirectAdapterHandoff
      ? () => {
          assertDirectAdapterHandoff();
          return true;
        }
      : undefined;
    const sendOptions = {
      cfg,
      mediaAccess: resolveOutboundMediaAccess({ mediaAccess, mediaLocalRoots, mediaReadFile }),
      accountId: accountId ?? undefined,
      authorize,
      assertDirectAdapterHandoff,
    };

    const quickReplies = lineData.quickReplies ?? [];
    const quickReplyItems = lineData.quickReplyItems ?? [];
    const hasQuickReplies = quickReplies.length > 0 || quickReplyItems.length > 0;
    const quickReply = quickReplyItems.length
      ? createLineQuickReply(quickReplyItems)
      : quickReplies.length
        ? outboundRuntime.createQuickReplyItems(quickReplies)
        : undefined;

    const richMessages: messagingApi.Message[] = [];
    if (lineData.flexMessage) {
      richMessages.push(
        outboundRuntime.createFlexMessage(
          lineData.flexMessage.altText,
          lineData.flexMessage.contents as Parameters<typeof outboundRuntime.createFlexMessage>[1],
        ),
      );
    }
    if (lineData.templateMessage) {
      const template = outboundRuntime.buildTemplateMessageFromPayload(lineData.templateMessage);
      if (template) {
        richMessages.push(template);
      }
    }
    const location = lineData.location
      ? outboundRuntime.createLocationMessage(lineData.location)
      : undefined;
    if (location) {
      richMessages.push(location);
    }

    const mode = formatting?.chunkMode ?? resolveChunkMode(cfg, "line", accountId);
    const processed = payload.text ? outboundRuntime.processLineMessage(payload.text, mode) : [];
    const chunkLimit = resolveLineTextLimit({ cfg, accountId, formatting });

    const orderedMessages = processed.flatMap<messagingApi.FlexMessage | messagingApi.TextMessage>(
      (segment) => {
        if (segment.type === "flex") {
          return [segment.message];
        }
        return outboundRuntime
          .chunkLineText(segment, chunkLimit, runtime.channel.text.chunkText, mode)
          .map(({ pushText }) => ({ type: "text" as const, text: pushText }))
          .filter((message) => message.text.length > 0);
      },
    );
    const hasText = orderedMessages.some((message) => message.type === "text");
    const mediaUrls = resolveOutboundMediaUrls(payload);
    const mediaOptions = {
      ...sendOptions,
      textLimit: chunkLimit,
      mediaKind: lineData.mediaKind,
      previewImageUrl: lineData.previewImageUrl,
      durationMs: lineData.durationMs,
      trackingId: lineData.trackingId,
    };
    const mediaMessages: messagingApi.Message[] = [];
    let mediaError: Error | undefined;
    for (const url of mediaUrls) {
      const trimmed = url?.trim();
      if (trimmed) {
        try {
          mediaMessages.push(await buildLineMediaMessage(trimmed, mediaOptions, to));
        } catch (error) {
          mediaError ??=
            error instanceof Error
              ? error
              : new Error("LINE media preparation failed", { cause: error });
        }
      }
    }

    const messages =
      hasQuickReplies && hasText
        ? [...richMessages, ...mediaMessages, ...orderedMessages]
        : [...richMessages, ...orderedMessages, ...mediaMessages];
    if (quickReply) {
      if (messages.length === 0 && !mediaError) {
        messages.push(...buildLineQuickReplyFallbackMessages(quickReply, chunkLimit));
      }
      const last = messages.at(-1);
      if (last) {
        last.quickReply = quickReply;
      }
    }

    const quoteToken = resolveLineQuoteToken({ cfg, accountId, chatId: to, messageId: replyToId });
    if (mediaError && messages.length === 0) {
      throw mediaError;
    }
    let result: LineSendResult;
    try {
      result = await deliverLinePushBatches({
        textLimit: chunkLimit,
        messages: applyLineQuoteToken(messages, quoteToken, {
          chatId: to,
          media: mediaMessages,
          location,
        }),
        preparationError: mediaError,
        push: async (batch) => {
          const replyToken = claimLineReplyToken({
            accountId: accountId ?? resolveDefaultLineAccountId(cfg),
            chatId: to,
            messageId: lineData.answersMessageId,
          });
          if (replyToken) {
            try {
              const sent = await outboundRuntime.replyMessageLine(replyToken, batch, sendOptions);
              return { ...sent, chatId: normalizeLineMessagingTarget(to) ?? to };
            } catch (error) {
              if (lineReplyFailureAction(error) !== "push") {
                throw error;
              }
              logVerbose(`line: reply token failed, falling back to push: ${String(error)}`);
            }
          }
          return await outboundRuntime.pushMessagesLine(to, batch, sendOptions);
        },
        onAccepted: (accepted) =>
          onDeliveryResult?.(createEmptyChannelResult("line", { ...accepted })),
      });
    } catch (error) {
      if (isChannelPartialDeliveryError(error)) {
        throw error;
      }
      const refusal = await explainLineRefusal({ error, cfg, accountId });
      throw refusal.retryable !== undefined
        ? new PlatformMessageNotDispatchedError(refusal.reason, {
            cause: error,
            retryable: refusal.retryable,
          })
        : error;
    }
    return createEmptyChannelResult("line", { ...result });
  },
  ...createAttachedChannelResultAdapter({
    channel: "line",
    sendText: async (ctx) =>
      await lineOutboundAdapter.sendPayload!({
        ...ctx,
        payload: { text: ctx.text },
      }),
    sendMedia: async ({
      cfg,
      to,
      text,
      mediaUrl,
      mediaAccess,
      mediaLocalRoots,
      mediaReadFile,
      accountId,
      replyToId,
      assertDirectAdapterHandoff,
    }) =>
      await (
        await loadLineOutboundRuntime()
      ).pushMessageLine(to, text, {
        mediaUrl,
        cfg,
        mediaAccess: resolveOutboundMediaAccess({ mediaAccess, mediaLocalRoots, mediaReadFile }),
        accountId: accountId ?? undefined,
        assertDirectAdapterHandoff,
        authorize: assertDirectAdapterHandoff
          ? () => {
              assertDirectAdapterHandoff();
              return true;
            }
          : undefined,
        quoteToken: resolveLineQuoteToken({ cfg, accountId, chatId: to, messageId: replyToId }),
      }),
  }),
};

export const lineMessageAdapter = createChannelMessageAdapterFromOutbound<OpenClawConfig>({
  id: "line",
  capabilities: {
    text: true,
    media: true,
    replyTo: true,
    messageSendingHooks: true,
  },
  outbound: {
    sendText: (ctx) =>
      lineOutboundAdapter.sendPayload!({
        ...ctx,
        payload: { text: ctx.text },
      }),
    sendMedia: (ctx) =>
      lineOutboundAdapter.sendPayload!({
        ...ctx,
        payload: { text: ctx.text, mediaUrl: ctx.mediaUrl },
      }),
  },
  receive: {
    defaultAckPolicy: "after_receive_record",
    supportedAckPolicies: ["after_receive_record"],
  },
});
