import type { Api } from "grammy";
import { resolveChannelMessageSourceReplyDeliveryMode } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { buildTelegramThreadParams, resolveTelegramMessageThreadSpec } from "./bot/helpers.js";
import {
  isTelegramSpooledUpdateSenderAuthorized,
  readTelegramSpooledUpdateChat,
} from "./telegram-ingress-supersede-auth.js";

const SESSION_RESTART_REQUIRED_REASON = "session-restart-required";
const NOTICE_SEND_TIMEOUT_MS = 15_000;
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
    const sendSignal = AbortSignal.any([
      AbortSignal.timeout(NOTICE_SEND_TIMEOUT_MS),
      ...(params.abortSignal ? [params.abortSignal] : []),
    ]);
    void racePromiseWithAbortSignal(
      () =>
        params.api.sendMessage(
          chat.chatId,
          TELEGRAM_SESSION_RESTART_REQUIRED_TEXT,
          threadParams,
          // grammY types a legacy AbortSignal; its client reads only `aborted` and the abort event.
          // SAFETY: a standard AbortSignal provides both.
          sendSignal as TelegramApiSignal,
        ),
      sendSignal,
    ).catch((error: unknown) => {
      notifiedChats.delete(key);
      params.onLog?.(
        `telegram ingress: restart-required notice failed for chat ${chat.chatId}: ${formatErrorMessage(error)}`,
      );
    });
  };
}
