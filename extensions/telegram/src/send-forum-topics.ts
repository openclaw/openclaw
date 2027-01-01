import { recordChannelActivity } from "openclaw/plugin-sdk/channel-activity-runtime";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import type { TelegramThreadControl } from "./action-names.js";
import { telegramApiEndpointId, telegramTopicOwnerId } from "./api-root.js";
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
import { recordTelegramPrivateTopicTitle } from "./private-topic-title.js";
import {
  createTelegramNonIdempotentRequestWithDiag,
  prepareTelegramApiContext,
  withTelegramApiContext,
  type TelegramApiContext,
} from "./send-context.js";
import type { TelegramApiCallOpts, TelegramMessageActionOpts } from "./send-message-types.js";
import { prepareTelegramOutbound, withTelegramMessageAction } from "./send-outbound.js";
import { resolveTelegramTargetChatType } from "./targets.js";
import { getThreadBindingsState, retireTelegramTopicBindings } from "./thread-bindings-state.js";
import { TELEGRAM_GENERAL_TOPIC_ID } from "./thread-spec.js";
import { buildTelegramConversationId } from "./topic-conversation.js";
import {
  openTelegramTopicProgress,
  telegramTopicDeletionKey,
  telegramTopicDeletionReceipt,
  type TelegramTopicCleanup,
} from "./topic-discovery-state.js";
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
    botUserId: context.botUserId,
  });
}

type TelegramEditForumTopicOpts = TelegramMessageActionOpts & {
  name?: string;
  iconCustomEmojiId?: string;
};

async function recordPrivateTopicRename(
  { cfg, account, botUserId }: TelegramApiContext,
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
    isDmTopic: true,
    topicAgentId: topicConfig?.agentId,
  });
  const target = { ...peer, route, bindingMode, dmThreadId: id, botHasTopicsEnabled: true };
  if (!hasTelegramDmThreadSession(target)) {
    return;
  }
  const sessionKey = resolveTelegramTargetSession(target);
  const endpoint = telegramApiEndpointId(account.config.apiRoot);
  await recordTelegramPrivateTopicTitle({
    sessionKey,
    storePath: resolveStorePath(cfg.session?.store, { agentId: route.agentId }),
    accountId: account.accountId,
    chatId,
    threadId: id,
    threadOwnerId: telegramTopicOwnerId("dm", endpoint, botUserId),
    name,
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

  const action = { ...opts, topicTarget: { chatId: chatIdInput, threadId: messageThreadIdInput } };
  return withTelegramMessageAction(chatIdInput, messageThreadIdInput, action, async (context) => {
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
  const options = { ...opts, topicTarget: target };
  return withTelegramMessageAction(target.chatId, target.threadId, options, async (context) => {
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

const UNRECORDED_DELETION_WARNING =
  "Telegram deleted the topic, but OpenClaw could not record the deletion. Do not repeat the delete command. Verify the topic in Telegram, check local storage and remove its stale configured address.";
const RETAINED_BINDING_WARNING =
  "OpenClaw kept an older binding without a bot ID or verified endpoint. Check the account, endpoint and topic before detaching it. Repeating the delete command will leave it in place.";

export async function deleteForumTopicTelegram(
  { chatId, threadId }: { chatId: string; threadId: number },
  opts: TelegramMessageActionOpts & { confirmDelete: string | undefined },
) {
  const options = { ...opts, topicTarget: { chatId, threadId } };
  // A completed deletion can outlive the topic's agent assignment. Local cleanup
  // uses captured revisions and needs only the confirmed account and bot.
  const context = prepareTelegramApiContext(options);
  const { accountId, botUserId: userId, apiRoot } = context;
  const direct = !chatId.startsWith("-");
  if (!direct && threadId === TELEGRAM_GENERAL_TOPIC_ID) {
    throw new Error("Telegram does not support deleting General.");
  }
  const key = telegramTopicDeletionKey(accountId, chatId, threadId, userId, apiRoot);
  const endpoint = telegramApiEndpointId(apiRoot);
  const actor = direct ? `${accountId}:bot:${userId}` : accountId;
  const suffix = endpoint === "telegram" ? "" : `:api:${endpoint}`;
  const confirmation = `${actor}:${chatId}:topic:${threadId}${suffix}`;
  if (opts.confirmDelete !== confirmation) {
    throw new Error(
      `Deleting this topic permanently removes every message in it. Verify the account, endpoint and destination, then pass --confirm-delete ${confirmation}.`,
    );
  }
  const { deletingTopics } = getThreadBindingsState();
  const pending = deletingTopics.get(key);
  if (pending) {
    opts.signal?.throwIfAborted();
    opts.assertPlatformSendAuthorized?.();
    const result = await racePromiseWithAbortSignal(pending, opts.signal);
    opts.signal?.throwIfAborted();
    opts.assertPlatformSendAuthorized?.();
    if (result === "unknown") {
      throw new Error(
        "The other deletion request did not confirm the outcome. Check the topic in Telegram before taking further action.",
      );
    }
    return {
      ok: true,
      chatId,
      threadId,
      alreadyDeleted: true,
      ...(result === "unrecorded" ? { warning: UNRECORDED_DELETION_WARNING } : {}),
      ...(result === "warning"
        ? {
            warning:
              "Telegram deleted the topic. Check the original request for local cleanup steps.",
          }
        : {}),
    };
  }

  // Forum confirmations can come from different accounts. Share only the outcome,
  // never the first account's cleanup authority or a retry after a lost response.
  const deletion = deleteConfirmedForumTopic(options, context, key, endpoint);
  deletingTopics.set(
    key,
    deletion.then(
      ({ outcome }) => outcome,
      () => "unknown",
    ),
  );
  try {
    return (await deletion).response;
  } finally {
    deletingTopics.delete(key);
  }
}

async function deleteConfirmedForumTopic(
  opts: TelegramMessageActionOpts & { topicTarget: { chatId: string; threadId: number } },
  { accountId, botUserId: userId, run }: ReturnType<typeof prepareTelegramApiContext>,
  key: string,
  endpoint: string,
) {
  const { chatId, threadId } = opts.topicTarget;
  const direct = !chatId.startsWith("-");
  const progress = openTelegramTopicProgress();
  const alreadyDeleted = telegramTopicDeletionReceipt(key, await progress.lookup(key));
  const warnings: string[] = [];
  const conversationId = buildTelegramConversationId({
    chatId,
    thread: { id: threadId, scope: direct ? "dm" : "forum" },
  });
  let cleanup: TelegramTopicCleanup;
  let recorded = Boolean(alreadyDeleted);

  // Only the initiating account can act on cleanup details. A missing receipt
  // takes priority even if later cleanup also failed, since a retry could send again.
  function complete(warning?: string) {
    return {
      outcome: !recorded ? "unrecorded" : warning ? "warning" : "deleted",
      response: {
        ok: true,
        chatId,
        threadId,
        ...(alreadyDeleted ? { alreadyDeleted: true } : { deleted: true }),
        ...(warning ? { warning } : {}),
      },
    } as const;
  }

  if (alreadyDeleted) {
    opts.signal?.throwIfAborted();
    opts.assertPlatformSendAuthorized?.();
    retireTelegramTopicBindings(key);
    if (alreadyDeleted === true || "retainedBinding" in alreadyDeleted) {
      return complete(alreadyDeleted === true ? undefined : RETAINED_BINDING_WARNING);
    }
    if (direct && alreadyDeleted.cleanup.accountId !== accountId) {
      throw new Error("Check the saved Telegram deletion record before retrying local cleanup.");
    }
    cleanup = alreadyDeleted.cleanup;
    // Sharing the forum's deletion does not authorize another account to
    // consume the original cache observations or detach its own bindings.
    if (cleanup.accountId !== accountId) {
      return complete(
        "Telegram deleted this topic. Retry local cleanup with the original account.",
      );
    }
  } else {
    cleanup = await run(async (context) => {
      const { api } = context;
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
      const pending: TelegramTopicCleanup = {
        accountId,
        cache: await observeTelegramTopicForDeletion(chatId, threadId, topicScope(context)),
      };
      if (direct) {
        // Another bot can reuse the same private topic address on this account.
        const { observeTelegramTopicBindings } = await import("./thread-bindings.js");
        pending.bindings = await observeTelegramTopicBindings(
          accountId,
          conversationId,
          endpoint,
          userId,
        );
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
      return pending;
    });
    try {
      await progress.register(key, { cleanup });
      recorded = true;
    } catch {
      warnings.push(UNRECORDED_DELETION_WARNING);
    }
    // Hide live and pending routes before fallible cleanup, including the private bot’s own topic.
    retireTelegramTopicBindings(key);
  }
  try {
    await forgetTelegramTopic(chatId, threadId, cleanup.cache, endpoint, userId);
  } catch {
    warnings.push("The cached topic name could not be cleared. Check local storage.");
  }
  let retainedBinding = false;
  try {
    const { unbindDeletedTelegramTopic } = await import("./thread-bindings.js");
    retainedBinding = await unbindDeletedTelegramTopic(
      accountId,
      conversationId,
      endpoint,
      cleanup.bindings,
    );
  } catch {
    warnings.push("The topic binding could not be removed. Check the account’s bindings.");
  }
  if (recorded && !warnings.length) {
    try {
      await progress.register(key, retainedBinding ? { retainedBinding: true } : true);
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
  if (retainedBinding) {
    warnings.push(RETAINED_BINDING_WARNING);
  }
  return complete(warnings.join(" "));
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
    expectedBotUserId?: number;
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
      const {
        chatId: normalizedChatId,
        request: requestWithDiag,
        persistTarget,
      } = await prepareTelegramOutbound({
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

      const topicId = result?.message_thread_id;
      if (!Number.isSafeInteger(topicId) || topicId <= 0) {
        throw new Error(
          "Telegram did not confirm topic creation. Check the topic in Telegram before taking further action.",
        );
      }
      await persistTarget({ chatId: normalizedChatId });

      let warning: string | undefined;
      await recordTopicCreation(
        normalizedChatId,
        topicId,
        {
          name: result.name ?? trimmedName,
          creatorUserId: context.botUserId,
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
