// Tests payload visibility, threading, and source-send deduplication.
import { describe, expect, it, vi } from "vitest";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import {
  resolveFollowupDeliveryPayloads,
  resolveFollowupPayloadContext,
} from "./followup-delivery-payloads.js";
import { createTurn } from "./followup-delivery.test-helpers.js";

vi.mock("../../channels/plugins/index.js", () => ({
  getChannelPlugin: () => undefined,
  getLoadedChannelPlugin: () => undefined,
}));

function resolve(
  payloads: Parameters<typeof resolveFollowupDeliveryPayloads>[0]["payloads"],
  options: Omit<Parameters<typeof resolveFollowupDeliveryPayloads>[0], "cfg" | "payloads"> = {},
) {
  return resolveFollowupDeliveryPayloads({ cfg: {}, payloads, ...options });
}
const answer = "The answer remains unchanged.";
const sideReply = (question: string, text: string) => `BTW\nQuestion: ${question}\n\n${text}`;

const threadId = "111.000";
const questionPayload = (question: string, text = answer): ReplyPayload => ({
  text,
  btw: { question },
});

describe("resolveFollowupDeliveryPayloads", () => {
  it.each(["off", "first", "all"] as const)(
    "prepares untargeted queued quotes using the current message and %s mode",
    (mode) => {
      const turn = createTurn();
      Object.assign(turn.queued, {
        messageId: "103",
        messageIdChannel: "telegram",
        originatingChannel: "telegram",
        originatingReplyToId: "50",
        originatingReplyToMode: mode,
      });
      turn.queued.run.messageProvider = "telegram";
      turn.queued.prepareQueuedOriginReply = (payload) => payload;
      const replies = resolveFollowupDeliveryPayloads({
        ...resolveFollowupPayloadContext(turn),
        payloads: [{ text: answer }, { text: "second" }],
      });
      expect(replies.map((reply) => reply.replyToId)).toEqual(
        mode === "off"
          ? [undefined, undefined]
          : mode === "first"
            ? ["103", undefined]
            : ["103", "103"],
      );
      for (const payload of [
        { text: answer, replyToCurrent: false },
        { text: "[[reply_to:75]] " + answer },
      ]) {
        const [reply] = resolveFollowupDeliveryPayloads({
          ...resolveFollowupPayloadContext(turn),
          payloads: [payload],
        });
        expect(reply?.replyToId).toBe(payload.replyToCurrent === false ? undefined : "75");
      }
      turn.queued.originatingReplyThreading = { implicitCurrentMessage: "deny" };
      expect(
        resolveFollowupDeliveryPayloads({
          ...resolveFollowupPayloadContext(turn),
          payloads: [{ text: answer }],
        })[0]?.replyToId,
      ).toBeUndefined();
    },
  );

  it.each([
    { payload: { text: answer }, expectedReply: undefined },
    { payload: { text: answer, isStatusNotice: true }, expectedReply: threadId },
    {
      payload: { text: answer, replyToId: "222.000", replyToTag: true },
      expectedReply: "222.000",
    },
  ])(
    "preserves explicit replies and notices after a consumed first reply: %j",
    ({ payload, expectedReply }) => {
      const [reply] = resolve([payload], {
        originatingChannel: "slack",
        originatingChatType: "direct",
        originatingReplyToMode: "first",
        currentMessageId: threadId,
        implicitReplyToId: threadId,
        hasRepliedRef: { value: true },
      });
      expect(reply?.replyToId).toBe(expectedReply);
    },
  );

  it("preserves Telegram first-reply quoting after a message-tool send", () => {
    const [reply] = resolve([{ text: answer }], {
      originatingChannel: "telegram",
      originatingReplyToMode: "first",
      currentMessageId: threadId,
      implicitReplyToId: threadId,
      hasRepliedRef: { value: true },
    });
    expect(reply?.replyToId).toBe(threadId);
  });

  it("drops payloads without visible content", () => {
    expect(resolve([{ text: " \t\n " }, { text: "", mediaUrls: [" "] }])).toEqual([]);
  });

  it("keeps rich content when text is blank", () => {
    expect(resolve([{ text: " ", mediaUrl: "file:///tmp/reply.png" }])).toMatchObject([
      { mediaUrl: "file:///tmp/reply.png" },
    ]);
  });

  it("drops a durable reasoning payload when reasoningPayloadsEnabled is not set", () => {
    expect(
      resolve([{ text: "internal reasoning", isReasoning: true }, { text: "final answer" }]),
    ).toEqual([{ text: "final answer" }]);
  });

  it("drops commentary unless its delivery lane is enabled", () => {
    const payload = { text: "internal commentary", isCommentary: true };
    expect(resolve([payload])).toEqual([]);
    expect(resolve([payload], { commentaryPayloadsEnabled: true })).toMatchObject([payload]);
  });

  it("drops heartbeat ack payloads without media", () => {
    expect(resolve([{ text: "HEARTBEAT_OK" }])).toStrictEqual([]);
  });

  it("preserves transcript ownership when stripping heartbeat text", () => {
    const payload = setReplyPayloadMetadata(
      { text: "HEARTBEAT_OK still working" },
      { assistantTranscriptOwned: true },
    );

    const [resolved] = resolve([payload]);

    expect(getReplyPayloadMetadata(resolved ?? {})).toEqual({
      assistantTranscriptOwned: true,
      replyDelivery: { replyToMode: "all" },
    });
  });

  it.each([
    [{ text: answer }, answer, "222.000", false],
    [questionPayload("new"), answer, threadId, false],
    [questionPayload("product", "323"), sideReply("product", "323"), threadId, true],
    [questionPayload("second"), sideReply("first", answer), threadId, false],
  ] as const)(
    "dedupes only the same question and route: %j",
    (payload, sentText, originThread, duplicate) => {
      const delivered = vi.fn();
      expect(
        resolve([payload], {
          messageProvider: "slack",
          originatingTo: "channel:C1",
          originatingThreadId: originThread,
          sentTexts: [sentText],
          sentTargets: [
            { tool: "slack", provider: "slack", to: "channel:C1", threadId, text: sentText },
          ],
          onDeliveredTerminalDuplicate: delivered,
        }),
      ).toEqual(duplicate ? [] : [payload]);
      expect(delivered).toHaveBeenCalledTimes(duplicate ? 1 : 0);
    },
  );

  it("uses the first reply slot only for a delivered payload that accepts a reply", () => {
    const delivered = resolve(
      [
        { mediaUrl: "https://example.test/already-sent.png" },
        { text: "flat", replyToId: "" },
        { text: "also flat", replyToCurrent: false },
        { text: "queued answer" },
        { text: "later answer" },
      ],
      {
        currentMessageId: "11",
        originatingChannel: "telegram",
        originatingReplyToMode: "first",
        sentMediaUrls: ["https://example.test/already-sent.png"],
      },
    );
    expect(delivered.map(({ text, replyToId }) => [text, replyToId])).toEqual([
      ["flat", ""],
      ["also flat", undefined],
      ["queued answer", "11"],
      ["later answer", undefined],
    ]);
  });

  it("keeps implicit replies off while honoring explicit inline reply directives", () => {
    const delivered = resolve(
      [{ text: "plain" }, { text: "[[reply_to_current]] tagged", replyToId: "" }],
      { currentMessageId: "11", originatingChannel: "telegram", originatingReplyToMode: "off" },
    );
    expect(delivered.map(({ text, replyToId }) => [text, replyToId])).toEqual([
      ["plain", undefined],
      ["tagged", "11"],
    ]);
  });

  it("delivers distinct replies when originating channel resolves the provider", () => {
    expect(
      resolve([{ text: "hello world!" }], {
        messageProvider: "heartbeat",
        originatingChannel: "telegram",
        originatingTo: "268300329",
        sentTargets: [{ tool: "telegram", provider: "telegram", to: "268300329" }],
      }),
    ).toEqual([{ text: "hello world!" }]);
  });
});

it("keeps a configured label literal while threading a follow-up to its structured target", () => {
  const label = "Example [[reply_to_current]] Router";
  const [reply] = resolveFollowupDeliveryPayloads({
    cfg: {
      models: {
        providers: { route: { name: label, baseUrl: "https://example.test", models: [] } },
      },
    },
    currentMessageId: "current",
    originatingReplyToMode: "all",
    payloads: [
      { replyToId: "explicit", failure: { provider: "route", failoverReason: "billing" } },
    ],
  });
  expect(reply?.text).toBe(label + " reported a billing problem with the account OpenClaw uses.");
  expect(reply?.replyToId).toBe("explicit");
  expect(reply?.replyToCurrent).not.toBe(true);
});
