import type { Message } from "grammy/types";
import {
  type TelegramTopicCacheScope,
  getTopicMetadata,
  recordTopicCreation,
  topicControlMetadata,
  updateTopicMetadata,
} from "./topic-name-cache.js";

function resolveTopicControl(msg: Message) {
  if (msg.general_forum_topic_hidden) {
    return "thread-hide";
  }
  if (msg.general_forum_topic_unhidden) {
    return "thread-unhide";
  }
  if (msg.forum_topic_closed) {
    return "thread-close";
  }
  if (msg.forum_topic_reopened) {
    return "thread-reopen";
  }
  return undefined;
}

export async function resolveTelegramForumTopicMetadata(params: {
  msg: Message;
  threadId: number;
  scope: TelegramTopicCacheScope;
  observation?: "observe";
}) {
  const { msg, threadId, scope } = params;
  const chatId = msg.chat.id;
  const recordCreation = (
    creation: NonNullable<Message["forum_topic_created"]>,
    creatorUserId?: number,
    quoted = false,
  ) =>
    recordTopicCreation(
      chatId,
      threadId,
      {
        name: creation.name,
        nameSource: quoted ? "quoted" : creation.is_name_implicit ? "automatic" : "created",
        creatorUserId,
        iconColor: creation.icon_color,
        iconCustomEmojiId: creation.icon_custom_emoji_id,
      },
      scope,
      "inbound",
    );
  const created = msg.forum_topic_created;
  if (created?.name) {
    await recordCreation(created, msg.from?.id);
  }
  const reply = msg.reply_to_message;
  // In a bot DM, Telegram can assign the creation service message its own ID.
  // Its thread ID takes precedence even if the message ID matches another topic.
  const replyTopicId =
    msg.chat.type === "private"
      ? (reply?.message_thread_id ?? reply?.message_id)
      : reply?.message_id;
  const replyCreated =
    reply?.chat.id === chatId && replyTopicId === threadId ? reply.forum_topic_created : undefined;
  const historicalImplicit = msg.chat.type === "private" && replyCreated?.is_name_implicit === true;
  const current = replyCreated
    ? await getTopicMetadata(chatId, threadId, scope, params.observation)
    : undefined;
  let topic = current;
  if (reply && replyCreated?.name && !historicalImplicit) {
    const creator = reply.from?.id;
    if (!current?.name || (current.creatorUserId === undefined && creator !== undefined)) {
      await recordCreation(replyCreated, creator, msg.chat.type === "private");
      topic = undefined;
    }
  }
  const edited = msg.forum_topic_edited;
  const control = resolveTopicControl(msg);
  const patch = edited
    ? { name: edited.name, iconCustomEmojiId: edited.icon_custom_emoji_id }
    : control
      ? topicControlMetadata[control]
      : undefined;
  if (patch) {
    await updateTopicMetadata(chatId, threadId, patch, scope);
    topic = undefined;
  }

  topic ??= await getTopicMetadata(chatId, threadId, scope, params.observation);
  return {
    topicName: topic?.name,
    nameSource: historicalImplicit && !topic?.name ? ("quoted" as const) : topic?.nameSource,
    creatorUserId: topic?.creatorUserId,
  };
}
