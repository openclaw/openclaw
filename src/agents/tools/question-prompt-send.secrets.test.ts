import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerDiscordCredentialForm,
  submitDiscordCredentialForm,
} from "../../infra/discord-credential-form.js";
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

const request = vi.hoisted(() => vi.fn());
// mock-isolation: isolate hosted transport; exercise real requester checks and prompt routing.
vi.mock("./in-process-gateway.js", () => ({
  getInProcessGatewayToolContext: () => ({}),
  bindAgentToolGatewayRequest: () => request,
}));
describe("credential prompt delivery", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    request.mockReset();
  });
  const params = {
    questionId,
    agentChannel: "discord",
    agentAccountId: "default",
    requesterSenderId: "123",
  };
  const prompt = { toolName: "secrets" as const, questionId, questions, messageChannel: "discord" };
  it("keeps Discord entry off by default", async () => {
    vi.stubEnv("OPENCLAW_DISCORD_CREDENTIAL_FORMS", undefined);
    expect(await registerDiscordCredentialForm(params)).toBeUndefined();
    await expect(sendQuestionToolPrompt({ ...prompt, send: vi.fn() })).rejects.toThrow(
      "no reachable Control UI link",
    );
    expect(request).not.toHaveBeenCalled();
  });
  it("expires without writing and works without a public origin", async () => {
    vi.stubEnv("OPENCLAW_DISCORD_CREDENTIAL_FORMS", "1");
    vi.useFakeTimers();
    request.mockResolvedValueOnce({
      question: { id: questionId, status: "pending", expiresAtMs: Date.now() + 1000, questions },
    });
    const release = await registerDiscordCredentialForm(params);
    try {
      const send = vi.fn();
      await sendQuestionToolPrompt({ ...prompt, send });
      const ticket = send.mock.calls[0]?.[0].channelData.discord.credentialTicket;
      vi.advanceTimersByTime(1001);
      expect(
        await submitDiscordCredentialForm({
          ticket,
          senderId: "123",
          accountId: "default",
          value: "synthetic",
        }),
      ).toBe("inactive");
      expect(request).toHaveBeenCalledOnce();
    } finally {
      release?.();
      vi.useRealTimers();
    }
  });
  it.each([false, true])(
    "binds submission to the requester, disclosing replacement and host (reload error: %s)",
    async (reloadError) => {
      vi.stubEnv("OPENCLAW_DISCORD_CREDENTIAL_FORMS", "1");
      request.mockResolvedValueOnce({
        question: {
          id: questionId,
          status: "pending",
          expiresAtMs: Date.now() + 60_000,
          questions: [
            {
              ...questions[0],
              secretStore: { ...questions[0]?.secretStore, allowedHosts: ["api.example.org"] },
              secretStoreExisting: { updatedAtMs: 1 },
            },
          ],
        },
      });
      const release = await registerDiscordCredentialForm(params);
      try {
        const send = vi.fn();
        await sendQuestionToolPrompt({
          ...prompt,
          config: { gateway: { publicOrigin: "https://gateway.example.org" } },
          send,
        });
        const payload = send.mock.calls[0]?.[0];
        expect(payload.text).toContain("Discord receives the unmasked credential");
        expect(payload.text).toContain(
          "Replace shared secret SERVICE_API_KEY. Allowed hosts: api.example.org",
        );
        expect(payload.text).toContain("https://gateway.example.org/ask/" + questionId);
        const components = payload.channelData.discord.components;
        expect(components.reusable).toBe(true);
        expect(components.modal.allowedUsers).toEqual(["123"]);
        expect(components.modal.callbackData).toBeUndefined();
        const submission = {
          ticket: payload.channelData.discord.credentialTicket,
          accountId: "default",
          senderId: "123",
          value: "synthetic",
        };
        expect(await submitDiscordCredentialForm({ ...submission, senderId: "456" })).toBe(
          "denied",
        );
        expect(await submitDiscordCredentialForm({ ...submission, accountId: "another" })).toBe(
          "denied",
        );
        expect(request).toHaveBeenCalledOnce();
        if (reloadError) {
          request.mockRejectedValueOnce(
            new Error("Secret store entry was saved, but runtime refresh failed."),
          );
        }
        expect(await submitDiscordCredentialForm(submission)).toBe(
          reloadError ? "saved-refresh-failed" : "stored",
        );
        expect(await submitDiscordCredentialForm(submission)).toBe("inactive");
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[1]?.[0]).toMatchObject({
          method: "question.resolve",
          params: {
            id: questionId,
            resolvedBy: "123",
            answers: { answers: { secret_value: ["synthetic"] } },
          },
        });
      } finally {
        release?.();
      }
    },
  );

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
    expect(send.mock.calls[0]?.[0].channelData.discord).toBeUndefined();
  });
});
