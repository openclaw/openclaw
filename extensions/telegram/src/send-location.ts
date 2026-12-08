import {
  formatLocationText,
  normalizeOutboundLocation,
  type OutboundLocation,
} from "openclaw/plugin-sdk/channel-inbound";
import { buildInlineKeyboard } from "./inline-keyboard.js";
import { withTelegramNativeQuoteFallback } from "./reply-parameters.js";
import {
  toAcceptedThreadScopedParams,
  withTelegramApiContext,
  type TelegramApiContext,
} from "./send-context.js";
import type { TelegramLocationSendOpts, TelegramSendResult } from "./send-message-types.js";
import {
  finalizeTelegramOutbound,
  prepareTelegramOutbound,
  resolveTelegramMessageEffectParams,
} from "./send-outbound.js";
import { resolveTelegramBotUserIdFromToken } from "./token-fingerprint.js";

type TelegramSendLocationParams = Parameters<TelegramApiContext["api"]["sendLocation"]>[3];
type TelegramSendVenueParams = Parameters<TelegramApiContext["api"]["sendVenue"]>[5];

/** Send a standalone location pin or named venue through Telegram's native payload. */
export async function sendLocationTelegram(
  to: string,
  input: OutboundLocation,
  opts: TelegramLocationSendOpts,
): Promise<TelegramSendResult> {
  return withTelegramApiContext(opts, async (context): Promise<TelegramSendResult> => {
    const location = normalizeOutboundLocation(input);
    if (!location) {
      throw new Error("Telegram location is required.");
    }
    const hasName = Boolean(location.name);
    if (hasName !== Boolean(location.address)) {
      throw new Error("Telegram venues require both location.name and location.address.");
    }

    const { account, api } = context;
    const botUserId = resolveTelegramBotUserIdFromToken(opts.token || account.token);
    const prepared = await prepareTelegramOutbound({
      to,
      context,
      opts,
      thread: {
        messageThreadId: opts.messageThreadId,
        replyToMessageId: opts.replyToMessageId,
        replyQuoteText: opts.quoteText,
        replyQuotePosition: opts.quotePosition,
        replyQuoteEntities: opts.quoteEntities,
        useReplyIdAsQuoteSource: true,
      },
    });
    const replyMarkup = buildInlineKeyboard(opts.buttons);
    const commonParams = {
      ...prepared.threadParams,
      ...resolveTelegramMessageEffectParams(prepared.chatId, opts.messageEffectId),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      ...(opts.silent === true ? { disable_notification: true } : {}),
    };
    const label = hasName ? "venue" : "location";
    const delivery = await withTelegramNativeQuoteFallback({
      label,
      requestParams: commonParams,
      request: async (effectiveParams, retryLabel) => {
        await opts.onPlatformSendDispatch?.();
        context.markSendRequestPhase();
        return await prepared.request(() => {
          opts.assertPlatformSendAuthorized?.();
          return hasName
            ? api.sendVenue(
                prepared.chatId,
                location.latitude,
                location.longitude,
                location.name ?? "",
                location.address ?? "",
                effectiveParams as TelegramSendVenueParams,
              )
            : api.sendLocation(prepared.chatId, location.latitude, location.longitude, {
                ...effectiveParams,
                ...(location.accuracy !== undefined
                  ? { horizontal_accuracy: location.accuracy }
                  : {}),
              } as TelegramSendLocationParams);
        }, retryLabel);
      },
    });
    const acceptedParams = toAcceptedThreadScopedParams(delivery.acceptedParams);
    return finalizeTelegramOutbound({
      context,
      prepared,
      result: delivery.result,
      resultContext: `${label} send`,
      ...(botUserId !== undefined ? { botUserId } : {}),
      text: formatLocationText(location),
      ...(acceptedParams?.message_thread_id !== undefined
        ? { messageThreadId: acceptedParams.message_thread_id }
        : {}),
      promptContextProjectionPlan: opts.promptContextProjectionPlan,
      onDeliveryResult: opts.onDeliveryResult,
    });
  });
}
