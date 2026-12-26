// Single-use agent buttons (richButtons). Stock Telegram removes the keyboard
// after an agent button press; that edit races a second tap, and a gateway
// restart between tap and edit can replay the press. With richButtons the press
// is claimed in persistent plugin state first, then the pressed row (a button
// row inside a rich message) or the whole keyboard is greyed out in place with
// native disabled buttons, the pressed one marked. Ephemeral messages are edited
// through the editEphemeralMessage* methods.
import type { Api } from "grammy";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  findTelegramRichButtonRow,
  greyOutTelegramKeyboard,
  greyOutTelegramRichButtonRow,
} from "./rich-button-rows.js";
import {
  claimTelegramButtonPress,
  resolveTelegramRichButtons,
  telegramButtonPressKey,
} from "./rich-buttons.js";

type CallbackMessageLike = {
  message_id: number;
  date?: number;
  chat: { id: number };
  ephemeral_message_id?: number;
  receiver_user?: { id: number };
  rich_message?: { blocks?: unknown[]; is_rtl?: boolean };
  reply_markup?: { inline_keyboard?: ReadonlyArray<ReadonlyArray<Record<string, unknown>>> };
};

/** "stock": feature off or not an agent button; "consumed": first press; "repeat": refuse. */
export type TelegramButtonPressOutcome = "stock" | "consumed" | "repeat";

export async function consumeTelegramButtonPress(params: {
  api: Api;
  cfg: OpenClawConfig;
  accountId?: string | null;
  callbackMessage: object;
  callbackData: string;
  senderId: string;
  callbackDataOnKeyboard: boolean;
}): Promise<TelegramButtonPressOutcome> {
  const message = params.callbackMessage as CallbackMessageLike;
  const richRow = params.callbackDataOnKeyboard
    ? undefined
    : findTelegramRichButtonRow(message.rich_message?.blocks, params.callbackData);
  // A rich row exists only if richButtons rendered it, so its presses stay single-use
  // even after the key is turned off; keyboards follow the key.
  if (
    !richRow &&
    !(
      params.callbackDataOnKeyboard &&
      resolveTelegramRichButtons({ cfg: params.cfg, accountId: params.accountId })
    )
  ) {
    return "stock";
  }
  const ephemeralId = message.ephemeral_message_id;
  const receiverId = message.receiver_user?.id;
  const ephemeral = typeof ephemeralId === "number" && typeof receiverId === "number";
  // Ephemeral ids can be reused once a message expires, so its send time joins the key.
  const messageKey = ephemeral
    ? `e${ephemeralId}@${message.date ?? 0}`
    : String(message.message_id);
  const key = telegramButtonPressKey({
    accountId: params.accountId,
    chatId: message.chat.id,
    messageKey,
    ...(richRow
      ? {
          rowCallbackData: richRow.buttons
            .map((button) => button.callback_data)
            .filter((data): data is string => typeof data === "string"),
        }
      : {}),
  });
  const claimed = await claimTelegramButtonPress(key, {
    pressedAt: Date.now(),
    senderId: params.senderId,
    callbackData: params.callbackData,
  });
  if (!claimed) {
    logVerbose(`telegram: refused repeat button press ${key} from ${params.senderId}`);
    return "repeat";
  }
  const target = ephemeral
    ? { chat_id: message.chat.id, receiver_user_id: receiverId, ephemeral_message_id: ephemeralId }
    : { chat_id: message.chat.id, message_id: message.message_id };
  try {
    if (richRow) {
      const blocks = greyOutTelegramRichButtonRow(
        message.rich_message?.blocks ?? [],
        richRow,
        params.callbackData,
      );
      if (blocks) {
        // SAFETY: received text blocks are wire-compatible with their Input* forms
        // (greyOutTelegramRichButtonRow refuses messages with any other block).
        const rich_message = {
          blocks,
          ...(message.rich_message?.is_rtl ? { is_rtl: true } : {}),
        } as never;
        if (ephemeral) {
          await params.api.raw.editEphemeralMessageText({ ...target, rich_message } as never);
        } else {
          await params.api.raw.editMessageText({ ...target, rich_message } as never);
        }
      }
    } else {
      const reply_markup = {
        inline_keyboard: greyOutTelegramKeyboard(
          message.reply_markup?.inline_keyboard ?? [],
          params.callbackData,
        ),
      } as never;
      if (ephemeral) {
        await params.api.raw.editEphemeralMessageReplyMarkup({ ...target, reply_markup } as never);
      } else {
        await params.api.raw.editMessageReplyMarkup({ ...target, reply_markup } as never);
      }
    }
  } catch (error) {
    // The claim already makes the press single-use; a failed edit only leaves the look.
    logVerbose(`telegram: could not grey out pressed buttons ${key}: ${String(error)}`);
  }
  return "consumed";
}
