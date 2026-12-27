import type { Api } from "grammy";
import {
  INGRESS_SESSION_RESTART_REQUIRED_REASON,
  resolveChannelMessageSourceReplyDeliveryMode,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { buildTelegramThreadParams, resolveTelegramMessageThreadSpec } from "./bot/helpers.js";
import {
  isTelegramSpooledUpdateSenderAuthorized,
  readTelegramSpooledUpdateChat,
} from "./telegram-ingress-supersede-auth.js";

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

// Gateway close clears the refusal, also when it restarts in the same process, so the record of
// who was told ends there too. Polling recovery replaces the ingress monitor, not the refusal.
const notifiedChatsByAccount = resolveGlobalMap<string, Set<string>>(
  Symbol.for("openclaw.telegram.restart-notices"),
  "close-and-restart",
);

/**
 * Tells an operator once per chat that its session needs a Gateway restart.
 * Ingress drops such an event instead of replaying it, so without this the
 * sender sees nothing. Other dead-letter reasons stay silent, as before.
 */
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
    if (failure.reason !== INGRESS_SESSION_RESTART_REQUIRED_REASON) {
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
    // A restart notice is for whoever can act on it; other senders keep today's silence.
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
    // A button tap answers the bot's own card. An ordinary message follows the chat's reply
    // visibility, which keeps explicit commands visible.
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
