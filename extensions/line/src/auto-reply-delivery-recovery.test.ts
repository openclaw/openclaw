import { HTTPFetchError, type messagingApi } from "@line/bot-sdk";
import {
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDeps,
  createFlexMessage,
  createQuickReply,
  LINE_TEST_CFG,
  type LineAutoReplyDeps,
} from "./auto-reply-delivery.test-helpers.js";
import { lineResult } from "./channel.sendPayload.test-support.js";
import { deliver } from "./delivery.test-support.js";
import {
  createPendingLineResponse,
  LINE_QUOTA_ACCOUNT,
  stubLineApiFetch,
} from "./probe.test-support.js";
import { recordLineQuoteToken } from "./quote-tokens.js";
import { runLinePushWithRetries } from "./send-retry.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("deliverLineAutoReply HTTP recovery", () => {
  const createHttpError = (status: number) =>
    new HTTPFetchError(`${status} - provider rejected the request`, {
      status,
      statusText: "provider rejected the request",
      headers: new Headers(),
      body: "provider error",
    });

  const createRichRejection = () =>
    new HTTPFetchError("400 - Bad Request", {
      status: 400,
      statusText: "Bad Request",
      headers: new Headers(),
      body: "invalid rich message",
    });

  const createRejectRichBatch = () =>
    vi.fn(async (_to: string, messages: messagingApi.Message[]) => {
      if (messages.some((message) => message.type === "flex")) {
        throw createRichRejection();
      }
      return lineResult("push", "u1");
    });

  function deliverAfterQuotaRejection() {
    return deliver(
      { text: "an answer nobody will see" },
      {},
      { ...LINE_QUOTA_ACCOUNT, replyTokenUsed: true },
    );
  }

  it("keeps a stalled allowance from holding back the webhook reply failure", async () => {
    vi.useFakeTimers();
    const pending = createPendingLineResponse({ type: "none" });
    const fetchMock = stubLineApiFetch(pending.response);
    let delivered: Promise<unknown> | undefined;
    try {
      const rejection = createHttpError(429);
      createDeps({
        pushMessagesLine: (async () => {
          throw rejection;
        }) as LineAutoReplyDeps["pushMessagesLine"],
      });

      delivered = deliverAfterQuotaRejection();
      const settled = expect(delivered).rejects.toThrow("429 - provider rejected the request");
      await vi.advanceTimersByTimeAsync(2_500);
      await settled;
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(pending.cancel).toHaveBeenCalledOnce();
    } finally {
      pending.finish();
      await vi.runAllTimersAsync();
      await delivered?.catch(() => {});
    }
  });

  it("names the spent allowance once the reply token is gone", async () => {
    const rejection = createHttpError(429);
    const pushMessagesLine = vi.fn().mockRejectedValue(rejection);
    createDeps({
      pushMessagesLine: pushMessagesLine as LineAutoReplyDeps["pushMessagesLine"],
    });
    const fetchMock = stubLineApiFetch(
      Response.json({ type: "limited", value: 200 }),
      Response.json({ totalUsage: 200 }),
    );

    await expect(deliverAfterQuotaRejection()).rejects.toThrow(
      "LINE refused the push: 200/200 monthly messages used.",
    );
    expect(pushMessagesLine).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: "an unclassified transport failure", error: new Error("reply transport failed") },
    { label: "an HTTP request timeout", error: createHttpError(408) },
    { label: "an HTTP server error", error: createHttpError(503) },
    {
      label: "an undici response-body timeout",
      error: Object.assign(new Error("response body timed out"), {
        code: "UND_ERR_BODY_TIMEOUT",
      }),
    },
    {
      label: "a wrapped undici fetch error",
      error: new Error("reply failed", { cause: new TypeError("fetch failed") }),
    },
  ])("does not replay a possibly accepted reply after $label", async ({ error }) => {
    const onReplyError = vi.fn();
    const replyMessageLine = vi.fn().mockRejectedValue(error);
    const { pushMessagesLine } = createDeps({
      replyMessageLine: replyMessageLine as LineAutoReplyDeps["replyMessageLine"],
    });

    await expect(
      deliver({ text: "do not duplicate this reply" }, {}, { onReplyError }),
    ).rejects.toBe(error);
    expect(replyMessageLine).toHaveBeenCalledOnce();
    expect(onReplyError).not.toHaveBeenCalled();
    expect(pushMessagesLine).not.toHaveBeenCalled();
  });

  it("keeps the push fallback after a wrapped DNS failure before request dispatch", async () => {
    const error = new TypeError("fetch failed", {
      cause: Object.assign(new Error("getaddrinfo failed"), { code: "ENOTFOUND" }),
    });
    const onReplyError = vi.fn();
    const replyMessageLine = vi.fn().mockRejectedValue(error);
    const { pushMessagesLine } = createDeps({
      replyMessageLine: replyMessageLine as LineAutoReplyDeps["replyMessageLine"],
    });

    await expect(
      deliver({ text: "preserve the reply" }, {}, { onReplyError }),
    ).resolves.toMatchObject({
      status: "delivered",
      replyTokenUsed: true,
      visibleReplySent: true,
    });
    expect(replyMessageLine).toHaveBeenCalledOnce();
    expect(onReplyError).toHaveBeenCalledExactlyOnceWith(error);
    expect(pushMessagesLine).toHaveBeenCalledExactlyOnceWith(
      "line:user:1",
      [{ type: "text", text: "preserve the reply" }],
      { cfg: LINE_TEST_CFG, accountId: "acc" },
    );
  });

  it.each([
    {
      label: "does not replay an accepted reply after local bookkeeping fails",
      error: new Error("activity store unavailable"),
      messageIds: ["line-reply-final"],
      text: "already delivered",
    },
    {
      label: "does not replay a successful reply when its provider response cannot be parsed",
      error: new SyntaxError("Unexpected end of JSON input"),
      messageIds: [],
      text: "accepted despite its malformed receipt",
    },
  ])("$label", async ({ error, messageIds, text }) => {
    const acceptedError = createChannelPartialDeliveryError(error, {
      messageIds,
      visibleReplySent: true,
    });
    const onReplyError = vi.fn();
    const replyMessageLine = vi.fn().mockRejectedValue(acceptedError);
    const { pushMessagesLine } = createDeps({
      replyMessageLine: replyMessageLine as LineAutoReplyDeps["replyMessageLine"],
    });

    await expect(deliver({ text }, {}, { onReplyError })).resolves.toMatchObject({
      status: "partial",
      replyTokenUsed: true,
      visibleReplySent: true,
      error: acceptedError,
    });
    expect(replyMessageLine).toHaveBeenCalledOnce();
    expect(onReplyError).not.toHaveBeenCalled();
    expect(pushMessagesLine).not.toHaveBeenCalled();
  });

  it("preserves a provider-accepted push when local bookkeeping fails", async () => {
    const acceptedError = createChannelPartialDeliveryError(
      new Error("activity store unavailable"),
      { messageIds: ["line-push-final"], visibleReplySent: true },
    );
    const pushMessagesLine = vi.fn().mockRejectedValue(acceptedError);
    const { replyMessageLine } = createDeps({
      pushMessagesLine: pushMessagesLine as LineAutoReplyDeps["pushMessagesLine"],
    });

    const result = await deliver({ text: "already delivered" }, {}, { replyToken: undefined });

    expect(result).toMatchObject({
      status: "partial",
      replyTokenUsed: false,
      visibleReplySent: true,
      error: acceptedError,
    });
    expect(pushMessagesLine).toHaveBeenCalledOnce();
    expect(replyMessageLine).not.toHaveBeenCalled();
  });

  function card(quickReplies?: string[]) {
    return {
      flexMessage: { altText: "Card", contents: { type: "bubble" } },
      ...(quickReplies ? { quickReplies } : {}),
    };
  }

  function deliverCard(
    line: ReturnType<typeof card>,
    text: string | undefined,
    options?: Parameters<typeof deliver>[2],
  ) {
    return deliver(
      { ...(text === undefined ? {} : { text }), channelData: { line } },
      line,
      options,
    );
  }

  const sixChunks = () => ["c1", "c2", "c3", "c4", "c5", "c6"];

  function expectPush(
    push: LineAutoReplyDeps["pushMessagesLine"],
    index: number,
    messages: unknown[],
  ) {
    expect(push).toHaveBeenNthCalledWith(index, "line:user:1", messages, {
      cfg: LINE_TEST_CFG,
      accountId: "acc",
    });
  }

  it("does not retry a mixed push after a quota failure", async () => {
    const lineData = card(["A"]);
    const quotaError = new HTTPFetchError("429 - Too Many Requests", {
      status: 429,
      statusText: "Too Many Requests",
      headers: new Headers(),
      body: "quota exceeded",
    });
    const pushMessagesLine = vi.fn().mockRejectedValue(quotaError);
    createDeps({
      pushMessagesLine: pushMessagesLine as LineAutoReplyDeps["pushMessagesLine"],
    });

    await expect(deliverCard(lineData, "Choose one", { replyToken: undefined })).rejects.toBe(
      quotaError,
    );
    expect(pushMessagesLine).toHaveBeenCalledTimes(1);
  });

  it("does not recover text after an ambiguous push ends in a rejection", async () => {
    vi.useFakeTimers();
    let ambiguousFailure: unknown;
    try {
      let attempt = 0;
      const failurePromise = runLinePushWithRetries(async () => {
        attempt += 1;
        throw attempt === 1
          ? Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
          : createHttpError(400);
      }, "line:push").catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      ambiguousFailure = await failurePromise;
    } finally {
      vi.useRealTimers();
    }

    const lineData = card();
    const pushMessagesLine = vi.fn(async () => {
      throw ambiguousFailure;
    });
    createDeps({
      pushMessagesLine: pushMessagesLine as LineAutoReplyDeps["pushMessagesLine"],
    });

    await expect(deliverCard(lineData, "do not duplicate", { replyToken: undefined })).rejects.toBe(
      ambiguousFailure,
    );
    expect(pushMessagesLine).toHaveBeenCalledOnce();
  });

  it("recovers quick replies from a rejected rich-only push", async () => {
    const lineData = card(["A"]);
    const pushMessagesLine = vi.fn(async (_to: string, messages: messagingApi.Message[]) => {
      if (messages[0]?.type === "flex") {
        throw createRichRejection();
      }
      return lineResult("push", "u1");
    });
    createDeps({
      pushMessagesLine: pushMessagesLine as LineAutoReplyDeps["pushMessagesLine"],
    });

    const result = await deliverCard(lineData, undefined, { replyToken: undefined });

    expect(result).toMatchObject({ status: "partial", visibleReplySent: true });
    expectPush(pushMessagesLine, 2, [
      { type: "text", text: "Options:\n- A", quickReply: createQuickReply("A") },
    ]);
  });

  it("retries only text from the failed mixed overflow batch", async () => {
    const chunks = sixChunks();
    const lineData = card();
    const pushMessagesLine = createRejectRichBatch();
    createDeps({
      chunkMarkdownText: () => chunks,
      pushMessagesLine: pushMessagesLine as LineAutoReplyDeps["pushMessagesLine"],
    });

    const result = await deliverCard(lineData, "six chunks", { replyToken: undefined });

    expect(result).toMatchObject({ status: "partial", visibleReplySent: true });
    expectPush(
      pushMessagesLine,
      1,
      chunks.slice(0, 5).map((text) => ({ type: "text", text })),
    );
    expectPush(pushMessagesLine, 2, [
      { type: "text", text: "c6" },
      createFlexMessage("Card", { type: "bubble" }),
    ]);
    expectPush(pushMessagesLine, 3, [{ type: "text", text: "c6" }]);
  });

  it.each([false, true])(
    "preserves the quote on the first push after the reply token expires (push rejected=%s)",
    async (rejectPush) => {
      const replyToId = "expired-source";
      const quoteToken = "valid-push-quote";
      recordLineQuoteToken({
        accountId: "acc",
        chatId: "line:user:1",
        messageId: replyToId,
        quoteToken,
      });
      const { replyMessageLine, pushMessagesLine } = createDeps();
      replyMessageLine.mockRejectedValueOnce(
        new HTTPFetchError("400 - Invalid reply token", {
          status: 400,
          statusText: "Bad Request",
          headers: new Headers(),
          body: "Invalid reply token",
        }),
      );
      if (rejectPush) {
        pushMessagesLine.mockRejectedValueOnce(createRichRejection());
      }

      const result = await deliver({ text: "hello", replyToId }, card());

      const text = { type: "text", text: "hello" };
      const quotedBatch = [{ ...text, quoteToken }, createFlexMessage("Card", { type: "bubble" })];
      expect(replyMessageLine).toHaveBeenCalledExactlyOnceWith("token", quotedBatch, {
        cfg: LINE_TEST_CFG,
        accountId: "acc",
      });
      expect(pushMessagesLine.mock.calls.map(([, messages]) => messages)).toEqual([
        quotedBatch,
        ...(rejectPush ? [[text]] : []),
      ]);
      expect(result).toMatchObject({
        status: rejectPush ? "partial" : "delivered",
        replyTokenUsed: true,
        visibleReplySent: true,
      });
    },
  );

  it.each([false, true])(
    "records only accepted overflow and retains the uncertain reply cause (last push partial=%s)",
    async (lastPartial) => {
      const chunks = Array.from({ length: 11 }, (_, i) => `c${i + 1}`);
      const lineData = card(["A"]);
      const uncertain = new Error("reply transport failed");
      const { replyMessageLine, pushMessagesLine } = createDeps({
        chunkMarkdownText: () => chunks,
      });
      const firstIds = ["id5", "id6", "id7", "id8", "id9"];
      const lastIds = lastPartial ? ["id10"] : ["id10", "id11"];
      replyMessageLine.mockRejectedValueOnce(uncertain);
      pushMessagesLine.mockResolvedValueOnce(lineResult("id5", "u1", firstIds));
      if (lastPartial) {
        pushMessagesLine.mockRejectedValueOnce(
          createChannelPartialDeliveryError(new Error("incomplete push receipt"), {
            messageIds: lastIds,
            visibleReplySent: true,
          }),
        );
      } else {
        pushMessagesLine.mockResolvedValueOnce(lineResult("id10", "u1", lastIds));
      }

      const result = await deliverCard(lineData, "eleven chunks");

      expect(replyMessageLine).toHaveBeenCalledExactlyOnceWith(
        "token",
        [
          createFlexMessage("Card", { type: "bubble" }),
          ...chunks.slice(0, 4).map((text) => ({ type: "text", text })),
        ],
        { cfg: LINE_TEST_CFG, accountId: "acc" },
      );
      expect(pushMessagesLine.mock.calls).toEqual([
        [
          "line:user:1",
          chunks.slice(4, 9).map((text) => ({ type: "text", text })),
          { cfg: LINE_TEST_CFG, accountId: "acc" },
        ],
        [
          "line:user:1",
          [
            { type: "text", text: "c10" },
            { type: "text", text: "c11", quickReply: createQuickReply("A") },
          ],
          { cfg: LINE_TEST_CFG, accountId: "acc" },
        ],
      ]);
      expect(result).toMatchObject({
        status: "partial",
        replyTokenUsed: true,
        visibleReplySent: true,
      });
      if (result.status !== "partial" || !isChannelPartialDeliveryError(result.error)) {
        throw new Error("Expected a partial LINE delivery");
      }
      expect(result.error.cause).toBe(uncertain);
      const ids = [...firstIds, ...lastIds];
      expect(result.error.deliveryResult).toMatchObject({
        visibleReplySent: true,
        messageIds: ids,
        receipt: {
          platformMessageIds: ids,
          parts: ids.map((platformMessageId, index) => ({ platformMessageId, index })),
        },
      });
    },
  );

  it.each([true, false])(
    "retains caption evidence after failed media preparation (push supplied receipt=%s)",
    async (withReceipt) => {
      const preparation = new Error("attachment unavailable");
      const pushed = lineResult("caption-id", "u1");
      const pushMessagesLine = vi
        .fn()
        .mockResolvedValue(
          withReceipt ? pushed : { messageId: pushed.messageId, chatId: pushed.chatId },
        );
      createDeps({
        buildMediaMessage: vi
          .fn<LineAutoReplyDeps["buildMediaMessage"]>()
          .mockRejectedValue(preparation),
        pushMessagesLine,
      });

      const result = await deliver(
        { text: "caption", mediaUrl: "https://example.test/image.png" },
        {},
        { replyToken: undefined },
      );

      expect(pushMessagesLine).toHaveBeenCalledExactlyOnceWith(
        "line:user:1",
        [{ type: "text", text: "caption" }],
        { cfg: LINE_TEST_CFG, accountId: "acc" },
      );
      if (result.status !== "partial" || !isChannelPartialDeliveryError(result.error)) {
        throw new Error("Expected a partial LINE delivery");
      }
      expect(result.error.cause).toBe(preparation);
      if (withReceipt) {
        expect(result.error.deliveryResult.receipt).toBe(pushed.receipt);
      }
      expect(result.error.deliveryResult).toMatchObject({
        visibleReplySent: true,
        messageIds: ["caption-id"],
        receipt: { platformMessageIds: ["caption-id"] },
      });
    },
  );

  it("retries text and quick replies from the unattempted push tail", async () => {
    const chunks = sixChunks();
    const lineData = card(["A"]);
    const pushMessagesLine = createRejectRichBatch();
    createDeps({
      chunkMarkdownText: () => chunks,
      pushMessagesLine: pushMessagesLine as LineAutoReplyDeps["pushMessagesLine"],
    });

    const result = await deliverCard(lineData, "six chunks", { replyToken: undefined });

    expect(result).toMatchObject({ status: "partial", visibleReplySent: true });
    expectPush(pushMessagesLine, 1, [
      createFlexMessage("Card", { type: "bubble" }),
      ...chunks.slice(0, 4).map((text) => ({ type: "text", text })),
    ]);
    expectPush(
      pushMessagesLine,
      2,
      chunks.slice(0, 5).map((text) => ({ type: "text", text })),
    );
    expectPush(pushMessagesLine, 3, [
      { type: "text", text: "c6", quickReply: createQuickReply("A") },
    ]);
  });
});
