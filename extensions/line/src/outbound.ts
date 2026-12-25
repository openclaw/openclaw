import type { messagingApi } from "@line/bot-sdk";
import {
  createAcceptedChannelDeliveryResult,
  createChannelPartialDeliveryError,
  type ChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { createChannelMessageAdapterFromOutbound } from "openclaw/plugin-sdk/channel-outbound";
import {
  createAttachedChannelResultAdapter,
  createEmptyChannelResult,
} from "openclaw/plugin-sdk/channel-send-result";
import type { ChannelPlugin, OpenClawConfig } from "openclaw/plugin-sdk/core";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { resolveOutboundMediaAccess } from "openclaw/plugin-sdk/outbound-media";
import { resolveOutboundMediaUrls } from "openclaw/plugin-sdk/reply-payload";
import { sanitizeAssistantVisibleText } from "openclaw/plugin-sdk/text-chunking";
import { buildLineMediaMessage } from "./outbound-media.js";
import { getLinePushRecoveryMessages } from "./push-recovery.js";
import { buildLineQuickReplyFallbackText } from "./quick-reply-fallback.js";
import {
  applyLineQuoteToken,
  canCarryLineQuoteToken,
  reportLineQuoteCarrierMissing,
  resolveLineQuoteToken,
} from "./quote-tokens.js";
import {
  createLineQuickReply,
  LINE_PRESENTATION_CAPABILITIES,
  renderLineCard,
  renderLinePresentation,
} from "./rich-messages.js";
import { getLineRuntime } from "./runtime.js";
import { explainLineRefusal } from "./send-retry.js";
import type { LineChannelData, LineSendResult, ResolvedLineAccount } from "./types.js";

const loadLineOutboundRuntime = createLazyRuntimeModule(() => import("./outbound.runtime.js"));

export const lineOutboundAdapter: NonNullable<ChannelPlugin<ResolvedLineAccount>["outbound"]> = {
  deliveryMode: "direct",
  chunker: (text, limit) => getLineRuntime().channel.text.chunkMarkdownText(text, limit),
  textChunkLimit: 5000,
  sanitizeText: ({ text }) => sanitizeAssistantVisibleText(text),
  presentationCapabilities: LINE_PRESENTATION_CAPABILITIES,
  renderPresentation: ({ payload, presentation, sourcePresentation, ctx }) =>
    renderLinePresentation(payload, presentation, ctx.to, sourcePresentation),
  sendPayload: async ({
    to,
    payload,
    accountId,
    cfg,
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
    const quickReplyLabels = quickReplyItems.length
      ? quickReplyItems.map((item) => item.label)
      : quickReplies;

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
    if (lineData.location) {
      richMessages.push(outboundRuntime.createLocationMessage(lineData.location));
    }

    const processed = payload.text ? outboundRuntime.processLineMessage(payload.text) : [];

    const chunkLimit = runtime.channel.text.resolveTextChunkLimit(
      cfg,
      "line",
      accountId ?? undefined,
      {
        fallbackLimit: 5000,
      },
    );

    const orderedMessages = processed.flatMap<messagingApi.FlexMessage | messagingApi.TextMessage>(
      (segment) => {
        if (segment.type === "flex") {
          return [segment.message];
        }
        return outboundRuntime
          .chunkLineText(segment, chunkLimit, runtime.channel.text.chunkMarkdownText)
          .map(({ text, pushText }) => ({ type: "text" as const, text: pushText ?? text.trim() }))
          .filter((message) => message.text.length > 0);
      },
    );
    const hasText = orderedMessages.some((message) => message.type === "text");
    const mediaUrls = resolveOutboundMediaUrls(payload);
    const mediaOptions = {
      ...sendOptions,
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
        messages.push({ type: "text", text: buildLineQuickReplyFallbackText(quickReplyLabels) });
      }
      const last = messages.at(-1);
      if (last) {
        messages[messages.length - 1] = { ...last, quickReply };
      }
    }

    const quoteToken = resolveLineQuoteToken({ cfg, accountId, chatId: to, messageId: replyToId });
    if (quoteToken && messages.length > 0 && !messages.some(canCarryLineQuoteToken)) {
      reportLineQuoteCarrierMissing(to);
    }
    const acceptedResults: LineSendResult[] = [];
    const acceptedDelivery = (partial?: ChannelPartialDeliveryError["deliveryResult"]) => {
      const delivery = createAcceptedChannelDeliveryResult({
        results: acceptedResults,
        deliveryResults: partial ? [partial] : undefined,
      });
      delivery.receipt.parts = delivery.receipt.parts.map((part, index) => ({ ...part, index }));
      return delivery;
    };
    const sendBatches = async (
      pending: readonly messagingApi.Message[],
      allowRecovery: boolean,
    ): Promise<void> => {
      for (let i = 0; i < pending.length; i += 5) {
        const batch = pending.slice(i, i + 5);
        let result: LineSendResult;
        try {
          result = await outboundRuntime.pushMessagesLine(to, batch, sendOptions);
        } catch (error) {
          if (allowRecovery) {
            const recovery = getLinePushRecoveryMessages({
              error,
              failedBatch: batch,
              unattemptedTail: pending.slice(i + batch.length),
              quickReplyLabels,
            });
            if (recovery.length) {
              await sendBatches(recovery, false);
            }
          }
          const partial = isChannelPartialDeliveryError(error) ? error : undefined;
          if (acceptedResults.length) {
            throw createChannelPartialDeliveryError(partial?.cause ?? error, {
              ...partial?.deliveryResult,
              ...acceptedDelivery(partial?.deliveryResult),
            });
          }
          if (partial) {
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
        acceptedResults.push(result);
        try {
          await onDeliveryResult?.(createEmptyChannelResult("line", { ...result }));
        } catch (error) {
          throw createChannelPartialDeliveryError(error, acceptedDelivery());
        }
      }
    };
    await sendBatches(applyLineQuoteToken(messages, quoteToken), true);
    if (mediaError) {
      throw acceptedResults.length
        ? createChannelPartialDeliveryError(mediaError, acceptedDelivery())
        : mediaError;
    }
    const completedResult = acceptedResults.at(-1);
    if (!completedResult) {
      throw new Error("Message must be non-empty for LINE sends");
    }
    return createEmptyChannelResult("line", {
      ...completedResult,
      ...(acceptedResults.length > 1 ? { receipt: acceptedDelivery().receipt } : {}),
    });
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
