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
  resolveExecApprovalSpy,
  answerCallbackQuerySpy,
  editMessageReplyMarkupSpy,
  getLoadConfigMock,
  getOnHandler,
  sendMessageSpy,
} = await import("./bot.create-telegram-bot.test-harness.js");
const { telegramApprovalNativeRuntime } = await import("./approval-handler.runtime.js");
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

it("requires a current matching Telegram receipt and authorized sender for disclosed login", async () => {
  const nowMs = Date.now();
  const expiresAtMs = nowMs + 60_000;
  const warningText =
    "The same command can behave differently if your shell configuration changes. This approval covers both the command shown and anything your shell runs automatically at startup.\n\nAlways allow lets this agent repeat the exact command on this host without asking again, even if what runs at startup changes.";
  const id = "req-123";
  const request = {
    id,
    createdAtMs: nowMs,
    expiresAtMs,
    request: {
      command: "/bin/sh -lc 'echo ok'",
      agentId: "reports-east",
      warningText,
      cwd: "/home/dev/work",
      loginOperation: "a".repeat(64),
    },
  };
  const view = {
    approvalId: id,
    approvalKind: "exec" as const,
    phase: "pending" as const,
    title: "Exec approval",
    metadata: [],
    commandText: request.request.command,
    host: "gateway" as const,
    agentId: request.request.agentId,
    warningText,
    expiresAtMs,
    actions: (["allow-once", "deny"] as const).map((decision) => ({
      decision,
      label: decision === "deny" ? "Deny" : "Allow once",
      style: decision === "deny" ? ("danger" as const) : ("success" as const),
      command: "/approve " + id + " " + decision,
      action: {
        type: "approval" as const,
        approvalId: id,
        approvalKind: "exec" as const,
        decision,
        ...(decision === "allow-once" ? { reviewedOperation: "dynamic-login" as const } : {}),
      },
    })),
  };
  const params = {
    cfg: {},
    accountId: "default",
    context: { token: "test" },
    request,
    view,
    approvalKind: "exec" as const,
    nowMs,
  };
  const pendingPayload =
    await telegramApprovalNativeRuntime.presentation.buildPendingPayload(params);
  expect(JSON.stringify(pendingPayload)).not.toContain("even if what runs at startup changes.");
  expect(pendingPayload.text).toContain("Agent: reports-east");
  expect(pendingPayload.text).toContain(warningText.split("\n\n")[0]);
  expect(pendingPayload.text).not.toContain("lets this agent repeat");

  const data = JSON.stringify(pendingPayload.buttons).match(/tga1:l:o:[a-zA-Z0-9_-]+/)?.[0];
  expect(data).toBeDefined();
  expect(Buffer.byteLength(data!)).toBeLessThanOrEqual(64);
  getLoadConfigMock().mockReturnValue(
    makeTelegramConfig({
      allowFrom: ["800"],
      dmPolicy: "allowlist",
      execApprovals: { enabled: true, approvers: ["800"] },
    }),
  );
  await createTelegramBotCore({
    buildContext: buildChannelInboundEventContext,
    token: "tok",
    botInfo: telegramBotInfoForTest,
  });
  const callback = getOnHandler("callback_query");
  let sequence = 0;
  const press = async (chat = 1234, message = 42, sender = 800) =>
    callback(
      createTelegramCallbackContext({
        id: "cbq-login-" + sequence++,
        data: data!,
        from: { id: sender, first_name: "Member" },
        message: {
          chat: { id: chat, type: "private" },
          message_id: message,
          reply_markup: { inline_keyboard: [[{ text: "Allow once", callback_data: data! }]] },
        },
      }),
    );
  await press();
  const bind = async () =>
    telegramApprovalNativeRuntime.interactions?.bindPending?.({
      ...params,
      pendingPayload,
      entry: { chatId: "1234", messageId: "42" },
    });
  await bind();
  await press(1235);
  await press(1234, 43);
  await press(1234, 42, 9);
  expect(resolveExecApprovalSpy).not.toHaveBeenCalled();
  await press();
  await press();
  expect(resolveExecApprovalSpy).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      approvalId: id,
      reviewedOperation: "dynamic-login",
      decision: "allow-once",
    }),
  );
  await bind();
  vi.spyOn(Date, "now").mockReturnValue(expiresAtMs);
  await press();
  expect(resolveExecApprovalSpy).toHaveBeenCalledOnce();
  const cut = await telegramApprovalNativeRuntime.presentation.buildPendingPayload({
    ...params,
    view: { ...view, commandText: "a".repeat(4200) },
  });
  expect(cut.text).toContain("Review the full request");
  expect(cut.text).toContain(warningText.split("\n\n")[0]);
  expect(cut.text).not.toContain("lets this agent repeat");
  expect(JSON.stringify(cut.buttons)).not.toContain("tga1:l:");
  expect(JSON.stringify(cut.buttons)).toContain("tga1:e:d:");
});
