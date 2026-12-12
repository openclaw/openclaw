import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import {
  clearPluginInteractiveHandlers,
  registerPluginInteractiveHandler,
} from "openclaw/plugin-sdk/plugin-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeTelegramConfig } from "./bot.config.test-support.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import { createTelegramCallbackContext } from "./bot.test-helpers.js";
import type { TelegramInteractiveHandlerContext } from "./interactive-dispatch.js";

const {
  answerCallbackQuerySpy,
  editMessageReplyMarkupSpy,
  getLoadConfigMock,
  getOnHandler,
  sendMessageSpy,
} = await import("./bot.create-telegram-bot.test-harness.js");
const { createTelegramBotCore } = await import("./bot-core.js");
const { runWithTelegramSpooledReplayUpdate, runWithTelegramUpdateProcessingFrame } =
  await import("./bot-processing-outcome.js");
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

it("splits an oversized callback reply so the chat keeps working", async () => {
  const text = `${"a".repeat(3_999)}\n${"b".repeat(2_000)}`;
  const { callbackHandler, context } = await createCallback(text);
  const update = { update_id: 405, callback_query: context.callbackQuery };
  const { value } = await runWithTelegramSpooledReplayUpdate(update, () =>
    runWithTelegramUpdateProcessingFrame(() => callbackHandler({ ...context, update })),
  );
  expect(value.result).toBeUndefined();
  const chunks = sendMessageSpy.mock.calls.map(([, chunk]) => chunk as string);
  expect(chunks).toEqual(["a".repeat(3_999), "b".repeat(2_000)]);
  for (const chunk of chunks) {
    expect(chunk.length).toBeLessThanOrEqual(4_000);
  }
});

it("replays accepted prefix chunks when a later chunk send fails transiently", async () => {
  const firstChunk = "a".repeat(4_000);
  const secondChunk = `\n${"b".repeat(2_000)}`;
  const { callbackHandler, context } = await createCallback(`${firstChunk}${secondChunk}`);
  sendMessageSpy.mockImplementationOnce(async () => ({ message_id: 77 }));
  sendMessageSpy.mockImplementationOnce(async () => {
    throw new Error("503: Bad Gateway: retry later");
  });
  const update = { update_id: 406, callback_query: context.callbackQuery };
  const first = await runWithTelegramSpooledReplayUpdate(update, () =>
    runWithTelegramUpdateProcessingFrame(() => callbackHandler({ ...context, update })),
  );
  expect(first.value.result?.kind).toBe("failed-retryable");
  const second = await runWithTelegramSpooledReplayUpdate(update, () =>
    runWithTelegramUpdateProcessingFrame(() => callbackHandler({ ...context, update })),
  );
  expect(second.value.result).toBeUndefined();
  const chunks = sendMessageSpy.mock.calls.map(([, chunk]) => chunk as string);
  expect(chunks).toEqual([firstChunk, "b".repeat(2_000), firstChunk, "b".repeat(2_000)]);
});

it.each([
  { case: "a reply that fits one message stays single-send", text: "a".repeat(4_001), sends: 1 },
  {
    case: "a reply over the platform limit splits with buttons on the final chunk",
    text: `${"a".repeat(4_500)}\n${"b".repeat(100)}`,
    sends: 2,
  },
])("keeps a reply's buttons attached to the card: $case", async ({ text, sends }) => {
  const handler = async ({ respond }: TelegramInteractiveHandlerContext) => {
    await respond.reply({ text, buttons: [[{ text: "Next", callback_data: "next" }]] });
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
  await getOnHandler("callback_query")(context);
  const calls = sendMessageSpy.mock.calls.map(([, chunk, params]) => ({ chunk, params }));
  const keyboard = { inline_keyboard: [[{ text: "Next", callback_data: "next" }]] };
  expect(calls).toHaveLength(sends);
  expect(calls.map((call) => call.params)).toEqual(
    calls.map((_, index) => (index === calls.length - 1 ? { reply_markup: keyboard } : undefined)),
  );
  if (sends === 1) {
    expect(calls[0]?.chunk).toBe(text);
  } else {
    expect(calls.map((call) => call.chunk).join("")).toBe(text);
  }
});

it("does not let trailing padding smuggle an oversized reply onto the single-send path", async () => {
  const text = `${"a".repeat(4_000)}${"\n".repeat(4_000)}`;
  const handler = async ({ respond }: TelegramInteractiveHandlerContext) => {
    await respond.reply({ text, buttons: [[{ text: "Next", callback_data: "next" }]] });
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
  await getOnHandler("callback_query")(context);
  const calls = sendMessageSpy.mock.calls.map(([, chunk, params]) => ({ chunk, params }));
  expect(calls).toEqual([
    {
      chunk: "a".repeat(4_000),
      params: { reply_markup: { inline_keyboard: [[{ text: "Next", callback_data: "next" }]] } },
    },
  ]);
  for (const call of calls) {
    expect((call.chunk as string).length).toBeLessThanOrEqual(4_096);
  }
});

it("keeps a card of astral characters intact when its code points fit the platform limit", async () => {
  const text = "😀".repeat(2_100);
  const handler = async ({ respond }: TelegramInteractiveHandlerContext) => {
    await respond.reply({ text, buttons: [[{ text: "Next", callback_data: "next" }]] });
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
  await getOnHandler("callback_query")(context);
  expect(text.length).toBe(4_200);
  const calls = sendMessageSpy.mock.calls.map(([, chunk, params]) => ({ chunk, params }));
  expect(calls).toEqual([
    {
      chunk: text,
      params: { reply_markup: { inline_keyboard: [[{ text: "Next", callback_data: "next" }]] } },
    },
  ]);
});

it("sends nothing for a reply that is only whitespace", async () => {
  const { callbackHandler, context } = await createCallback("\n".repeat(5_000));
  await callbackHandler(context);
  expect(sendMessageSpy).not.toHaveBeenCalled();
});

it("skips a whitespace-only callback chunk and keeps buttons on the last delivered chunk", async () => {
  const text = `${"a".repeat(4_000)}\n${"\n".repeat(4_000)}b`;
  const handler = async ({ respond }: TelegramInteractiveHandlerContext) => {
    await respond.reply({ text, buttons: [[{ text: "Next", callback_data: "next" }]] });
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
  await getOnHandler("callback_query")(context);
  const calls = sendMessageSpy.mock.calls.map(([chat, chunk, params]) => ({
    chat,
    chunk: chunk as string,
    params,
  }));
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual({ chat: 1234, chunk: "a".repeat(4_000), params: undefined });
  expect(calls[1]).toEqual({
    chat: 1234,
    chunk: "b",
    params: { reply_markup: { inline_keyboard: [[{ text: "Next", callback_data: "next" }]] } },
  });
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

  // An unlisted sender and an allowed sender both press a live approval card with data not on it.
  await press(9, "tga1:e:o:approval");
  await press(800, "tga1:e:o:approval");
  expect(editMessageReplyMarkupSpy).not.toHaveBeenCalled();
  expect(sendMessageSpy).not.toHaveBeenCalled();

  // A stale control that really carries the data still ends for the allowed sender only.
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
