import { INGRESS_SESSION_RESTART_REQUIRED_REASON } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { buildTelegramThreadParams, resolveTelegramMessageThreadSpec } from "./bot/helpers.js";
import {
  isTelegramSpooledUpdateSenderAuthorized,
  readTelegramSpooledUpdateChat,
} from "./telegram-ingress-supersede-auth.js";

const TELEGRAM_SESSION_RESTART_REQUIRED_TEXT =
  "OpenClaw can't continue this conversation until its Gateway restarts. Restart it, then send your message again.";

type TelegramDeadLetterApi = {
  sendMessage: (chatId: number, text: string, other?: Record<string, unknown>) => Promise<unknown>;
};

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
  // A restart clears both the refusal and this memory.
  const notified = new Set<string>();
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
    if (notified.has(key)) {
      return;
    }
    // A restart notice is for whoever can act on it; other senders keep today's silence.
    const authorized = await isTelegramSpooledUpdateSenderAuthorized(update, {
      cfg: params.getConfig(),
      accountId: params.accountId,
      ...(params.botUsername ? { botUsername: params.botUsername } : {}),
    });
    if (!authorized) {
      params.onLog?.(
        `telegram ingress: restart-required notice suppressed for chat ${chat.chatId} (sender not command-authorized)`,
      );
      return;
    }
    signal.throwIfAborted();
    notified.add(key);
    try {
      await params.api.sendMessage(
        chat.chatId,
        TELEGRAM_SESSION_RESTART_REQUIRED_TEXT,
        threadParams,
      );
    } catch (error) {
      notified.delete(key);
      throw error;
    }
  };
}
