import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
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
    staged?: boolean;
  },
) {
  const text = "The completed answer.";
  const rawMedia = "/workspace/exports/answer.png";
  const normalizeMediaPaths = row.staged
    ? async (payload: ReplyPayload): Promise<ReplyPayload> => ({
        ...payload,
        mediaUrl: payload.mediaUrl?.replace("/workspace/", "/managed/"),
        mediaUrls: payload.mediaUrls?.map((url) => url.replace("/workspace/", "/managed/")),
      })
    : undefined;
  const sentTargets = [
    {
      tool: "message",
      provider,
      to: row.to,
      threadId: row.threadId,
      text,
      ...(row.staged ? { mediaUrls: [rawMedia] } : {}),
    },
  ];
  const route = {
    payloads: [{ text, ...(row.staged ? { mediaUrl: rawMedia } : {}) }],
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
    normalizeMediaPaths,
  });
  const queued = await resolveFollowupDeliveryPayloads({
    normalizePayload: normalizeMediaPaths,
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

it.each(
  (
    [
      { mode: "off", toolThread: undefined, count: 0 },
      { mode: "off", toolThread: "inbound-thread", count: 1 },
      { mode: "all", toolThread: undefined, count: 1 },
      { mode: "all", toolThread: "inbound-thread", count: 0 },
    ] as const
  ).flatMap((row) => [false, true].map((staged) => Object.assign({ staged }, row))),
)(
  "flat mode=$mode toolThread=$toolThread staged=$staged leaves $count replies",
  ({ mode, toolThread, count, staged }) =>
    expectRemaining("test-flat", mode, {
      origin: "room",
      thread: "inbound-thread",
      to: "room",
      threadId: toolThread,
      count,
      staged,
    }),
);

it("suppresses the queued final only for the same physical conversation and thread", async () => {
  const sent = { tool: "message", provider: "test-flat", to: "dm", threadId: "root" };
  const sentTargets = [
    { ...sent, text: "Already posted" },
    { ...sent, to: "another-dm", text: "Different conversation" },
    { ...sent, threadId: "another-root", text: "Different thread" },
  ];
  const replies = await resolveFollowupDeliveryPayloads({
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

it.each(["shared staging", "distinct staging", "preceding send"] as const)(
  "keeps metadata with the surviving staged attachment (%s)",
  async (scenario) => {
    const distinctStaging = scenario !== "shared staging";
    const first = "/workspace/exports/first.png";
    const second = "/workspace/exports/second.txt";
    const managed = (url: string) => url.replace("/workspace/", "/managed/");
    let stage = 0;
    const normalizePayload = async (payload: ReplyPayload): Promise<ReplyPayload> => {
      const prefix = distinctStaging && stage++ > 0 ? "/managed-tool/" : "/managed/";
      const prepare = (url: string) => url.replace("/workspace/", prefix);
      const sourceUrls = new Map(
        payload.mediaUrls?.map((url) => [
          normalizeMediaReferenceForComparison(prepare(url)),
          [url],
        ]),
      );
      return setReplyPayloadMetadata(
        {
          ...payload,
          mediaUrl: payload.mediaUrl && prepare(payload.mediaUrl),
          mediaUrls: payload.mediaUrls?.map(prepare),
          attachments: payload.mediaUrls?.map((url) =>
            url === first
              ? { name: "first.png", mimeType: "image/png", trustedLocalMedia: true }
              : { name: "second.txt", mimeType: "text/plain" },
          ),
        },
        { replyMediaSourceUrls: sourceUrls },
      );
    };
    const replies = await resolveFollowupDeliveryPayloads({
      cfg: {},
      messageProvider: "test-flat",
      originatingTo: "room",
      originatingReplyToMode: "off",
      normalizePayload,
      payloads: [
        scenario === "preceding send"
          ? setReplyPayloadMetadata(
              { mediaUrls: [first, second], audioAsVoice: true },
              {
                toolVoiceMediaUrls: [first],
                carriedMediaSends: [
                  {
                    sources: [first],
                    messagingToolSentTargets: [
                      {
                        tool: "message",
                        provider: "test-flat",
                        to: "room",
                        mediaUrls: [first, second],
                      },
                    ],
                    messagingToolSentMediaUrls: [first, second],
                  },
                ],
              },
            )
          : { mediaUrls: [first, second] },
      ],
      sentTargets:
        scenario === "preceding send"
          ? []
          : [{ tool: "message", provider: "test-flat", to: "room", mediaUrls: [first] }],
    });
    expect(replies).toMatchObject([{ mediaUrls: [managed(second)] }]);
    expect(replies[0]?.audioAsVoice).toBeUndefined();
    expect(replies[0]?.attachments).toEqual([{ name: "second.txt", mimeType: "text/plain" }]);
  },
);

it.each([true, false])(
  "reports missing files only when the delivery route has not already sent them (same route=%s)",
  async (sameRoute) => {
    const file = "/workspace/exports/already-sent.txt";
    const attempted = vi.fn();
    const normalizePayload = async (payload: ReplyPayload): Promise<ReplyPayload> => {
      if (payload.mediaUrl === file) {
        attempted();
        return { ...payload, mediaUrl: undefined, text: "Attachment could not be read." };
      }
      return payload;
    };
    const replies = await resolveFollowupDeliveryPayloads({
      cfg: {},
      messageProvider: "test-flat",
      originatingTo: "room",
      originatingReplyToMode: "off",
      normalizePayload,
      payloads: [{ mediaUrl: file }],
      sentTargets: [
        {
          tool: "message",
          provider: "test-flat",
          to: sameRoute ? "room" : "other",
          mediaUrls: [file],
        },
      ],
    });
    expect(attempted).toHaveBeenCalledTimes(sameRoute ? 0 : 1);
    expect(replies.map((reply) => reply.text)).toEqual(
      sameRoute ? [] : ["Attachment could not be read."],
    );
  },
);
