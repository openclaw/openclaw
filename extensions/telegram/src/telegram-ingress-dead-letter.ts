import type { Api } from "grammy";
import { resolveChannelMessageSourceReplyDeliveryMode } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import {
  buildTelegramThreadParams,
  resolveTelegramForumFlag,
  resolveTelegramMessageThreadSpec,
} from "./bot/helpers.js";
import type { TelegramChatDetails } from "./bot/types.js";
import { TELEGRAM_SESSION_RESTART_REQUIRED_REASON } from "./telegram-ingress-non-retryable.js";
import {
  isTelegramSpooledUpdateSenderAuthorized,
  readTelegramSpooledUpdateChat,
} from "./telegram-ingress-supersede-auth.js";

const NOTICE_TIMEOUT_MS = 15_000;
const TELEGRAM_SESSION_RESTART_REQUIRED_TEXT =
  "OpenClaw can't continue this conversation until its Gateway restarts. Restart it, then send your message again.";

type TelegramApiSignal = Parameters<Api["sendMessage"]>[3];

export type TelegramDeadLetterApi = {
  getChat: (chatId: number | string, signal?: TelegramApiSignal) => Promise<TelegramChatDetails>;
  sendMessage: (
    chatId: number,
    text: string,
    other?: Record<string, unknown>,
    signal?: TelegramApiSignal,
  ) => Promise<unknown>;
};

const notifiedChatsByAccount = resolveGlobalMap<string, Set<string>>(
  Symbol.for("openclaw.telegram.restart-notices"),
  "close-and-restart",
);

export function createTelegramDeadLetterNotice(params: {
  api: TelegramDeadLetterApi;
  accountId: string;
  botUsername?: string;
  getConfig: () => OpenClawConfig;
  onLog?: (message: string) => void;
  abortSignal?: AbortSignal;
}) {
  let notified = notifiedChatsByAccount.get(params.accountId);
  if (!notified) {
    notified = new Set<string>();
    notifiedChatsByAccount.set(params.accountId, notified);
  }
  const notifiedChats = notified;
  return (update: unknown, failure: { reason: string }): void => {
    const chat =
      failure.reason === TELEGRAM_SESSION_RESTART_REQUIRED_REASON
        ? readTelegramSpooledUpdateChat(update)
        : null;
    if (!chat) {
      return;
    }
    const signal = AbortSignal.any([
      AbortSignal.timeout(NOTICE_TIMEOUT_MS),
      ...(params.abortSignal ? [params.abortSignal] : []),
    ]);
    // grammY types a legacy AbortSignal; its client reads only `aborted` and the abort event.
    // SAFETY: a standard AbortSignal provides both.
    const apiSignal = signal as TelegramApiSignal;
    let claimedKey: string | undefined;
    const notify = async () => {
      const isForum = await resolveTelegramForumFlag({
        chatId: chat.chatId,
        chatType: chat.message.chat.type,
        isGroup: chat.chatType === "group",
        isForum: chat.message.chat.is_forum,
        isTopicMessage: chat.message.is_topic_message,
        getChat: (chatId) => params.api.getChat(chatId, apiSignal),
      });
      signal.throwIfAborted();
      const threadParams = buildTelegramThreadParams(
        resolveTelegramMessageThreadSpec(chat.message, isForum),
      );
      const key = `${chat.chatId}:${JSON.stringify(threadParams ?? {})}`;
      if (notifiedChats.has(key)) {
        return;
      }
      const cfg = params.getConfig();
      const authorized = await isTelegramSpooledUpdateSenderAuthorized(update, {
        cfg,
        accountId: params.accountId,
        isForum,
        ...(params.botUsername ? { botUsername: params.botUsername } : {}),
      });
      if (!authorized) {
        params.onLog?.(
          `telegram ingress: restart-required notice suppressed for chat ${chat.chatId} (sender not command-authorized)`,
        );
        return;
      }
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
      if (notifiedChats.has(key)) {
        return;
      }
      notifiedChats.add(key);
      claimedKey = key;
      await params.api.sendMessage(
        chat.chatId,
        TELEGRAM_SESSION_RESTART_REQUIRED_TEXT,
        threadParams,
        apiSignal,
      );
    };
    void racePromiseWithAbortSignal(notify, signal).catch((error: unknown) => {
      if (claimedKey) {
        notifiedChats.delete(claimedKey);
      }
      params.onLog?.(
        `telegram ingress: restart-required notice failed for chat ${chat.chatId}: ${formatErrorMessage(error)}`,
      );
    });
  };
}
