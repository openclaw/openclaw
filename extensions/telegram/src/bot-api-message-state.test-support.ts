const MESSAGE_METHODS = new Set([
  "sendMessage",
  "sendRichMessage",
  "editMessageText",
  "sendDocument",
  "sendPhoto",
  "sendAudio",
  "sendVoice",
  "sendVideo",
]);

/** Visible messages after accepted Bot API calls; rejection and timing belong to the transport. */
export function createBotApiMessageState() {
  let nextMessageId = 0;
  const visibleMessages = new Map<number, string>();
  const visibleMarkup = new Map<number, unknown>();
  function accept(method: string, fields: Record<string, unknown>) {
    const chatId = Number(fields.chat_id ?? 123);
    const chat =
      chatId < 0
        ? {
            id: chatId,
            type: "supergroup",
            title: "Fixture group",
            ...(fields.message_thread_id ? { is_forum: true } : {}),
          }
        : { id: chatId, type: "private", first_name: "Fixture" };
    if (method === "getChat") {
      return chat;
    }
    if (MESSAGE_METHODS.has(method)) {
      const messageId =
        fields.message_id === undefined ? ++nextMessageId : Number(fields.message_id);
      const caption = fields.caption;
      if (caption !== undefined && typeof caption !== "string") {
        throw new Error("Expected a string Telegram caption");
      }
      const text =
        typeof fields.text === "string"
          ? fields.text
          : fields.rich_message
            ? JSON.stringify(fields.rich_message)
            : (caption ?? "");
      visibleMessages.set(messageId, text);
      if (fields.reply_markup !== undefined) {
        visibleMarkup.set(messageId, fields.reply_markup);
      }
      return {
        message_id: messageId,
        date: 1_700_000_000,
        chat,
        text,
        ...(caption === undefined ? {} : { caption }),
        ...(fields.message_thread_id
          ? { message_thread_id: Number(fields.message_thread_id) }
          : {}),
      };
    }
    if (method === "editMessageReplyMarkup") {
      visibleMarkup.set(Number(fields.message_id), fields.reply_markup);
    }
    if (method === "deleteMessage") {
      visibleMessages.delete(Number(fields.message_id));
      visibleMarkup.delete(Number(fields.message_id));
    }
    return true;
  }
  return {
    visibleMessages,
    visibleMarkup,
    accept,
    reset() {
      nextMessageId = 0;
      visibleMessages.clear();
      visibleMarkup.clear();
    },
  };
}
