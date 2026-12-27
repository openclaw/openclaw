import assert from "node:assert/strict";
import type { Message } from "grammy/types";
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTelegramCallbackMessageActions } from "./bot-handlers.callback-actions.js";
import { telegramPlugin } from "./channel.js";
import { createTelegramDraftStream } from "./draft-stream.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import {
  clearTelegramRuntimeForTest as clearTelegramRuntime,
  resetTelegramMessageCacheForTest,
} from "./runtime.test-support.js";
import { sendTypingTelegram } from "./send-actions.js";
import { sendMessageTelegram } from "./send-message.js";
import { sendPollTelegram } from "./send-special.js";
import {
  resolveTelegramTestUpload,
  useTelegramHttpFixture,
} from "./send.telegram-http.test-support.js";

const DIRECT_CHAT_ID = -100321;
const DIRECT_TOPIC_ID = 77;
const DIRECT_TARGET = `${DIRECT_CHAT_ID}:direct-topic:${DIRECT_TOPIC_ID}`;
const DIRECT_THREAD = { id: DIRECT_TOPIC_ID, scope: "direct-messages" as const };
const USER = { id: 700, is_bot: false, first_name: "Subscriber" };
const CHAT = { id: DIRECT_CHAT_ID, type: "supergroup" };
const topic = (topic_id: number) => ({ topic_id, user: USER });
const mediaEditError = new Error("400: Bad Request: there is no text in the message to edit");

function directMessagesMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    message_id: 41,
    date: 1_700_000_000,
    chat: {
      ...CHAT,
      title: "Channel Direct Messages",
      is_direct_messages: true,
    },
    direct_messages_topic: topic(DIRECT_TOPIC_ID),
    from: USER,
    text: "button",
    ...overrides,
  };
}

describe("Telegram topic transport payloads", () => {
  const fixture = useTelegramHttpFixture();
  const { requests, cfg } = fixture;
  const sendOptions = () => ({ cfg, token: cfg.channels.telegram.botToken, api: fixture.bot.api });
  const jsonFor = (method: string) => {
    const request = requests.find((candidate) => candidate.method === method);
    assert(request, `Missing ${method} request`);
    return request.fields;
  };
  function expectDirectPayload(method: string) {
    const payload = jsonFor(method);
    expect(payload).toMatchObject({ direct_messages_topic_id: DIRECT_TOPIC_ID });
    expect(payload).not.toHaveProperty("message_thread_id");
  }
  function callbackActions(overrides: Record<string, unknown> = {}) {
    return createTelegramCallbackMessageActions({
      bot: fixture.bot,
      callbackMessage: directMessagesMessage(overrides) as unknown as Message,
      threadSpec: DIRECT_THREAD,
    });
  }

  beforeEach(() => {
    fixture.responseFor = (method, fields) =>
      method.startsWith("send")
        ? directMessagesMessage({
            message_id: requests.length + 100,
            chat: { ...CHAT, is_direct_messages: fields.direct_messages_topic_id !== undefined },
            direct_messages_topic:
              fields.direct_messages_topic_id !== undefined
                ? topic(Number(fields.direct_messages_topic_id))
                : undefined,
            text: "accepted",
          })
        : true;
    resetPluginStateStoreForTests();
    resetTelegramMessageCacheForTest();
    setTelegramPluginStateRuntimeForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearTelegramRuntime();
    resetTelegramMessageCacheForTest();
    resetPluginStateStoreForTests();
  });

  it("serializes direct draft destinations while keeping edits topic-free", async () => {
    const direct = createTelegramDraftStream({
      api: fixture.bot.api,
      chatId: DIRECT_CHAT_ID,
      thread: DIRECT_THREAD,
    });
    direct.update("direct preview");
    await direct.flush();
    direct.update("direct preview updated");
    await direct.flush();
    await direct.discard?.();

    expectDirectPayload("sendMessage");
    expect(jsonFor("editMessageText")).not.toHaveProperty("message_thread_id");
    expect(jsonFor("editMessageText")).not.toHaveProperty("direct_messages_topic_id");
  });

  it("serializes a channel Direct Messages document through real multipart transport", async () => {
    await sendMessageTelegram(DIRECT_TARGET, "document", {
      ...sendOptions(),
      mediaUrl: "/tmp/direct-topic-proof.pdf",
      mediaAccess: {
        localRoots: ["/tmp"],
        readFile: async () => Buffer.from("%PDF-1.7 direct-topic-proof"),
      },
    });

    const fields = jsonFor("sendDocument");
    expect(fields.direct_messages_topic_id).toBe("77");
    expect(fields).not.toHaveProperty("message_thread_id");
    expect(resolveTelegramTestUpload(fields, "document")).toBeInstanceOf(File);
  });

  it("round-trips a persisted direct-topic conversation into the canonical Bot API field", async () => {
    const directRef = telegramPlugin.messaging?.resolveInboundConversation?.({
      to: `telegram:${DIRECT_TARGET}`,
      isGroup: true,
    });
    expect(directRef?.conversationId).toBe(DIRECT_TARGET);
    assert(directRef?.conversationId, "expected direct-topic conversation reference");
    const persistedRef = structuredClone({
      conversationId: directRef.conversationId,
      parentConversationId: directRef.parentConversationId,
    });
    const target = telegramPlugin.messaging?.resolveDeliveryTarget?.(persistedRef);
    assert(target?.to, "expected persisted direct-topic delivery target");
    setTelegramPluginStateRuntimeForTests();
    await sendMessageTelegram(target.to, "roundtrip", {
      ...sendOptions(),
      messageThreadId: target.threadId ? Number(target.threadId) : undefined,
    });

    expectDirectPayload("sendMessage");
  });

  it("serializes local rich delivery through the canonical direct topic field", async () => {
    await sendMessageTelegram(DIRECT_TARGET, "**rich**", {
      ...sendOptions(),
      cfg: { ...cfg, channels: { telegram: { ...cfg.channels.telegram, richMessages: true } } },
    });

    expectDirectPayload("sendRichMessage");
  });

  it("rejects poll and typing for channel Direct Messages without transport", async () => {
    await expect(
      sendPollTelegram(
        DIRECT_TARGET,
        { question: "Choose", options: ["A", "B"], maxSelections: 1 },
        sendOptions(),
      ),
    ).rejects.toThrow(/polls are not supported in channel Direct Messages/i);
    await expect(sendTypingTelegram(DIRECT_TARGET, sendOptions())).rejects.toThrow(
      /typing is not supported in channel Direct Messages/i,
    );
    expect(requests).toHaveLength(0);
  });

  it.each([false, true])(
    "preserves routing and the original card until a long callback replacement finishes (rejected=%s)",
    async (rejectReplacement) => {
      const text = `${"a".repeat(3997)}🦊 ${"b".repeat(3998)}\n\n${"c".repeat(1000)}`;
      const expectedChunks = [`${"a".repeat(3997)}🦊`, "b".repeat(3998), "c".repeat(1000)];
      const actions = callbackActions({ business_connection_id: "business-long-1" });
      let sendAttempts = 0;
      fixture.handleRequest = (method, fields, response) => {
        if (method === "editMessageText" && String(fields.text).trim().length > 4096) {
          response.writeHead(400);
          response.end(
            JSON.stringify({
              ok: false,
              error_code: 400,
              description: "Bad Request: MESSAGE_TOO_LONG",
            }),
          );
          return true;
        }
        if (method !== "sendMessage" || ++sendAttempts !== 2 || !rejectReplacement) {
          return false;
        }
        response.writeHead(503);
        response.end(
          JSON.stringify({ ok: false, error_code: 503, description: "Service Unavailable" }),
        );
        return true;
      };
      const replacement = actions.editCallbackMessageWithButtons(text, fixture.buttons);
      if (rejectReplacement) {
        const failure = await replacement.catch((error: unknown) => error);
        expect(isChannelPartialDeliveryError(failure)).toBe(true);
        expect(failure).toMatchObject({
          message: expect.stringContaining("Service Unavailable"),
          deliveryResult: { messageIds: ["102"], visibleReplySent: true },
        });
        expect(requests.map(({ method }) => method)).toEqual([
          "editMessageText",
          "sendMessage",
          "sendMessage",
        ]);
        return;
      }
      await replacement;
      const sends = requests.filter(({ method }) => method === "sendMessage");
      expect(sends.map(({ fields }) => fields.text)).toEqual(expectedChunks);
      for (const { fields } of sends) {
        expect(fields).toMatchObject({
          business_connection_id: "business-long-1",
          direct_messages_topic_id: DIRECT_TOPIC_ID,
        });
        expect(fields).not.toHaveProperty("message_thread_id");
      }
      expect(sends.slice(0, -1).every(({ fields }) => fields.reply_markup === undefined)).toBe(
        true,
      );
      expect(sends.at(-1)?.fields.reply_markup).toEqual({ inline_keyboard: fixture.buttons });
      expect(requests.at(-1)).toMatchObject({
        method: "deleteBusinessMessages",
        fields: { business_connection_id: "business-long-1", message_ids: [41] },
      });
    },
  );

  it.each([
    { name: "4001 characters", text: "A".repeat(4001) },
    { name: "4096 characters", text: "A".repeat(4096) },
    { name: "padded text", text: `${" ".repeat(200)}${"A".repeat(4000)}` },
  ])("keeps an accepted $name edit in place", async ({ text }) => {
    fixture.responseFor = (method, fields) =>
      method === "editMessageText"
        ? directMessagesMessage({ message_id: fields.message_id, text: String(fields.text).trim() })
        : undefined;
    const edited = await callbackActions().editCallbackMessage(text);
    expect(edited).toMatchObject({ message_id: 41, text: text.trim() });
    expect(requests).toEqual([
      {
        method: "editMessageText",
        fields: { chat_id: DIRECT_CHAT_ID, message_id: 41, text },
      },
    ]);
  });

  it.each([
    {
      description: "Bad Request: message is too long",
      code: 400,
      params: undefined,
      replace: true,
    },
    { description: "Bad Request: MESSAGE_TOO_LONG", code: 400, params: undefined, replace: true },
    { description: "Bad Request: chat not found", code: 400, params: undefined, replace: false },
    { description: "Service Unavailable", code: 503, params: undefined, replace: false },
    {
      description: "Bad Request: MESSAGE_TOO_LONG",
      code: 400,
      params: { parse_mode: "HTML" as const },
      replace: false,
    },
    {
      description: "Bad Request: MESSAGE_TOO_LONG",
      code: 400,
      params: { entities: [{ type: "bold" as const, offset: 0, length: 1 }] },
      replace: false,
    },
  ])(
    "only replaces a plain edit after a structured size rejection ($description, replace=$replace)",
    async ({ description, code, params, replace }) => {
      fixture.handleRequest = (method, _fields, response) => {
        if (method !== "editMessageText") {
          return false;
        }
        response.writeHead(code);
        response.end(JSON.stringify({ ok: false, error_code: code, description }));
        return true;
      };
      const editing = callbackActions().editCallbackMessage("A".repeat(4100), params);
      if (!replace) {
        await expect(editing).rejects.toThrow(description);
        expect(requests.map(({ method }) => method)).toEqual(["editMessageText"]);
        return;
      }
      await editing;
      expect(requests.map(({ method }) => method)).toEqual([
        "editMessageText",
        "sendMessage",
        "sendMessage",
        "deleteMessage",
      ]);
      expect(
        requests.filter(({ method }) => method === "sendMessage").map(({ fields }) => fields.text),
      ).toEqual(["A".repeat(4000), "A".repeat(100)]);
    },
  );

  it.each([false, true])(
    "only removes a business media callback after its text replacement succeeds (rejected=%s)",
    async (rejectReplacement) => {
      const actions = callbackActions({
        business_connection_id: "business-media-1",
        text: undefined,
        caption: "Choose an action",
      });
      fixture.handleRequest = (method, _fields, response) => {
        const description =
          method === "editMessageText"
            ? mediaEditError.message
            : method === "sendMessage" && rejectReplacement
              ? "Bad Request: replacement rejected"
              : undefined;
        if (!description) {
          return false;
        }
        response.writeHead(400);
        response.end(JSON.stringify({ ok: false, error_code: 400, description }));
        return true;
      };
      const replacement = actions.editCallbackMessageWithButtons("Replacement", []);
      if (rejectReplacement) {
        await expect(replacement).rejects.toThrow("replacement rejected");
        expect(requests.map((request) => request.method)).toEqual([
          "editMessageText",
          "sendMessage",
        ]);
        return;
      }
      await replacement;

      expect(requests.map((request) => request.method)).toEqual([
        "editMessageText",
        "sendMessage",
        "deleteBusinessMessages",
      ]);
      expect(jsonFor("deleteBusinessMessages")).toEqual({
        business_connection_id: "business-media-1",
        message_ids: [41],
      });
      expect(jsonFor("sendMessage")).toMatchObject({
        business_connection_id: "business-media-1",
        direct_messages_topic_id: DIRECT_TOPIC_ID,
        text: "Replacement",
      });
    },
  );
});
