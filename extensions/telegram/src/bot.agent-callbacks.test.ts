import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import {
  clearPluginInteractiveHandlers,
  registerPluginInteractiveHandler,
} from "openclaw/plugin-sdk/plugin-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeTelegramConfig, type TelegramChannelConfig } from "./bot.config.test-support.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import { createTelegramCallbackContext } from "./bot.test-helpers.js";
import type { TelegramInteractiveHandlerContext } from "./interactive-dispatch.js";
import {
  buildTelegramOpaqueCallbackData,
  liveTelegramStopButtons,
} from "./native-command-callback-data.js";

const {
  answerCallbackQuerySpy,
  dispatchReplyWithBufferedBlockDispatcher,
  editMessageReplyMarkupSpy,
  getChatSpy,
  getLoadConfigMock,
  getOnHandler,
  replySpy,
  sendMessageSpy,
} = await import("./bot.create-telegram-bot.test-harness.js");
const { createTelegramBotCore } = await import("./bot-core.js");

const AGENT_CALLBACK = "::/pick a|1";

const buildLegacyAgentCallback = (value: string) =>
  buildTelegramOpaqueCallbackData(value).replace(/^tgcb1:/u, "tgac1:");

const useConfig = (telegram: TelegramChannelConfig) =>
  getLoadConfigMock().mockReturnValue(makeTelegramConfig(telegram));

beforeEach(async ({ onTestFinished }) => {
  const state = await createOpenClawTestState({ layout: "state-only" });
  onTestFinished(() => state.cleanup());
  clearPluginInteractiveHandlers();
  useConfig({ dmPolicy: "open", allowFrom: ["*"] });
});
afterEach(() => {
  clearPluginInteractiveHandlers();
  vi.restoreAllMocks();
});

const rowMessage = (data: string) => ({
  reply_markup: undefined,
  text: undefined,
  rich_message: {
    blocks: [
      { type: "paragraph", text: "Quote A" },
      { type: "buttons", buttons: [{ text: "Approve", callback_data: data }] },
    ],
  },
});

const startBot = () =>
  createTelegramBotCore({
    buildContext: buildChannelInboundEventContext,
    token: "tok",
    botInfo: telegramBotInfoForTest,
  });

async function tap(data: string, message: Record<string, unknown> = {}, from?: { id: number }) {
  await startBot();
  await pressButton(data, message, from);
}

async function pressButton(
  data: string,
  message: Record<string, unknown> = {},
  from?: { id: number },
  updateId?: number,
) {
  await getOnHandler("callback_query")(
    createTelegramCallbackContext({
      id: "cbq-agent-choice",
      data,
      updateId,
      ...(from ? { from: { ...from, first_name: "Eve" } } : {}),
      message: {
        reply_markup: { inline_keyboard: [[{ text: "Pick", callback_data: data }]] },
        ...message,
      },
    }),
  );
}

it("delivers an unclaimed agent tap to the agent as data without the mark", async () => {
  await tap(AGENT_CALLBACK);

  expect(replySpy).toHaveBeenCalledOnce();
  const body = replySpy.mock.calls[0]?.[0].Body;
  expect(body).toContain("callback_data: /pick a|1");
  expect(body).not.toContain(AGENT_CALLBACK);
  expect(editMessageReplyMarkupSpy).toHaveBeenCalledWith(1234, 10, {
    reply_markup: { inline_keyboard: [] },
  });
  expect(sendMessageSpy).not.toHaveBeenCalled();
});

it("delivers an agent button already sent by v2026.11.5", async () => {
  await tap("tgac1:17dsn:pick:beta");

  expect(replySpy.mock.calls[0]?.[0].Body).toContain("callback_data: pick:beta");
  expect(replySpy.mock.calls[0]?.[0].Body).not.toContain("tgac1");
});

it("keeps the routing of a v2026.11.5 agent button whose value starts with the mark", async () => {
  const handler = vi.fn(async (_ctx: unknown) => ({ handled: true }));
  registerPluginInteractiveHandler("pick-owner", {
    channel: "telegram",
    namespace: "pick",
    handler,
  });
  await tap(buildLegacyAgentCallback("::pick:a"));

  expect(handler).not.toHaveBeenCalled();
  expect(replySpy.mock.calls[0]?.[0].Body).toContain("callback_data: ::pick:a");
});

it("offers an agent tap to the plugin that owns its value first", async () => {
  const handler = vi.fn(async (_ctx: unknown) => ({ handled: true }));
  registerPluginInteractiveHandler("pick-owner", {
    channel: "telegram",
    namespace: "pick",
    handler,
  });
  await tap("::pick:a");

  expect(handler).toHaveBeenCalledOnce();
  expect(handler.mock.calls[0]?.[0]).toMatchObject({
    callback: { data: "pick:a", namespace: "pick", payload: "a" },
  });
  expect(replySpy).not.toHaveBeenCalled();
});

it("delivers a tap on a row inside the message and leaves the row there", async () => {
  await tap("::approve a", rowMessage("::approve a"));

  expect(replySpy.mock.calls[0]?.[0].Body).toContain("callback_data: approve a");
  expect(editMessageReplyMarkupSpy).not.toHaveBeenCalled();
});

it("lets a plugin clear the buttons of a message that only has rows", async () => {
  let cleared: unknown;
  registerPluginInteractiveHandler("pick-owner", {
    channel: "telegram",
    namespace: "pick",
    handler: async (context) => {
      const { respond } = context as TelegramInteractiveHandlerContext;
      cleared = await respond.clearButtons().then(() => "nothing to clear", String);
      return { handled: true };
    },
  });
  editMessageReplyMarkupSpy.mockRejectedValueOnce(
    new Error("400: Bad Request: message is not modified"),
  );
  await tap("::pick:a", rowMessage("::pick:a"));

  expect(cleared).toBe("nothing to clear");
});

it("delivers an agent tap in a mention-gated group", async () => {
  useConfig({ groupPolicy: "open", groups: { "*": { requireMention: true } } });
  await tap(AGENT_CALLBACK, { chat: { id: -100999, type: "supergroup", title: "Ops" } });

  expect(replySpy).toHaveBeenCalledOnce();
  expect(replySpy.mock.calls[0]?.[0].Body).toContain("callback_data: /pick a|1");
});

it("ignores an agent tap from a sender outside the allowlist", async () => {
  useConfig({ dmPolicy: "allowlist", allowFrom: ["1"] });
  await tap(AGENT_CALLBACK, {}, { id: 9 });

  expect(replySpy).not.toHaveBeenCalled();
  expect(sendMessageSpy).not.toHaveBeenCalled();
  expect(editMessageReplyMarkupSpy).not.toHaveBeenCalled();
});

it.each([
  ["an unclaimed plugin control", buildTelegramOpaqueCallbackData("pick:a"), "all"],
  ["an agent control with inline buttons off", AGENT_CALLBACK, "off"],
] as const)("expires %s", async (_name, data, inlineButtons) => {
  useConfig({ dmPolicy: "open", allowFrom: ["*"], capabilities: { inlineButtons } });
  await tap(data);

  expect(replySpy).not.toHaveBeenCalled();
  expect(sendMessageSpy).toHaveBeenCalledExactlyOnceWith(
    1234,
    "This action is no longer available.",
    undefined,
  );
});

it.each([
  { data: "tgcmd:/stop", sid: "callback:cbq-agent-choice", secondsBeforeArrival: 1 },
  { data: "tgcmd:/status", sid: "cbq-agent-choice", secondsBeforeArrival: 0 },
])("stamps a tapped $data with its arrival time", async ({ data, sid, secondsBeforeArrival }) => {
  vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_500);
  await tap(data);

  const ctx = dispatchReplyWithBufferedBlockDispatcher.mock.calls[0]?.[0].ctx;
  expect(ctx?.MessageSid).toBe(sid);
  expect(ctx?.Timestamp).toBe((1_800_000_000 - secondsBeforeArrival) * 1000);
});

it("stamps a /stop submitted by a plugin button like a tapped one", async () => {
  vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_500);
  registerPluginInteractiveHandler("pick-owner", {
    channel: "telegram",
    namespace: "pick",
    handler: async () => ({ handled: true, submitText: "/stop" }),
  });
  await tap("::pick:a");

  const ctx = dispatchReplyWithBufferedBlockDispatcher.mock.calls[0]?.[0].ctx;
  expect(ctx).toMatchObject({
    MessageSid: "callback:cbq-agent-choice",
    Timestamp: 1_799_999_999_000,
  });
});

const STOP_TAP = {
  data: "tgstop",
  message: {
    chat: { id: -100999, type: "supergroup", title: "Ops" },
    reply_markup: { inline_keyboard: [[{ text: "⏹ Stop", callback_data: "tgstop" }]] },
  },
};

const LIVE_STOP_MESSAGE = { message_id: 78, reply_markup: STOP_TAP.message.reply_markup };
beforeEach(() => {
  liveTelegramStopButtons.clear();
  liveTelegramStopButtons.add("default:1234:78");
});

const dispatchedStops = () =>
  dispatchReplyWithBufferedBlockDispatcher.mock.calls.map(([{ ctx }]) => ({
    text: ctx.CommandBody,
    authorized: ctx.CommandAuthorized,
    cancelled: ctx.CommandCancelledQueuedCount,
  }));
const STOPPED = { text: "/stop", authorized: true, cancelled: undefined };

it("answers a Stop tap from someone who may not stop the run without posting", async () => {
  useConfig({ groupPolicy: "allowlist", groupAllowFrom: ["1"], groups: { "*": {} } });
  await tap(STOP_TAP.data, STOP_TAP.message, { id: 9 });

  expect(answerCallbackQuerySpy.mock.calls).toEqual([
    ["cbq-agent-choice", { text: "You are not authorized to stop this run." }],
  ]);
  expect(sendMessageSpy).not.toHaveBeenCalled();
  expect(editMessageReplyMarkupSpy).not.toHaveBeenCalled();
  expect(replySpy).not.toHaveBeenCalled();
});

it.each([
  ["a leftover Stop button", STOP_TAP.message.reply_markup.inline_keyboard],
  ["a plugin button with the same data", [[{ text: "Halt", callback_data: "tgstop" }]]],
])("stops nothing and keeps the buttons when %s is tapped", async (_name, inline_keyboard) => {
  useConfig({ groupPolicy: "allowlist", groupAllowFrom: ["9"], groups: { "*": {} } });
  liveTelegramStopButtons.add("default:-100999:77");
  await tap(
    STOP_TAP.data,
    { ...STOP_TAP.message, message_id: 76, reply_markup: { inline_keyboard } },
    { id: 9 },
  );

  expect(answerCallbackQuerySpy.mock.calls).toEqual([
    ["cbq-agent-choice", { text: "This Stop button is out of date." }],
  ]);
  expect(editMessageReplyMarkupSpy).not.toHaveBeenCalled();
  expect(sendMessageSpy).not.toHaveBeenCalled();
  expect(dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
});

it("lets someone allowed only through commands.allowFrom stop a live run", async () => {
  getLoadConfigMock().mockReturnValue(
    makeTelegramConfig(
      { groupPolicy: "allowlist", groupAllowFrom: ["1"], groups: { "*": {} } },
      { commands: { native: true, allowFrom: { telegram: ["9"] } } },
    ),
  );
  liveTelegramStopButtons.add("default:-100999:77");
  await tap(STOP_TAP.data, { ...STOP_TAP.message, message_id: 77 }, { id: 9 });

  expect(answerCallbackQuerySpy.mock.calls).toEqual([["cbq-agent-choice"]]);
  expect(dispatchedStops()).toEqual([STOPPED]);
  expect(answerCallbackQuerySpy.mock.invocationCallOrder[0]).toBeLessThan(
    dispatchReplyWithBufferedBlockDispatcher.mock.invocationCallOrder[0] ?? 0,
  );
});

it("stops without waiting for Telegram to confirm the tap", async () => {
  const confirmed = createDeferred<boolean>();
  answerCallbackQuerySpy.mockImplementationOnce(() => confirmed.promise);
  const tapped = tap(STOP_TAP.data, LIVE_STOP_MESSAGE);
  try {
    await vi.waitFor(() => expect(dispatchedStops()).toEqual([STOPPED]), { timeout: 5_000 });
  } finally {
    confirmed.resolve(true);
    await tapped;
  }
});

it("leaves removing the button to the run that owns the live message", async () => {
  await tap(STOP_TAP.data, LIVE_STOP_MESSAGE);

  expect(dispatchedStops()).toEqual([STOPPED]);
  expect(editMessageReplyMarkupSpy).not.toHaveBeenCalled();
});

it("refuses a group tap from someone allowed only in private chats", async () => {
  useConfig({
    allowFrom: ["9"],
    groupPolicy: "open",
    groupAllowFrom: ["1"],
    groups: { "*": {} },
  });
  liveTelegramStopButtons.add("default:-100999:77");
  await tap(STOP_TAP.data, { ...STOP_TAP.message, message_id: 77 }, { id: 9 });

  expect(answerCallbackQuerySpy.mock.calls).toEqual([
    ["cbq-agent-choice", { text: "You are not authorized to stop this run." }],
  ]);
  expect(dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
});

it("stops in a private chat for someone allowed only through commands.allowFrom", async () => {
  getLoadConfigMock().mockReturnValue(
    makeTelegramConfig(
      { dmPolicy: "allowlist", allowFrom: ["1"] },
      { commands: { native: true, allowFrom: { telegram: ["9"] } } },
    ),
  );
  await tap(STOP_TAP.data, LIVE_STOP_MESSAGE, { id: 9 });

  expect(dispatchedStops()).toEqual([STOPPED]);
});

it("cancels the sender's waiting message when Stop is tapped", async () => {
  getLoadConfigMock().mockReturnValue(
    makeTelegramConfig(
      { dmPolicy: "open", allowFrom: ["*"] },
      { messages: { inbound: { debounceMs: 60_000 } } },
    ),
  );
  await startBot();
  await getOnHandler("message")({
    message: {
      chat: { id: 1234, type: "private" },
      from: { id: 9, first_name: "Ada" },
      date: 1_736_380_801,
      message_id: 11,
      text: "and also this",
    },
    me: telegramBotInfoForTest,
    getFile: async () => ({}),
  });
  const sendNext = () =>
    getOnHandler("message")({
      message: {
        chat: { id: 1234, type: "private" },
        from: { id: 9, first_name: "Ada" },
        date: 1_736_380_802,
        message_id: 12,
        text: "sent after the tap",
      },
      me: telegramBotInfoForTest,
      getFile: async () => ({}),
    });
  answerCallbackQuerySpy.mockImplementationOnce(async () => {
    await sendNext();
    return true;
  });
  await pressButton(STOP_TAP.data, LIVE_STOP_MESSAGE);

  expect(dispatchedStops()).toEqual([{ ...STOPPED, cancelled: 1 }]);
});

it.each([
  ["a Stop tap", -100777, "sent before", 103],
  ["a typed /stop", -100778, "sent before", 103],
  ["a Stop tap after a long message", -100779, "A".repeat(4090), 102],
])(
  "answers a message received while %s waits for its permission check",
  async (name, chatId, before, nextMessageId) => {
    getLoadConfigMock().mockReturnValue(
      makeTelegramConfig(
        {
          groupPolicy: "allowlist",
          groupAllowFrom: ["9"],
          groups: { "*": { requireMention: false } },
        },
        { messages: { inbound: { debounceMs: 40_000 } } },
      ),
    );
    liveTelegramStopButtons.add(`default:${chatId}:78`);
    const chat = { id: chatId, type: "supergroup", title: "Ops" };
    const send = async (id: number, text: string, isForum?: boolean, messageId = id) => {
      const message = {
        chat: { ...chat, ...(isForum === undefined ? {} : { is_forum: isForum }) },
        from: { id: 9, first_name: "Ada" },
        date: 1_736_380_800 + id,
        message_id: messageId,
        text,
      };
      await getOnHandler("message")({
        update: { update_id: id, message },
        message,
        me: telegramBotInfoForTest,
        getFile: async () => ({}),
      });
    };
    const createBuffers = vi.spyOn(
      await import("./bot-handlers.inbound-buffer.js"),
      "createTelegramInboundBuffers",
    );
    await startBot();
    const buffers = createBuffers.mock.results[0];
    if (buffers?.type !== "return") {
      throw new Error("Expected the bot's inbound buffers");
    }
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      getChatSpy.mockImplementationOnce(async () => {
        await send(101, before, false);
        await send(103, "sent after", false, nextMessageId);
        return { ...chat, is_forum: false };
      });
      await (name.startsWith("a Stop tap")
        ? pressButton(STOP_TAP.data, { ...LIVE_STOP_MESSAGE, chat }, undefined, 102)
        : send(102, "/stop"));
      expect(getChatSpy).toHaveBeenCalledOnce();

      const flush = timers.mock.calls.findLast(
        ([, delay]) => Number(delay) > 39_000 && Number(delay) <= 40_000,
      )?.[0];
      (flush as () => void)();
      await buffers.value.inboundDebouncer.drain();
      expect(dispatchedStops().map(({ text }) => text)).toEqual(["/stop", "sent after"]);
      expect(dispatchedStops()[0]).toEqual({ ...STOPPED, cancelled: 1 });
    } finally {
      timers.mockRestore();
    }
  },
);

it("leaves a button whose data only resembles Stop to its owner", async () => {
  await tap(` ${STOP_TAP.data} `, LIVE_STOP_MESSAGE);

  expect(replySpy.mock.calls[0]?.[0].Body).toContain("callback_data: tgstop");
});
