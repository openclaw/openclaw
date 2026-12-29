import { describe, expect, it, vi } from "vitest";
import { createDraftStream, createMockDraftApi } from "./draft-stream.api.test-helpers.js";
import { createTelegramDraftStream } from "./draft-stream.js";
import { createTestDraftStream } from "./draft-stream.test-helpers.js";
import { renderTelegramHtmlText, telegramHtmlToPlainTextFallback } from "./format.js";
import type { LaneDeliveryResult } from "./lane-delivery-text-deliverer.js";
import {
  createHarness,
  deliver,
  deliverProjectedFinalAnswer,
  expectPreviewFinalized,
  expectRecordedPreview,
  expectSentPayload,
} from "./lane-delivery.test-support.js";

const HELLO_FINAL = "Hello final";
const buttons = [[{ text: "OK", callback_data: "ok" }]];
const photoPayload = {
  text: "photo",
  mediaUrl: "https://example.com/a.png",
  channelData: { telegram: { buttons, effect: "spark" }, other: true },
};
type Harness = ReturnType<typeof createHarness>;
function streamedHarness(answerStream?: Harness["answer"]) {
  const harness = createHarness({ answerMessageId: 999, answerStream });
  harness.lanes.answer.hasStreamedMessage = true;
  return harness;
}
function expectFinal(harness: Harness, result: LaneDeliveryResult, content: string) {
  expect(expectPreviewFinalized(result)).toMatchObject({ messageId: 999, content });
  expect(harness.sendPayload).not.toHaveBeenCalled();
}
describe("createLaneTextDeliverer", () => {
  it("replaces a raw trailing-token preview with the prepared final answer", async () => {
    const harness = streamedHarness();
    harness.answer?.update("answer\n\nNO_REPLY");
    expectFinal(harness, await deliver(harness, "answer"), "answer");
    expect(harness.answer?.lastDeliveredText()).toBe("answer");
  });

  it.each(["shorter", "longer"] as const)(
    "compares the rendered match with a %s transcript and preserves its payload",
    async (length) => {
      const prefix = "a".repeat(80);
      const sourceText = `**${prefix}** ${"b".repeat(120)} \`**value**\``;
      const plainText = `${prefix} ${"b".repeat(120)} **value**`;
      const transcript = length === "shorter" ? plainText.slice(0, 150) : `${plainText}!`;
      const answer = createTestDraftStream({ messageId: 999 });
      answer.update(prefix);
      answer.currentMessageSnapshot.mockReturnValue({
        text: prefix,
        sourceText: prefix,
        clippedFrom: { sourceText, plainText },
      });
      const harness = createHarness({
        answerStream: answer,
        resolveFinalPayloadCandidate: () => ({ text: transcript, mediaUrl: photoPayload.mediaUrl }),
      });
      harness.lanes.answer.hasStreamedMessage = true;
      harness.lanes.answer.lastPartialText = sourceText;
      await deliver(harness, `${prefix}…`);
      expect(answer.lastDeliveredText()).toBe(length === "shorter" ? sourceText : transcript);
      expect(harness.sendPayload).toHaveBeenCalledWith(
        expect.objectContaining({ mediaUrl: photoPayload.mediaUrl }),
        expect.anything(),
      );
    },
  );

  it("preserves a finalized preview receipt when the final history write fails", async () => {
    const harness = createHarness({ answerMessageId: 999 });
    const historyFailure = new Error("retained Telegram history write failed");
    harness.recordPromptContextPreview.mockRejectedValueOnce(historyFailure);

    expect(await deliverProjectedFinalAnswer(harness, HELLO_FINAL)).toMatchObject({
      kind: "preview-finalized-partial",
      delivery: {
        content: HELLO_FINAL,
        messageId: 999,
        receipt: {
          primaryPlatformMessageId: "999",
          platformMessageIds: ["999"],
        },
      },
      error: historyFailure,
    });
    expect(harness.sendPayload).not.toHaveBeenCalled();
  });

  it("claims an equal visible preview and survives a cleanup-only crash", async () => {
    const events: string[] = [];
    const answer = createTestDraftStream({ messageId: 999 });
    answer.update(HELLO_FINAL);
    answer.update.mockClear();
    const harness = createHarness({ answerStream: answer });
    answer.stop.mockImplementationOnce(async () => {
      events.push("finalize");
      throw new Error("injected finalization crash");
    });
    const onPlatformSendDispatch = vi.fn(async () => {
      events.push("custody");
    });

    const result = await deliver(harness, HELLO_FINAL, { onPlatformSendDispatch });
    expect(events).toEqual(["custody", "finalize"]);
    expect(answer.update).not.toHaveBeenCalled();
    expectFinal(harness, result, HELLO_FINAL);
  });

  it.each(["applied", "lost after apply", "lost before apply", "rejected", "removed", "revoked"])(
    "requires an authorized, visible final after an overlapping edit (%s)",
    async (outcome) => {
      const api = createMockDraftApi();
      const pending = Promise.withResolvers<true>();
      let visible = "Final";
      api.editMessageText
        .mockReturnValueOnce(pending.promise)
        .mockImplementationOnce(async (_chatId, _messageId, text: string) => {
          if (text === visible) {
            throw new Error("400: Bad Request: message is not modified");
          }
          visible = text;
          return true;
        });
      const stream = createDraftStream(api);
      stream.update(visible);
      await stream.flush();
      stream.update("Later draft");
      const flushing = stream.flush();
      await vi.waitFor(() => expect(api.editMessageText).toHaveBeenCalledOnce());
      const harness = streamedHarness(stream);
      const stop = vi.spyOn(stream, "stop");
      const onPlatformSendDispatch = vi.fn(async () => {});
      const assertPlatformSendAuthorized = vi.fn(() => {
        if (outcome === "revoked") {
          throw new Error("No final custody");
        }
      });
      const final = deliver(harness, "Final", {
        onPlatformSendDispatch,
        assertPlatformSendAuthorized,
      });
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      expect(harness.markDelivered).not.toHaveBeenCalled();
      if (outcome === "applied" || outcome === "lost after apply") {
        visible = "Later draft";
      }
      if (outcome === "applied") {
        pending.resolve(true);
      } else if (outcome === "removed") {
        visible = "";
        pending.reject(
          Object.assign(new Error("400: Bad Request: message to edit not found"), {
            error_code: 400,
          }),
        );
      } else if (outcome === "rejected" || outcome === "revoked") {
        pending.reject(Object.assign(new Error("Bad Request"), { error_code: 400 }));
      } else {
        pending.reject(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
      }
      await flushing;
      if (outcome === "removed") {
        expect((await final).kind).toBe("sent");
        expectSentPayload(harness, { text: "Final" }, true);
        expect(harness.markDelivered).not.toHaveBeenCalled();
        return;
      }
      if (outcome === "revoked") {
        await expect(final).rejects.toThrow("No final custody");
        expect(harness.markDelivered).not.toHaveBeenCalled();
        expect(harness.sendPayload).not.toHaveBeenCalled();
        return;
      }
      expect(expectPreviewFinalized(await final)).toMatchObject({
        messageId: 17,
        content: "Final",
      });
      expect(onPlatformSendDispatch).toHaveBeenCalledOnce();
      expect(assertPlatformSendAuthorized).toHaveBeenCalled();
      expect(visible).toBe("Final");
      expect(api.editMessageText.mock.calls).toEqual(
        outcome === "rejected"
          ? [[123, 17, "Later draft"]]
          : [
              [123, 17, "Later draft"],
              [123, 17, "Final"],
            ],
      );
      expect(api.sendMessage).toHaveBeenCalledOnce();
      expect(harness.sendPayload).not.toHaveBeenCalled();
    },
  );

  it("retains the targeted preview if its replacement fails", async () => {
    const api = createMockDraftApi();
    const rejected = new Error("400: Bad Request: RICH_MESSAGE_ENTITIES_INVALID");
    api.raw.sendRichMessage.mockRejectedValue(rejected);
    api.raw.editMessageText.mockRejectedValue(rejected);
    api.editMessageText.mockRejectedValue(new Error("400: Bad Request: message is too long"));
    const answer = createDraftStream(api, {
      richMessages: true,
      replyToMode: "first",
      replyToMessageId: 7,
    });
    const text = "x".repeat(5000);
    answer.update(text);
    await answer.flush();
    const harness = streamedHarness(answer);
    const failure = new Error("replacement rejected");
    harness.sendPayload.mockRejectedValueOnce(failure);

    await expect(deliver(harness, text)).rejects.toBe(failure);
    expect(harness.sendPayload).toHaveBeenCalledWith(
      { text },
      expect.objectContaining({ afterAcceptedDraft: false }),
    );
    expect(harness.markDelivered).not.toHaveBeenCalled();
    expect(answer.currentMessageSnapshot()).toMatchObject({
      replyToMessageId: 7,
      text: text.slice(0, 4000),
    });
    expect(answer.hasConsumedReplyTarget()).toBe(true);
    expect(api.deleteMessage).not.toHaveBeenCalled();
  });

  it("keeps throwing late media failures without a concrete preview receipt", async () => {
    const answer = createTestDraftStream();
    const harness = streamedHarness(answer);
    const mediaError = new Error("media rejected");
    answer.sendMayHaveLanded.mockReturnValue(true);
    harness.sendPayload.mockRejectedValueOnce(mediaError);

    const payload = { text: "photo", mediaUrl: "https://example.com/a.png" };
    await expect(deliver(harness, "photo", { payload })).rejects.toBe(mediaError);
  });

  it("sends late voice media as a chosen file, not as speech", async () => {
    const harness = streamedHarness();
    const voice = { mediaUrl: "https://example.com/note.ogg", audioAsVoice: true };
    expectPreviewFinalized(
      await deliver(harness, "resolved voice fallback", {
        payload: { ...voice, text: "stale voice fallback" },
      }),
    );
    expectSentPayload(harness, voice, true);
  });

  it("keeps inline buttons on the streamed text instead of late media", async () => {
    const harness = streamedHarness();
    expectPreviewFinalized(await deliver(harness, "photo", { payload: photoPayload, buttons }));
    expect(harness.editStreamMessage).toHaveBeenCalledWith({
      laneName: "answer",
      messageId: 999,
      text: "photo",
      buttons,
    });
    expectSentPayload(
      harness,
      {
        mediaUrl: "https://example.com/a.png",
        channelData: { telegram: { effect: "spark" }, other: true },
      },
      true,
    );
  });

  it("does not retry late media when the stream button edit fails", async () => {
    const harness = streamedHarness();
    harness.editStreamMessage.mockRejectedValueOnce(new Error("400: button rejected"));
    const result = await deliver(harness, "photo", { payload: photoPayload, buttons });
    expect(result).toMatchObject({
      kind: "preview-finalized-partial",
      delivery: { messageId: 999, receipt: { primaryPlatformMessageId: "999" } },
      error: expect.objectContaining({ message: "400: button rejected" }),
    });
    expect(harness.sendPayload).not.toHaveBeenCalled();
  });

  it("falls back with only the unsent suffix after retained pages are rate-limited", async () => {
    vi.useFakeTimers();
    try {
      const attempts: string[] = [];
      const api = {
        sendMessage: vi.fn(async (_chatId: string, text: string) => {
          attempts.push(text);
          if (attempts.length > 1) {
            throw Object.assign(new Error("429: retry after 1"), {
              error_code: 429,
              parameters: { retry_after: 1 },
            });
          }
          return { message_id: 997 };
        }),
        editMessageText: vi.fn().mockResolvedValue(true),
        deleteMessage: vi.fn().mockResolvedValue(true),
      };
      const retainedPages: Array<{ messageId: number; text: string }> = [];
      const answer = createTelegramDraftStream({
        api: api as never,
        chatId: "123",
        maxChars: 10,
        throttleMs: 250,
        renderText: (text) => ({ text: renderTelegramHtmlText(text), parseMode: "HTML" }),
        onRetainedPage: (page) => {
          retainedPages.push({ messageId: page.messageId, text: page.textSnapshot });
        },
      });
      const fullAnswer = "1234567890`<b>x</b>`";
      const renderedSuffix = "<code>&lt;b&gt;x&lt;/b&gt;</code>";
      answer.update(fullAnswer);
      await answer.flush();

      const harness = createHarness({ answerStream: answer });
      harness.lanes.answer.retainedPromptContextPages = retainedPages;
      harness.sendPayload.mockImplementationOnce(async (fallbackPayload, options) => {
        await options?.promptContextSequence?.accept({
          messageId: 998,
          text: telegramHtmlToPlainTextFallback(fallbackPayload.text ?? ""),
        });
        await options?.promptContextSequence?.finish();
        return { visibleReplySent: true };
      });
      expect((await deliverProjectedFinalAnswer(harness, fullAnswer)).kind).toBe("sent");
      expect(attempts).toEqual(["1234567890", renderedSuffix, renderedSuffix, renderedSuffix]);
      for (const [partIndex, page] of [
        { messageId: 997, text: "1234567890", finalPart: false },
        { messageId: 998, text: "<b>x</b>", finalPart: true },
      ].entries()) {
        expectRecordedPreview(harness.recordPromptContextPreview, partIndex, {
          ...page,
          partIndex,
        });
      }
      expect(harness.recordPromptContextPreview).toHaveBeenCalledTimes(2);
      expect(harness.sendPayload).toHaveBeenCalledWith(
        { text: renderedSuffix },
        expect.objectContaining({ afterAcceptedDraft: true, textMode: "html" }),
      );
      expect(api.deleteMessage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [HELLO_FINAL, "preview-retained", 0],
    ["Hello", "sent", 1],
  ] as const)("after a lost first send of %j the final is %s", async (preview, kind, sends) => {
    const api = { sendMessage: vi.fn().mockRejectedValue(new Error("socket hang up")) };
    const answer = createTelegramDraftStream({ api: api as never, chatId: "123", throttleMs: 250 });
    answer.update(preview);
    await answer.flush();
    const harness = createHarness({ answerStream: answer });

    expect((await deliver(harness, HELLO_FINAL)).kind).toBe(kind);
    expect(harness.sendPayload).toHaveBeenCalledTimes(sends);
    expect(api.sendMessage).toHaveBeenCalledOnce();
  });

  it("waits for a concrete streamed tool message before attaching buttons", async () => {
    const answer = createTestDraftStream();
    answer.waitForInFlight.mockImplementation(async () => answer.setMessageId(999));
    const harness = createHarness({ answerStream: answer });
    const result = await deliver(harness, HELLO_FINAL, {
      payload: { text: HELLO_FINAL, channelData: { telegram: { buttons } } },
      infoKind: "tool",
      buttons,
    });

    expect(result.kind).toBe("preview-updated");
    expect(harness.editStreamMessage).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 999, buttons }),
    );
    expect(answer.markButtonsReplaced).toHaveBeenCalledOnce();
    expect(harness.sendPayload).not.toHaveBeenCalled();
  });
});
