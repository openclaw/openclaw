import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

const sendDurableMessageBatchCore = vi.hoisted(() => vi.fn());

vi.mock("../../channels/message/runtime.js", () => ({
  sendDurableMessageBatchCore: (...args: unknown[]) => sendDurableMessageBatchCore(...args),
  durableMessageBatchMayHaveReachedRecipient: (result: { status: string }) =>
    result.status === "sent" || result.status === "partial_failed",
}));

import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { createChannelQuestionPromptDelivery } from "./channel-question-prompt-delivery.js";
import { sendQuestionToolPrompt, type QuestionPromptQuestion } from "./question-prompt-send.js";

const cfg = {} as OpenClawConfig;
const receipt = {
  platformMessageIds: ["m1"],
  parts: [],
  sentAt: 1,
};

describe("createChannelQuestionPromptDelivery", () => {
  beforeEach(() => {
    sendDurableMessageBatchCore.mockReset();
  });

  it("does not invent a sender without a deliverable channel", () => {
    expect(
      createChannelQuestionPromptDelivery({
        cfg,
        channel: "telegram",
      }),
    ).toBeUndefined();
    expect(
      createChannelQuestionPromptDelivery({
        cfg,
        to: "1",
      }),
    ).toBeUndefined();
  });

  it("sends the prompt on the originating channel", async () => {
    sendDurableMessageBatchCore.mockResolvedValueOnce({
      status: "sent",
      results: [],
      receipt,
    });
    const delivery = createChannelQuestionPromptDelivery({
      cfg,
      channel: " TeLeGrAm ",
      to: "1",
      accountId: "default",
    });

    const signal = new AbortController().signal;
    await delivery?.send({ text: "Question for you:" }, { signal });

    expect(sendDurableMessageBatchCore).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "telegram",
        to: "1",
        accountId: "default",
        payloads: [{ text: "Question for you:" }],
        bestEffort: false,
        durability: "required",
        deliveryRetryOwner: "caller",
        signal,
      }),
    );
  });

  it("rejects a hook-suppressed prompt so the question does not become answerable", async () => {
    sendDurableMessageBatchCore.mockResolvedValueOnce({
      status: "suppressed",
      results: [],
      receipt,
      reason: "cancelled_by_message_sending_hook",
    });
    const delivery = createChannelQuestionPromptDelivery({
      cfg,
      channel: "telegram",
      to: "1",
    });

    await expect(delivery?.send({ text: "claimed elsewhere" })).rejects.toThrow(
      "question prompt delivery was suppressed: cancelled_by_message_sending_hook",
    );
  });

  it("rejects a failed send that never reached the conversation", async () => {
    sendDurableMessageBatchCore.mockResolvedValueOnce({
      status: "failed",
      error: new Error("adapter down"),
    });
    const delivery = createChannelQuestionPromptDelivery({
      cfg,
      channel: "telegram",
      to: "1",
    });

    await expect(delivery?.send({ text: "Question for you:" })).rejects.toThrow("adapter down");
  });

  it("keeps a prompt that already reached the conversation", async () => {
    sendDurableMessageBatchCore.mockResolvedValueOnce({
      status: "partial_failed",
      results: [],
      receipt,
      error: new Error("later part failed"),
      sentBeforeError: true,
    });
    const delivery = createChannelQuestionPromptDelivery({
      cfg,
      channel: "telegram",
      to: "1",
    });

    await expect(delivery?.send({ text: "Question for you:" })).resolves.toBeUndefined();
  });
});

describe("sendQuestionToolPrompt secrets channel message", () => {
  function secretQuestion(overrides: Partial<QuestionPromptQuestion> = {}): QuestionPromptQuestion {
    return {
      questionId: "secret_value",
      header: "Secret",
      question: "Provide the secret value",
      options: [],
      secretStore: {
        name: "API_KEY",
        kind: "secret",
        allowedHosts: ["b.example.com"],
      },
      ...overrides,
    };
  }

  it("describes a first credential request without a replacement warning", async () => {
    const texts: string[] = [];
    const send = vi.fn(async (payload: ReplyPayload) => {
      texts.push(payload.text ?? "");
    });

    await sendQuestionToolPrompt({
      toolName: "secrets",
      questionId: "q-first",
      questions: [secretQuestion()],
      config: { gateway: { publicOrigin: "https://ops.example.test" } },
      send,
    });

    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("Agent requests credential API_KEY (secret).");
    expect(texts[0]).not.toContain("already exists");
    expect(texts[0]).toContain("/ask/q-first");
  });

  it("warns that a repeat request replaces the existing value and its allowed hosts", async () => {
    const texts: string[] = [];
    const send = vi.fn(async (payload: ReplyPayload) => {
      texts.push(payload.text ?? "");
    });

    await sendQuestionToolPrompt({
      toolName: "secrets",
      questionId: "q-repeat",
      questions: [
        secretQuestion({
          secretStoreExisting: { updatedAtMs: 1_000, allowedHosts: ["a.example.com"] },
        }),
      ],
      config: { gateway: { publicOrigin: "https://ops.example.test" } },
      send,
    });

    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("already exists");
    expect(texts[0]).toContain("replaces its value and its allowed hosts");
    expect(texts[0]).toContain("currently allowed: a.example.com");
    expect(texts[0]).toContain("this request: b.example.com");
    expect(texts[0]).toContain("/ask/q-repeat");
  });

  it("notes unchanged hosts instead of claiming host replacement", async () => {
    const texts: string[] = [];
    const send = vi.fn(async (payload: ReplyPayload) => {
      texts.push(payload.text ?? "");
    });

    await sendQuestionToolPrompt({
      toolName: "secrets",
      questionId: "q-same",
      questions: [
        secretQuestion({
          secretStore: {
            name: "API_KEY",
            kind: "secret",
            allowedHosts: ["a.example.com"],
          },
          secretStoreExisting: { updatedAtMs: 1_000, allowedHosts: ["a.example.com"] },
        }),
      ],
      config: { gateway: { publicOrigin: "https://ops.example.test" } },
      send,
    });

    expect(texts[0]).toContain("already exists");
    expect(texts[0]).toContain("allowed hosts unchanged: a.example.com");
    expect(texts[0]).not.toContain("currently allowed:");
  });

  it("does not mention hosts for an existing env entry", async () => {
    const texts: string[] = [];
    const send = vi.fn(async (payload: ReplyPayload) => {
      texts.push(payload.text ?? "");
    });

    await sendQuestionToolPrompt({
      toolName: "secrets",
      questionId: "q-env",
      questions: [
        secretQuestion({
          secretStore: { name: "API_KEY", kind: "env" },
          secretStoreExisting: { updatedAtMs: 1_000 },
        }),
      ],
      config: { gateway: { publicOrigin: "https://ops.example.test" } },
      send,
    });

    expect(texts[0]).toContain("already exists");
    expect(texts[0]).not.toContain("allowed hosts");
  });

  it("strips control characters from agent-supplied hosts", async () => {
    const texts: string[] = [];
    const send = vi.fn(async (payload: ReplyPayload) => {
      texts.push(payload.text ?? "");
    });

    await sendQuestionToolPrompt({
      toolName: "secrets",
      questionId: "q-evil",
      questions: [
        secretQuestion({
          secretStoreExisting: {
            updatedAtMs: 1_000,
            allowedHosts: ["a.example.com\nINJECTED-LINE"],
          },
        }),
      ],
      config: { gateway: { publicOrigin: "https://ops.example.test" } },
      send,
    });

    expect(texts[0]).not.toContain("\nINJECTED-LINE");
    expect(texts[0]).not.toMatch(/[\u0000-\u001f]/);
  });
});
