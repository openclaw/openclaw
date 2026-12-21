import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { projectEmbeddedMessageDeliveryFact } from "../../agents/embedded-agent-message-delivery.js";
import {
  extractMessagingToolSend,
  extractMessagingToolSendResult,
} from "../../agents/embedded-agent-messaging-extraction.js";
import type { MessagingToolSend } from "../../agents/embedded-agent-messaging.types.js";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { buildReplyPayloads } from "./agent-runner-payloads.js";
import { resolveFollowupDeliveryPayloads } from "./followup-delivery-payloads.js";

const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
  pluginId: "telegram",
  artifactBasename: "api.ts",
});

const { tlonPlugin } = await loadBundledPluginFacade<{ tlonPlugin: ChannelPlugin }>({
  pluginId: "tlon",
  artifactBasename: "api.ts",
});

const flatPlugin: ChannelPlugin = {
  ...createChannelTestPluginBase({ id: "test-flat" }),
  threading: {
    resolveReplyTransport: ({ replyDelivery }) =>
      replyDelivery?.replyToMode === "off" ? { threadId: null, replyToId: null } : null,
  },
};
beforeEach(() => {
  resetPluginRuntimeStateForTest();
  setActivePluginRegistry(
    createTestRegistry(
      [telegramPlugin, flatPlugin, tlonPlugin].map((plugin) => ({
        pluginId: plugin.id,
        plugin,
        source: "test",
      })),
    ),
  );
});
afterEach(() => resetPluginRuntimeStateForTest());

const quotedTlonTargets = [
  ["~bus", "~bus/1234", "~bus/1.234"],
  ["club:0v1.abcde", "~bus/1234", "~bus/1.234"],
  ["chat/~nec/general", "1234", "1234"],
] as const;
it.each(quotedTlonTargets)(
  "tracks inline Tlon tool delivery to %s",
  async (target, replyTo, root) => {
    const message = "[[reply_to:" + replyTo + "]] The completed answer.";
    const pending = expectDefined(
      extractMessagingToolSend("message", {
        action: "send",
        channel: "tlon",
        target,
        message,
      }),
      "pending send",
    );
    expect(pending.threadId).toBeUndefined();
    const messageId = "~zod/9.876";
    const receipt = createMessageReceiptFromOutboundResults({
      results: [{ channel: "tlon", conversationId: target, messageId }],
      threadId: root,
      replyToId: root,
      kind: "text",
    });
    const messageDelivery = projectEmbeddedMessageDeliveryFact({
      kind: "send",
      action: "send",
      channel: "tlon",
      handledBy: "core",
      to: target,
      dryRun: false,
      payload: {},
      deliveredText: "The completed answer.",
      sendResult: {
        to: target,
        channel: "tlon",
        via: "direct",
        mediaUrl: null,
        deliveryStatus: "sent",
        result: { channel: "tlon", messageId, receipt },
      },
    });
    const extract = (fact: unknown) =>
      extractMessagingToolSendResult(pending, { details: { messageDelivery: fact } });
    const sent = extract({ ...messageDelivery });
    expect(sent.threadId).toBe(root);
    const wire = JSON.stringify(messageDelivery);
    expect(sent.threadImplicit).toBeUndefined();
    for (const fact of [
      structuredClone(messageDelivery),
      JSON.parse(wire) as unknown,
      { ...messageDelivery, partialDelivery: true },
    ]) {
      expect(fact).toMatchObject({ createdThreadIds: [root] });
      expect(extract(fact).threadId).toBeUndefined();
    }
    const other = target.startsWith("chat/") ? "2345" : "~bus/2345";
    for (const quote of [replyTo, other, undefined]) {
      await expectRemaining(
        "tlon",
        "all",
        {
          origin: "tlon:" + target,
          to: target,
          quote,
          count: quote === replyTo ? 0 : 1,
        },
        sent,
      );
    }
  },
);

it.each(quotedTlonTargets)(
  "tracks quote-only Tlon tool delivery to %s",
  async (target, replyTo, root) => {
    const pending = extractMessagingToolSend("message", {
      action: "send",
      channel: "tlon",
      target,
      replyTo,
      message: "The completed answer.",
    });
    if (!pending) {
      throw new Error("Missing Tlon send evidence");
    }
    expect(pending.threadId).toBe(root);
    const sent = extractMessagingToolSendResult(pending, {
      details: {
        messageDelivery: { status: "settled", partialDelivery: false, createdThreadIds: [root] },
      },
    });
    expect(sent.threadId).toBe(root);
    expect(sent.threadImplicit).toBeUndefined();
    const other = target.startsWith("chat/") ? "2345" : "~bus/2345";
    for (const quote of [replyTo, other, undefined]) {
      await expectRemaining("tlon", "all", {
        origin: `tlon:${target}`,
        to: expectDefined(sent.to, "Tlon recipient"),
        threadId: sent.threadId,
        threadImplicit: sent.threadImplicit,
        quote,
        count: quote === replyTo ? 0 : 1,
      });
    }
  },
);

it.each([
  ["DM same root", "~bus", undefined, "~bus/1234", "~bus/1.234", 0],
  ["DM flat tool send", "~bus", undefined, "~bus/1234", undefined, 1],
  ["club same root", "club:0v1.abcde", undefined, "~bus/1234", "~bus/1.234", 0],
  ["club other root", "club:0v1.abcde", undefined, "~bus/1234", "~bus/2.345", 1],
  ["DM current quote", "~bus", "~zod/1.234", "~bus/5678", "~zod/1.234", 0],
  ["DM implicit original", "~bus", "~zod/1.234", "~bus/9012", undefined, 1],
  ["group same root", "chat/~nec/general", undefined, "1.234", "1234", 0],
  ["malformed group root", "chat/~nec/general", undefined, "1.23", undefined, 1],
  ["malformed DM root", "~bus", undefined, "~bus/1.23", undefined, 1],
  ["malformed club root", "club:0v1.abcde", undefined, "~bus/1.23", undefined, 1],
  ["flat numeric quote", "~bus", undefined, "1234", undefined, 0],
] as const)("matches Tlon delivery for %s", (_name, to, thread, quote, threadId, count) =>
  expectRemaining("tlon", "all", {
    origin: `tlon:${to}`,
    thread,
    quote,
    to,
    threadId,
    threadImplicit: !threadId,
    count,
    currentMessageId: to.startsWith("chat/") ? "5678" : "~bus/5.678",
  }),
);

async function expectRemaining(
  provider: string,
  mode: "off" | "all" | undefined,
  row: {
    origin: string;
    thread?: string | number;
    to: string;
    threadId?: string;
    quote?: string;
    currentMessageId?: string;
    threadImplicit?: boolean;
    count: number;
  },
  confirmed?: MessagingToolSend,
) {
  const text = "The completed answer.";
  const sentTargets = confirmed
    ? [confirmed]
    : [
        {
          tool: "message",
          provider,
          to: row.to,
          threadId: row.threadId,
          threadImplicit: row.threadImplicit,
          text,
        },
      ];
  const route = {
    payloads: [{ text: row.quote ? `[[reply_to:${row.quote}]] ${text}` : text }],
    currentMessageId: row.currentMessageId,
    messageProvider: provider,
    originatingTo: row.origin,
    originatingThreadId: row.thread,
  };
  const immediate = await buildReplyPayloads({
    ...route,
    config: {},
    blockStreamingEnabled: false,
    blockReplyPipeline: null,
    replyToMode: mode ?? "off",
    replyToChannel: provider,
    currentMessageId: row.currentMessageId ?? (mode && "current-message"),
    messagingToolSentTargets: sentTargets,
  });
  const queued = resolveFollowupDeliveryPayloads({
    ...route,
    cfg: {},
    originatingReplyToMode: mode,
    sentTargets,
  });
  for (const replies of [immediate.replyPayloads, queued]) {
    expect(replies.map((reply) => reply.text)).toEqual(row.count ? [text] : []);
  }
}

it.each([
  { origin: "-100123", thread: 77, to: "-100123:topic:77", count: 0 },
  { origin: "-100123", thread: " 77 ", to: "-100123:topic:77", count: 0 },
  { origin: "-100123", thread: 77, to: "-100123:topic:88", count: 1 },
  { origin: "-100123:topic:77", thread: 88, to: "-100123:topic:77", count: 0 },
  { origin: "-100123:topic:77", thread: 88, to: "-100123:topic:88", count: 1 },
  { origin: "telegram:group:-100123", to: "-100123", count: 0 },
  { origin: "telegram:group:-100123:topic:77", to: "-100123", threadId: "77", count: 0 },
  { origin: "telegram:group:-100123:topic:77", to: "-100123", threadId: "88", count: 1 },
  { origin: "telegram:group:-100123:topic:77", to: "-100123", count: 1 },
])(
  "Telegram origin=$origin thread=$thread to=$to threadId=$threadId leaves $count replies",
  (row) => expectRemaining("telegram", undefined, row),
);

it.each([
  { mode: "off", toolThread: undefined, count: 0 },
  { mode: "off", toolThread: "inbound-thread", count: 1 },
  { mode: "all", toolThread: undefined, count: 1 },
  { mode: "all", toolThread: "inbound-thread", count: 0 },
] as const)(
  "flat mode=$mode toolThread=$toolThread leaves $count replies",
  ({ mode, toolThread, count }) =>
    expectRemaining("test-flat", mode, {
      origin: "room",
      thread: "inbound-thread",
      to: "room",
      threadId: toolThread,
      count,
    }),
);

it("suppresses the queued final only for the same physical conversation and thread", () => {
  const sent = { tool: "message", provider: "test-flat", to: "dm", threadId: "root" };
  const sentTargets = [
    { ...sent, text: "Already posted" },
    { ...sent, to: "another-dm", text: "Different conversation" },
    { ...sent, threadId: "another-root", text: "Different thread" },
  ];
  const replies = resolveFollowupDeliveryPayloads({
    cfg: {},
    messageProvider: "test-flat",
    originatingTo: "peer",
    originatingDeliveryTo: "dm",
    originatingThreadId: "root",
    originatingReplyToMode: "all",
    payloads: sentTargets.map(({ text }) => ({ text })),
    sentTargets,
  });
  expect(replies.map(({ text }) => text)).toEqual(["Different conversation", "Different thread"]);
});
