import type { Message } from "grammy/types";
import {
  getTopicCreatorUserId,
  getTopicName,
  peekTopicName,
  recordTopicCreation,
  updateTopicName,
} from "./topic-name-cache.js";

export async function resolveTelegramForumTopicMetadata(params: {
  msg: Message;
  threadId: number;
  scope: string;
}): Promise<{ topicName: string | undefined; creatorUserId: number | undefined }> {
  const { msg, threadId, scope } = params;
  const chatId = msg.chat.id;
  const recordCreation = (
    creation: NonNullable<Message["forum_topic_created"]>,
    creatorUserId?: number,
  ) =>
    recordTopicCreation(
      chatId,
      threadId,
      {
        name: creation.name,
        nameIsImplicit: creation.is_name_implicit,
        creatorUserId,
        iconColor: creation.icon_color,
        iconCustomEmojiId: creation.icon_custom_emoji_id,
      },
      scope,
    );
  const created = msg.forum_topic_created;
  if (created?.name) {
    await recordCreation(created, msg.from?.id);
  }
  const edited = msg.forum_topic_edited;
  const editEcho =
    edited?.name && msg.from?.is_bot && msg.chat.type === "private"
      ? await peekTopicName(chatId, threadId, scope)
      : undefined;
  const patch = edited?.name
    ? {
        name: edited.name,
        iconCustomEmojiId: edited.icon_custom_emoji_id,
        generatedForSession:
          editEcho?.name === edited.name ? editEcho.generatedForSession : undefined,
      }
    : msg.forum_topic_closed || msg.forum_topic_reopened
      ? { closed: Boolean(msg.forum_topic_closed) }
      : undefined;
  if (patch) {
    await updateTopicName(chatId, threadId, patch, scope);
  }

  let topicName = await getTopicName(chatId, threadId, scope);
  let creatorUserId = await getTopicCreatorUserId(chatId, threadId, scope);
  const reply = msg.reply_to_message;
  const replyCreated = reply?.forum_topic_created;
  if (reply && replyCreated?.name) {
    const replyCreatorUserId = reply.message_id === threadId ? reply.from?.id : undefined;
    const matchingCreation =
      reply.message_id === threadId &&
      replyCreated.name === topicName &&
      (await peekTopicName(chatId, threadId, scope))?.nameIsImplicit === undefined;
    if (
      !topicName ||
      matchingCreation ||
      (creatorUserId === undefined && replyCreatorUserId !== undefined)
    ) {
      await recordCreation(replyCreated, replyCreatorUserId);
      topicName ??= replyCreated.name;
      creatorUserId ??= replyCreatorUserId;
    }
  }
  return { topicName, creatorUserId };
}
