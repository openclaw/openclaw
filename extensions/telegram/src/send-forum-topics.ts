import { recordChannelActivity } from "openclaw/plugin-sdk/channel-activity-runtime";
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
import { isTelegramTopicNotModifiedError } from "./network-errors.js";
import { withTelegramApiContext, type TelegramApiContext } from "./send-context.js";
import type { TelegramApiCallOpts, TelegramMessageActionOpts } from "./send-message-types.js";
import { prepareTelegramOutbound, withTelegramMessageAction } from "./send-outbound.js";
import { resolveTelegramTargetChatType } from "./targets.js";
import { TELEGRAM_GENERAL_TOPIC_ID } from "./thread-spec.js";
import { resolveTelegramBotUserIdFromToken } from "./token-fingerprint.js";
import {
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
    botHasTopicsEnabled: true,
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
      const result = await requestWithDiag(() => {
        assertPlatformSendAuthorized?.();
        return api.createForumTopic(normalizedChatId, trimmedName, hasExtra ? extra : undefined);
      }, "createForumTopic");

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
