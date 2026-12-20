import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readTelegramEphemeralReceiver } from "./action-params.js";
import { consumeTelegramButtonPress } from "./callback-press.js";
import { setTelegramButtonPressStoreForTests } from "./rich-buttons.js";
import { toTelegramRichMessageContextParams } from "./rich-message.js";

const cfg = { channels: { telegram: { richMessages: true, richButtons: true } } };

function fakeApi() {
  const raw = {
    editMessageText: vi.fn(async () => true),
    editMessageReplyMarkup: vi.fn(async () => true),
    editEphemeralMessageText: vi.fn(async () => true),
    editEphemeralMessageReplyMarkup: vi.fn(async () => true),
  };
  return { raw, api: { raw } as never };
}

const richMessage = {
  message_id: 77,
  date: 1,
  chat: { id: 8663763614 },
  rich_message: {
    blocks: [
      { type: "paragraph", text: "TEST line A" },
      { type: "buttons", buttons: [{ text: "Approve A", callback_data: "test approve a" }] },
      { type: "paragraph", text: "TEST line B" },
      { type: "buttons", buttons: [{ text: "Approve B", callback_data: "test approve b" }] },
    ],
  },
};

beforeEach(() => {
  const claimed = new Set<string>();
  setTelegramButtonPressStoreForTests({
    registerIfAbsent: async (key) => {
      if (claimed.has(key)) {
        return false;
      }
      claimed.add(key);
      return true;
    },
  });
});
afterEach(() => setTelegramButtonPressStoreForTests());

describe("consumeTelegramButtonPress", () => {
  it("greys out the pressed rich row once and refuses the repeat", async () => {
    const { raw, api } = fakeApi();
    const press = (callbackData: string) =>
      consumeTelegramButtonPress({
        api,
        cfg,
        accountId: "default",
        callbackMessage: richMessage,
        callbackData,
        senderId: "8663763614",
        callbackDataOnKeyboard: false,
      });
    expect(await press("test approve a")).toBe("consumed");
    expect(await press("test approve a")).toBe("repeat");
    expect(await press("test approve b")).toBe("consumed");
    expect(raw.editMessageText).toHaveBeenCalledTimes(2);
    expect(raw.editMessageText).toHaveBeenNthCalledWith(1, {
      chat_id: 8663763614,
      message_id: 77,
      rich_message: {
        blocks: [
          richMessage.rich_message.blocks[0],
          { type: "buttons", buttons: [{ text: "✓ Approve A", disabled: {} }] },
          richMessage.rich_message.blocks[2],
          richMessage.rich_message.blocks[3],
        ],
      },
    });
  });

  it("keeps stock behaviour for keyboards when richButtons is off", async () => {
    const { raw, api } = fakeApi();
    const outcome = await consumeTelegramButtonPress({
      api,
      cfg: { channels: { telegram: { richMessages: true } } },
      callbackMessage: {
        message_id: 5,
        chat: { id: 1 },
        reply_markup: { inline_keyboard: [[{ text: "Yes", callback_data: "yes" }]] },
      },
      callbackData: "yes",
      senderId: "1",
      callbackDataOnKeyboard: true,
    });
    expect(outcome).toBe("stock");
    expect(raw.editMessageReplyMarkup).not.toHaveBeenCalled();
  });

  it("greys out an ephemeral message's keyboard through the ephemeral edit", async () => {
    const { raw, api } = fakeApi();
    const callbackMessage = {
      message_id: 0,
      date: 9,
      ephemeral_message_id: 3,
      receiver_user: { id: 8663763614 },
      chat: { id: -1001 },
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Yes, refund", callback_data: "test yes" },
            { text: "No", callback_data: "test no" },
          ],
        ],
      },
    };
    const press = (callbackData: string) =>
      consumeTelegramButtonPress({
        api,
        cfg,
        callbackMessage,
        callbackData,
        senderId: "8663763614",
        callbackDataOnKeyboard: true,
      });
    expect(await press("test yes")).toBe("consumed");
    // The whole keyboard is consumed: "No" after "Yes" is a repeat too.
    expect(await press("test no")).toBe("repeat");
    expect(raw.editEphemeralMessageReplyMarkup).toHaveBeenCalledWith({
      chat_id: -1001,
      receiver_user_id: 8663763614,
      ephemeral_message_id: 3,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✓ Yes, refund", disabled: {} },
            { text: "No", disabled: {} },
          ],
        ],
      },
    });
    expect(raw.editMessageReplyMarkup).not.toHaveBeenCalled();
  });

  it("still refuses the repeat when greying out fails", async () => {
    const { raw, api } = fakeApi();
    raw.editMessageText.mockRejectedValueOnce(new Error("Bad Request: message is not modified"));
    const press = () =>
      consumeTelegramButtonPress({
        api,
        cfg,
        callbackMessage: richMessage,
        callbackData: "test approve a",
        senderId: "1",
        callbackDataOnKeyboard: false,
      });
    expect(await press()).toBe("consumed");
    expect(await press()).toBe("repeat");
  });
});

describe("ephemeralTo", () => {
  it("accepts a user id for groups only", () => {
    expect(readTelegramEphemeralReceiver({ ephemeralTo: "8663763614" }, "-1001234")).toBe(
      8663763614,
    );
    expect(readTelegramEphemeralReceiver({}, "-1001234")).toBeUndefined();
    expect(() => readTelegramEphemeralReceiver({ ephemeralTo: "@someone" }, "-1001234")).toThrow(
      /user id/,
    );
    expect(() =>
      readTelegramEphemeralReceiver({ ephemeralTo: "8663763614" }, "8663763614"),
    ).toThrow(/only in groups/);
  });

  it("carries the receiver onto rich sends", () => {
    expect(
      toTelegramRichMessageContextParams({
        message_thread_id: 4,
        ephemeral_message_parameters: { receiver_user_id: 8663763614 },
      }),
    ).toEqual({
      message_thread_id: 4,
      ephemeral_message_parameters: { receiver_user_id: 8663763614 },
    });
  });
});

describe("ephemeral sends stay out of shared history", () => {
  it("records no prompt context for a message without an id", async () => {
    const { recordOutboundMessageForPromptContext } = await import("./outbound-message-context.js");
    expect(
      await recordOutboundMessageForPromptContext({
        cfg: {},
        account: { accountId: "default" } as never,
        chatId: -1001,
        message: { message_id: 0, chat: { id: -1001, type: "supergroup" } },
        messageId: 0,
        text: "TEST private",
      }),
    ).toBe(false);
  });
});
