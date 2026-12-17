import { recordChannelActivity } from "openclaw/plugin-sdk/channel-activity-runtime";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  recordSessionMetaFromInbound,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import type { TelegramThreadControl } from "./action-names.js";
import { buildTelegramInboundOriginTarget } from "./bot/helpers.js";
import {
  hasTelegramDmThreadSession,
  inspectTelegramConversationRouteAsync,
  resolveTelegramTargetSession,
} from "./conversation-route.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import {
  isSafeToRetrySendError,
  isTelegramClientRejection,
  isTelegramTopicNotModifiedError,
} from "./network-errors.js";
import {
  createTelegramNonIdempotentRequestWithDiag,
  withTelegramApiContext,
  type TelegramApiContext,
} from "./send-context.js";
import type { TelegramApiCallOpts, TelegramMessageActionOpts } from "./send-message-types.js";
import { prepareTelegramOutbound, withTelegramMessageAction } from "./send-outbound.js";
import { resolveTelegramTargetChatType } from "./targets.js";
import { TELEGRAM_GENERAL_TOPIC_ID } from "./thread-spec.js";
import { resolveTelegramBotUserIdFromToken } from "./token-fingerprint.js";
import { buildTelegramConversationId } from "./topic-conversation.js";
import { openTelegramTopicProgress, telegramTopicDeletionKey, type TelegramTopicCleanup } from "./topic-discovery-state.js";
import {
  forgetTelegramTopic,
  observeTelegramTopicForDeletion,
  recordTopicCreation,
  resolveTelegramTopicNameCacheScope,
  topicControlMetadata,
  updateTopicMetadata,
} from "./topic-name-cache.js";

export async function getTelegramForumTopicIcons(opts: TelegramApiCallOpts) {
  return withTelegramApiContext(opts, async ({ api }) =>
    (await api.getForumTopicIconStickers()).flatMap((sticker) =>
      sticker.custom_emoji_id ? [{ identifier: sticker.custom_emoji_id, name: sticker.emoji }] : [],
    ),
  );
}

type TelegramCreateForumTopicParams = NonNullable<
  Parameters<TelegramApiContext["api"]["createForumTopic"]>[2]
>;

function topicScope(context: TelegramApiContext) {
  return resolveTelegramTopicNameCacheScope({
    cfg: context.cfg,
    accountId: context.account.accountId,
    ownerAgentId: context.ownerAgentId,
  });
}

type TelegramEditForumTopicOpts = TelegramMessageActionOpts & {
  name?: string;
  iconCustomEmojiId?: string;
};

async function recordPrivateTopicRename(
  { cfg, account }: TelegramApiContext,
  chatId: string,
  id: number,
  name: string,
) {
  const { topicConfig } = resolveTelegramScopedGroupConfig(account.config, chatId, id);
  const peer = { cfg, chatId, isGroup: false, senderId: chatId };
  const { route, bindingMode } = await inspectTelegramConversationRouteAsync({
    ...peer,
    accountId: account.accountId,
    threadSpec: { scope: "dm", id },
    topicAgentId: topicConfig?.agentId,
  });
  const target = { ...peer, route, bindingMode, dmThreadId: id, botHasTopicsEnabled: true };
  if (!hasTelegramDmThreadSession(target)) {
    return;
  }
  const sessionKey = resolveTelegramTargetSession(target);
  await recordSessionMetaFromInbound({
    sessionKey,
    storePath: resolveStorePath(cfg.session?.store, { agentId: route.agentId }),
    createIfMissing: false,
    keepDeliveryRoute: true,
    ctx: {
      Provider: "telegram",
      ChatType: "direct",
      AccountId: account.accountId,
      To: buildTelegramInboundOriginTarget(chatId),
      MessageThreadId: id,
      ThreadLabel: name,
      ThreadLabelSource: "explicit",
    },
  });
}

const TOPIC_WRITE_WARNING =
  "Change applied. Local state may be stale. Check the topic in Telegram before retrying.";

export async function editForumTopicTelegram(
  chatIdInput: string | number,
  messageThreadIdInput: string | number,
  opts: TelegramEditForumTopicOpts,
): Promise<{
  ok: true;
  chatId: string;
  messageThreadId: number;
  name?: string;
  iconCustomEmojiId?: string;
  warning?: string;
}> {
  const trimmedName = opts.name?.trim();
  if (opts.name !== undefined && !trimmedName) {
    throw new Error("Telegram forum topic name is required");
  }
  if (trimmedName && Array.from(trimmedName).length > 128) {
    throw new Error("Telegram forum topic name must be 128 characters or fewer");
  }
  const trimmedIconCustomEmojiId = opts.iconCustomEmojiId?.trim();
  if (opts.iconCustomEmojiId && !trimmedIconCustomEmojiId) {
    throw new Error("Telegram forum topic icon custom emoji ID is required");
  }
  if (!trimmedName && trimmedIconCustomEmojiId === undefined) {
    throw new Error("Telegram forum topic update requires a name or iconCustomEmojiId");
  }

  return withTelegramMessageAction(chatIdInput, messageThreadIdInput, opts, async (context) => {
    const { api, chatId, messageId: messageThreadId, request } = context;
    const general =
      messageThreadId === TELEGRAM_GENERAL_TOPIC_ID &&
      resolveTelegramTargetChatType(chatId) === "group";
    const options = { shouldLog: (err: unknown) => !isTelegramTopicNotModifiedError(err) };
    try {
      if (general) {
        if (!trimmedName || trimmedIconCustomEmojiId !== undefined) {
          throw new Error(
            "Telegram General only supports renaming. Provide a name without an icon.",
          );
        }
        await request(
          () => api.editGeneralForumTopic(chatId, trimmedName),
          "editGeneralForumTopic",
          options,
        );
      } else {
        const payload = {
          ...(trimmedName ? { name: trimmedName } : {}),
          ...(trimmedIconCustomEmojiId !== undefined
            ? { icon_custom_emoji_id: trimmedIconCustomEmojiId }
            : {}),
        };
        await request(
          () => api.editForumTopic(chatId, messageThreadId, payload),
          "editForumTopic",
          options,
        );
      }
    } catch (err) {
      if (!isTelegramTopicNotModifiedError(err)) {
        throw err;
      }
    }
    const changes = {
      ...(trimmedName ? { name: trimmedName } : {}),
      ...(trimmedIconCustomEmojiId !== undefined
        ? { iconCustomEmojiId: trimmedIconCustomEmojiId }
        : {}),
    };
    let warning: string | undefined;
    await updateTopicMetadata(
      chatId,
      messageThreadId,
      changes,
      topicScope(context),
      "edit",
      "observe",
    ).catch((err: unknown) => {
      warning = TOPIC_WRITE_WARNING;
      logVerbose(`telegram: topic metadata persistence failed after edit: ${String(err)}`);
    });
    if (trimmedName && resolveTelegramTargetChatType(chatId) === "direct") {
      await recordPrivateTopicRename(context, chatId, messageThreadId, trimmedName).catch(
        (err: unknown) => {
          warning = TOPIC_WRITE_WARNING;
          logVerbose(`telegram: topic session title persistence failed after edit: ${String(err)}`);
        },
      );
    }
    return {
      ok: true as const,
      chatId,
      messageThreadId,
      ...changes,
      ...(warning ? { warning } : {}),
    };
  });
}

export async function controlForumTopicTelegram(
  action: TelegramThreadControl,
  target: { chatId: string; threadId: number },
  opts: TelegramMessageActionOpts,
) {
  return withTelegramMessageAction(target.chatId, target.threadId, opts, async (context) => {
    const { api, chatId, messageId: threadId, request } = context;
    if (threadId === TELEGRAM_GENERAL_TOPIC_ID) {
      const method = {
        "thread-close": "closeGeneralForumTopic",
        "thread-reopen": "reopenGeneralForumTopic",
        "thread-hide": "hideGeneralForumTopic",
        "thread-unhide": "unhideGeneralForumTopic",
      } as const;
      await request(() => api[method[action]](chatId), method[action]);
    } else {
      if (action !== "thread-close" && action !== "thread-reopen") {
        throw new Error("Only General can be hidden or unhidden.");
      }
      const method = action === "thread-close" ? "closeForumTopic" : "reopenForumTopic";
      await request(() => api[method](chatId, threadId), method);
    }
    const change = topicControlMetadata[action];
    const result = { ok: true, chatId, threadId, ...change };
    try {
      await updateTopicMetadata(chatId, threadId, change, topicScope(context), "edit", "observe");
      return result;
    } catch (err) {
      logVerbose(`telegram: topic state persistence failed after ${action}: ${String(err)}`);
      return { ...result, warning: TOPIC_WRITE_WARNING };
    }
  });
}

async function requestTopicMutation<T>(
  request: ReturnType<typeof createTelegramNonIdempotentRequestWithDiag>,
  method: "createForumTopic" | "deleteForumTopic",
  assertCurrent: (() => void) | undefined,
  send: () => Promise<T>,
) {
  let dispatched = false;
  try {
    return await request(() => {
      dispatched = false;
      assertCurrent?.();
      dispatched = true;
      return send();
    }, method);
  } catch (error) {
    if (
      !dispatched ||
      error instanceof PlatformMessageNotDispatchedError ||
      isTelegramClientRejection(error) ||
      isSafeToRetrySendError(error)
    ) {
      throw error;
    }
    const operation = method === "createForumTopic" ? "creation" : "deletion";
    throw new Error(
      `Telegram did not confirm topic ${operation}. Check the topic in Telegram before taking further action.`,
      { cause: error },
    );
  }
}

export async function deleteForumTopicTelegram(
  { chatId, threadId }: { chatId: string; threadId: number },
  opts: TelegramMessageActionOpts,
) {
  return withTelegramApiContext(opts, async (context) => {
    const { account, api } = context;
    const direct = !chatId.startsWith("-");
    if (!direct && threadId === TELEGRAM_GENERAL_TOPIC_ID) {
      throw new Error("Telegram does not support deleting General.");
    }
    const userId = resolveTelegramBotUserIdFromToken(opts.token || account.token);
    const key = telegramTopicDeletionKey(account.accountId, chatId, threadId, userId);
    const progress = openTelegramTopicProgress();
    const alreadyDeleted = await progress.lookup(key);
    const warnings: string[] = [];
    const conversationId = buildTelegramConversationId({
      chatId,
      thread: { id: threadId, scope: direct ? "dm" : "forum" },
    });
    let cleanup: TelegramTopicCleanup | null = null;
    let recorded = Boolean(alreadyDeleted);
    if (alreadyDeleted) {
      opts.assertPlatformSendAuthorized?.();
      if (alreadyDeleted === true) {
        return { ok: true, chatId, threadId, alreadyDeleted: true };
      }
      if (!("cleanup" in alreadyDeleted) || direct !== Boolean(alreadyDeleted.cleanup)) {
        throw new Error("Check the saved Telegram deletion record before retrying local cleanup.");
      }
      cleanup = alreadyDeleted.cleanup;
    } else {
      const chat = await api.getChat(chatId);
      if (
        String(chat.id) !== chatId ||
        (direct
          ? chat.type !== "private"
          : chat.type !== "supergroup" || !chat.is_forum || chat.is_direct_messages)
      ) {
        throw new Error("Select a private bot topic or a topic in a Telegram forum supergroup.");
      }
      if (!direct) {
        if (!userId) {
          throw new Error("Check the configured bot account before deleting a topic.");
        }
        const member = await api.getChatMember(chatId, userId);
        if (
          member.status !== "creator" &&
          !(member.status === "administrator" && member.can_delete_messages)
        ) {
          throw new Error(
            "Give the bot administrator permission to delete messages in this forum before deleting a topic.",
          );
        }
      }
      if (direct) {
        // Private addresses can be reused by another bot on this account. Bind any
        // deferred cleanup to the local state seen before Telegram accepts the delete.
        const { observeTelegramTopicBindings } = await import("./thread-bindings.js");
        cleanup = {
          cache: await observeTelegramTopicForDeletion(chatId, threadId, topicScope(context)),
          bindings: await observeTelegramTopicBindings(account.accountId, conversationId),
        };
      }
      const request = createTelegramNonIdempotentRequestWithDiag({
        cfg: context.cfg,
        retry: opts.retry,
        verbose: opts.verbose,
      });
      await requestTopicMutation(
        request,
        "deleteForumTopic",
        opts.assertPlatformSendAuthorized,
        () => api.deleteForumTopic(chatId, threadId),
      );
      try {
        await progress.register(key, { cleanup });
        recorded = true;
      } catch {
        warnings.push(
          "Telegram deleted the topic, but OpenClaw could not record the deletion. Do not repeat the delete command. Verify the topic in Telegram, check local storage and remove its stale configured address.",
        );
      }
    }
    try {
      await forgetTelegramTopic(chatId, threadId, topicScope(context), cleanup?.cache);
    } catch {
      warnings.push("The cached topic name could not be cleared. Check local storage.");
    }
    try {
      const { unbindDeletedTelegramTopic } = await import("./thread-bindings.js");
      await unbindDeletedTelegramTopic(account.accountId, conversationId, cleanup?.bindings);
    } catch {
      warnings.push("The topic binding could not be removed. Check the account’s bindings.");
    }
    if (recorded && !warnings.length) {
      try {
        await progress.register(key, true);
      } catch {
        warnings.push("OpenClaw could not mark local cleanup complete. Check local storage.");
      }
    }
    if (recorded && warnings.length) {
      warnings.push(
        direct
          ? "Telegram deleted the topic. Repeat the same command with the same bot to retry local cleanup only. Do not retry after replacing the bot."
          : "Telegram deleted the topic. Repeat the same confirmed command to retry local cleanup only.",
      );
    }
    return {
      ok: true,
      chatId,
      threadId,
      ...(alreadyDeleted ? { alreadyDeleted: true } : { deleted: true }),
      ...(warnings.length ? { warning: warnings.join(" ") } : {}),
    };
  });
}

export async function renameForumTopicTelegram(
  chatIdInput: string | number,
  messageThreadIdInput: string | number,
  name: string,
  opts: TelegramMessageActionOpts,
): Promise<{ ok: true; chatId: string; messageThreadId: number; name: string; warning?: string }> {
  const result = await editForumTopicTelegram(chatIdInput, messageThreadIdInput, {
    ...opts,
    name,
  });
  return {
    ok: true,
    chatId: result.chatId,
    messageThreadId: result.messageThreadId,
    name: result.name ?? name.trim(),
    ...(result.warning ? { warning: result.warning } : {}),
  };
}

type TelegramCreateForumTopicOpts = TelegramApiCallOpts &
  Pick<TelegramMessageActionOpts, "assertPlatformSendAuthorized"> & {
    iconColor?: TelegramCreateForumTopicParams["icon_color"];
    iconCustomEmojiId?: string;
  };

type TelegramCreateForumTopicResult = {
  topicId: number;
  name: string;
  chatId: string;
  warning?: string;
};

export async function createForumTopicTelegram(
  chatId: string,
  name: string,
  opts: TelegramCreateForumTopicOpts,
): Promise<TelegramCreateForumTopicResult> {
  const assertPlatformSendAuthorized = opts.assertPlatformSendAuthorized;
  if (!name?.trim()) {
    throw new Error("Forum topic name is required");
  }
  const trimmedName = name.trim();
  if (Array.from(trimmedName).length > 128) {
    throw new Error("Forum topic name must be 128 characters or fewer");
  }

  return withTelegramApiContext(
    { ...opts, assertPlatformSendAuthorized },
    async (context): Promise<TelegramCreateForumTopicResult> => {
      const { account, api } = context;
      const { chatId: normalizedChatId, request: requestWithDiag } = await prepareTelegramOutbound({
        to: chatId,
        context,
        opts,
        wrapChatNotFound: false,
      });

      const extra: TelegramCreateForumTopicParams = {};
      if (opts.iconColor != null) {
        extra.icon_color = opts.iconColor;
      }
      if (opts.iconCustomEmojiId?.trim()) {
        extra.icon_custom_emoji_id = opts.iconCustomEmojiId.trim();
      }

      const hasExtra = Object.keys(extra).length > 0;
      const result = await requestTopicMutation(
        requestWithDiag,
        "createForumTopic",
        assertPlatformSendAuthorized,
        () => api.createForumTopic(normalizedChatId, trimmedName, hasExtra ? extra : undefined),
      );

      const topicId = result.message_thread_id;

      let warning: string | undefined;
      await recordTopicCreation(
        normalizedChatId,
        topicId,
        {
          name: result.name ?? trimmedName,
          creatorUserId: resolveTelegramBotUserIdFromToken(opts.token || account.token),
          iconColor: result.icon_color ?? opts.iconColor,
          iconCustomEmojiId: result.icon_custom_emoji_id ?? opts.iconCustomEmojiId,
        },
        topicScope(context),
        "outbound",
      ).catch((err: unknown) => {
        warning = TOPIC_WRITE_WARNING;
        logVerbose(`telegram: topic metadata persistence failed after creation: ${String(err)}`);
      });

      recordChannelActivity({
        channel: "telegram",
        accountId: account.accountId,
        direction: "outbound",
      });

      return {
        topicId,
        name: result.name ?? trimmedName,
        chatId: normalizedChatId,
        ...(warning ? { warning } : {}),
      };
    },
  );
}
