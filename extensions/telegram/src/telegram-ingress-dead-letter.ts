import type { Api } from "grammy";
import { resolveChannelMessageSourceReplyDeliveryMode } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { buildTelegramThreadParams, resolveTelegramMessageThreadSpec } from "./bot/helpers.js";
import {
  isTelegramSpooledUpdateSenderAuthorized,
  readTelegramSpooledUpdateChat,
} from "./telegram-ingress-supersede-auth.js";

// The shared ingress retry policy reports this dead-letter reason.
const SESSION_RESTART_REQUIRED_REASON = "session-restart-required";
const TELEGRAM_SESSION_RESTART_REQUIRED_TEXT =
  "OpenClaw can't continue this conversation until its Gateway restarts. Restart it, then send your message again.";

type TelegramApiSignal = Parameters<Api["sendMessage"]>[3];

type TelegramDeadLetterApi = {
  sendMessage: (
    chatId: number,
    text: string,
    other?: Record<string, unknown>,
    signal?: TelegramApiSignal,
  ) => Promise<unknown>;
};

// Lives as long as the refusal: cleared by Gateway close, kept when polling recovery replaces
// the ingress monitor.
const notifiedChatsByAccount = resolveGlobalMap<string, Set<string>>(
  Symbol.for("openclaw.telegram.restart-notices"),
  "close-and-restart",
);

/** Tells an operator once per chat that its session needs a Gateway restart. */
export function createTelegramDeadLetterNotice(params: {
  api: TelegramDeadLetterApi;
  accountId: string;
  botUsername?: string;
  getConfig: () => OpenClawConfig;
  onLog?: (message: string) => void;
}) {
  let notified = notifiedChatsByAccount.get(params.accountId);
  if (!notified) {
    notified = new Set<string>();
    notifiedChatsByAccount.set(params.accountId, notified);
  }
  const notifiedChats = notified;
  return async (
    update: unknown,
    failure: { reason: string },
    signal: AbortSignal,
  ): Promise<void> => {
    if (failure.reason !== SESSION_RESTART_REQUIRED_REASON) {
      return;
    }
    const chat = readTelegramSpooledUpdateChat(update);
    if (!chat) {
      return;
    }
    const threadParams = buildTelegramThreadParams(resolveTelegramMessageThreadSpec(chat.message));
    const key = `${chat.chatId}:${JSON.stringify(threadParams ?? {})}`;
    if (notifiedChats.has(key)) {
      return;
    }
    const cfg = params.getConfig();
    const authorized = await isTelegramSpooledUpdateSenderAuthorized(update, {
      cfg,
      accountId: params.accountId,
      ...(params.botUsername ? { botUsername: params.botUsername } : {}),
    });
    if (!authorized) {
      params.onLog?.(
        `telegram ingress: restart-required notice suppressed for chat ${chat.chatId} (sender not command-authorized)`,
      );
      return;
    }
    // A button tap answers the bot's own card, so the chat's reply visibility doesn't apply.
    if (
      !chat.buttonTap &&
      resolveChannelMessageSourceReplyDeliveryMode({
        cfg,
        ctx: {
          ChatType: chat.chatType,
          Provider: "telegram",
          Surface: "telegram",
          CommandAuthorized: true,
          CommandBody: chat.message.text ?? chat.message.caption,
          ...(params.botUsername ? { BotUsername: params.botUsername } : {}),
        },
      }) !== "automatic"
    ) {
      params.onLog?.(
        `telegram ingress: restart-required notice suppressed for chat ${chat.chatId} (replies are message-tool only)`,
      );
      return;
    }
    signal.throwIfAborted();
    // Another lane may have told this chat while authorization was awaited.
    if (notifiedChats.has(key)) {
      return;
    }
    notifiedChats.add(key);
    try {
      // A send queued behind other calls can settle long after the deadline; the claim must not.
      await racePromiseWithAbortSignal(
        params.api.sendMessage(
          chat.chatId,
          TELEGRAM_SESSION_RESTART_REQUIRED_TEXT,
          threadParams,
          // grammY types a legacy AbortSignal; its client reads only `aborted` and the abort event.
          // SAFETY: the reporter's standard AbortSignal provides both.
          signal as TelegramApiSignal,
        ),
        signal,
      );
    } catch (error) {
      notifiedChats.delete(key);
      throw error;
    }
  };
}
