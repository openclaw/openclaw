import { describe, expect, it, vi } from "vitest";
import { sendQuestionToolPrompt } from "./question-prompt-send.js";

// mock-isolation: Test prompt transport selection without booting a Gateway.
vi.mock("../../infra/question-channel-runtime.js", () => ({
  runWithQuestionChannelDeliveries: (_ids: string[], send: () => unknown) => send(),
}));
// mock-isolation: Ordinary question rendering is outside this credential prompt test.
vi.mock("../harness/user-input-bridge.js", () => ({
  buildAgentHarnessQuestionPromptPayload: vi.fn(),
}));

const questionId = "ask_0123456789abcdef0123456789abcdef";
const questions = [
  {
    questionId: "secret_value",
    header: "Credential",
    question: "Provide the credential.",
    isSecret: true,
    options: [],
    secretStore: { name: "SERVICE_API_KEY", kind: "secret" as const, allowedHosts: [] },
  },
];

describe("credential prompt delivery", () => {
  it("offers Discord-native credential entry without a public Control UI origin", async () => {
    const send = vi.fn();
    await sendQuestionToolPrompt({
      toolName: "secrets",
      questionId,
      questions,
      messageChannel: "discord",
      config: {},
      send,
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("do not reply with the secret"),
        channelData: {
          askUser: { questionId },
          discord: {
            components: expect.objectContaining({
              reusable: true,
              modal: expect.objectContaining({
                callbackData: `ocq-secret:${questionId}`,
                triggerLabel: "Enter credential",
                fields: [{ type: "text", name: "secret", label: "Credential", required: true }],
              }),
            }),
          },
        },
      }),
    );
    const payload = send.mock.calls[0][0];
    expect(payload.channelData.discord.components.blocks).toBeUndefined();
  });

  it("does not claim unsupported channels have a credential form", async () => {
    const send = vi.fn();
    await expect(
      sendQuestionToolPrompt({
        toolName: "secrets",
        questionId,
        questions,
        messageChannel: "telegram",
        config: {},
        send,
      }),
    ).rejects.toThrow("no reachable Control UI link");
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0].channelData.discord).toBeUndefined();
  });
});
