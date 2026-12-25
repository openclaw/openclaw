import { expectDefined } from "@openclaw/normalization-core";
import { chunkMarkdownText } from "openclaw/plugin-sdk/reply-runtime";
import { expect, it, vi } from "vitest";
import type { ReplyPayload } from "../api.js";
import { createDeps, createQuickReply } from "./auto-reply-delivery.test-helpers.js";
import { createRuntime } from "./channel.sendPayload.test-support.js";
import { deliver } from "./delivery.test-support.js";
import { lineMessageAdapter, lineOutboundAdapter } from "./outbound.js";
import { recordLineQuoteToken } from "./quote-tokens.js";
import { setLineRuntime } from "./runtime.js";

vi.mock("openclaw/plugin-sdk/runtime-env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-env")>()),
  logVerbose: vi.fn(),
  danger: (t: string) => t,
}));

function remember(messageId: string, chatId = "1", accountId = "acc") {
  recordLineQuoteToken({ accountId, chatId, messageId, quoteToken: `token-${messageId}` });
}
function pushReply(chat: string) {
  remember(chat, `C${chat}`, "default");
  const { runtime, mocks } = createRuntime();
  setLineRuntime(runtime);
  const context = {
    cfg: { channels: { line: {} } },
    to: `line:group:C${chat}`,
    replyToId: chat,
    accountId: "default",
  };
  return {
    mocks,
    context,
    send: (payload: ReplyPayload) =>
      lineOutboundAdapter.sendPayload!({ ...context, text: payload.text ?? "", payload }),
  };
}
const lineData = { flexMessage: { altText: "card", contents: { type: "bubble" as const } } };

it("quotes only the first quotable message in a reply-token batch", async () => {
  remember("multi");
  const { replyMessageLine } = createDeps({ chunkMarkdownText: (text) => text.split("|") });
  await deliver({ text: "first|second|third", replyToId: "multi" }, lineData);
  const messages = expectDefined(replyMessageLine.mock.calls[0]?.[1], "reply messages");
  expect(messages.map((message) => "quoteToken" in message)).toEqual([true, false, false, false]);
  expect(messages[0]).toMatchObject({ type: "text", text: "first", quoteToken: "token-multi" });
});

it.each(["no carrier", "another chat"] as const)(
  "sends an unquoted reply for %s",
  async (reason) => {
    const noCarrier = reason === "no carrier";
    remember(reason, noCarrier ? "1" : "Celsewhere");
    const { replyMessageLine } = createDeps();
    await deliver(
      { replyToId: reason, ...(noCarrier ? {} : { text: "answering you" }) },
      noCarrier ? lineData : {},
    );
    const messages = expectDefined(replyMessageLine.mock.calls[0]?.[1], "reply messages");
    expect(messages.every((message) => !("quoteToken" in message))).toBe(true);
    if (!noCarrier) {
      expect(messages).toEqual([{ type: "text", text: "answering you" }]);
    }
  },
);

it("quotes only the first chunk through the text message adapter", async () => {
  const { context, mocks } = pushReply("push");
  mocks.chunkMarkdownText.mockImplementation((text: string) => text.split("|"));
  await lineMessageAdapter.send!.text!({ ...context, text: "first|second" });
  expect(mocks.pushMessagesLine).toHaveBeenCalledExactlyOnceWith(
    context.to,
    [
      { type: "text", text: "first", quoteToken: "token-push" },
      { type: "text", text: "second" },
    ],
    expect.any(Object),
  );
});

it("quotes the text that carries quick replies", async () => {
  const { send, mocks, context } = pushReply("quick");
  await send({ text: "pick one", channelData: { line: { quickReplies: ["Yes", "No"] } } });
  expect(mocks.pushMessagesLine).toHaveBeenCalledExactlyOnceWith(
    context.to,
    [
      {
        type: "text",
        text: "pick one",
        quickReply: createQuickReply("Yes", "No"),
        quoteToken: "token-quick",
      },
    ],
    expect.any(Object),
  );
});

it("quotes a media caption but never its image", async () => {
  const { context, mocks } = pushReply("media");
  const mediaUrl = "https://93.184.216.34/image.jpg";
  await lineMessageAdapter.send!.media!({ ...context, text: "here you go", mediaUrl });
  expect(mocks.pushMessagesLine).toHaveBeenCalledExactlyOnceWith(
    context.to,
    [
      { type: "text", text: "here you go", quoteToken: "token-media" },
      { type: "image", originalContentUrl: mediaUrl, previewImageUrl: mediaUrl },
    ],
    expect.any(Object),
  );
});

it.each([1, 5])("quotes text once after %i non-quotable cards", async (count) => {
  const { send, mocks } = pushReply("ordered");
  mocks.resolveTextChunkLimit.mockReturnValue(5000);
  mocks.chunkMarkdownText.mockImplementation(chunkMarkdownText);
  const cards = Array(count).fill("```js\nfirst()\n```");
  const result = await send({ text: [...cards, "After the card"].join("\n\n") });
  expect(result.messageId).toBe(count === 1 ? "m-1" : "m-6");
  const batches = mocks.pushMessagesLine.mock.calls.map(([, batch]) => batch);
  expect(batches.map((batch) => batch.length)).toEqual(count === 1 ? [2] : [5, 1]);
  const messages = batches.flat();
  expect(
    messages.slice(0, -1).every((message) => message.type === "flex" && !("quoteToken" in message)),
  ).toBe(true);
  expect(messages.at(-1)).toEqual({
    type: "text",
    text: "After the card",
    quoteToken: "token-ordered",
  });
});
