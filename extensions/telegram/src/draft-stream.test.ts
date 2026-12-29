import { GrammyError } from "grammy";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDraftStream,
  createMockDraftApi,
  telegramDraftCodeFixture,
  type MockSentMessage,
} from "./draft-stream.api.test-helpers.js";
import { renderTelegramHtmlText, telegramHtmlToPlainTextFallback } from "./format.js";
import { liveTelegramStopButtons } from "./native-command-callback-data.js";
import { renderTelegramProgressDraftPreview } from "./progress-draft-preview.js";
import { buildTelegramRichMarkdownPlan, type TelegramInputRichMessage } from "./rich-message.js";

function floodError(description: string) {
  const retryAfter = Number(/retry after (\d+)/.exec(description)?.[1]);
  return new GrammyError(
    `Call to 'sendMessage' failed! (429: ${description})`,
    { ok: false, error_code: 429, description, parameters: { retry_after: retryAfter } },
    "sendMessage",
    {},
  );
}

function createForumDraftStream(api: ReturnType<typeof createMockDraftApi>) {
  return createDraftStream(api, { thread: { id: 99, scope: "forum" } });
}

function expectPreviewSend(
  api: ReturnType<typeof createMockDraftApi>,
  text: string,
  params: Record<string, unknown> = {},
) {
  expect(api.sendMessage).toHaveBeenCalledWith(123, text, params);
}

function expectNthPreviewSend(
  api: ReturnType<typeof createMockDraftApi>,
  call: number,
  text: string,
  params: Record<string, unknown> = {},
) {
  expect(api.sendMessage).toHaveBeenNthCalledWith(call, 123, text, params);
}

function expectPreviewEdit(
  api: ReturnType<typeof createMockDraftApi>,
  text: string,
  params?: Record<string, unknown>,
) {
  if (params) {
    expect(api.editMessageText).toHaveBeenCalledWith(123, 17, text, params);
    return;
  }
  expect(api.editMessageText).toHaveBeenCalledWith(123, 17, text);
}

function createForceNewMessageHarness(params: { throttleMs?: number } = {}) {
  const api = createMockDraftApi();
  api.sendMessage
    .mockResolvedValueOnce({ message_id: 17 })
    .mockResolvedValueOnce({ message_id: 42 });
  const stream = createDraftStream(
    api,
    params.throttleMs != null ? { throttleMs: params.throttleMs } : {},
  );
  return { api, stream };
}

async function updateAndFlush(stream: ReturnType<typeof createDraftStream>, text: string) {
  stream.update(text);
  await stream.flush();
}

async function withFakeTimers(run: () => Promise<void>) {
  vi.useFakeTimers();
  try {
    await run();
  } finally {
    vi.useRealTimers();
  }
}

describe("createTelegramDraftStream", () => {
  it("materializes only the newest lazy partial in a throttle window", async () => {
    await withFakeTimers(async () => {
      vi.setSystemTime(0);
      const api = createMockDraftApi();
      const stream = createDraftStream(api, { throttleMs: 250 });
      let materializeCount = 0;

      for (let index = 1; index <= 24; index += 1) {
        stream.updateLazy(() => {
          materializeCount += 1;
          return `partial ${index}`;
        });
      }

      expect(materializeCount).toBe(0);
      await vi.advanceTimersByTimeAsync(250);
      expect(materializeCount).toBe(1);
      expectPreviewSend(api, "partial 24");

      vi.setSystemTime(500);
      stream.updateLazy(() => {
        materializeCount += 1;
        return undefined;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(materializeCount).toBe(2);
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      expect(api.editMessageText).not.toHaveBeenCalled();

      stream.updateLazy(() => {
        materializeCount += 1;
        return "visible after empty";
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(materializeCount).toBe(3);
      expectPreviewEdit(api, "visible after empty");
    });
  });

  it("stops before another preview when accepted-message validation fails", async () => {
    const api = createMockDraftApi(async () => ({ message_id: 101, message_thread_id: 7 }));
    const validationError = new Error("provider topic mismatch");
    const validateProviderMessage = vi.fn(async () => {
      throw validationError;
    });
    const stream = createDraftStream(api, { validateProviderMessage });

    stream.update("First preview");
    await expect(stream.waitForInFlight()).rejects.toBe(validationError);
    stream.update("Second preview");
    await expect(stream.flush()).rejects.toBe(validationError);

    expect(validateProviderMessage).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.editMessageText).not.toHaveBeenCalled();
  });

  it("stops accepting updates before awaiting durable provider observation", async () => {
    const observation = createDeferred<void>();
    const api = createMockDraftApi();
    const onProviderMessage = vi.fn(() => observation.promise);
    const stream = createDraftStream(api, { onProviderMessage });

    await updateAndFlush(stream, "Durable preview");
    const stopPromise = stream.stop();
    await vi.waitFor(() => expect(onProviderMessage).toHaveBeenCalledTimes(1));

    stream.update("Late update");
    observation.resolve();
    await stopPromise;
    await stream.flush();

    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.editMessageText).not.toHaveBeenCalled();
  });

  it("waits for in-flight updates before final flush edit", async () => {
    const firstSend = createDeferred<MockSentMessage>();
    const api = createMockDraftApi(() => firstSend.promise);
    const stream = createForumDraftStream(api);

    stream.update("Hello");
    await vi.waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(1));
    stream.update("Hello final");
    const flushPromise = stream.flush();
    expect(api.editMessageText).not.toHaveBeenCalled();

    firstSend.resolve({ message_id: 17 });
    await flushPromise;

    expectPreviewEdit(api, "Hello final");
  });

  it("omits message_thread_id for general topic id", async () => {
    const api = createMockDraftApi();
    const stream = createDraftStream(api, { thread: { id: 1, scope: "forum" } });

    stream.update("Hello");

    await vi.waitFor(() => expectPreviewSend(api, "Hello"));
  });

  it.each([{ scope: "direct-messages" as const, expected: { direct_messages_topic_id: 42 } }])(
    "does not retry $scope message preview sends without the topic id",
    async ({ scope, expected }) => {
      const api = createMockDraftApi();
      api.sendMessage.mockRejectedValueOnce(
        new Error("400: Bad Request: message thread not found"),
      );
      const warn = vi.fn();
      const stream = createDraftStream(api, {
        thread: { id: 42, scope },
        warn,
      });

      await updateAndFlush(stream, "Hello");

      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      expectPreviewSend(api, "Hello", expected);
      expect(warn).toHaveBeenCalledWith(
        "telegram stream preview failed: 400: Bad Request: message thread not found",
      );
      expect(
        warn.mock.calls.some(([message]) => String(message).includes("retrying without thread")),
      ).toBe(false);
    },
  );

  it("converts <br> joins to newlines before parse_mode=HTML transport", async () => {
    const api = createMockDraftApi();
    const stream = createDraftStream(api, {
      renderText: (text) => ({
        text: `<b>Shelling</b><br>🧠 <i>${text}</i>`,
        parseMode: "HTML",
      }),
    });

    await updateAndFlush(stream, "Thinking");

    expect(api.sendMessage).toHaveBeenCalledWith(123, "<b>Shelling</b>\n🧠 <i>Thinking</i>", {
      parse_mode: "HTML",
    });
  });

  it.each(["first"] as const)(
    "keeps a settled %s reply target owned when reposition cleanup fails",
    async (replyToMode) => {
      await withFakeTimers(async () => {
        const api = createMockDraftApi();
        api.sendMessage
          .mockResolvedValueOnce({ message_id: 17 })
          .mockResolvedValueOnce({ message_id: 42 })
          .mockResolvedValueOnce({ message_id: 43 });
        api.deleteMessage.mockRejectedValueOnce(new Error("delete rejected"));
        const warn = vi.fn();
        const stream = createDraftStream(api, {
          replyToMessageId: 411,
          replyToMode,
          thread: { id: 42, scope: "dm" },
          warn,
        });

        await updateAndFlush(stream, "Old preview");
        stream.rotateToNewMessageDeferringDelete();
        await updateAndFlush(stream, "Replacement preview");

        expectNthPreviewSend(api, 2, "Replacement preview", { message_thread_id: 42 });
        await vi.advanceTimersByTimeAsync(4_000);
        expect(api.deleteMessage).toHaveBeenCalledWith(123, 17);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("cleanup failed"));

        stream.forceNewMessage();
        await updateAndFlush(stream, "Later preview");
        expectNthPreviewSend(api, 3, "Later preview", { message_thread_id: 42 });
      });
    },
  );

  it.each(["refused", "unconfirmed"])(
    "retries only the old preview when deletion is %s",
    async (outcome) => {
      await withFakeTimers(async () => {
        const { api, stream } = createForceNewMessageHarness();
        if (outcome === "refused") {
          api.deleteMessage.mockRejectedValueOnce(new Error("temporary failure"));
        } else {
          api.deleteMessage.mockResolvedValueOnce(false);
        }
        api.deleteMessage.mockResolvedValueOnce(false);
        await updateAndFlush(stream, "Progress");
        await stream.clear();
        stream.forceNewMessage();
        await updateAndFlush(stream, "Retained answer");
        await stream.stop();
        stream.forceNewMessage();
        await vi.advanceTimersByTimeAsync(4_000);
        expect(api.deleteMessage.mock.calls).toEqual([[123, 17]]);
        await vi.runAllTimersAsync();
        expect(api.deleteMessage).toHaveBeenCalledTimes(2);
        await Promise.all([stream.clear(), stream.clear()]);
        await vi.runAllTimersAsync();
        await stream.clear();
        await vi.runAllTimersAsync();
        expect(api.deleteMessage.mock.calls).toEqual([
          [123, 17],
          [123, 17],
          [123, 17],
        ]);
      });
    },
  );

  it.each([400, 403, 429])("handles Telegram %i during preview deletion", async (errorCode) => {
    await withFakeTimers(async () => {
      const api = createMockDraftApi();
      api.deleteMessage.mockRejectedValueOnce(
        Object.assign(new Error("delete refused"), { error_code: errorCode }),
      );
      const stream = createDraftStream(api);
      await updateAndFlush(stream, "Progress");
      await stream.clear();
      await vi.runAllTimersAsync();
      expect(api.deleteMessage.mock.calls).toEqual([[123, 17]]);
      await Promise.all([stream.clear(), stream.clear()]);
      await vi.runAllTimersAsync();
      expect(api.deleteMessage.mock.calls).toEqual(
        errorCode === 429
          ? [
              [123, 17],
              [123, 17],
            ]
          : [[123, 17]],
      );
    });
  });

  it("does not report a first preview cleared while its send is in flight", async () => {
    await withFakeTimers(async () => {
      const send = createDeferred<MockSentMessage>();
      const api = createMockDraftApi();
      api.sendMessage.mockReturnValueOnce(send.promise);
      const onProviderMessage = vi.fn();
      const stream = createDraftStream(api, { onProviderMessage });

      stream.update("Temporary preview");
      await vi.advanceTimersByTimeAsync(0);
      expect(api.sendMessage).toHaveBeenCalledTimes(1);

      const clearPromise = stream.clear();
      send.resolve({ message_id: 17 });
      await vi.advanceTimersByTimeAsync(0);
      await clearPromise;

      expect(onProviderMessage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(api.deleteMessage).toHaveBeenCalledWith(123, 17);
    });
  });

  it("keeps a rotated preview until Telegram accepts its replacement", async () => {
    await withFakeTimers(async () => {
      const replacement = createDeferred<MockSentMessage>();
      const api = createMockDraftApi();
      api.sendMessage
        .mockResolvedValueOnce({ message_id: 17 })
        .mockReturnValueOnce(replacement.promise);
      const stream = createDraftStream(api);

      await updateAndFlush(stream, "Answer preview");
      stream.rotateToNewMessageDeferringDelete();
      stream.update("Replacement");
      await vi.advanceTimersByTimeAsync(0);
      expect(api.sendMessage).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(api.deleteMessage).not.toHaveBeenCalled();

      replacement.resolve({ message_id: 42 });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(api.deleteMessage).toHaveBeenCalledWith(123, 17);
    });
  });

  it("keeps a rotated preview visible when its replacement send fails", async () => {
    await withFakeTimers(async () => {
      const api = createMockDraftApi();
      api.sendMessage
        .mockResolvedValueOnce({ message_id: 17 })
        .mockRejectedValueOnce(new Error("replacement rejected"));
      const stream = createDraftStream(api, { warn: vi.fn() });

      await updateAndFlush(stream, "Answer preview");
      stream.rotateToNewMessageDeferringDelete();
      await updateAndFlush(stream, "Replacement");
      await stream.stop();

      await vi.advanceTimersByTimeAsync(10_000);
      expect(api.sendMessage).toHaveBeenCalledTimes(2);
      expect(stream.sendMayHaveLanded("Replacement")).toBe(true);
      expect(api.deleteMessage).not.toHaveBeenCalled();

      await stream.clear();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(api.deleteMessage).toHaveBeenCalledWith(123, 17);
    });
  });

  it("sends first update immediately after forceNewMessage within throttle window", async () => {
    await withFakeTimers(async () => {
      const { api, stream } = createForceNewMessageHarness({ throttleMs: 1000 });

      await updateAndFlush(stream, "Hello");
      expect(api.sendMessage).toHaveBeenCalledTimes(1);

      stream.update("Hello edited");
      expect(api.editMessageText).not.toHaveBeenCalled();

      stream.forceNewMessage();
      stream.update("Second message");
      await vi.waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(2));
      expectNthPreviewSend(api, 2, "Second message");
    });
  });

  it("retries pre-connect first preview send failures instead of stopping", async () => {
    const api = createMockDraftApi();
    api.sendMessage.mockRejectedValueOnce(
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    );
    const stream = createDraftStream(api);

    await updateAndFlush(stream, "Hello");
    await stream.flush();

    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(stream.sendMayHaveLanded("Hello")).toBe(false);
    expect(stream.messageId()).toBe(17);
  });

  it("treats message-is-not-modified edits as delivered", async () => {
    const api = createMockDraftApi();
    api.editMessageText.mockRejectedValueOnce(
      Object.assign(
        new Error("Call to 'editMessageText' failed! (400: Bad Request: message is not modified)"),
        { error_code: 400 },
      ),
    );
    const warn = vi.fn();
    const stream = createDraftStream(api, { warn });

    await updateAndFlush(stream, "Hello");
    await updateAndFlush(stream, "Hello again");
    await updateAndFlush(stream, "Hello more");

    expect(api.editMessageText).toHaveBeenCalledTimes(2);
    expect(api.editMessageText).toHaveBeenLastCalledWith(123, 17, "Hello more");
    expect(warn).not.toHaveBeenCalled();
  });

  describe("stop button", () => {
    const stopMarkup = {
      inline_keyboard: [[{ text: "⏹ Stop", callback_data: "tgstop" }]],
    };
    const stopRemoved = [[123, 17, { reply_markup: { inline_keyboard: [] } }]];

    it("travels with live updates and leaves with the final text", async () => {
      const api = createMockDraftApi();
      const stream = createDraftStream(api, { stopButtonAccountId: "default" });

      await updateAndFlush(stream, "Working");
      await updateAndFlush(stream, "Still working");
      stream.update("All done");
      await stream.stop();

      expectPreviewSend(api, "Working", { reply_markup: stopMarkup });
      expect(api.editMessageText.mock.calls).toEqual([
        [123, 17, "Still working", { reply_markup: stopMarkup }],
        [123, 17, "All done"],
      ]);
      expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
    });

    it("carries the button on rich messages", async () => {
      const api = createMockDraftApi();
      const stream = createDraftStream(api, { stopButtonAccountId: "default", richMessages: true });
      await updateAndFlush(stream, telegramDraftCodeFixture);
      expect(api.raw.sendRichMessage).toHaveBeenCalledWith(
        expect.objectContaining({ reply_markup: stopMarkup }),
      );
    });

    it("needs one edit to leave when the final text is already shown", async () => {
      const api = createMockDraftApi();
      const stream = createDraftStream(api, { stopButtonAccountId: "default" });
      await updateAndFlush(stream, "All done");
      await stream.stop();
      await stream.removeStopButton();
      expect(api.editMessageText).not.toHaveBeenCalled();
      expect(api.editMessageReplyMarkup.mock.calls).toEqual(stopRemoved);
    });

    it("leaves a message that is kept while the next one starts", async () => {
      const api = createMockDraftApi();
      const stream = createDraftStream(api, { stopButtonAccountId: "default" });
      await updateAndFlush(stream, "First part");
      stream.forceNewMessage();
      await vi.waitFor(() => expect(api.editMessageReplyMarkup.mock.calls).toEqual(stopRemoved));
    });

    it.each(["kept while the next one starts", "left by a failed run"])(
      "does not come back through a late edit on a message that is %s",
      async (reason) => {
        const api = createMockDraftApi();
        const edit = createDeferred<true>();
        api.editMessageText.mockImplementationOnce(() => edit.promise);
        const stream = createDraftStream(api, { stopButtonAccountId: "default" });
        await updateAndFlush(stream, "Working");
        stream.update("Still working");
        const flushed = stream.flush();
        await vi.waitFor(() => expect(api.editMessageText).toHaveBeenCalledOnce());
        if (reason === "left by a failed run") {
          void stream.removeStopButton();
        } else {
          stream.forceNewMessage();
        }
        await Promise.resolve();
        expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();

        edit.resolve(true);
        await flushed;
        await vi.waitFor(() => expect(api.editMessageReplyMarkup.mock.calls).toEqual(stopRemoved));
        expect(liveTelegramStopButtons.has("default:123:17")).toBe(false);
      },
    );

    it("does not remove buttons that replaced it", async () => {
      const api = createMockDraftApi();
      const stream = createDraftStream(api, { stopButtonAccountId: "default" });
      await updateAndFlush(stream, "Pick one");
      stream.markButtonsReplaced();
      await stream.stop();
      expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
    });

    it("is live only while it is shown, and moves with the live message", async () => {
      const live = (messageId: number) => liveTelegramStopButtons.has(`default:123:${messageId}`);
      const api = createMockDraftApi();
      api.sendMessage
        .mockResolvedValueOnce({ message_id: 17 })
        .mockResolvedValueOnce({ message_id: 42 });
      const stream = createDraftStream(api, { stopButtonAccountId: "default" });
      await updateAndFlush(stream, "Working");
      expect(live(17)).toBe(true);
      stream.forceNewMessage();
      await updateAndFlush(stream, "Still working");
      expect([live(17), live(42)]).toEqual([false, true]);
      await stream.stop();
      expect(live(42)).toBe(false);
    });

    it("ends on a moved message when the run ends before replacing it", async () => {
      const api = createMockDraftApi();
      const stream = createDraftStream(api, { stopButtonAccountId: "default" });
      await updateAndFlush(stream, "Working");
      stream.rotateToNewMessageDeferringDelete();
      await stream.discard();
      await stream.removeStopButton();
      expect(liveTelegramStopButtons.has("default:123:17")).toBe(false);
      expect(api.editMessageReplyMarkup.mock.calls).toEqual(stopRemoved);
    });

    it("stays live until a moved message is replaced, then ends when the draft is deleted", async () => {
      const live = (messageId: number) => liveTelegramStopButtons.has(`default:123:${messageId}`);
      const api = createMockDraftApi();
      api.deleteMessage.mockRejectedValue(new Error("delete rejected"));
      api.sendMessage
        .mockResolvedValueOnce({ message_id: 17 })
        .mockResolvedValueOnce({ message_id: 42 });
      const stream = createDraftStream(api, { stopButtonAccountId: "default" });
      await updateAndFlush(stream, "Working");
      stream.rotateToNewMessageDeferringDelete();
      expect(live(17)).toBe(true);
      await updateAndFlush(stream, "Still working");
      expect([live(17), live(42)]).toEqual([false, true]);
      await stream.clear();
      expect(live(42)).toBe(false);
    });
  });

  it("retries the preview edit after a transient network failure", async () => {
    const api = createMockDraftApi();
    api.editMessageText.mockRejectedValueOnce(
      Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    );
    const warn = vi.fn();
    const stream = createDraftStream(api, { warn });

    await updateAndFlush(stream, "Hello");
    await updateAndFlush(stream, "Hello again");
    expect(warn).toHaveBeenCalledWith(
      "telegram stream preview edit failed (retrying): read ECONNRESET",
    );

    await stream.flush();

    expect(api.editMessageText).toHaveBeenCalledTimes(2);
    expect(api.editMessageText).toHaveBeenLastCalledWith(123, 17, "Hello again");
    expect(stream.lastDeliveredText?.()).toBe("Hello again");
  });

  it("keeps the newest preview pending when the account limiter skips a flooded edit", async () => {
    const api = createMockDraftApi();
    const warn = vi.fn();
    const flooded = () =>
      Object.assign(new Error("429: Too Many Requests: retry after 5"), {
        error_code: 429,
        parameters: { retry_after: 5 },
      });
    api.editMessageText
      .mockRejectedValueOnce(flooded())
      .mockRejectedValueOnce(flooded())
      .mockRejectedValueOnce(flooded())
      .mockRejectedValueOnce(flooded());
    const stream = createDraftStream(api, { warn });

    await updateAndFlush(stream, "Hello");
    for (const text of ["one", "two", "three", "four"]) {
      await updateAndFlush(stream, `Hello ${text}`);
    }
    stream.update("Hello final");
    await stream.stop();

    expect(api.editMessageText).toHaveBeenLastCalledWith(123, 17, "Hello final");
    expect(stream.lastDeliveredText()).toBe("Hello final");
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("preview failed"));
  });

  it("paces group previews to the group budget and keeps DM previews at one second", async () => {
    await withFakeTimers(async () => {
      vi.setSystemTime(60_000);
      const countPreviewCalls = async (chatId: number) => {
        const api = createMockDraftApi();
        const stream = createDraftStream(api, { chatId });
        for (let step = 1; step <= 40; step += 1) {
          stream.update(`Working on step ${step}`);
          await vi.advanceTimersByTimeAsync(250);
        }
        await stream.stop();
        return api.sendMessage.mock.calls.length + api.editMessageText.mock.calls.length;
      };

      expect(await countPreviewCalls(123)).toBe(11);
      expect(await countPreviewCalls(-100123)).toBe(4);
    });
  });

  it("retries a skipped group preview after the reported wait without a newer update", async () => {
    await withFakeTimers(async () => {
      vi.setSystemTime(60_000);
      const api = createMockDraftApi();
      api.sendMessage.mockRejectedValueOnce(
        floodError(
          "Too Many Requests: retry after 6 (group budget wait; replaceable update not sent)",
        ),
      );
      const stream = createDraftStream(api, { chatId: -100123 });

      stream.update("Thinking about the request");
      await vi.advanceTimersByTimeAsync(5_900);
      expect(api.sendMessage).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(200);
      expect(api.sendMessage).toHaveBeenCalledTimes(2);
      expect(api.sendMessage).toHaveBeenLastCalledWith(-100123, "Thinking about the request", {});
      expect(stream.messageId()).toBe(17);
    });
  });

  it("cancels a pending local retry when Telegram rejects a newer preview with 429", async () => {
    await withFakeTimers(async () => {
      vi.setSystemTime(60_000);
      const api = createMockDraftApi();
      api.sendMessage
        .mockRejectedValueOnce(
          floodError(
            "Too Many Requests: retry after 5 (group budget wait; replaceable update not sent)",
          ),
        )
        .mockRejectedValueOnce(floodError("Too Many Requests: retry after 2"));
      const stream = createDraftStream(api, { chatId: -100123 });

      stream.update("Thinking about the request");
      await vi.advanceTimersByTimeAsync(4_100);
      stream.update("Thinking about the request again");
      await vi.advanceTimersByTimeAsync(100);
      expect(api.sendMessage).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(api.sendMessage).toHaveBeenCalledTimes(2);
    });
  });

  it("waits for a newer update after Telegram itself rejects a preview with 429", async () => {
    await withFakeTimers(async () => {
      vi.setSystemTime(60_000);
      const api = createMockDraftApi();
      api.sendMessage.mockRejectedValueOnce(floodError("Too Many Requests: retry after 2"));
      const stream = createDraftStream(api, { chatId: 123 });

      stream.update("Thinking about the request");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(api.sendMessage).toHaveBeenCalledTimes(1);

      stream.update("Thinking about the request again");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(api.sendMessage).toHaveBeenCalledTimes(2);
      expect(api.sendMessage).toHaveBeenLastCalledWith(123, "Thinking about the request again", {});
    });
  });

  it("stops the preview after repeated retryable edit failures", async () => {
    const api = createMockDraftApi();
    api.editMessageText.mockRejectedValue(
      Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    );
    const warn = vi.fn();
    const stream = createDraftStream(api, { warn });

    await updateAndFlush(stream, "Hello");
    await updateAndFlush(stream, "Hello again");
    await stream.flush();
    await stream.flush();
    await stream.flush();
    await stream.flush();

    expect(api.editMessageText).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledWith("telegram stream preview failed: read ECONNRESET");
  });

  it("falls back to plain preview text when an HTML edit renders empty", async () => {
    const api = createMockDraftApi();
    const warn = vi.fn();
    const stream = createDraftStream(api, { warn });

    stream.updatePreview({ text: "<b>Working</b>", parseMode: "HTML" });
    await stream.flush();

    api.editMessageText
      .mockRejectedValueOnce(new Error("400: Bad Request: message text is empty"))
      .mockResolvedValueOnce(true);
    stream.updatePreview({ text: "<b>Done &lt;&amp;&gt;</b>", parseMode: "HTML" });
    await stream.flush();

    expect(api.editMessageText).toHaveBeenNthCalledWith(1, 123, 17, "<b>Done &lt;&amp;&gt;</b>", {
      parse_mode: "HTML",
    });
    expect(api.editMessageText).toHaveBeenNthCalledWith(2, 123, 17, "Done <&>");
    expect(stream.currentMessageSnapshot?.()).toEqual({
      text: "Done <&>",
      sourceText: "Done &lt;&amp;&gt;",
      sourceTextMode: "html",
    });
    expect(warn).toHaveBeenCalledWith(
      "telegram stream preview edit degrade=plain-fallback:empty-content: 400: Bad Request: message text is empty",
    );
  });

  it("uses rich send and edit for previews when explicitly enabled", async () => {
    const api = createMockDraftApi();
    const stream = createDraftStream(api, { richMessages: true });

    await updateAndFlush(
      stream,
      "## Plan\n\n| A |\n| --- |\n| x |\n\nOAuth profile: openai:fixture@example.com",
    );

    expect(api.raw.sendRichMessage).toHaveBeenCalledTimes(1);
    const first = api.raw.sendRichMessage.mock.calls[0]?.[0] as {
      rich_message?: TelegramInputRichMessage;
    };
    expect(first?.rich_message?.blocks?.some((block) => block.type === "heading")).toBe(true);
    expect(first?.rich_message?.blocks?.some((block) => block.type === "table")).toBe(true);
    expect(first?.rich_message?.skip_entity_detection).toBe(true);
    expect(api.sendMessage).not.toHaveBeenCalled();

    await updateAndFlush(stream, "## Plan updated\n\n| B |\n| --- |\n| y |");

    expect(api.raw.editMessageText).toHaveBeenCalledTimes(1);
    const edit = api.raw.editMessageText.mock.calls[0]?.[0] as {
      rich_message?: TelegramInputRichMessage;
    };
    expect(edit?.rich_message?.blocks?.some((block) => block.type === "heading")).toBe(true);
    expect(api.editMessageText).not.toHaveBeenCalled();
  });

  it("paginates rendered fenced code without losing code context", async () => {
    const text = telegramDraftCodeFixture;
    const pagePattern = /^<pre><code class="language-ts">[\s\S]*<\/code><\/pre>$/u;
    const api = createMockDraftApi();
    const onSupersededPreview = vi.fn();
    const stream = createDraftStream(api, {
      maxChars: 55,
      onRetainedPage: onSupersededPreview,
      renderText: (value) => ({
        text: renderTelegramHtmlText(value),
        parseMode: "HTML",
      }),
    });

    stream.update(text);
    await stream.stop();

    const pages = api.sendMessage.mock.calls.map((call) => call[1]);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((page) => pagePattern.test(page))).toBe(true);
    const visiblePages = pages.map(telegramHtmlToPlainTextFallback);
    expect(visiblePages.join("")).toBe("  const one = 1;\n  const two = 2;\n  return one + two;\n");
    expect(onSupersededPreview.mock.calls.map(([page]) => page.textSnapshot)).toEqual(
      visiblePages.slice(0, -1),
    );
    expect(stream.currentMessageSnapshot?.()).toMatchObject({
      text: visiblePages.at(-1),
      sourceText: pages.at(-1),
      sourceTextMode: "html",
    });
  });

  it("paginates one rendered rich-code plan without reparsing Markdown tails", async () => {
    const api = createMockDraftApi();
    const onSupersededPreview = vi.fn();
    const text = telegramDraftCodeFixture;
    const stream = createDraftStream(api, {
      maxChars: 30,
      richMessages: true,
      onRetainedPage: onSupersededPreview,
    });

    stream.update(text);
    await stream.stop();

    const pages = api.raw.sendRichMessage.mock.calls.map((call) => {
      const params = call[0] as { rich_message?: TelegramInputRichMessage };
      return params.rich_message?.blocks ?? [];
    });
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((blocks) => blocks.every((block) => block.type === "pre"))).toBe(true);
    expect(
      pages.every((blocks) =>
        blocks.some((block) => block.type === "pre" && block.language === "ts"),
      ),
    ).toBe(true);
    expect(
      pages
        .flatMap((blocks) => blocks.map((block) => (block.type === "pre" ? block.text : "")))
        .join(""),
    ).toBe("  const one = 1;\n  const two = 2;\n  return one + two;");
    expect(onSupersededPreview).toHaveBeenCalledTimes(pages.length - 1);
  });

  it("preserves whitespace-only code content across rich pages", async () => {
    const api = createMockDraftApi();
    const text = ["```", " ".repeat(80), "```"].join("\n");
    const stream = createDraftStream(api, { maxChars: 40, richMessages: true });

    stream.update(text);
    await stream.stop();

    const pages = api.raw.sendRichMessage.mock.calls.map((call) => {
      const params = call[0] as { rich_message?: TelegramInputRichMessage };
      return params.rich_message?.blocks ?? [];
    });
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((blocks) => blocks.every((block) => block.type === "pre"))).toBe(true);
    expect(
      pages
        .flatMap((blocks) => blocks.map((block) => (block.type === "pre" ? block.text : "")))
        .join("")
        .replace(/\n$/u, ""),
    ).toBe(" ".repeat(80));
  });

  it("keeps a single-use reply target until the first draft send is accepted", async () => {
    let rejected = false;
    let nextMessageId = 17;
    const api = createMockDraftApi();
    api.sendMessage.mockImplementation(async () => {
      if (!rejected) {
        rejected = true;
        throw Object.assign(new Error("429: retry after 1"), {
          error_code: 429,
          parameters: { retry_after: 1 },
        });
      }
      return { message_id: nextMessageId++ };
    });
    const stream = createDraftStream(api, {
      maxChars: 10,
      replyToMessageId: 411,
      replyToMode: "first",
    });

    stream.update("1234567890ABCDEFGHIJ");
    await stream.stop();
    await stream.stop();

    const replyParams = {
      reply_parameters: {
        message_id: 411,
        allow_sending_without_reply: true,
      },
    };
    expectNthPreviewSend(api, 1, "1234567890", replyParams);
    expectNthPreviewSend(api, 2, "1234567890", replyParams);
    expectNthPreviewSend(api, 3, "ABCDEFGHIJ");
  });

  it("retains the update check when stop leaves the next page for a later attempt", async () => {
    const api = createMockDraftApi();
    const stream = createDraftStream(api, { maxChars: 10 });
    const dispatch = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const assertCurrent = vi.fn<() => void>();
    stream.update("1234567890ABCDEFGHIJ", {
      onPlatformSendDispatch: dispatch,
      assertPlatformSendAuthorized: assertCurrent,
    });
    await stream.flush();
    api.sendMessage.mockRejectedValue(floodError("retry after 1"));
    await stream.stop();
    expect(stream.remainingFinalContent()?.text).toBe("ABCDEFGHIJ");
    expect(api.sendMessage.mock.calls.map((call) => call[1])).toEqual([
      "1234567890",
      "ABCDEFGHIJ",
      "ABCDEFGHIJ",
    ]);
    assertCurrent.mockClear().mockImplementation(() => {
      throw new Error("Retired preview");
    });
    await stream.stop();

    expect(assertCurrent).toHaveBeenCalled();
    expect(api.sendMessage).toHaveBeenCalledTimes(3);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("resumes final pagination at the first rejected page", async () => {
    await withFakeTimers(async () => {
      const accepted: string[] = [];
      const attempts: string[] = [];
      let rejectedSecondPage = false;
      let nextMessageId = 17;
      const api = createMockDraftApi();
      api.sendMessage.mockImplementation(async (_chatId, text) => {
        const page = text;
        attempts.push(page);
        if (page === "ABCDEFGHIJ" && !rejectedSecondPage) {
          rejectedSecondPage = true;
          throw Object.assign(new Error("429: retry after 1"), {
            error_code: 429,
            parameters: { retry_after: 1 },
          });
        }
        accepted.push(page);
        return { message_id: nextMessageId++ };
      });
      const onSupersededPreview = vi.fn();
      const stream = createDraftStream(api, {
        maxChars: 10,
        onRetainedPage: onSupersededPreview,
      });

      stream.update("1234567890ABCDEFGHIJKLMNOPQRST");
      await stream.stop();

      expect(attempts).toEqual(["1234567890", "ABCDEFGHIJ", "ABCDEFGHIJ", "KLMNOPQRST"]);
      expect(accepted).toEqual(["1234567890", "ABCDEFGHIJ", "KLMNOPQRST"]);
      expect(onSupersededPreview.mock.calls.map(([page]) => page.textSnapshot)).toEqual([
        "1234567890",
        "ABCDEFGHIJ",
      ]);
    });
  });
});

describe("draft stream initial message debounce", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it("sends short complete rich progress and resumes after clear", async () => {
    const api = createMockDraftApi(async () => ({ message_id: 42 }));
    const stream = createDraftStream(api, { richMessages: true, minInitialChars: 30 });
    const progress = (text: string) => ({
      text,
      complete: true as const,
      richMessage: buildTelegramRichMarkdownPlan(text).richMessage,
    });
    stream.updatePreview(progress("0/1 complete"));
    await stream.flush();
    expect(api.raw.sendRichMessage).toHaveBeenCalledOnce();
    await stream.clear();
    stream.forceNewMessage();
    await updateAndFlush(stream, "Hi");
    expect(api.raw.sendRichMessage).toHaveBeenCalledOnce();
    stream.updatePreview(progress("1/1 complete"));
    await stream.flush();
    expect(api.raw.sendRichMessage).toHaveBeenCalledTimes(2);
    stream.update("Done");
    await stream.stop();
    expect(api.raw.editMessageText).toHaveBeenCalled();
    await vi.runOnlyPendingTimersAsync();
    expect(api.deleteMessage).toHaveBeenCalledOnce();
  });
});

describe("Telegram draft link previews", () => {
  it.each([false, true])(
    "suppresses progress link cards through send, edit and stop (rich fallback: %s)",
    async (richMessages) => {
      const api = createMockDraftApi();
      const error = new Error("400: Bad Request: RICH_MESSAGE_URL_INVALID");
      api.raw.sendRichMessage.mockRejectedValue(error);
      api.raw.editMessageText.mockRejectedValue(error);
      const stream = createDraftStream(api, { richMessages });
      const preview = (text: string) =>
        renderTelegramProgressDraftPreview(
          { lines: [text] },
          { richMessages, toolProgress: true, maxLines: 5, maxLineChars: 300 },
        );

      stream.updatePreview(preview("Reading https://example.com"));
      await stream.flush();
      expect(api.sendMessage).toHaveBeenLastCalledWith(
        123,
        richMessages
          ? "Reading https://example.com"
          : 'Reading <a href="https://example.com">https://example.com</a>',
        expect.objectContaining({
          link_preview_options: { is_disabled: true },
          ...(richMessages ? {} : { parse_mode: "HTML" }),
        }),
      );

      stream.updatePreview(preview("Checking https://example.com"));
      await stream.flush();
      await stream.stop();
      expect(api.editMessageText).toHaveBeenLastCalledWith(
        123,
        17,
        richMessages
          ? "Checking https://example.com"
          : 'Checking <a href="https://example.com">https://example.com</a>',
        expect.objectContaining({
          link_preview_options: { is_disabled: true },
          ...(richMessages ? {} : { parse_mode: "HTML" }),
        }),
      );
    },
  );

  it("restores the answer policy even when only the frame's link policy changes", async () => {
    const api = createMockDraftApi();
    const stream = createDraftStream(api);
    const text = "https://example.com";
    stream.updatePreview({ text, linkPreview: false });
    await stream.flush();
    await updateAndFlush(stream, text);
    expect(api.editMessageText).toHaveBeenLastCalledWith(123, 17, text);
  });
});

const replyQuote = {
  text: "Original request",
  position: 0,
  entities: [{ type: "bold", offset: 0, length: 8 }],
};

describe("Telegram preview native quotes", () => {
  it.each([false, true])(
    "retains the accepted preview after quote rejection (rich: %s)",
    async (rich) => {
      const api = createMockDraftApi();
      const send = rich ? api.raw.sendRichMessage : api.sendMessage;
      send.mockRejectedValueOnce(new Error("Bad Request: quote not found"));
      const stream = createDraftStream(api, {
        thread: { id: 99, scope: "forum" },
        replyToMessageId: 7,
        replyToMode: "all",
        replyQuote,
        richMessages: rich,
        renderText: (text) =>
          rich
            ? { text, richMessage: buildTelegramRichMarkdownPlan(text).richMessage }
            : { text, parseMode: "HTML" },
      });
      try {
        await updateAndFlush(stream, "First");
        stream.update("Final");
        await stream.stop();
        const requests = rich
          ? api.raw.sendRichMessage.mock.calls.map(([params]) => params)
          : api.sendMessage.mock.calls.map((call) => call[2]);
        expect(requests).toHaveLength(2);
        expect(requests[0]).toMatchObject({
          message_thread_id: 99,
          reply_parameters: {
            message_id: 7,
            allow_sending_without_reply: true,
            quote: replyQuote.text,
            quote_position: 0,
            quote_entities: replyQuote.entities,
          },
        });
        expect(requests[1]).toMatchObject(
          rich
            ? {
                message_thread_id: 99,
                reply_parameters: { message_id: 7, allow_sending_without_reply: true },
              }
            : {
                message_thread_id: 99,
                reply_to_message_id: 7,
                allow_sending_without_reply: true,
              },
        );
        expect(requests[1]).not.toHaveProperty("reply_parameters.quote");
        if (rich) {
          expect(api.raw.editMessageText).toHaveBeenCalledWith(
            expect.objectContaining({ chat_id: 123, message_id: 17 }),
          );
          expect(api.sendMessage).not.toHaveBeenCalled();
        } else {
          expect(api.editMessageText).toHaveBeenCalledWith(123, 17, "Final", {
            parse_mode: "HTML",
          });
        }
        expect(stream.currentMessageSnapshot()).toMatchObject({
          text: "Final",
          replyToMessageId: 7,
        });
        expect(api.deleteMessage).not.toHaveBeenCalled();
      } finally {
        await stream.discard();
      }
    },
  );

  it.each([
    { failure: "quote", retirement: "authorization" },
    { failure: "quote", retirement: "discard" },
    { failure: "format", retirement: "authorization" },
  ])(
    "does not retry $failure after $retirement retires the send",
    async ({ failure, retirement }) => {
      const pending = createDeferred<MockSentMessage>();
      void pending.promise.catch(() => undefined);
      const api = createMockDraftApi();
      api.raw.sendRichMessage.mockImplementationOnce(() => pending.promise);
      let authorized = true;
      const stream = createDraftStream(api, {
        replyToMessageId: 7,
        replyToMode: "all",
        replyQuote,
        richMessages: true,
        renderText: (text) => ({
          text,
          richMessage: buildTelegramRichMarkdownPlan(text).richMessage,
        }),
        warn: vi.fn(),
      });
      let discarding: Promise<void> | undefined;
      const rejection = new Error(
        failure === "quote"
          ? "Bad Request: quote not found"
          : "Bad Request: RICH_MESSAGE_ENTITIES_INVALID",
      );
      try {
        stream.update("Retired answer", {
          assertPlatformSendAuthorized: () => {
            if (!authorized) {
              throw new Error("Send authority revoked");
            }
          },
        });
        await vi.waitFor(() => expect(api.raw.sendRichMessage).toHaveBeenCalledOnce());
        if (retirement === "authorization") {
          authorized = false;
        } else {
          discarding = stream.discard();
        }
        pending.reject(rejection);
        await stream.waitForInFlight();
        await discarding;
        expect(api.raw.sendRichMessage).toHaveBeenCalledOnce();
        expect(api.sendMessage).not.toHaveBeenCalled();
      } finally {
        pending.reject(rejection);
        await stream.discard();
        await discarding;
      }
    },
  );
});

describe("Telegram preview send authority", () => {
  it("does not apply a failed final's authority to the next generation's lazy preview", async () => {
    const api = createMockDraftApi();
    api.sendMessage.mockResolvedValueOnce({ message_id: 17 }).mockResolvedValueOnce({
      message_id: 42,
    });
    api.editMessageText.mockRejectedValue(new Error("Bad Request: message to edit not found"));
    const stream = createDraftStream(api);
    let authorized = true;
    await updateAndFlush(stream, "Working");
    stream.update("Final answer", {
      assertPlatformSendAuthorized: () => {
        if (!authorized) {
          throw new Error("Send authority revoked");
        }
      },
    });
    await stream.stop();
    expect(stream.isStopped()).toBe(true);
    authorized = false;

    stream.forceNewMessage();
    stream.updateLazy(() => "Next turn");
    await stream.flush();
    expectNthPreviewSend(api, 2, "Next turn");
    expect(stream.isStopped()).toBe(false);
  });

  it("keeps a final's authority for its resume attempt when a late lazy update is ignored", async () => {
    const api = createMockDraftApi();
    const firstFinalEdit = Promise.withResolvers<never>();
    api.editMessageText.mockReturnValueOnce(firstFinalEdit.promise);
    const stream = createDraftStream(api);
    let authorized = true;
    await updateAndFlush(stream, "Working");
    stream.update("Final answer", {
      assertPlatformSendAuthorized: () => {
        if (!authorized) {
          throw new Error("Send authority revoked");
        }
      },
    });
    const stopping = stream.stop();
    await vi.waitFor(() => expect(api.editMessageText).toHaveBeenCalledOnce());
    stream.updateLazy(() => "Late partial");
    authorized = false;
    firstFinalEdit.reject(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    await stopping.catch(() => undefined);
    expect(api.editMessageText).toHaveBeenCalledOnce();
  });
});

describe("rich draft plain fallback limits", () => {
  const RICH_REJECTION = "400: Bad Request: RICH_MESSAGE_ENTITIES_INVALID";

  function oversizedRichAnswer(label: string): string {
    return Array.from({ length: 900 }, (_, index) => `${label}${index}`).join(" ");
  }

  it("bounds an oversized rich preview send and edit fallback to one plain message", async () => {
    const api = createMockDraftApi();
    api.raw.sendRichMessage.mockRejectedValue(new Error(RICH_REJECTION));
    api.raw.editMessageText.mockRejectedValue(new Error(RICH_REJECTION));
    const stream = createDraftStream(api, { richMessages: true });
    const firstAnswer = oversizedRichAnswer("preview");
    expect(firstAnswer.length).toBeGreaterThan(4096);

    stream.update(firstAnswer);
    await stream.flush();

    expect(api.raw.sendRichMessage).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledOnce();
    const sendCall = api.sendMessage.mock.calls[0];
    expect(sendCall?.[0]).toBe(123);
    // One visible preview message, bounded by Telegram's plain text chunk limit.
    const sentText = sendCall?.[1] ?? "";
    expect(sentText.length).toBeLessThanOrEqual(4000);
    expect(firstAnswer.startsWith(sentText)).toBe(true);
    // A bounded fallback must not stop the live preview for the rest of the turn.
    expect(stream.isStopped()).toBe(false);

    const secondAnswer = oversizedRichAnswer("edited");
    stream.update(secondAnswer);
    await stream.flush();

    expect(api.raw.editMessageText).toHaveBeenCalledTimes(1);
    expect(api.editMessageText).toHaveBeenCalledOnce();
    const editCall = api.editMessageText.mock.calls[0];
    expect(editCall?.[1]).toBe(17);
    const editedText = editCall?.[2] ?? "";
    expect(editedText.length).toBeLessThanOrEqual(4000);
    expect(secondAnswer.startsWith(editedText)).toBe(true);
    expect(stream.isStopped()).toBe(false);
    expect(api.sendMessage).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "delivers the tail when stop overtakes an unchanged plain edit (Stop button: %s)",
    async (withStop) => {
      const api = createMockDraftApi();
      api.raw.sendRichMessage.mockRejectedValue(new Error(RICH_REJECTION));
      api.raw.editMessageText.mockRejectedValue(new Error(RICH_REJECTION));
      const pending = createDeferred<true>();
      api.editMessageText.mockReturnValueOnce(pending.promise);
      const stream = createDraftStream(api, {
        richMessages: true,
        stopButtonAccountId: withStop ? "pending" : undefined,
      });
      const prefix = "a".repeat(4000);
      const finalText = `${prefix}b`;
      await updateAndFlush(stream, prefix);
      stream.update(finalText);
      const flushing = stream.flush();
      await vi.waitFor(() => expect(api.editMessageText).toHaveBeenCalledOnce());
      stream.update(finalText);
      const stopping = stream.stop();
      pending.reject(new Error("400: Bad Request: message is not modified"));
      await Promise.all([flushing, stopping]);

      expect(api.editMessageText.mock.calls.map((call) => call[2])).toEqual([prefix, finalText]);
      expect(api.editMessageText).toHaveBeenLastCalledWith(123, 17, finalText);
      expect(stream.currentMessageSnapshot()?.text).toBe(finalText);
      expect(stream.lastDeliveredText()).toBe(finalText);
      expect(liveTelegramStopButtons.has("pending:123:17")).toBe(false);
    },
  );

  it("rechecks the update before expanding a clipped preview during stop", async () => {
    const pending = createDeferred<MockSentMessage>();
    const api = createMockDraftApi(() => pending.promise);
    api.raw.sendRichMessage.mockRejectedValueOnce(new Error(RICH_REJECTION));
    const stream = createDraftStream(api, { richMessages: true });
    const answer = "a".repeat(5000);
    let authorized = true;
    stream.update(answer, {
      assertPlatformSendAuthorized: () => {
        if (!authorized) {
          throw new Error("Retired preview");
        }
      },
    });
    await vi.waitFor(() => expect(api.sendMessage).toHaveBeenCalledOnce());
    const stopping = stream.stop();
    authorized = false;
    pending.resolve({ message_id: 17 });
    await stopping;

    expectPreviewSend(api, answer.slice(0, 4000));
    expect(api.raw.editMessageText).not.toHaveBeenCalled();
    expect(api.editMessageText).not.toHaveBeenCalled();
    expect(stream.lastDeliveredText()).not.toBe(answer);
    expect(stream.currentMessageSnapshot()?.text).toBe(answer.slice(0, 4000));
  });

  it.each(["discard", "keep", "rotate", "revoke"])(
    "does not issue a plain edit after a rich edit loses its target (%s)",
    async (retire) => {
      const api = createMockDraftApi();
      const pending = createDeferred<true>();
      api.raw.editMessageText.mockReturnValueOnce(pending.promise);
      const stream = createDraftStream(api, { richMessages: true });
      await updateAndFlush(stream, "Visible");
      let authorized = true;
      stream.update("b".repeat(5000), {
        assertPlatformSendAuthorized: () => {
          if (!authorized) {
            throw new Error("Retired preview");
          }
        },
      });
      const flushing = stream.flush();
      await vi.waitFor(() => expect(api.raw.editMessageText).toHaveBeenCalledOnce());
      let retired: Promise<void> | undefined;
      if (retire === "discard") {
        retired = stream.discard();
      } else if (retire === "keep") {
        retired = stream.stop({ keepVisible: true });
      } else if (retire === "rotate") {
        stream.forceNewMessage();
      } else {
        authorized = false;
      }
      pending.reject(new Error(RICH_REJECTION));
      await Promise.all([flushing, retired]);
      expect(api.editMessageText).not.toHaveBeenCalled();
      expect(stream.currentMessageSnapshot()?.text).toBe(
        retire === "rotate" ? undefined : "Visible",
      );
      await stream.discard();
    },
  );

  it("ignores an unchanged edit after the preview target rotates", async () => {
    const api = createMockDraftApi();
    const pending = createDeferred<true>();
    api.editMessageText.mockReturnValueOnce(pending.promise);
    const stream = createDraftStream(api);
    await updateAndFlush(stream, "Working");
    stream.update("Still working");
    const flushing = stream.flush();
    await vi.waitFor(() => expect(api.editMessageText).toHaveBeenCalledOnce());
    stream.forceNewMessage();
    pending.reject(new Error("400: Bad Request: message is not modified"));
    await flushing;

    expect(stream.messageId()).toBeUndefined();
    expect(stream.currentMessageSnapshot()).toBeUndefined();
    expect(stream.lastDeliveredText()).toBe("");
  });

  it("limits an uncertain first send to the plain part actually attempted", async () => {
    const api = createMockDraftApi();
    api.raw.sendRichMessage.mockRejectedValue(new Error(RICH_REJECTION));
    api.sendMessage.mockRejectedValue(new Error("lost response"));
    const stream = createDraftStream(api, { richMessages: true });
    const answer = "a".repeat(5000);
    await updateAndFlush(stream, answer);
    await stream.stop();

    expect(api.sendMessage).toHaveBeenCalledOnce();
    expectPreviewSend(api, answer.slice(0, 4000));
    expect(stream.messageId()).toBeUndefined();
    expect(stream.sendMayHaveLanded(answer)).toBe(false);
    expect(stream.sendMayHaveLanded(answer.slice(0, 4000))).toBe(true);
  });

  it("drops queued edits and withdraws delivery credit after a lost edit response", async () => {
    await withFakeTimers(async () => {
      const api = createMockDraftApi();
      const pending = createDeferred<true>();
      api.editMessageText.mockReturnValueOnce(pending.promise);
      const stream = createDraftStream(api, { stopButtonAccountId: "queued", throttleMs: 250 });
      await updateAndFlush(stream, "Visible");
      stream.update("Visible later");
      await vi.advanceTimersByTimeAsync(250);
      expect(api.editMessageText).toHaveBeenCalledOnce();
      stream.update("Visible later still");
      await vi.advanceTimersByTimeAsync(250);
      const stopping = stream.stop({ keepVisible: true });
      pending.reject(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
      await stopping;
      await stream.stop();

      expect(api.editMessageText).toHaveBeenCalledOnce();
      expect(stream.lastDeliveredText()).toBe("");
      expect(stream.messageId()).toBe(17);
      expect(api.editMessageReplyMarkup).toHaveBeenCalledOnce();
      expect(liveTelegramStopButtons.has("queued:123:17")).toBe(false);
    });
  });

  it.each([
    [5000, "already truncated"],
    [4000, "fits until the append"],
  ])(
    "keeps the visible preview bounded when an unchanged fallback edit is accepted (%i chars, %s)",
    async (size) => {
      const api = createMockDraftApi();
      api.raw.sendRichMessage.mockRejectedValue(new Error(RICH_REJECTION));
      api.raw.editMessageText.mockRejectedValue(new Error(RICH_REJECTION));
      const notModified = new Error("400: Bad Request: message is not modified");
      let plainEditCalls = 0;
      api.editMessageText.mockImplementation(async (_chatId, _messageId, text: string) => {
        plainEditCalls += 1;
        if (plainEditCalls === 1) {
          throw notModified;
        }
        if (text.length > 4096) {
          throw Object.assign(new Error("400: Bad Request: message is too long"), {
            error_code: 400,
          });
        }
        return true;
      });
      const stream = createDraftStream(api, { richMessages: true });
      const preview = "a".repeat(size);
      const answer = `${preview}b`;

      stream.update(preview);
      await stream.flush();
      // One bounded plain preview is visible, never more than one chunk.
      expect(api.sendMessage).toHaveBeenCalledOnce();
      expect(stream.lastDeliveredText()).toHaveLength(4000);

      stream.update(answer);
      await stream.flush();
      // An unchanged plain edit confirms the visible prefix, not the appended character.
      expect(api.editMessageText).toHaveBeenCalledTimes(1);
      expect(stream.lastDeliveredText()).toHaveLength(4000);
      expect(stream.isStopped()).toBe(false);

      await stream.stop();

      // A final that fits can finish in the draft. An oversized edit leaves the
      // visible snapshot for the outer delivery fallback to recognize as incomplete.
      expect(api.editMessageText.mock.calls.at(-1)?.[2]).toBe(answer);
      expect(stream.lastDeliveredText()).toBe(size > 4096 ? preview.slice(0, 4000) : answer);
    },
  );
});
