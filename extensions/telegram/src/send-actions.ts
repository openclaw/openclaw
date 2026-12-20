import { AbortController as TelegramAbortController } from "abort-controller";
import type { ReactionType, ReactionTypeEmoji } from "grammy/types";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import { buildTypingThreadParams } from "./bot/helpers.js";
import { isRecoverableTelegramNetworkError } from "./network-errors.js";
import {
  isTelegramMessageAlreadyDeletedError,
  isTelegramMessageDeleteNoopError,
  withTelegramApiContext,
  type TelegramApi,
} from "./send-context.js";
import type {
  TelegramApiCallOpts,
  TelegramMessageActionOpts,
  TelegramSendOpts,
} from "./send-message-types.js";
import { withTelegramMessageAction } from "./send-outbound.js";
import {
  resolveTelegramAllowedReactions,
  resolveTelegramReactionEmoji,
} from "./status-reaction-variants.js";
import { parseTelegramTarget } from "./targets.js";
import { resolveTelegramSendThreadSpec } from "./thread-spec.js";

type TelegramReactionOpts = Omit<TelegramMessageActionOpts, "notify"> &
  Pick<TelegramSendOpts, "onPlatformSendDispatch"> & { remove?: boolean };

type TelegramTypingOpts = Omit<TelegramApiCallOpts, "gatewayClientScopes"> &
  Pick<TelegramSendOpts, "messageThreadId" | "signal" | "assertPlatformSendAuthorized">;

export async function getTelegramAllowedReactions(
  chatId: string | number,
  opts: TelegramApiCallOpts,
): ReturnType<typeof resolveTelegramAllowedReactions> {
  return withTelegramApiContext(opts, (context) =>
    resolveTelegramAllowedReactions({
      chat: undefined,
      chatId,
      getChat: (targetChatId) => context.api.getChat(targetChatId),
    }),
  );
}

export async function sendTypingTelegram(
  to: string,
  opts: TelegramTypingOpts,
): Promise<{ ok: true }> {
  opts.signal?.throwIfAborted();
  opts.assertPlatformSendAuthorized?.();
  const target = parseTelegramTarget(to);
  if (target.directMessagesTopicId != null) {
    throw new Error("Telegram typing is not supported in channel Direct Messages chats.");
  }
  const targetThread = resolveTelegramSendThreadSpec({
    messageThreadId: target.messageThreadId,
    chatType: target.chatType,
  });
  const optionThread = resolveTelegramSendThreadSpec({
    messageThreadId: opts.messageThreadId,
    chatType: target.chatType,
  });
  const threadSpec = targetThread ?? optionThread;
  const apiAbort = opts.signal ? new TelegramAbortController() : undefined;
  const abort = () => apiAbort?.abort();
  if (opts.signal?.aborted) {
    abort();
  } else {
    opts.signal?.addEventListener("abort", abort, { once: true });
  }
  try {
    return await withTelegramMessageAction(
      to,
      undefined,
      opts,
      async ({ api, chatId, request }): Promise<{ ok: true }> => {
        const threadParams = buildTypingThreadParams(threadSpec?.id);
        const signalArgs: [Parameters<TelegramApi["sendChatAction"]>[3]?] = apiAbort
          ? [apiAbort.signal]
          : [];
        await request(
          () =>
            api.sendChatAction(
              chatId,
              "typing",
              threadParams as Parameters<TelegramApi["sendChatAction"]>[2],
              ...signalArgs,
            ),
          "typing",
        );
        return { ok: true };
      },
      isRecoverableTelegramNetworkError,
      "internal",
    );
  } finally {
    opts.signal?.removeEventListener("abort", abort);
  }
}

export async function reactMessageTelegram(
  chatIdInput: string | number,
  messageIdInput: string | number,
  emoji: string,
  opts: TelegramReactionOpts,
): Promise<{ ok: true } | { ok: false; warning: string }> {
  return withTelegramMessageAction(
    chatIdInput,
    messageIdInput,
    opts,
    async ({ api, chatId, messageId, request }) => {
      const remove = opts.remove === true;
      const trimmedEmoji = emoji.trim();
      const reactionEmoji =
        resolveTelegramReactionEmoji(trimmedEmoji) ?? (trimmedEmoji as ReactionTypeEmoji["emoji"]);
      const reactions: ReactionType[] =
        remove || !trimmedEmoji
          ? []
          : /^\d+$/.test(trimmedEmoji)
            ? [{ type: "custom_emoji", custom_emoji_id: trimmedEmoji }]
            : [{ type: "emoji", emoji: reactionEmoji }];
      if (typeof api.setMessageReaction !== "function") {
        throw new Error("Telegram reactions are unavailable in this bot API.");
      }
      // Only mark dispatch after resolving the bot and target. A rejected
      // topic owner must leave the queue with no evidence of a request.
      await opts.onPlatformSendDispatch?.();
      try {
        await request(() => {
          opts.signal?.throwIfAborted();
          opts.assertPlatformSendAuthorized?.();
          return api.setMessageReaction(chatId, messageId, reactions);
        }, "reaction");
      } catch (err: unknown) {
        const msg = formatErrorMessage(err);
        if (/REACTION_INVALID/i.test(msg)) {
          return { ok: false as const, warning: `Reaction unavailable: ${trimmedEmoji}` };
        }
        throw err;
      }
      return { ok: true };
    },
    isRecoverableTelegramNetworkError,
  );
}

export async function deleteMessageTelegram(
  chatIdInput: string | number,
  messageIdInput: string | number,
  opts: TelegramMessageActionOpts,
): Promise<{ ok: true } | { ok: false; warning: string }> {
  return withTelegramMessageAction(
    chatIdInput,
    messageIdInput,
    opts,
    async ({ api, chatId, messageId, request }) => {
      try {
        await request(() => api.deleteMessage(chatId, messageId), "deleteMessage", {
          shouldLog: (err) => !isTelegramMessageDeleteNoopError(err),
        });
      } catch (err: unknown) {
        if (!isTelegramMessageDeleteNoopError(err)) {
          throw err;
        }
        const detail = formatErrorMessage(err);
        logVerbose(
          `[telegram] Delete skipped for message ${messageId} in chat ${chatId}: ${detail}`,
        );
        if (isTelegramMessageAlreadyDeletedError(err)) {
          return { ok: true };
        }
        return {
          ok: false,
          warning: `Message ${messageId} was not deleted: ${detail}`,
        };
      }
      return { ok: true };
    },
    isRecoverableTelegramNetworkError,
  );
}

export async function pinMessageTelegram(
  chatIdInput: string | number,
  messageIdInput: string | number,
  opts: TelegramMessageActionOpts,
): Promise<{ ok: true; messageId: string; chatId: string }> {
  return withTelegramMessageAction(
    chatIdInput,
    messageIdInput,
    opts,
    async ({ api, chatId, messageId, request }) => {
      await request(
        () =>
          api.pinChatMessage(chatId, messageId, {
            disable_notification: opts.notify !== true,
          }),
        "pinChatMessage",
      );
      return { ok: true, messageId: String(messageId), chatId };
    },
  );
}

export async function unpinMessageTelegram(
  chatIdInput: string | number,
  messageIdInput: string | number | undefined,
  opts: TelegramMessageActionOpts,
): Promise<{ ok: true; chatId: string; messageId?: string }> {
  return withTelegramMessageAction(
    chatIdInput,
    messageIdInput,
    opts,
    async ({ api, chatId, messageId, request }) => {
      await request(() => api.unpinChatMessage(chatId, messageId), "unpinChatMessage");
      return {
        ok: true,
        chatId,
        ...(messageId != null ? { messageId: String(messageId) } : {}),
      };
    },
  );
}
