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
  getChatSpy,
  getLoadConfigMock,
  getOnHandler,
  resolveExecApprovalSpy,
  sendMessageSpy,
} = await import("./bot.create-telegram-bot.test-harness.js");
const { createTelegramBotCore } = await import("./bot-core.js");
const { runWithTelegramSpooledReplayUpdate, runWithTelegramUpdateProcessingFrame } =
  await import("./bot-processing-outcome.js");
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
  { name: "sends the restart notice to the topic that getChat resolves", chatId: -1004201 },
  { name: "keeps a refused tap for retry when its topic is unknown", chatId: -1004202 },
])("$name", async ({ chatId }) => {
  const topicKnown = chatId === -1004201;
  getLoadConfigMock().mockReturnValue(
    makeTelegramConfig({
      groupPolicy: "open",
      groups: { "*": { requireMention: false } },
      execApprovals: { enabled: true, approvers: ["9"] },
    }),
  );
  if (topicKnown) {
    getChatSpy.mockResolvedValue({ id: chatId, type: "supergroup", is_forum: true });
  } else {
    getChatSpy.mockRejectedValue(new Error("getChat failed"));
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
  const failure: unknown = await getOnHandler("callback_query")(
    createTelegramCallbackContext({
      id: "restart-required",
      data: "tga1:e:o:req-1",
      message: { chat: { id: chatId, type: "supergroup" }, message_thread_id: 42 },
    }),
  ).catch((error: unknown) => error);

  expect(getChatSpy).toHaveBeenCalledWith(chatId);
  expect(
    resolveTelegramIngressNonRetryableFailure(new TelegramCallbackProcessingError(failure))?.reason,
  ).toBe(topicKnown ? "session-restart-required" : undefined);
  expect(sendMessageSpy.mock.calls).toEqual(
    topicKnown
      ? [[chatId, expect.stringContaining("tap the button again"), { message_thread_id: 42 }]]
      : [],
  );
  expect(failure === refusal).toBe(!topicKnown);
});
