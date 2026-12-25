import {
  createEmptyPluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { getSessionBindingService } from "openclaw/plugin-sdk/conversation-binding-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createInteractiveConversationBindingHelpers } from "openclaw/plugin-sdk/plugin-runtime";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createRuntimeEnv } from "openclaw/plugin-sdk/plugin-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleFeishuMessage } from "./bot.js";
import { cardActionReplayGuard, resolvedCardActionChatTypes } from "./card-action-state.js";
import { handleFeishuCardAction, type FeishuCardActionEvent } from "./card-action.js";
import {
  createFeishuCardInteractionEnvelope as envelope,
  type FeishuCardInteractionEnvelope,
} from "./card-interaction.js";
import { expectFeishuCardButtonRow } from "./card-test-helpers.js";
import {
  FEISHU_APPROVAL_CANCEL_ACTION as CANCEL,
  FEISHU_APPROVAL_CONFIRM_ACTION as CONFIRM,
  FEISHU_APPROVAL_REQUEST_ACTION as REQUEST,
} from "./card-ux-approval.js";
import { buildFeishuPresentationCard, resolveFeishuRichReply } from "./presentation-card.js";
import { createFeishuThreadBindingManager } from "./thread-bindings.js";

const { createClient, getChat, sendCard, sendMessage } = vi.hoisted(() => ({
  createClient: vi.fn(),
  getChat: vi.fn(),
  sendCard: vi.fn<typeof import("./send.js").sendCardFeishu>(),
  sendMessage: vi.fn<typeof import("./send.js").sendMessageFeishu>(),
}));
// mock-isolation: Pin the selected account without consulting operator configuration.
vi.mock("./accounts.js", () => ({
  resolveFeishuRuntimeAccount: vi.fn().mockReturnValue({ accountId: "mock-account" }),
}));
vi.mock("./bot.js", () => ({ handleFeishuMessage: vi.fn() }));
// mock-isolation: Resolve chat metadata through the fixture client, never the Feishu API.
vi.mock("./client.js", () => ({ createFeishuClient: createClient }));
// mock-isolation: Observe card and message sends without external delivery.
vi.mock("./send.js", () => ({
  sendCardFeishu: sendCard,
  sendMessageFeishu: sendMessage,
}));

const log = vi.fn();
const runtime = { ...createRuntimeEnv(), log };
const maxDate = 8_640_000_000_000_000;
const context = () => ({ u: "u123", h: "chat1", e: Date.now() + 60_000 });
const quickAction = (overrides: Partial<Omit<FeishuCardInteractionEnvelope, "oc">> = {}) =>
  envelope({
    k: "quick",
    a: "feishu.quick_actions.help",
    q: "/help",
    c: { ...context(), t: "group" },
    ...overrides,
  });
const approvalAction = (expiresAt = Date.now() + 60_000) =>
  envelope({
    k: "meta",
    a: REQUEST,
    m: { command: "/new", prompt: "Start?" },
    c: { ...context(), s: "session", e: expiresAt },
  });
const cardEvent = (
  value: Record<string, unknown> = quickAction(),
  overrides: Partial<FeishuCardActionEvent> = {},
): FeishuCardActionEvent => ({
  operator: { open_id: "u123", user_id: "uid1", union_id: "un1" },
  token: "callback-token",
  action: { value, tag: "button" },
  context: { chat_id: "chat1" },
  ...overrides,
});
const dispatch = (
  event = cardEvent(),
  options: Omit<Parameters<typeof handleFeishuCardAction>[0], "cfg" | "event"> = {},
) => handleFeishuCardAction({ cfg: {}, event, runtime, ...options });
const inbound = () => vi.mocked(handleFeishuMessage).mock.calls[0]?.[0].event;
const message = () => inbound()?.message;
const expectNotice = (text: unknown) =>
  expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({ to: "chat:chat1", text });
const sentButtons = () => expectFeishuCardButtonRow(sendCard.mock.calls[0]?.[0]?.card);
const buttonEvent = (index: number, overrides: Partial<FeishuCardActionEvent> = {}) =>
  cardEvent(sentButtons()[index]?.value as Record<string, unknown>, {
    token: "approval-callback",
    ...overrides,
  });

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => afterEach(cleanup));
let bindingManager: ReturnType<typeof createFeishuThreadBindingManager> | undefined;
beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("feishu-card-action-"));
  vi.clearAllMocks();
  getChat.mockReset().mockResolvedValue({ code: 0, data: { chat_type: "group" } });
  createClient.mockReset().mockReturnValue({ im: { chat: { get: getChat } } });
  vi.mocked(handleFeishuMessage).mockReset().mockResolvedValue(undefined);
  cardActionReplayGuard.clearMemory();
  resolvedCardActionChatTypes.clear();
});

afterEach(async () => {
  vi.useRealTimers();
  bindingManager?.stop();
  bindingManager = undefined;
  await closeOpenClawStateDatabaseAsync();
  resetPluginStateStoreForTests();
  resetPluginRuntimeStateForTest();
  vi.unstubAllEnvs();
});

it.each(["Allow once", "Always allow", "Deny", "different user"])(
  "handles the rendered binding approval: %s",
  async (action) => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    bindingManager = createFeishuThreadBindingManager({ cfg: {}, accountId: "mock-account" });
    const conversation = {
      channel: "feishu",
      accountId: "mock-account",
      conversationId: "chat1",
    };
    const helpers = createInteractiveConversationBindingHelpers({
      registration: { pluginId: "fixture-plugin", pluginRoot: tempDirs.make("feishu-plugin-") },
      senderId: "u123",
      conversation,
    });
    const requested = await helpers.requestConversationBinding({ summary: "Fixture binding" });
    if (requested.status !== "pending") {
      throw new Error("Expected a pending plugin binding approval");
    }
    const presentation = resolveFeishuRichReply(requested.reply).presentation;
    if (!presentation) {
      throw new Error("Expected a rendered approval card");
    }
    const card = buildFeishuPresentationCard({ presentation });
    const label = action === "different user" ? "Allow once" : action;
    const button = card.body.elements[action === "Always allow" ? 1 : action === "Deny" ? 2 : 0];
    expect(button).toMatchObject({ tag: "button", text: { content: label } });
    const value = (button?.behaviors as Array<{ value: Record<string, unknown> }> | undefined)?.[0]
      ?.value;
    await dispatch(
      cardEvent(value, action === "different user" ? { operator: { open_id: "u999" } } : {}),
    );

    const binding = await getSessionBindingService().resolveByConversationAsync(conversation);
    if (action === "Deny" || action === "different user") {
      expect(binding).toBeNull();
      expectNotice(expect.stringContaining(action === "Deny" ? "Denied" : "expired"));
    } else {
      expect(binding?.targetSessionKey).toMatch(/^plugin-binding:fixture-plugin:/);
      expectNotice(
        action === "Allow once"
          ? "Allowed fixture-plugin to bind this conversation once. Fixture binding"
          : "Allowed fixture-plugin to bind this conversation. Fixture binding",
      );
    }
    expect(handleFeishuMessage).not.toHaveBeenCalled();
    if (action === "different user") {
      await dispatch(cardEvent(value, { token: "requester-click" }));
      expect((await helpers.getCurrentConversationBinding())?.pluginId).toBe("fixture-plugin");
      expect(handleFeishuMessage).not.toHaveBeenCalled();
    }
  },
);

it.each(["cancel", "approval", "invalid"])(
  "does not repeat a completed %s effect after restarting",
  async (kind) => {
    const event = cardEvent(
      kind === "approval" ? approvalAction() : envelope({ k: "meta", a: CANCEL, c: context() }),
      kind === "invalid" ? { operator: { open_id: "u999" } } : {},
    );
    await dispatch(event);
    const effect = kind === "approval" ? sendCard : sendMessage;
    expect(effect).toHaveBeenCalledTimes(1);
    await closeOpenClawStateDatabaseAsync();
    cardActionReplayGuard.clearMemory();
    await dispatch(event);
    expect(effect).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 15 * 60_000);
    await dispatch(event);
    expect(sendCard.mock.calls.length + sendMessage.mock.calls.length).toBe(2);
  },
);

it("handles card action with JSON object payload without logging content", async () => {
  await dispatch(cardEvent({ a: "b" }, { context: { chat_id: "" } }));
  expect(message()).toMatchObject({ content: '{"text":"{\\"a\\":\\"b\\"}"}', chat_id: "u123" });
  expect(log.mock.calls.flat().join("\n")).not.toContain('{"a":"b"}');
});

it("dispatches an agent button tap as data without the mark", async () => {
  await dispatch(cardEvent(quickAction({ a: "feishu.payload.button", q: "::/pick a" })));
  expect(message()).toMatchObject({ content: JSON.stringify({ text: "callback_data: /pick a" }) });
});

it("opens approval cards with resolved DM type and preserved interaction context", async () => {
  getChat.mockResolvedValueOnce({ code: 0, data: { chat_mode: "p2p" } });
  await dispatch(cardEvent(approvalAction()), { accountId: "main" });
  const expected = { u: "u123", h: "chat1", t: "p2p", s: "session", e: expect.any(Number) };
  const sent = sendCard.mock.calls[0]?.[0];
  expect(sent).toMatchObject({
    to: "chat:chat1",
    accountId: "main",
    card: { header: { title: { content: "Confirm action" } } },
  });
  const buttons = expectFeishuCardButtonRow(sent?.card);
  expect(buttons.map((button) => button.value)).toEqual([
    expect.objectContaining({ a: CONFIRM, q: "/new", c: expected }),
    expect.objectContaining({ a: CANCEL, c: expected }),
  ]);
  expect(handleFeishuMessage).not.toHaveBeenCalled();
});

it.each(["confirm", "cancel"] as const)(
  "dispatches the emitted approval %s button",
  async (action) => {
    await dispatch(cardEvent(approvalAction()));
    const event = buttonEvent(action === "confirm" ? 0 : 1, { open_message_id: "om_card" });
    await dispatch(event, { botOpenId: "ou_bot" });
    await dispatch(event, { botOpenId: "ou_bot" });
    if (action === "confirm") {
      expect(message()).toMatchObject({
        chat_id: "chat1",
        chat_type: "group",
        content: '{"text":"/new"}',
        reply_target_message_id: "om_card",
        typing_target_message_id: "om_card",
      });
      expect(inbound()?.sender.sender_id).toEqual({
        open_id: "u123",
        user_id: "uid1",
        union_id: "un1",
      });
      expect(message()?.mentions).toEqual([
        { key: "mention_bot", id: { open_id: "ou_bot" }, name: "bot" },
      ]);
      expect(handleFeishuMessage).toHaveBeenCalledTimes(1);
    } else {
      expectNotice("Cancelled.");
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(handleFeishuMessage).not.toHaveBeenCalled();
    }
    const logs = log.mock.calls.flat().join("\n");
    expect(logs).toContain("skipping duplicate card action token");
    expect(logs).not.toContain(event.token);
  },
);

it("does not open approval cards when the expiry would exceed a valid Date", async () => {
  vi.useFakeTimers({ now: maxDate });
  await dispatch(cardEvent(approvalAction(maxDate)), { accountId: "main" });
  expect(sendCard).not.toHaveBeenCalled();
  expectNotice(expect.stringContaining("payload is invalid"));
});

it.each(["p2p", "group"] as const)(
  "preserves explicit %s callbacks during lookup outages",
  async (chatType) => {
    getChat.mockRejectedValueOnce(new Error("lookup unavailable"));
    await dispatch(cardEvent(quickAction({ c: { ...context(), t: chatType } })), {
      botOpenId: "ou_bot",
    });
    expect(message()).toMatchObject({ chat_id: "chat1", chat_type: chatType });
    expect(message()?.mentions).toEqual(
      chatType === "group"
        ? [{ key: "mention_bot", id: { open_id: "ou_bot" }, name: "bot" }]
        : undefined,
    );
    expect(getChat).not.toHaveBeenCalled();
  },
);

it.each(["expired", "different user", "different conversation"] as const)(
  "rejects an emitted approval belonging to %s",
  async (reason) => {
    vi.useFakeTimers({ now: 100 });
    await dispatch(cardEvent(approvalAction()));
    if (reason === "expired") {
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    }
    const event = buttonEvent(0, {
      token: "rejected-approval",
      ...(reason === "different user" ? { operator: { open_id: "u999" } } : {}),
      ...(reason === "different conversation" ? { context: { chat_id: "chat2" } } : {}),
    });
    await dispatch(event);
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({
      to: reason === "different conversation" ? "chat:chat2" : "chat:chat1",
      text: expect.stringContaining(reason),
    });
    expect(handleFeishuMessage).not.toHaveBeenCalled();
  },
);

it("does not cache chat types or callback tokens when expiry would exceed a valid Date", async () => {
  vi.useFakeTimers({ now: maxDate });
  getChat.mockResolvedValue({ code: 0, data: { chat_type: "p2p" } });
  const event = cardEvent({ text: "/help" });
  await dispatch(event);
  await dispatch(event);
  expect(getChat).toHaveBeenCalledTimes(2);
  expect(handleFeishuMessage).toHaveBeenCalledTimes(2);
  expect(message()).toMatchObject({ chat_id: "chat1", chat_type: "p2p" });
});

it.each(["response", "exception", "missing"])(
  "refuses actions after chat lookup %s",
  async (failure) => {
    const detail = "private-card-provider-detail";
    if (failure === "response") {
      getChat.mockResolvedValueOnce({ code: 99, msg: detail });
    } else if (failure === "exception") {
      getChat.mockRejectedValueOnce(new Error(detail));
    } else {
      getChat.mockResolvedValueOnce({ code: 0, data: {} });
    }
    await dispatch(cardEvent({ text: "/help", chat_type: "p2p" }));
    expect(handleFeishuMessage).not.toHaveBeenCalled();
    expectNotice(expect.stringContaining("action was not run"));
    expect(log.mock.calls.flat().join("\n")).not.toContain(detail);
  },
);

it("rejects empty callback tokens before dispatch", async () => {
  await dispatch(cardEvent(quickAction(), { token: "   " }));
  expect(handleFeishuMessage).not.toHaveBeenCalled();
});

it("keeps a claimed token completed after a non-retryable dispatch failure", async () => {
  vi.mocked(handleFeishuMessage).mockRejectedValueOnce(new Error("transient"));
  const event = cardEvent();
  await expect(dispatch(event)).rejects.toThrow("transient");
  await dispatch(event);
  expect(handleFeishuMessage).toHaveBeenCalledTimes(1);
});

it("keeps an in-flight token claimed while a slow dispatch is still running", async () => {
  vi.useFakeTimers();
  const pending = createDeferred<void>();
  const started = createDeferred<void>();
  vi.mocked(handleFeishuMessage).mockImplementation(async () => {
    started.resolve();
    await pending.promise;
  });
  const event = cardEvent();
  const first = dispatch(event);
  await started.promise;
  await vi.advanceTimersByTimeAsync(61_000);
  await dispatch(event);
  expect(handleFeishuMessage).toHaveBeenCalledTimes(1);
  pending.resolve();
  await first;
});

it("allows failed direct sends to retry and persists only successful completion", async () => {
  const event = cardEvent(envelope({ k: "meta", a: CANCEL, c: context() }));
  sendMessage.mockRejectedValueOnce(new Error("send failed"));
  await expect(dispatch(event)).rejects.toThrow("send failed");
  await dispatch(event);
  expect(sendMessage).toHaveBeenCalledTimes(2);
  await closeOpenClawStateDatabaseAsync();
  cardActionReplayGuard.clearMemory();
  await dispatch(event);
  expect(sendMessage).toHaveBeenCalledTimes(2);
});
