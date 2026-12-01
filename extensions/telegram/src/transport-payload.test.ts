import assert from "node:assert/strict";
import type { Message } from "grammy/types";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTelegramCallbackMessageActions } from "./bot-handlers.callback-actions.js";
import { createTelegramCallbackApprovalRuntime } from "./bot-handlers.callback-router-controls.js";
import type { TelegramThreadSpec } from "./bot/helpers.js";
import { telegramPlugin } from "./channel.js";
import { createTelegramDraftStream } from "./draft-stream.js";
import type { TelegramInputRichMessage } from "./rich-message.js";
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
const DIRECT_THREAD: TelegramThreadSpec = { id: DIRECT_TOPIC_ID, scope: "direct-messages" };
const USER = { id: 700, is_bot: false, first_name: "Subscriber" };
const CHAT = {
  id: DIRECT_CHAT_ID,
  type: "supergroup",
  title: "Channel Direct Messages",
} satisfies Message["chat"];
const topic = (topic_id: number) => ({ topic_id, user: USER });

function directMessagesMessage(overrides: Partial<Message> = {}): Message {
  return {
    message_id: 41,
    date: 1_700_000_000,
    chat: { ...CHAT, is_direct_messages: true },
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
  function callbackActions(overrides: Partial<Message> = {}) {
    return createTelegramCallbackMessageActions({
      bot: fixture.bot,
      callbackMessage: directMessagesMessage(overrides),
      threadSpec: DIRECT_THREAD,
    });
  }

  beforeEach(() => {
    fixture.responseFor = (method, fields) => {
      if (!method.startsWith("send")) {
        return true;
      }
      const topicId = fields.direct_messages_topic_id;
      return directMessagesMessage({
        message_id: requests.length + 100,
        chat: topicId === undefined ? CHAT : { ...CHAT, is_direct_messages: true },
        direct_messages_topic: topicId === undefined ? undefined : topic(Number(topicId)),
        text: "accepted",
      });
    };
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
            ? "Bad Request: there is no text in the message to edit"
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
      const [outcome] = await Promise.allSettled([replacement]);
      const expected = rejectReplacement
        ? { status: "rejected", reason: { description: "Bad Request: replacement rejected" } }
        : { status: "fulfilled", value: true };
      expect(outcome).toMatchObject(expected);

      expect(requests.map(({ method }) => method)).toEqual([
        "editMessageText",
        "sendMessage",
        ...(rejectReplacement ? [] : ["deleteBusinessMessages"]),
      ]);
      expect(requests.find(({ method }) => method === "deleteBusinessMessages")?.fields).toEqual(
        rejectReplacement
          ? undefined
          : { business_connection_id: "business-media-1", message_ids: [41] },
      );
      expect(jsonFor("sendMessage")).toMatchObject({
        business_connection_id: "business-media-1",
        direct_messages_topic_id: DIRECT_TOPIC_ID,
        text: "Replacement",
      });
    },
  );

  const notModified = "Bad Request: message is not modified";
  const richEditError = "Bad Request: RICH_MESSAGE_ENTITIES_INVALID";
  const rejectedReplacement = "Bad Request: replacement rejected";
  it.each([
    { description: richEditError },
    { description: "Bad Request: can't parse InputRichBlock", business: true },
    { description: "Bad Request: RICH_MESSAGE_TIMEOUT_INVALID", business: true, clear: true },
    { description: notModified, business: true },
    { description: "Forbidden: bot was blocked by the user", code: 403, editRejected: true },
    { description: "Bad Request: message to edit not found", editRejected: true },
    { description: richEditError, sendCode: 400 },
    { description: richEditError, sendCode: 500 },
  ])(
    "handles a rich callback edit rejection ($description, send $sendCode)",
    async ({ description, code = 400, business, clear, editRejected, sendCode }) => {
      const richMessage = {
        blocks: [{ type: "paragraph", text: { type: "bold", text: "Replacement" } }],
        skip_entity_detection: true,
      } satisfies TelegramInputRichMessage;
      const businessParams = business ? { business_connection_id: "business-rich-1" } : {};
      const buttons = [[{ text: "Continue", callback_data: "mdl_prov" }]];
      const replyMarkup = { inline_keyboard: buttons };
      const actions = callbackActions({
        ...businessParams,
        text: undefined,
        rich_message: { blocks: [{ type: "paragraph", text: "Current picker" }] },
        reply_markup: replyMarkup,
      });
      const deleteMethod = business ? "deleteBusinessMessages" : "deleteMessage";
      const editFailure = { error_code: code, description };
      const sendFailure = {
        error_code: sendCode ?? 500,
        description: sendCode === 400 ? rejectedReplacement : "Internal Server Error",
      };
      const deleteErr = { error_code: 400, description: "Bad Request: message can't be deleted" };
      const failures: Partial<Record<string, typeof editFailure>> = {
        editMessageText: editFailure,
        ...(sendCode ? { sendMessage: sendFailure } : {}),
        ...(clear ? { [deleteMethod]: deleteErr } : {}),
      };
      fixture.handleRequest = (method, _fields, response) => {
        const rejection =
          description === notModified && method === "editMessageText" && requests.length === 1
            ? { error_code: 500, description: "Internal Server Error" }
            : failures[method];
        if (!rejection) {
          return false;
        }
        response.writeHead(rejection.error_code);
        response.end(JSON.stringify({ ok: false, ...rejection }));
        return true;
      };

      const replacement = actions.editCallbackMessageWithButtons("<b>Replacement</b>", buttons, {
        parse_mode: "HTML",
        richMessage,
        retryTransientEdit: true,
      });
      const [outcome] = await Promise.allSettled([replacement]);
      const failure = editRejected ? editFailure : sendCode === 400 ? sendFailure : undefined;
      const expected = failure
        ? { status: "rejected", reason: failure }
        : { status: "fulfilled", value: sendCode !== 500 };
      expect(outcome).toMatchObject(expected);
      const target = { chat_id: DIRECT_CHAT_ID, message_id: 41 };
      const emptyMarkup = { inline_keyboard: [] };
      const payloads = {
        editMessageText: {
          ...target,
          rich_message: richMessage,
          reply_markup: replyMarkup,
          ...businessParams,
        },
        sendMessage: {
          chat_id: DIRECT_CHAT_ID,
          direct_messages_topic_id: DIRECT_TOPIC_ID,
          text: "<b>Replacement</b>",
          parse_mode: "HTML",
          reply_markup: replyMarkup,
          ...businessParams,
        },
        deleteMessage: target,
        deleteBusinessMessages: { ...businessParams, message_ids: [41] },
        editMessageReplyMarkup: { ...target, reply_markup: emptyMarkup, ...businessParams },
      };
      const replaces = description !== notModified && !editRejected;
      const step = (name: keyof typeof payloads, include?: boolean) => (include ? [name] : []);
      const methods: (keyof typeof payloads)[] = [
        "editMessageText",
        ...step("editMessageText", description === notModified),
        ...step("sendMessage", replaces),
        ...step(deleteMethod, replaces && !sendCode),
        ...step("editMessageReplyMarkup", clear),
      ];
      expect(requests.map(({ method, fields }) => ({ method, fields }))).toStrictEqual(
        methods.map((method) => ({ method, fields: payloads[method] })),
      );
    },
  );

  it("edits an approval receipt as text on a rich callback message", async () => {
    const senderId = String(USER.id);
    const execApprovals = { enabled: true, approvers: [senderId] };
    const approval = createTelegramCallbackApprovalRuntime({
      accountId: "default",
      runtimeCfg: { ...cfg, channels: { telegram: { ...cfg.channels.telegram, execApprovals } } },
      senderId,
      actions: callbackActions({
        text: undefined,
        rich_message: { blocks: [{ type: "paragraph", text: "Approval request" }] },
      }),
    });

    await approval.handleMalformedReserved();

    expect(requests).toHaveLength(1);
    expect(jsonFor("editMessageText")).toStrictEqual({
      chat_id: DIRECT_CHAT_ID,
      message_id: 41,
      text: expect.stringMatching(/approval/i),
      reply_markup: { inline_keyboard: [] },
    });
  });
});
