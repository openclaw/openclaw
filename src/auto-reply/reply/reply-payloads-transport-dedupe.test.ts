import { afterEach, beforeEach, expect, it } from "vitest";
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
      [telegramPlugin, flatPlugin].map((plugin) => ({
        pluginId: plugin.id,
        plugin,
        source: "test",
      })),
    ),
  );
});
afterEach(() => resetPluginRuntimeStateForTest());

async function expectRemaining(
  provider: string,
  mode: "off" | "all" | undefined,
  row: {
    origin: string;
    thread?: string | number;
    to: string;
    threadId?: string;
    count: number;
  },
) {
  const text = "The completed answer.";
  const sentTargets = [{ tool: "message", provider, to: row.to, threadId: row.threadId, text }];
  const route = {
    payloads: [{ text }],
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
    currentMessageId: mode && "current-message",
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
