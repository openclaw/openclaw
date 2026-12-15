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
const { prepareTelegramPreview3d } = await import("./preview-3d.js");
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

it("edits only the authorized preview photo while its views are available", async () => {
  const cfg = makeTelegramConfig({ dmPolicy: "allowlist", allowFrom: ["800"] });
  getLoadConfigMock().mockReturnValue(cfg);
  const bot = await createTelegramBotCore({
    buildContext: buildChannelInboundEventContext,
    token: "tok",
    botInfo: telegramBotInfoForTest,
  });
  const edit = vi.fn<typeof bot.api.editMessageMedia>().mockResolvedValue(true);
  bot.api.editMessageMedia = edit;
  const preview = await prepareTelegramPreview3d({
    cfg,
    accountId: "default",
    chatId: "800",
    preview: { portalId: "p4321", dimensions: "42 mm", views: ["side"] },
    text: "Enclosure",
    loadView: async () => ({ buffer: Buffer.from("side"), fileName: "side.png" }),
  });
  preview.remember(10);
  const callbackHandler = getOnHandler("callback_query");
  const reply_markup = { inline_keyboard: preview.buttons };
  const press = (id: string, from: number, messageId: number, data = "oc3d~side") =>
    callbackHandler(
      createTelegramCallbackContext({
        id,
        data,
        from: { id: from, first_name: "Member" },
        message: {
          message_id: messageId,
          chat: { id: 800, type: "private" },
          caption: preview.text,
          reply_markup,
        },
      }),
    );
  await press("unauthorized", 9, 10);
  await press("wrong-message", 800, 11);
  await press("wrong-button", 800, 10, "oc3d~top");
  expect(edit).not.toHaveBeenCalled();
  await press("allowed", 800, 10);
  expect(edit).toHaveBeenCalledExactlyOnceWith(
    800,
    10,
    expect.objectContaining({ type: "photo", caption: preview.text }),
    expect.objectContaining({ reply_markup }),
  );
  getLoadConfigMock().mockReturnValue(
    makeTelegramConfig({ ...cfg.channels!.telegram, actions: { editMessage: false } }),
  );
  await press("revoked", 800, 10);
  getLoadConfigMock().mockReturnValue(cfg);
  vi.mocked(Date.now).mockReturnValue(1_700_001_000_000);
  await press("expired", 800, 10);
  expect(edit).toHaveBeenCalledTimes(1);
  expect(sendMessageSpy).not.toHaveBeenCalled();
});
