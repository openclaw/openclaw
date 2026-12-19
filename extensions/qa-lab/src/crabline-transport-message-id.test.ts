import { describe, expect, it } from "vitest";
import { telegramApi, withTransport } from "./crabline-transport.test-support.js";

describe("Crabline provider-native inbound message identity", () => {
  it.each([
    ["telegram", "-1001234567890", "100001", /^\d+$/u],
    ["matrix", "main", "driver", /^\$[A-Za-z0-9_-]{43}$/u],
  ] as const)(
    "keeps %s message IDs consistent across the returned message and bus state",
    async (channel, id, senderId, nativeMessageId) => {
      await withTransport(channel, async (transport) => {
        const inbound = await transport.sendInbound({
          conversation: { id, kind: "group" },
          senderId,
          text: "provider-native identity",
        });
        expect(inbound.id).toMatch(nativeMessageId);
        expect(transport.state.getSnapshot()).toMatchObject({
          messages: [{ direction: "inbound", id: inbound.id }],
          events: [{ kind: "inbound-message", message: { id: inbound.id } }],
        });
      });
    },
  );

  it("preserves Telegram message IDs repeated across independent chats", async () => {
    const input = (id: string) => ({
      conversation: { id, kind: "group" as const },
      senderId: "100001",
      text: "Telegram chat",
    });
    await withTransport("telegram", async (firstTransport, _outputDir, busState) => {
      await withTransport(
        "telegram",
        async (secondTransport) => {
          const first = await firstTransport.sendInbound(input("-1001234567890"));
          const second = await secondTransport.sendInbound(input("-1001234567891"));
          expect(first.id).toBe(second.id);
          const identities = [first, second].map(({ id, conversation }) => ({
            id,
            conversation: { id: conversation.id },
          }));
          expect(busState.getSnapshot()).toMatchObject({
            messages: identities,
            events: identities.map((message) => ({ message })),
          });
          expect(() => busState.readMessage({ messageId: first.id })).toThrow(
            `qa-bus message id is ambiguous for selected account: ${first.id}`,
          );
        },
        undefined,
        busState,
      );
    });
  });

  it("replies to a Telegram bot send by the message_id Crabline assigned it", async () => {
    await withTransport("telegram", async (transport) => {
      const conversation = { id: "100001", kind: "direct" as const };
      const { post } = telegramApi(transport);
      await post("sendMessage", { chat_id: conversation.id, text: "first answer" });
      await post("sendMessage", { chat_id: conversation.id, text: "second answer" });
      const first = await transport.waitForOutbound({
        conversation,
        textIncludes: "first answer",
        timeoutMs: 1_000,
      });
      await transport.sendInbound({
        conversation,
        senderId: conversation.id,
        text: "follow-up",
        replyToId: first.id,
      });
      await expect(post("getUpdates", {})).resolves.toMatchObject({
        result: [
          {
            message: {
              reply_to_message: { from: { is_bot: true }, text: "first answer" },
              text: "follow-up",
            },
          },
        ],
      });
    });
  });

  it("rejects a Telegram reply to a message from another topic of the same chat", async () => {
    await withTransport("telegram", async (transport) => {
      const conversation = { id: "42", kind: "direct" as const };
      const { post, send } = telegramApi(transport);
      const messageId = await send(conversation.id, "10", "topic answer");
      const reply = (threadId: string, text: string) =>
        transport.sendInbound({
          conversation,
          senderId: conversation.id,
          text,
          threadId,
          replyToId: String(messageId),
        });
      await expect(reply("11", "cross-topic follow-up")).rejects.toThrow(
        "Crabline telegram inbound injection failed with HTTP 400.",
      );
      // editMessageText names no topic; the edited message keeps the one it was sent in.
      await post("editMessageText", {
        chat_id: conversation.id,
        message_id: messageId,
        text: "edited topic answer",
      });
      await reply("10", "same-topic follow-up");
      await expect(post("getUpdates", {})).resolves.toMatchObject({
        result: [
          {
            message: {
              message_thread_id: 10,
              reply_to_message: {
                message_id: messageId,
                message_thread_id: 10,
                text: "edited topic answer",
              },
              text: "same-topic follow-up",
            },
          },
        ],
      });
    });
  });
});
