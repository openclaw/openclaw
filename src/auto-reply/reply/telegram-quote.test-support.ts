import batchedSelection from "../../../test/fixtures/telegram-batched-selection.json" with { type: "json" };
import type { MsgContext } from "../templating.js";

export const telegramPartialQuote = {
  Provider: "telegram",
  Surface: "telegram",
  MessageSid: "302",
  ...batchedSelection,
  ChannelStructuredContext: [
    {
      type: "chat_window",
      source: "telegram",
      label: "Conversation context",
      payload: {
        messages: [
          { message_id: "101", sender: "Morgan", body: "Clicks from search dropped to 5%" },
          { message_id: "202", sender: "Riley", body: "Traffic rose to 8%" },
        ],
      },
    },
  ],
} satisfies MsgContext;
