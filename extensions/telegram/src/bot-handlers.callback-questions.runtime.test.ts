// Telegram question callback feedback tests.
import { questionGatewayRuntime } from "openclaw/plugin-sdk/question-gateway-runtime";
import { describe, expect, it, vi } from "vitest";
import {
  handleTelegramQuestionCallback,
  sendTelegramQuestionFeedback,
  type TelegramCallbackMessageActions,
} from "./bot-handlers.callback-actions.js";

const callback = {
  questionId: "ask_0123456789abcdef0123456789abcdef",
  intent: "select" as const,
  optionIndex: 1,
};

function createCallbackActions() {
  const clearCallbackButtons = vi.fn<TelegramCallbackMessageActions["clearCallbackButtons"]>();
  clearCallbackButtons.mockResolvedValue(true);
  return {
    editCallbackMessage: vi.fn<TelegramCallbackMessageActions["editCallbackMessage"]>(),
    clearCallbackButtons,
    editCallbackButtons: vi.fn<TelegramCallbackMessageActions["editCallbackButtons"]>(),
    editCallbackMessageWithButtons:
      vi.fn<TelegramCallbackMessageActions["editCallbackMessageWithButtons"]>(),
    deleteCallbackMessage: vi.fn<TelegramCallbackMessageActions["deleteCallbackMessage"]>(),
    replyToCallbackChat: vi.fn<TelegramCallbackMessageActions["replyToCallbackChat"]>(),
  } satisfies TelegramCallbackMessageActions;
}

describe("sendTelegramQuestionFeedback", () => {
  it("sends the custom-input prompt before retiring question controls", async () => {
    const actions = createCallbackActions();

    await sendTelegramQuestionFeedback({
      actions,
      text: "Reply with your own answer.",
      mode: "custom-input",
      isGroup: false,
      user: { id: 42, is_bot: false, first_name: "Ayaan" },
    });

    const [replyOrder] = actions.replyToCallbackChat.mock.invocationCallOrder;
    const [clearOrder] = actions.clearCallbackButtons.mock.invocationCallOrder;
    expect(replyOrder).toBeDefined();
    expect(clearOrder).toBeDefined();
    if (replyOrder === undefined || clearOrder === undefined) {
      throw new Error("Expected both custom-input feedback operations");
    }
    expect(replyOrder).toBeLessThan(clearOrder);
  });

  it("keeps question controls when Telegram rejects the custom-input prompt", async () => {
    const actions = createCallbackActions();
    actions.replyToCallbackChat.mockRejectedValue(new Error("send rejected"));

    await expect(
      sendTelegramQuestionFeedback({
        actions,
        text: "Reply with your own answer.",
        mode: "custom-input",
        isGroup: false,
        user: { id: 42, is_bot: false, first_name: "Ayaan" },
      }),
    ).rejects.toThrow("send rejected");

    expect(actions.clearCallbackButtons).not.toHaveBeenCalled();
  });
});

describe("handleTelegramQuestionCallback", () => {
  it("does not turn a committed answer into an error when feedback fails", async () => {
    using _ = vi.spyOn(questionGatewayRuntime, "resolveOption").mockResolvedValue({
      status: "answered",
      questionId: "target",
      optionValue: "Production",
    });
    const feedback = vi.fn(async () => {
      throw new Error("receipt failed");
    });

    await expect(
      handleTelegramQuestionCallback({
        callback,
        cfg: {} as never,
        accountId: "default",
        senderId: "42",
        feedback,
      }),
    ).resolves.toBeUndefined();
    expect(feedback).toHaveBeenCalledOnce();
  });
});
