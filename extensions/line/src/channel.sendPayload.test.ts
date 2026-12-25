import { HTTPFetchError } from "@line/bot-sdk";
import { expectDefined } from "@openclaw/normalization-core";
import {
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
import { chunkMarkdownText as chunkMarkdownTextForLine } from "openclaw/plugin-sdk/reply-runtime";
import { resolveRequestUrl } from "openclaw/plugin-sdk/request-url";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../api.js";
import { createQuickReply } from "./auto-reply-delivery.test-helpers.js";
import { linePlugin } from "./channel.js";
import { createRuntime, lineResult } from "./channel.sendPayload.test-support.js";
import { quotesLineBotMessage } from "./outbound-message-log.js";
import { lineOutboundAdapter } from "./outbound.js";
import {
  createPendingLineResponse,
  LINE_QUOTA_ACCOUNT,
  stubLineApiFetch,
} from "./probe.test-support.js";
import { setLineRuntime } from "./runtime.js";
import type { LineChannelData, LineConfig } from "./types.js";

const ssrfMocks = vi.hoisted(() => ({ resolvePinnedHostnameWithPolicy: vi.fn() }));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  resolvePinnedHostnameWithPolicy: ssrfMocks.resolvePinnedHostnameWithPolicy,
}));

function lineConfig(line: LineConfig): OpenClawConfig {
  return { channels: { line } };
}
const cfg = lineConfig({});
const to = "line:user:U123";
const sendOptions = { accountId: "default", cfg };
const videoUrl = "https://example.test/video.mp4";
const imageUrl = "https://example.test/photo.png";
const previewImageUrl = "https://example.test/preview.jpg";
const locationFixture = {
  title: "Meet here",
  address: "1 Main Street",
  latitude: 35.6895,
  longitude: 139.6917,
};
type SendContext = Parameters<NonNullable<typeof lineOutboundAdapter.sendPayload>>[0];
type SendOverrides = Partial<Omit<SendContext, "payload" | "text">>;
type Payload = Omit<SendContext["payload"], "channelData"> & { line?: LineChannelData };
let mocks: ReturnType<typeof createRuntime>["mocks"];

function send({ line, ...payload }: Payload, context: SendOverrides = {}) {
  return lineOutboundAdapter.sendPayload!({
    to,
    cfg,
    accountId: "default",
    text: payload.text ?? "",
    ...context,
    payload: { ...payload, ...(line ? { channelData: { line } } : {}) },
  });
}

function expectBatch(messages: readonly unknown[], target = to) {
  expect(mocks.pushMessagesLine).toHaveBeenCalledWith(target, messages, sendOptions);
}

function delivery(messageIds: readonly string[], chatId = "c1") {
  return expect.objectContaining({
    channel: "line",
    chatId,
    messageId: messageIds[0],
    receipt: expect.objectContaining({
      platformMessageIds: messageIds,
      primaryPlatformMessageId: messageIds[0],
      sentAt: 1_800_000_000_000,
    }),
  });
}

function partialDelivery(messageIds: string[]) {
  return { messageIds, receipt: { platformMessageIds: messageIds }, visibleReplySent: true };
}
function expectPartial(cause: Error, messageIds: string[]) {
  return { code: "CHANNEL_PARTIAL_DELIVERY", cause, deliveryResult: partialDelivery(messageIds) };
}
const bubble = { type: "bubble" } as const;
const flexMessage = { altText: "Now playing", contents: bubble };
const templateMessage = {
  type: "confirm",
  text: "Continue?",
  confirmLabel: "Yes",
  confirmData: "yes",
  cancelLabel: "No",
  cancelData: "no",
} as const;
function quotaResponses(limit?: number, used?: number) {
  return stubLineApiFetch(
    Response.json(limit === undefined ? { type: "none" } : { type: "limited", value: limit }),
    ...(used === undefined ? [] : [Response.json({ totalUsage: used })]),
  );
}

function refusal(status: number, monthlyLimit = false) {
  const statusText = monthlyLimit ? "Too Many Requests" : "provider rejection";
  return new HTTPFetchError(`${status} - ${statusText}`, {
    status,
    statusText,
    headers: new Headers(),
    body: monthlyLimit
      ? JSON.stringify({ message: "You have reached your monthly limit." })
      : statusText,
  });
}

beforeEach(() => {
  vi.setSystemTime(1_800_000_000_000);
  ssrfMocks.resolvePinnedHostnameWithPolicy.mockReset();
  ssrfMocks.resolvePinnedHostnameWithPolicy.mockResolvedValue({
    hostname: "example.test",
    addresses: ["93.184.216.34"],
  });
  const fixture = createRuntime();
  mocks = fixture.mocks;
  setLineRuntime(fixture.runtime);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
afterAll(() => {
  vi.doUnmock("openclaw/plugin-sdk/ssrf-runtime");
  vi.resetModules();
});

it("uses the selected account limit when planning text before delivery", () => {
  const planLimit = expectDefined(
    lineOutboundAdapter.resolveEffectiveTextChunkLimit,
    "LINE planner",
  );
  const plannerConfig = lineConfig({
    defaultAccount: "work",
    textChunkLimit: 7200,
    accounts: { work: { textChunkLimit: 30 } },
  });
  expect(planLimit({ cfg: plannerConfig, accountId: "work", fallbackLimit: 5000 })).toBe(30);
  expect(planLimit({ cfg: plannerConfig, fallbackLimit: 5000 })).toBe(5000);
  expect(planLimit({ cfg: plannerConfig, accountId: "other", fallbackLimit: 7200 })).toBe(5000);
});

it("orders oversized tables and puts quick replies on the final card", async () => {
  mocks.chunkMarkdownText.mockImplementation(chunkMarkdownTextForLine);
  const markdown = `First\n\n| Small | Value |\n|---|---|\n| Kept | card |\n\nBetween\n\n| Name | Value |\n|---|---|\n| Large | ${"x".repeat(30_000)} |\n\nAfter\n\n\`\`\`js\nconsole.log("still a card")\n\`\`\``;
  const result = await send({ text: markdown, line: { quickReplies: ["Continue"] } });
  const batches = mocks.pushMessagesLine.mock.calls.map(([, messages]) => messages);
  const messages = batches.flat();
  expect(batches.length).toBeGreaterThan(1);
  expect(result.receipt?.platformMessageIds).toEqual(messages.map((_, i) => `m-${i + 1}`));
  expect(result.receipt?.parts.map((part) => part.index)).toEqual(messages.map((_, i) => i));
  expect(batches.every((batch) => batch.length <= 5)).toBe(true);
  expect(messages.filter((message) => message.type === "flex").map((card) => card.altText)).toEqual(
    ["Table", "Code"],
  );
  const oversized = messages.filter(
    (message) => message.type === "text" && message.text.includes("Large"),
  );
  expect(oversized).toHaveLength(1);
  const oversizedIndex = messages.indexOf(expectDefined(oversized[0], "oversized text"));
  expect(oversizedIndex).toBeGreaterThan(messages.findIndex((message) => message.type === "flex"));
  expect(oversizedIndex).toBeLessThan(messages.length - 1);
  expect(messages.every((message) => message.type !== "text" || message.text.length <= 5000)).toBe(
    true,
  );
  expect(messages.filter((message) => message.quickReply)).toEqual([messages.at(-1)]);
  expect(messages.at(-1)).toMatchObject({
    altText: "Code",
    quickReply: createQuickReply("Continue"),
  });
});

it("rejects whitespace instead of fabricating a delivery", async () => {
  await expect(send({ text: "   " })).rejects.toThrow("Message must be non-empty for LINE sends");
  expect(mocks.pushMessageLine).not.toHaveBeenCalled();
  expect(mocks.pushMessagesLine).not.toHaveBeenCalled();
});

it("delivers a blank-title location instead of dropping it", async () => {
  const location = { ...locationFixture, title: " " };
  await send({ text: "Meet me there.", line: { location } });
  expectBatch([
    { type: "text", text: "1 Main Street\n35.6895, 139.6917" },
    { type: "text", text: "Meet me there." },
  ]);
});

it("keeps a degraded location in the quick-reply inline batch", async () => {
  await send({
    line: {
      quickReplies: ["Continue"],
      location: { ...locationFixture, title: "A".repeat(6000), address: " " },
    },
  });
  const text = `${"A".repeat(100)}\n35.6895, 139.6917`;
  expectBatch([{ type: "text", text, quickReply: createQuickReply("Continue") }]);
  expect(mocks.pushMessagesLine).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "preserves only LINE receipts when the observer rejects (partial=%s)",
  async (partial) => {
    const rejected = refusal(400);
    const failure = partial
      ? createChannelPartialDeliveryError(rejected, {
          messageIds: ["observer-id"],
          visibleReplySent: true,
        })
      : rejected;
    mocks.chunkMarkdownText.mockReturnValueOnce(Array.from({ length: 11 }, (_, i) => String(i)));
    const onDeliveryResult = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(failure);
    const caught = await send(
      { text: "Hello", mediaUrls: Array(6).fill(imageUrl), line: { quickReplies: ["Continue"] } },
      { onDeliveryResult },
    ).catch((error: unknown) => error);
    if (!isChannelPartialDeliveryError(caught)) {
      throw new Error("expected partial delivery");
    }
    expect(caught.cause).toBe(failure);
    expect(caught.deliveryResult).toMatchObject(
      partialDelivery(Array.from({ length: 10 }, (_, i) => `m-${i + 1}`)),
    );
    expect(mocks.pushMessagesLine).toHaveBeenCalledTimes(2);
    expect(onDeliveryResult).toHaveBeenCalledTimes(2);
  },
);

it("recovers only the text and controls after the accepted prefix of a rejected mixed push", async () => {
  const rejected = refusal(400);
  const prefixIds = ["image-1", "image-2", "image-3", "image-4", "image-5"];
  const chunks = ["one", "two", "three", "four", "five", "six"];
  mocks.chunkMarkdownText.mockReturnValueOnce(chunks);
  mocks.pushMessagesLine
    .mockResolvedValueOnce(lineResult("image-1", "c1", prefixIds))
    .mockRejectedValueOnce(rejected);
  const onDeliveryResult = vi.fn();
  const caught = await send(
    {
      text: "answer\n\n```js\nunattemptedCard()\n```",
      mediaUrls: Array(6).fill(imageUrl),
      line: { quickReplies: ["Continue"] },
    },
    { onDeliveryResult },
  ).catch((error: unknown) => error);
  const image = { type: "image", originalContentUrl: imageUrl, previewImageUrl: imageUrl };
  const text = chunks.map((value) => ({ type: "text", text: value }));
  expect(mocks.pushMessagesLine.mock.calls.map(([, batch]) => batch)).toEqual([
    Array.from({ length: 5 }, () => ({ ...image })),
    [image, ...text.slice(0, 4)],
    text.slice(0, 5),
    [{ type: "text", text: "six", quickReply: createQuickReply("Continue") }],
  ]);
  const recoveredIds = ["m-1", "m-2", "m-3", "m-4", "m-5", "m-6"];
  expect(caught).toMatchObject(expectPartial(rejected, [...prefixIds, ...recoveredIds]));
  expect(onDeliveryResult.mock.calls.map(([result]) => result.receipt.platformMessageIds)).toEqual([
    prefixIds,
    recoveredIds.slice(0, 5),
    ["m-6"],
  ]);
});

it("stops when LINE also refuses the text carrier for recovered controls", async () => {
  const second = refusal(400);
  mocks.pushMessagesLine.mockRejectedValueOnce(refusal(400)).mockRejectedValueOnce(second);
  await expect(send({ line: { flexMessage, quickReplies: ["Continue"] } })).rejects.toMatchObject({
    name: "PlatformMessageNotDispatchedError",
    cause: second,
    retryable: false,
  });
  expect(mocks.pushMessagesLine).toHaveBeenCalledTimes(2);
  expectBatch([
    { type: "text", text: "Options:\n- Continue", quickReply: createQuickReply("Continue") },
  ]);
});

it("publishes Flex receipts before a later legacy send fails", async () => {
  const tokenCfg = lineConfig({ channelAccessToken: "line-fixture-token" });
  const laterFailure = new Error("second LINE Flex send failed");
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ sentMessages: [{ id: "m-first-flex" }] }))
    .mockRejectedValueOnce(laterFailure);
  vi.stubGlobal("fetch", fetch);
  mocks.pushMessagesLine
    .mockResolvedValueOnce(lineResult("m-first-flex"))
    .mockRejectedValueOnce(laterFailure);
  const onDeliveryResult = vi.fn();
  await expect(
    lineOutboundAdapter.sendText!({
      to,
      text: Array(6).fill("```js\ncard()\n```").join("\n\n"),
      accountId: "default",
      cfg: tokenCfg,
      onDeliveryResult,
    }),
  ).rejects.toThrow("second LINE Flex send failed");
  expect(onDeliveryResult).toHaveBeenCalledExactlyOnceWith(delivery(["m-first-flex"]));
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { kind: "flex", line: { flexMessage }, target: "line:group:1", text: "Now playing:" },
  { kind: "template", line: { templateMessage }, target: to, text: "Choose one:" },
])("sends $kind without dropping text", async ({ kind, line, target, text }) => {
  await send({ text, line }, { to: target });
  expect(mocks.pushMessagesLine).toHaveBeenCalledExactlyOnceWith(
    target,
    [expect.objectContaining({ type: kind }), { type: "text", text }],
    sendOptions,
  );
  if (kind === "template") {
    expect(mocks.buildTemplateMessageFromPayload).toHaveBeenCalledOnce();
  }
});

it("preserves batch receipts and bounds Flex alternative text", async () => {
  const providerMessageIds = ["line-provider-first", "line-provider-second"] as const;
  mocks.pushMessagesLine.mockResolvedValueOnce({
    messageId: providerMessageIds[0],
    chatId: "C123",
    receipt: createMessageReceiptFromOutboundResults({
      results: providerMessageIds.map((messageId) => ({
        channel: "line",
        messageId,
        chatId: "C123",
        conversationId: "C123",
        meta: { messageCount: 2 },
      })),
      kind: "card",
    }),
  });
  const onDeliveryResult = vi.fn();
  const result = await send(
    {
      line: {
        quickReplies: ["Confirm"],
        flexMessage: { altText: "a".repeat(1600), contents: bubble },
        location: locationFixture,
      },
    },
    { to: "line:group:C123", onDeliveryResult },
  );
  expect(mocks.pushMessagesLine).toHaveBeenCalledOnce();
  expectBatch(
    [
      { type: "flex", altText: "a".repeat(1500), contents: bubble },
      expect.objectContaining({ type: "location", quickReply: createQuickReply("Confirm") }),
    ],
    "line:group:C123",
  );
  expect(mocks.createQuickReplyItems).toHaveBeenCalledWith(["Confirm"]);
  const receipt = { platformMessageIds: providerMessageIds };
  expect(result).toMatchObject({ messageId: providerMessageIds[0], chatId: "C123", receipt });
  expect(result.receipt).not.toHaveProperty("threadId");
  expect(result.receipt?.parts.map((part) => part.platformMessageId)).toEqual(providerMessageIds);
  expect(onDeliveryResult).toHaveBeenCalledWith(delivery(providerMessageIds, "C123"));
});

it("sends quick-reply-only payloads with fallback text", async () => {
  const result = await send({ line: { quickReplies: ["One", "Two"] } });
  expectBatch([
    { type: "text", text: "Options:\n- One\n- Two", quickReply: createQuickReply("One", "Two") },
  ]);
  expect(result).toEqual(delivery(["m-1"]));
});

it("carries video tracking and quick replies to a user", async () => {
  await send({
    mediaUrl: videoUrl,
    line: {
      quickReplies: ["One"],
      mediaKind: "video",
      previewImageUrl,
      trackingId: "track-user",
    },
  });
  expectBatch([
    {
      type: "video",
      originalContentUrl: videoUrl,
      previewImageUrl,
      trackingId: "track-user",
      quickReply: createQuickReply("One"),
    },
  ]);
});

it("reports caption and media receipts through the media adapter", async () => {
  const onDeliveryResult = vi.fn();
  const result = await linePlugin.message!.send!.media!({
    cfg,
    to,
    accountId: "primary",
    text: "image",
    mediaUrl: imageUrl,
    onDeliveryResult,
  });
  expect(mocks.pushMessagesLine).toHaveBeenCalledExactlyOnceWith(
    to,
    [
      { type: "text", text: "image" },
      { type: "image", originalContentUrl: imageUrl, previewImageUrl: imageUrl },
    ],
    { ...sendOptions, accountId: "primary" },
  );
  expect(result.receipt.platformMessageIds).toEqual(["m-1", "m-2"]);
  expect(onDeliveryResult).toHaveBeenCalledTimes(1);
  expect(onDeliveryResult.mock.calls[0]?.[0].receipt.platformMessageIds).toEqual(["m-1", "m-2"]);
});

it.each([
  { status: 400, retryable: false },
  { status: 429, retryable: true },
])("reports an initial LINE $status as a non-dispatch", async ({ status, retryable }) => {
  const rejection = refusal(status);
  mocks.chunkMarkdownText.mockReturnValueOnce(Array.from({ length: 6 }, (_, i) => String(i)));
  mocks.pushMessagesLine.mockRejectedValueOnce(rejection);
  await expect(send({ text: "hello" })).rejects.toMatchObject({
    name: "PlatformMessageNotDispatchedError",
    retryable,
    cause: rejection,
  });
  expect(mocks.pushMessagesLine).toHaveBeenCalledOnce();
});

it.each<[string, number | undefined, number | undefined, boolean, number]>([
  ["exhausted", 200, 200, false, 2],
  ["fractional allowance", 200.5, 201, true, 1],
  ["fractional usage", 200, 200.5, true, 2],
  ["unlimited", undefined, undefined, true, 1],
])("classifies a refusal with %s quota", async (_label, limit, used, retryable, requests) => {
  const rejection = refusal(429, true);
  mocks.pushMessagesLine.mockRejectedValueOnce(rejection);
  const fetchMock = quotaResponses(limit, used);
  await expect(send({ text: "hello" }, LINE_QUOTA_ACCOUNT)).rejects.toMatchObject({
    name: "PlatformMessageNotDispatchedError",
    cause: rejection,
    retryable,
    message: expect.stringContaining(
      retryable ? "429 - Too Many Requests" : "200/200 monthly messages used",
    ),
  });
  expect(mocks.pushMessagesLine).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls.map(([input]) => resolveRequestUrl(input))[0]).toBe(
    "https://api.line.me/v2/bot/message/quota",
  );
  expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
    "Bearer quota-test-token",
  );
  expect(fetchMock).toHaveBeenCalledTimes(requests);
});

it("does not stall retryable refusals on an allowance lookup", async () => {
  vi.useFakeTimers();
  const pending = createPendingLineResponse({ type: "none" });
  const fetchMock = stubLineApiFetch(pending.response);
  let delivered: Promise<unknown> | undefined;
  try {
    mocks.pushMessagesLine.mockRejectedValueOnce(refusal(429, true));
    delivered = send({ text: "hello" }, LINE_QUOTA_ACCOUNT);
    const settled = expect(delivered).rejects.toMatchObject({
      name: "PlatformMessageNotDispatchedError",
      retryable: true,
      message: "429 - Too Many Requests",
    });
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

it.each([false, true])("keeps media receipts (observer=%s)", async (observed) => {
  const rejection = refusal(429);
  const onDeliveryResult = observed ? vi.fn() : undefined;
  const firstIds = ["m1", "m2", "m3", "m4", "m5"];
  mocks.pushMessagesLine
    .mockResolvedValueOnce(lineResult("m1", "c1", firstIds))
    .mockRejectedValueOnce(rejection);
  const fetchMock = quotaResponses(200, 200);
  await expect(
    send(
      {
        text: "Caption",
        mediaUrls: Array.from({ length: 5 }, (_, i) => `https://example.test/${i}.png`),
        line: { quickReplies: ["Continue"] },
      },
      { ...LINE_QUOTA_ACCOUNT, onDeliveryResult },
    ),
  ).rejects.toMatchObject(expectPartial(rejection, firstIds));
  expect(
    mocks.pushMessagesLine.mock.calls.map(([, batch]) => batch.map((message) => message.type)),
  ).toEqual([Array(5).fill("image"), ["text"]]);
  if (onDeliveryResult) {
    expect(onDeliveryResult.mock.invocationCallOrder[0]).toBeLessThan(
      expectDefined(mocks.pushMessagesLine.mock.invocationCallOrder[1], "second batch"),
    );
    expect(onDeliveryResult).toHaveBeenCalledExactlyOnceWith(delivery(firstIds));
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([false, true])("keeps nested partial evidence (accepted=%s)", async (accepted) => {
  const rejection = refusal(400);
  const partial = createChannelPartialDeliveryError(rejection, {
    messageIds: ["accepted-child"],
    receipt: lineResult("accepted-child").receipt,
    visibleReplySent: true,
  });
  if (accepted) {
    mocks.pushMessagesLine.mockResolvedValueOnce(lineResult("accepted-first"));
  }
  mocks.pushMessagesLine.mockRejectedValueOnce(partial);
  const caught = await send({
    text: "hello",
    mediaUrls: Array(accepted ? 6 : 1).fill(imageUrl),
    line: { quickReplies: ["Continue"] },
  }).catch((error: unknown) => error);
  expect(mocks.pushMessagesLine).toHaveBeenCalledTimes(accepted ? 2 : 1);
  if (!accepted) {
    expect(caught).toBe(partial);
    return;
  }
  expect(caught).toMatchObject(expectPartial(rejection, ["accepted-first", "accepted-child"]));
  expect(caught).toMatchObject({
    deliveryResult: { receipt: { parts: [{ index: 0 }, { index: 1 }] } },
  });
});

it("delivers valid siblings and the caption with buttons when another media URL cannot be prepared", async () => {
  const error = await send({
    text: "Caption",
    mediaUrls: ["http://example.test/bad.png", imageUrl],
    line: { quickReplies: ["Continue"] },
  }).catch((cause: unknown) => cause);
  expect(isChannelPartialDeliveryError(error)).toBe(true);
  expect(error).toMatchObject({
    cause: { message: expect.stringContaining("HTTPS") },
    deliveryResult: partialDelivery(["m-1", "m-2"]),
  });
  expectBatch([
    { type: "image", originalContentUrl: imageUrl, previewImageUrl: imageUrl },
    { type: "text", text: "Caption", quickReply: createQuickReply("Continue") },
  ]);
});

it("does not fabricate a quick-reply carrier when the only media fails", async () => {
  await expect(
    send({ mediaUrl: "http://example.test/bad.png", line: { quickReplies: ["Continue"] } }),
  ).rejects.toThrow("HTTPS");
  expect(mocks.pushMessagesLine).not.toHaveBeenCalled();
});

const pairingCfg = lineConfig({
  defaultAccount: "alpha",
  accounts: {
    alpha: { channelAccessToken: "token-alpha" },
    beta: { channelAccessToken: "token-beta" },
  },
});

it("pushes the approval from the approved account", async () => {
  mocks.pushMessageLine.mockRestore();
  const id = "pairing-approval";
  const fetchMock = stubLineApiFetch(Response.json({ sentMessages: [{ id }] }));
  await linePlugin.pairing!.notifyApproval!({ cfg: pairingCfg, id: "U-paired", accountId: "beta" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [input, init] = expectDefined(fetchMock.mock.calls[0], "pairing push");
  expect(resolveRequestUrl(input)).toBe("https://api.line.me/v2/bot/message/push");
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token-beta");
  if (typeof init?.body !== "string") {
    throw new Error("Expected a JSON string body for the LINE pairing push");
  }
  expect(JSON.parse(init.body)).toEqual({
    to: "U-paired",
    messages: [{ type: "text", text: "OpenClaw: your access has been approved." }],
  });
  expect(quotesLineBotMessage("beta", id)).toBe(true);
  expect(quotesLineBotMessage("alpha", id)).toBe(false);
});
