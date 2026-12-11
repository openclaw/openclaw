import { Api } from "grammy";
import { assert, describe, expect, it, vi } from "vitest";
import { asTelegramClientFetch } from "./client-fetch.js";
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
import { TELEGRAM_RICH_TEXT_LIMIT } from "./rich-message.js";
import { createTelegramPreparedSender } from "./send-prepared.js";
import { planTelegramTextDeliveryPages } from "./telegram-text-delivery.js";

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

  it("keeps throwing late media failures without a concrete preview receipt", async () => {
    const answer = createTestDraftStream();
    const harness = streamedHarness(answer);
    const mediaError = new Error("media rejected");
    answer.sendMayHaveLanded.mockReturnValue(true);
    harness.sendPayload.mockRejectedValueOnce(mediaError);

    const payload = { text: "photo", mediaUrl: "https://example.com/a.png" };
    await expect(deliver(harness, "photo", { payload })).rejects.toBe(mediaError);
  });

  it("keeps text on late voice media so blocked voice sends can fall back", async () => {
    const harness = streamedHarness();
    const voice = { mediaUrl: "https://example.com/note.ogg", audioAsVoice: true };
    expectPreviewFinalized(
      await deliver(harness, "resolved voice fallback", {
        payload: { ...voice, text: "stale voice fallback" },
      }),
    );
    expectSentPayload(harness, { ...voice, spokenText: "resolved voice fallback" }, true);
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

  it("delivers the full final answer after Telegram rejects an oversized draft edit", async () => {
    const visible = new Map<number, string>();
    const rejections: string[] = [];
    let nextMessageId = 17;
    const reject = (reason: string) => {
      rejections.push(reason);
      return Response.json({ ok: false, error_code: 400, description: `Bad Request: ${reason}` });
    };
    const api = new Api("123:fixture", {
      buildUrl: (root, _token, method) => `${root}/${method}`,
      fetch: asTelegramClientFetch(async (input: unknown, init?: { body?: unknown }) => {
        assert(typeof input === "string" && typeof init?.body === "string");
        const method = input.slice(input.lastIndexOf("/") + 1);
        const body: unknown = JSON.parse(init.body);
        assert(body && typeof body === "object");
        if (method === "sendRichMessage" || "rich_message" in body) {
          return reject("RICH_MESSAGE_ENTITIES_INVALID");
        }
        if (method === "deleteMessage") {
          assert("message_id" in body && typeof body.message_id === "number");
          visible.delete(body.message_id);
          return Response.json({ ok: true, result: true });
        }
        assert(method === "sendMessage" || method === "editMessageText");
        assert("text" in body && typeof body.text === "string");
        if (body.text.length > 4096) {
          return reject("message is too long");
        }
        if (method === "editMessageText") {
          assert("message_id" in body && typeof body.message_id === "number");
          const previous = visible.get(body.message_id);
          assert(previous !== undefined);
          if (previous === body.text) {
            return reject("message is not modified");
          }
          visible.set(body.message_id, body.text);
          return Response.json({ ok: true, result: true });
        }
        const messageId = nextMessageId++;
        visible.set(messageId, body.text);
        return Response.json({
          ok: true,
          result: {
            message_id: messageId,
            date: 0,
            chat: { id: 123, type: "private" },
            text: body.text,
          },
        });
      }),
    });
    const stream = createTelegramDraftStream({ api, chatId: "123", richMessages: true });
    const draftText = "a".repeat(5000);
    const fullAnswer = `${draftText}b`;
    stream.update(draftText);
    await stream.flush();
    stream.update(fullAnswer);
    await stream.flush();

    expect([...visible.values()]).toEqual(["a".repeat(4000)]);
    expect(stream.lastDeliveredText()).toHaveLength(4000);
    expect(stream.isStopped()).toBe(false);
    expect(rejections).toContain("message is not modified");

    const harness = createHarness({ answerStream: stream });
    const sender = createTelegramPreparedSender({
      api,
      chatId: "123",
      request: async (send) => await send(),
      warn: () => {},
    });
    const onRejected = vi.fn();
    harness.sendPayload.mockImplementationOnce(async (payload, options) => {
      const messageId = await sender.sendText({
        pages: planTelegramTextDeliveryPages({
          text: payload.text ?? "",
          maxChars: TELEGRAM_RICH_TEXT_LIMIT,
          richMessages: true,
        }),
        context: "sendRichMessage",
        preparePage: () => ({ requestParams: () => ({}) }),
        observe: async (part) => {
          await options?.promptContextSequence?.accept({
            messageId: part.messageId,
            text: part.plainText,
          });
        },
        tracking: { invalidate: () => options?.promptContextSequence?.invalidate(), onRejected },
        drainFallback: true,
      });
      await options?.promptContextSequence?.finish();
      return { visibleReplySent: messageId !== undefined };
    });

    expect((await deliverProjectedFinalAnswer(harness, fullAnswer)).kind).toBe("sent");
    expect(harness.sendPayload).toHaveBeenCalledOnce();
    expect(onRejected).not.toHaveBeenCalled();
    expect(rejections).toContain("message is too long");
    expect([...visible.values()]).toEqual(["a".repeat(4000), fullAnswer.slice(4000)]);
    expect(sender.parts.map((part) => part.plainText).join("")).toBe(fullAnswer);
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
      // Flood waits belong to the account limiter; this bare API only counts attempts.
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

  // A lost first send retains the final only when that send carried the final itself.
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
    expect(harness.sendPayload).not.toHaveBeenCalled();
  });
});
