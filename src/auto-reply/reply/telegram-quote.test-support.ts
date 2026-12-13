import type { MsgContext } from "../templating.js";

export const telegramPartialQuote = {
  Provider: "telegram",
  Surface: "telegram",
  MessageSid: "102",
  ReplyToId: "101",
  ReplyToSender: "Morgan",
  ReplyToIsQuote: true,
  ReplyToQuoteText: "dropped to 5%",
  ReplyToBody: "Clicks from search dropped to 5%",
  ChannelStructuredContext: [
    {
      type: "chat_window",
      source: "telegram",
      label: "Conversation context",
      payload: {
        messages: [
          { message_id: "101", sender: "Morgan", body: "Clicks from search dropped to 5%" },
        ],
      },
    },
  ],
} satisfies MsgContext;
