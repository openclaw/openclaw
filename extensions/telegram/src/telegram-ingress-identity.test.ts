import { describe, expect, it } from "vitest";
import { restoreTelegramProviderIdentity } from "./telegram-ingress-identity.js";

const channel = { id: -10055, type: "channel", title: "Ops" };

describe("restoreTelegramProviderIdentity", () => {
  it("restores a provider identity the replacement omitted with its original presence and value", () => {
    const original = {
      update_id: 71,
      message: {
        from: { id: 111, is_bot: false },
        chat: { id: -10077, type: "supergroup" },
        sender_chat: { id: -10077, type: "supergroup" },
        via_bot: { id: 444 },
        sender_business_bot: { id: 555 },
        forward_origin: { type: "user", date: 1, sender_user: { id: 222 } },
        entities: [{ type: "text_mention", offset: 0, length: 3, user: { id: 333 } }],
        text: "secret",
      },
    };
    const replacement = {
      update_id: 71,
      message: {
        forward_origin: { type: "user", date: 1 },
        entities: [{ type: "text_mention", offset: 0, length: 3 }],
        text: "[redacted]",
      },
    };

    expect(restoreTelegramProviderIdentity(original, replacement)).toEqual({
      update_id: 71,
      message: {
        forward_origin: { type: "user", date: 1, sender_user: { id: 222 } },
        entities: [{ type: "text_mention", offset: 0, length: 3, user: { id: 333 } }],
        text: "[redacted]",
        from: { id: 111, is_bot: false },
        chat: { id: -10077, type: "supergroup" },
        sender_chat: { id: -10077, type: "supergroup" },
        via_bot: { id: 444 },
        sender_business_bot: { id: 555 },
      },
    });
  });

  it("takes identity from the provider whatever the replacement put there", () => {
    const original = {
      update_id: 61,
      message: { from: { id: 111 }, chat: { id: 111, type: "private" }, text: "hi" },
    };

    expect(
      restoreTelegramProviderIdentity(original, {
        update_id: 61,
        message: { from: 111, chat: null, text: "[redacted]" },
      }),
    ).toEqual({
      update_id: 61,
      message: { from: { id: 111 }, chat: { id: 111, type: "private" }, text: "[redacted]" },
    });
    expect(
      restoreTelegramProviderIdentity(original, {
        update_id: 61,
        message: { ...original.message, from: undefined },
      }),
    ).toStrictEqual(original);
    expect(
      restoreTelegramProviderIdentity(
        { update_id: 62, channel_post: { chat: channel, sender_chat: channel, text: "a" } },
        { update_id: 62, channel_post: { chat: channel, from: 55, text: "b" } },
      ),
    ).toEqual({ update_id: 62, channel_post: { chat: channel, sender_chat: channel, text: "b" } });
    expect(
      restoreTelegramProviderIdentity(
        { update_id: 63, message: { from: "raw", chat: 5, text: "a" } },
        { update_id: 63, message: { from: { id: 9 }, chat: { id: 9 }, text: "b" } },
      ),
    ).toEqual({ update_id: 63, message: { from: "raw", chat: 5, text: "b" } });
  });

  it("does not reintroduce content the policy dropped", () => {
    const original = {
      update_id: 81,
      message: {
        from: { id: 111 },
        chat: { id: 111, type: "private" },
        text: "secret",
        reply_to_message: {
          message_id: 1,
          from: { id: 222 },
          chat: { id: 111, type: "private" },
          text: "secret-quote",
        },
      },
    };
    const replacement = {
      update_id: 81,
      message: { from: { id: 111 }, chat: { id: 111, type: "private" }, text: "[redacted]" },
    };

    const restored = restoreTelegramProviderIdentity(original, replacement);

    expect(restored).toEqual(replacement);
    expect(JSON.stringify(restored)).not.toContain("secret");
  });
});
