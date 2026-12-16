import type { Message } from "grammy/types";
import { getTopicMetadata, recordTopicCreation, updateTopicMetadata } from "./topic-name-cache.js";

export type TelegramTopicNameSource = "automatic" | "explicit" | "quoted";

export async function resolveTelegramForumTopicMetadata(params: {
  msg: Message;
  threadId: number;
  scope: string;
}) {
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
        implicitName: creation.is_name_implicit === true,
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
  const reply = msg.reply_to_message;
  const replyCreated = reply?.forum_topic_created;
  const historicalImplicit = msg.chat.type === "private" && replyCreated?.is_name_implicit === true;
  const current = replyCreated ? await getTopicMetadata(chatId, threadId, scope) : undefined;
  let topic = current;
  if (reply && replyCreated?.name && !historicalImplicit) {
    const creator = reply.message_id === threadId ? reply.from?.id : undefined;
    if (!current?.name || (current.creatorUserId === undefined && creator !== undefined)) {
      await recordCreation(replyCreated, creator);
      topic = undefined;
    }
  }
  const edited = msg.forum_topic_edited;
  const patch = edited
    ? { name: edited.name, iconCustomEmojiId: edited.icon_custom_emoji_id }
    : msg.forum_topic_closed || msg.forum_topic_reopened
      ? { closed: Boolean(msg.forum_topic_closed) }
      : undefined;
  if (patch) {
    await updateTopicMetadata(chatId, threadId, patch, scope);
    topic = undefined;
  }

  topic ??= await getTopicMetadata(chatId, threadId, scope);
  const nameSource: TelegramTopicNameSource | undefined =
    topic?.implicitName === undefined
      ? historicalImplicit
        ? "quoted"
        : undefined
      : topic.implicitName
        ? "automatic"
        : "explicit";
  return {
    topicName: topic?.name,
    nameSource,
    creatorUserId: topic?.creatorUserId,
  };
}
