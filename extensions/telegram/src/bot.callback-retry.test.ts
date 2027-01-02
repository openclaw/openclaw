import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import {
  clearPluginInteractiveHandlers,
  registerPluginInteractiveHandler,
} from "openclaw/plugin-sdk/plugin-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getOrCreateAccountThrottler, releaseAccountThrottler } from "./account-throttler.js";
import { makeTelegramConfig } from "./bot.config.test-support.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import { createTelegramCallbackContext } from "./bot.test-helpers.js";
import type { TelegramInteractiveHandlerContext } from "./interactive-dispatch.js";

const {
  answerCallbackQuerySpy,
  editMessageReplyMarkupSpy,
  getChatSpy,
  getLoadConfigMock,
  getOnHandler,
  resolveExecApprovalSpy,
  sendMessageSpy,
} = await import("./bot.create-telegram-bot.test-harness.js");
const { createTelegramBotCore } = await import("./bot-core.js");
const {
  createTelegramSpooledReplayDeferredParticipant,
  runWithTelegramSpooledReplayUpdate,
  runWithTelegramUpdateProcessingFrame,
} = await import("./bot-processing-outcome.js");
const { resolveTelegramIngressNonRetryableFailure, TelegramCallbackProcessingError } =
  await import("./telegram-ingress-non-retryable.js");
const makeConfig = () => makeTelegramConfig({ dmPolicy: "open", allowFrom: ["*"] });

beforeEach(async ({ onTestFinished }) => {
  vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
  const state = await createOpenClawTestState({ layout: "state-only" });
  onTestFinished(() => state.cleanup());
  clearPluginInteractiveHandlers();
  getLoadConfigMock().mockReturnValue(makeConfig());
});
afterEach(() => {
  clearPluginInteractiveHandlers();
  vi.restoreAllMocks();
});

async function createCallback(text: string, error?: string) {
  const handler = async ({ respond }: TelegramInteractiveHandlerContext) => {
    await respond.reply({ text });
    if (error) {
      throw new Error(error);
    }
    return { handled: true };
  };
  registerPluginInteractiveHandler("callback-fixture", {
    channel: "telegram",
    namespace: "callback-fixture",
    // SAFETY: The registry erases channel context; only Telegram dispatches this fixture.
    handler: (context) => handler(context as TelegramInteractiveHandlerContext),
  });
  await createTelegramBotCore({
    buildContext: buildChannelInboundEventContext,
    token: "tok",
    botInfo: telegramBotInfoForTest,
  });
  const context = createTelegramCallbackContext({
    id: "callback-fixture",
    data: "callback-fixture:choice",
  });
  return { context, callbackHandler: getOnHandler("callback_query") };
}

it("reports a spooled callback failure to the ingress owner", async () => {
  const message = "Callback delivery failed";
  const text = "This action is no longer available.";
  const { callbackHandler, context } = await createCallback(text, message);
  const update = { update_id: 404, callback_query: context.callbackQuery };
  const { value } = await runWithTelegramSpooledReplayUpdate(update, () =>
    runWithTelegramUpdateProcessingFrame(() => callbackHandler({ ...context, update })),
  );
  expect(value.result).toEqual({
    kind: "failed-retryable",
    error: new Error(message),
  });
  expect(sendMessageSpy).toHaveBeenCalledExactlyOnceWith(1234, text, undefined);
});

it("processes a callback action after its acknowledgment expires", async () => {
  answerCallbackQuerySpy.mockRejectedValueOnce(new Error("400: query is too old"));
  const { callbackHandler, context } = await createCallback("Action completed.");
  await callbackHandler(context);
  expect(sendMessageSpy).toHaveBeenCalledExactlyOnceWith(1234, "Action completed.", undefined);
});

it.each([
  { data: "mdl1~x", chat: { id: 1234, type: "private" } },
  { data: "tgcb1:x", chat: { id: -1005678, type: "supergroup" } },
  { data: "tgcmd:/status", chat: { id: -1005678, type: "supergroup" } },
])("leaves a live card alone when $data is pressed with inline buttons off", async (params) => {
  const { data, chat } = params;
  getLoadConfigMock().mockReturnValue(
    makeTelegramConfig({
      dmPolicy: "allowlist",
      allowFrom: ["800"],
      groupPolicy: "allowlist",
      groups: { "-1005678": { requireMention: false } },
      capabilities: { inlineButtons: "off" },
    }),
  );
  await createTelegramBotCore({
    buildContext: buildChannelInboundEventContext,
    token: "tok",
    botInfo: telegramBotInfoForTest,
  });
  const callbackHandler = getOnHandler("callback_query");
  const press = (senderId: number, callbackData: string) =>
    callbackHandler(
      createTelegramCallbackContext({
        id: `cbq-${senderId}-${callbackData}`,
        data,
        from: { id: senderId, first_name: "Member" },
        message: {
          chat,
          reply_markup: { inline_keyboard: [[{ text: "Button", callback_data: callbackData }]] },
        },
      }),
    );

  await press(9, "tga1:e:o:approval");
  await press(800, "tga1:e:o:approval");
  expect(editMessageReplyMarkupSpy).not.toHaveBeenCalled();
  expect(sendMessageSpy).not.toHaveBeenCalled();

  await press(9, data);
  expect(sendMessageSpy).not.toHaveBeenCalled();
  await press(800, data);
  expect(editMessageReplyMarkupSpy).toHaveBeenCalledExactlyOnceWith(chat.id, 10, {
    reply_markup: { inline_keyboard: [] },
  });
  expect(sendMessageSpy).toHaveBeenCalledExactlyOnceWith(
    chat.id,
    "This action is no longer available.",
    undefined,
  );
});

it.each([
  {
    name: "fails a refused tap for good once its restart notice reaches the resolved topic",
    chatId: -1004201,
    message: { message_thread_id: 42 },
    sendError: undefined,
    reason: "session-restart-required",
    sent: { message_thread_id: 42 },
  },
  {
    name: "keeps a refused tap for retry when Telegram does not accept the notice",
    chatId: -1004202,
    message: { message_thread_id: 42 },
    sendError: new Error("503: Service Unavailable"),
    reason: undefined,
    sent: { message_thread_id: 42 },
  },
  {
    name: "fails a refused tap for good when the notice can never be delivered",
    chatId: -1004203,
    message: { message_thread_id: 42 },
    sendError: new Error("403: Forbidden: bot was kicked from the supergroup chat"),
    reason: "recipient-unreachable",
    sent: { message_thread_id: 42 },
  },
  {
    name: "keeps a refused tap for retry when the forum lookup fails",
    chatId: -1004204,
    message: { message_thread_id: 42 },
    lookupFails: true,
  },
  {
    name: "keeps a refused tap for retry when the forum lookup fails for a card without a topic",
    chatId: -1004207,
    message: {},
    lookupFails: true,
  },
  {
    name: "keeps a refused tap for retry when an inaccessible forum card has no topic",
    chatId: -1004205,
    message: { date: 0 },
  },
  {
    name: "keeps a refused tap for retry when an inaccessible private-topic card has no topic",
    chatId: 4206,
    message: { date: 0 },
  },
  {
    name: "keeps a refused tap for retry when stale bot information hides private topics",
    chatId: 4208,
    message: { date: 0 },
    topicsEnabled: false,
  },
  {
    name: "keeps a refused tap for retry when bot information does not mention private topics",
    chatId: 4209,
    message: { date: 0 },
    topicsEnabled: undefined,
  },
  {
    name: "fails a refused tap for good once its notice reaches a readable private card's topic",
    chatId: 4210,
    message: { message_thread_id: 42, is_topic_message: true },
    topicsEnabled: false,
    reason: "session-restart-required",
    sent: { message_thread_id: 42 },
  },
  {
    name: "fails a refused tap for good once its notice reaches a readable private card's main chat",
    chatId: 4211,
    message: {},
    reason: "session-restart-required",
    sent: undefined,
    sentToMainChat: true,
  },
])("$name", async (row) => {
  const { chatId, message, lookupFails, sendError, reason, sent, sentToMainChat } = row;
  getLoadConfigMock().mockReturnValue(
    makeTelegramConfig({
      dmPolicy: "open",
      allowFrom: ["*"],
      groupPolicy: "open",
      groups: { "*": { requireMention: false } },
      execApprovals: { enabled: true, approvers: ["9"] },
    }),
  );
  const isPrivate = chatId > 0;
  if (lookupFails) {
    getChatSpy.mockRejectedValue(new Error("getChat failed"));
  } else {
    getChatSpy.mockResolvedValue({ id: chatId, type: "supergroup", is_forum: true });
  }
  if (sendError) {
    sendMessageSpy.mockRejectedValue(sendError);
  }
  const refusal = Object.assign(new Error("Session access facts are unavailable"), {
    name: "SessionSharingAuthorityUnknownError",
  });
  resolveExecApprovalSpy.mockRejectedValueOnce(refusal);
  await createTelegramBotCore({
    buildContext: buildChannelInboundEventContext,
    token: "tok",
    botInfo: telegramBotInfoForTest,
  });
  const context = createTelegramCallbackContext({
    id: "restart-required",
    data: "tga1:e:o:req-1",
    message: { chat: { id: chatId, type: isPrivate ? "private" : "supergroup" }, ...message },
  });
  const me = {
    username: "openclaw_bot",
    has_topics_enabled: "topicsEnabled" in row ? row.topicsEnabled : isPrivate,
  };
  const update = { update_id: 405, callback_query: context.callbackQuery };
  const failure: unknown = await runWithTelegramSpooledReplayUpdate(update, () =>
    getOnHandler("callback_query")({ ...context, me, update }),
  ).then(
    async ({ deferredWork }) => {
      const result = await deferredWork?.task;
      return result?.kind === "failed-retryable" ? result.error : result;
    },
    (error: unknown) => error,
  );

  expect(getChatSpy).toHaveBeenCalledTimes(isPrivate ? 0 : 1);
  expect(sendMessageSpy.mock.calls).toEqual(
    sent || sentToMainChat ? [[chatId, expect.stringContaining("tap the button again"), sent]] : [],
  );
  expect(
    resolveTelegramIngressNonRetryableFailure(new TelegramCallbackProcessingError(failure))?.reason,
  ).toBe(reason);
  if (reason !== "session-restart-required") {
    expect(failure).toBe(sendError ?? refusal);
  }
});

it("leaves a refused turn from a plugin button to its own retry", async () => {
  const refusal = Object.assign(new Error("Session access facts are unavailable"), {
    name: "SessionSharingAuthorityUnknownError",
  });
  registerPluginInteractiveHandler("callback-fixture", {
    channel: "telegram",
    namespace: "callback-fixture",
    handler: async () => {
      createTelegramSpooledReplayDeferredParticipant("plugin-turn")?.settle({
        kind: "failed-retryable",
        error: refusal,
      });
      throw refusal;
    },
  });
  await createTelegramBotCore({
    buildContext: buildChannelInboundEventContext,
    token: "tok",
    botInfo: telegramBotInfoForTest,
  });
  const context = createTelegramCallbackContext({
    id: "plugin-turn",
    data: "callback-fixture:choice",
  });
  const update = { update_id: 407, callback_query: context.callbackQuery };
  const { deferredWork } = await runWithTelegramSpooledReplayUpdate(update, () =>
    runWithTelegramUpdateProcessingFrame(() =>
      getOnHandler("callback_query")({ ...context, update }),
    ),
  );

  expect(deferredWork?.key).toBe("plugin-turn");
  expect(await deferredWork?.task).toEqual({ kind: "failed-retryable", error: refusal });
  expect(sendMessageSpy).not.toHaveBeenCalled();
});

it("does not send a queued restart notice after its ingress owner stops", async ({
  onTestFinished,
}) => {
  getLoadConfigMock().mockReturnValue(
    makeTelegramConfig({
      dmPolicy: "open",
      allowFrom: ["*"],
      execApprovals: { enabled: true, approvers: ["9"] },
    }),
  );
  resolveExecApprovalSpy.mockRejectedValueOnce(
    Object.assign(new Error("Session access facts are unavailable"), {
      name: "SessionSharingAuthorityUnknownError",
    }),
  );
  const token = "queued-restart-notice";
  onTestFinished(async () => {
    await releaseAccountThrottler(token);
  });
  const { transformer } = getOrCreateAccountThrottler(token);
  const queue = createDeferred();
  const network = vi.fn().mockResolvedValue({ ok: true, result: { message_id: 11 } });
  sendMessageSpy.mockImplementationOnce(async () => {
    await queue.promise;
    return await transformer(network, "sendMessage", { chat_id: 1234, text: "notice" });
  });
  await createTelegramBotCore({
    buildContext: buildChannelInboundEventContext,
    token: "tok",
    botInfo: telegramBotInfoForTest,
  });
  const context = createTelegramCallbackContext({ id: "stopped", data: "tga1:e:o:req-1" });
  const update = { update_id: 406, callback_query: context.callbackQuery };
  const owner = new AbortController();
  const { deferredWork } = await runWithTelegramSpooledReplayUpdate(
    update,
    () => getOnHandler("callback_query")({ ...context, update }),
    {
      abortSignal: owner.signal,
      onAdopted: vi.fn(),
      onDeferred: vi.fn(),
      onAdoptionFinalizing: vi.fn(),
      onAbandoned: vi.fn(),
    },
  );
  expect(sendMessageSpy).toHaveBeenCalledOnce();

  const stopped = new Error("ingress stopped");
  owner.abort(stopped);
  queue.resolve();
  await expect(sendMessageSpy.mock.results[0]?.value).rejects.toBe(stopped);
  expect(network).not.toHaveBeenCalled();
  expect(await deferredWork?.task).toEqual({ kind: "failed-retryable", error: stopped });
});
