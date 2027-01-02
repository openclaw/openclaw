import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it } from "vitest";
import { prepareEmbeddedRunTerminal } from "../../agents/embedded-agent-runner/run/terminal-preparation.js";
import {
  attemptResult,
  createTerminalPreparationInput,
} from "../../agents/embedded-agent-runner/run/terminal-preparation.test-support.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import type { ChannelThreadingAdapter } from "../../channels/plugins/types.public.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { expectObjectFields as expectFields } from "../../test-utils/mock-call-assertions.js";
import {
  getReplyPayloadMetadata,
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { buildReplyPayloads } from "./agent-runner-payloads.js";
import { createBlockReplyPipeline } from "./block-reply-pipeline.js";
import type { DirectBlockDelivery } from "./reply-delivery.js";
import { createReplyToModeFilterForChannel } from "./reply-threading.js";

const baseParams = {
  blockStreamingEnabled: false,
  blockReplyPipeline: null,
  replyToMode: "off" as const,
};

type TestReplyPayloadParams = Partial<Parameters<typeof buildReplyPayloads>[0]> &
  Pick<Parameters<typeof buildReplyPayloads>[0], "payloads">;

type ReplyRouteDedupeCase = {
  name: string;
  channel: "slack" | "discord" | "mattermost";
  text: string;
  payload?: Record<string, unknown>;
  payloads?: TestReplyPayloadParams["payloads"];
  params: Partial<TestReplyPayloadParams>;
  target: Record<string, unknown>;
  to?: string;
  sharedFirstReply?: boolean;
  expected: string[];
  expectedReplyIds?: Array<string | undefined>;
};

type DirectBlockDedupeCase = {
  name: string;
  payloads: TestReplyPayloadParams["payloads"];
  directBlockPayloads: ReplyPayload[];
  params?: Partial<TestReplyPayloadParams>;
  expected?: Record<string, unknown>;
};

function buildTestReplyPayloads(overrides: TestReplyPayloadParams) {
  return buildReplyPayloads({ ...baseParams, ...overrides });
}

async function expectBuiltPayloads({
  expected,
  ...params
}: TestReplyPayloadParams & { expected: Record<string, unknown>[] }) {
  const { replyPayloads } = await buildTestReplyPayloads(params);
  expect(replyPayloads).toHaveLength(expected.length);
  expected.forEach((payload, index) => expectFields(replyPayloads[index], payload));
}

function withMirror(text: string, visibleText = text) {
  return setReplyPayloadMetadata(
    { text: visibleText },
    { sourceReplyTranscriptMirror: { sessionKey: "agent:main", text } },
  );
}

async function expectMirroredText(
  input: ReplyPayload,
  text: string,
  params: Omit<TestReplyPayloadParams, "payloads"> = {},
) {
  const { replyPayloads } = await buildTestReplyPayloads({ payloads: [input], ...params });
  expect(replyPayloads).toHaveLength(1);
  const [payload] = replyPayloads;
  expect(payload?.text).toBe(text);
  expect(
    getReplyPayloadMetadata(expectDefined(payload, "expected reply"))?.sourceReplyTranscriptMirror
      ?.text,
  ).toBe(text);
}

function indexedReply(index: number, payload: ReplyPayload) {
  return setReplyPayloadMetadata(payload, { assistantMessageIndex: index });
}

function makePipeline(
  overrides: Partial<NonNullable<TestReplyPayloadParams["blockReplyPipeline"]>> = {},
) {
  return {
    didStream: () => false,
    isAborted: () => false,
    hasSentPayload: () => false,
    enqueue: () => {},
    flush: async () => {},
    stop: () => {},
    hasBuffered: () => false,
    hasRetryBlockedDelivery: () => false,
    getSentMediaUrls: (): string[] => [],
    ...overrides,
  };
}

function channelPlugin(
  id: string,
  resolveReplyTransport?: ChannelThreadingAdapter["resolveReplyTransport"],
) {
  return {
    pluginId: id,
    source: "test" as const,
    plugin: {
      ...createChannelTestPluginBase({ id }),
      ...(resolveReplyTransport ? { threading: { resolveReplyTransport } } : {}),
    },
  };
}

describe("buildReplyPayloads media filter integration", () => {
  beforeEach(() => {
    resetPluginRuntimeStateForTest();
    const feishu = createChannelTestPluginBase({ id: "feishu", label: "Feishu" });
    setActivePluginRegistry(
      createTestRegistry([
        channelPlugin("slack", ({ threadId, replyToId, replyToIsExplicit, replyDelivery }) => {
          const allowedReply = replyDelivery?.replyToMode === "off" ? undefined : replyToId;
          const resolved =
            replyToIsExplicit === false ? (threadId ?? allowedReply) : (allowedReply ?? threadId);
          return {
            replyToId: resolved == null ? undefined : String(resolved),
            threadId: null,
          };
        }),
        channelPlugin("mattermost", ({ threadId, replyToId, replyToIsExplicit, replyDelivery }) => {
          const ambientThreadId = threadId != null ? String(threadId) : undefined;
          const isFlatDirect =
            replyDelivery?.chatType === "direct" && replyDelivery.replyToMode === "off";
          const resolvedThreadId = isFlatDirect
            ? undefined
            : replyDelivery
              ? replyToIsExplicit
                ? (replyToId ?? ambientThreadId)
                : (ambientThreadId ?? replyToId ?? undefined)
              : (ambientThreadId ?? replyToId);
          return {
            replyToId: isFlatDirect ? null : resolvedThreadId,
            threadId: resolvedThreadId ?? null,
          };
        }),
        channelPlugin("telegram"),
        channelPlugin("discord"),
        {
          pluginId: "feishu-plugin",
          source: "test",
          plugin: {
            ...feishu,
            meta: { ...feishu.meta, blurb: "test stub", aliases: ["lark"] },
          },
        },
      ]),
    );
  });

  const voiceRemainder = {
    text: "already sent",
    mediaUrls: ["file:///tmp/unsent-a.ogg", "file:///tmp/unsent-b.ogg"],
    audioAsVoice: true,
  };

  it("keeps freshly normalized media facts ahead of source metadata", async () => {
    const raw = "./report.png";
    const managed = "/managed/report.png";
    const previousFailure = {
      code: "file-not-found" as const,
      kind: "image" as const,
      label: "old.png",
    };
    const freshFailure = {
      code: "file-not-found" as const,
      kind: "image" as const,
      label: "new.png",
    };
    const sourceMetadata = {
      assistantMessageIndex: 7,
      replyMediaSourceUrls: new Map([[raw, ["old-source"]]]),
      assistantMediaFailures: [previousFailure],
      toolCreatedMediaUrls: [raw],
    };
    const source = setReplyPayloadMetadata({ text: "Report", mediaUrl: raw }, sourceMetadata);
    const freshAliases = new Map([[managed, [raw]]]);
    const { replyPayloads } = await buildTestReplyPayloads({
      payloads: [source],
      messageProvider: "telegram",
      accountId: "synthetic",
      normalizeMediaPaths: async (payload) =>
        setReplyPayloadMetadata(
          { ...payload, mediaUrl: managed, mediaUrls: [managed] },
          {
            replyMediaSourceUrls: freshAliases,
            assistantMediaFailures: [freshFailure],
            toolCreatedMediaUrls: undefined,
            replyDelivery: { replyToMode: "all" },
            replyDeliverySource: { channel: "discord" },
          },
        ),
    });
    expect(replyPayloads).toHaveLength(1);
    expect(getReplyPayloadMetadata(replyPayloads[0]!)).toMatchObject({
      assistantMessageIndex: 7,
      replyMediaSourceUrls: freshAliases,
      assistantMediaFailures: [freshFailure],
      toolCreatedMediaUrls: undefined,
      replyDelivery: { replyToMode: "off" },
      replyDeliverySource: { channel: "telegram", accountId: "synthetic" },
    });
    expect(source).toEqual({ text: "Report", mediaUrl: raw });
    expect(getReplyPayloadMetadata(source)).toEqual(sourceMetadata);
    expect(sourceMetadata.replyMediaSourceUrls).toEqual(new Map([[raw, ["old-source"]]]));
  });

  it("retains source identity when a media normalizer returns an unannotated object", async () => {
    const sourceMetadata = {
      assistantMessageIndex: 8,
      assistantTranscriptOwned: true,
      assistantTranscriptIdempotencyKey: "source-answer",
    };
    const source = setReplyPayloadMetadata(
      { text: "Report", mediaUrl: "./report.png" },
      sourceMetadata,
    );
    const { replyPayloads } = await buildTestReplyPayloads({
      payloads: [source],
      normalizeMediaPaths: async (payload) => ({
        text: payload.text,
        mediaUrl: "/managed/report.png",
      }),
    });
    expect(replyPayloads).toHaveLength(1);
    expect(getReplyPayloadMetadata(replyPayloads[0]!)).toMatchObject(sourceMetadata);
    expect(source).toEqual({ text: "Report", mediaUrl: "./report.png" });
    expect(getReplyPayloadMetadata(source)).toEqual(sourceMetadata);
  });
  const pinnedReply = { text: "already sent", delivery: { pin: { enabled: true } } };
  it.each<[string, ReplyPayload, ReplyPayload, string[]?]>([
    [
      "unsent media after the legacy media URL was already sent",
      { ...voiceRemainder, mediaUrl: "file:///tmp/sent.ogg" },
      { ...voiceRemainder, mediaUrl: undefined, mediaUrls: [...voiceRemainder.mediaUrls] },
      ["file:///tmp/sent.ogg"],
    ],
    ["an enabled configured delivery operation", pinnedReply, pinnedReply],
  ])(
    "preserves %s when only the reply text was sent",
    async (_name, payload, expected, messagingToolSentMediaUrls) => {
      const { replyPayloads } = await buildTestReplyPayloads({
        payloads: [payload],
        messagingToolSentTexts: ["already sent"],
        messagingToolSentMediaUrls,
      });
      expect(replyPayloads).toHaveLength(1);
      expect(replyPayloads[0]).toMatchObject(expected);
    },
  );

  it("shares first-reply threading across staged payload builds", async () => {
    const applyReplyToMode = createReplyToModeFilterForChannel("first", "whatsapp");
    const sharedParams = {
      ...baseParams,
      replyToMode: "first" as const,
      replyToChannel: "whatsapp" as const,
      currentMessageId: "msg",
      applyReplyToMode,
    };
    const first = await buildReplyPayloads({
      ...sharedParams,
      payloads: [{ text: "internal commentary", isCommentary: true }],
    });
    const fallback = await buildReplyPayloads({
      ...sharedParams,
      payloads: [{ text: "run failed", isError: true }],
    });

    expect(first.replyPayloads[0]?.replyToId).toBe("msg");
    expect(fallback.replyPayloads[0]?.replyToId).toBeUndefined();
  });

  it("strips legacy bracket tool blocks from replies", async () => {
    await expectBuiltPayloads({
      payloads: [
        {
          text: [
            "Before",
            '[TOOL_CALL]{tool => "exec", args => {"command":"ls"}}[/TOOL_CALL]',
            '[TOOL_RESULT]{"output":"secret result"}[/TOOL_RESULT]',
            "After",
          ].join("\n"),
        },
      ],
      expected: [{ text: "Before\n\n\nAfter" }],
    });
  });

  it("preserves internal delivery metadata through final payload normalization", async () => {
    const payload = markReplyPayloadForSourceSuppressionDelivery({
      text: "⚠️ API rate limit reached.\n[[reply_to_current]]",
    });

    const { replyPayloads } = await buildTestReplyPayloads({
      payloads: [payload],
      replyToMode: "all",
      currentMessageId: "msg-1",
    });

    expect(replyPayloads).toHaveLength(1);
    expectFields(replyPayloads[0], {
      text: "⚠️ API rate limit reached.",
      replyToId: "msg-1",
    });
    const metadata = getReplyPayloadMetadata(expectDefined(replyPayloads[0], "reply payload"));
    expect(metadata?.deliverDespiteSourceReplySuppression).toBe(true);
  });

  it.each([
    ["text alone", false, false, false],
    ["already-delivered media", true, true, false],
    ["unsent media", true, false, true],
  ] as const)(
    "filters internal formatting after media dedupe: %s",
    async (_name, media, delivered, visible) => {
      const mediaUrl = "file:///tmp/result.png";
      await expectBuiltPayloads({
        payloads: [{ text: "───", ...(media ? { mediaUrl } : {}) }],
        expected: visible ? [{ mediaUrl }] : [],
        directBlockDeliveries: delivered ? [{ payload: { mediaUrl }, outcome: "delivered" }] : [],
      });
    },
  );

  it.each([false, true])(
    "sanitizes source reply transcript mirror text (visibleAlreadyClean=%s)",
    async (visibleAlreadyClean) => {
      const text =
        'Visible\n<function_response>\nSearching for: "what skills matter most in the age of AI"\n...\n</function_response>\nDone';
      await expectMirroredText(
        withMirror(text, visibleAlreadyClean ? "Visible\n\nDone" : text),
        "Visible\n\nDone",
      );
    },
  );

  it("redacts copied inbound context from the visible reply and its transcript mirror", async () => {
    const conversationContext = [
      "[Chat messages since your last reply - for context]",
      "Alice: private history",
      "",
      "[Current message - respond to this]",
      '<function_calls><invoke name="exec">private XML</invoke></function_calls>',
      "private inbound paragraph",
    ].join("\n");
    await expectMirroredText(
      withMirror(`${conversationContext}\n\nVisible answer.`),
      "Visible answer.",
      {
        conversationContext,
      },
    );
  });

  it("dedupes final media only against message-tool media sent to the same route", async () => {
    await expectBuiltPayloads({
      payloads: [{ text: "photo", mediaUrl: "file:///tmp/discord-photo.jpg" }],
      messageProvider: "slack",
      originatingTo: "channel:C1",
      messagingToolSentMediaUrls: ["file:///tmp/slack-photo.jpg", "file:///tmp/discord-photo.jpg"],
      messagingToolSentTargets: [
        {
          tool: "slack",
          provider: "slack",
          to: "channel:C1",
          mediaUrls: ["file:///tmp/slack-photo.jpg"],
        },
        {
          tool: "discord",
          provider: "discord",
          to: "channel:C2",
          mediaUrls: ["file:///tmp/discord-photo.jpg"],
        },
      ],
      expected: [{ mediaUrl: "file:///tmp/discord-photo.jpg" }],
    });
  });

  it.each([
    {
      name: "answers a repeated question with the text sent for the first one",
      first: "Anything else?",
      sentAfterSecond: 0,
      expected: ["Anything else?", "The code is 4711."],
    },
    {
      name: "drops an answer already sent for the second question",
      first: "Anything else?",
      sentAfterSecond: 1,
      expected: ["Anything else?"],
    },
    {
      name: "drops a first answer already sent for the first question",
      first: "The code is 4711.",
      sentAfterSecond: 0,
      expected: ["The code is 4711."],
    },
    {
      name: "keeps a file sent for the first question off the second answer",
      first: "",
      file: "/tmp/chart.png",
      caption: "Your chart.",
      sentAfterSecond: 0,
      expected: ["The code is 4711."],
    },
    {
      name: "answers with the caption of a file sent for the first question",
      first: "",
      file: "/tmp/chart.png",
      sentAfterSecond: 0,
      expected: ["The code is 4711."],
    },
  ])("$name", async ({ first, file, caption, sentAfterSecond, expected }) => {
    const text = "The code is 4711.";
    const sent = caption ?? text;
    const [firstAssistant, assistant] = [first, text].map((answer) =>
      makeAgentAssistantMessage({ content: [{ type: "text", text: answer }] }),
    );
    const sends = {
      messagingToolSentTexts: [sent],
      messagingToolSentMediaUrls: file ? [file] : [],
      messagingToolSentTargets: [
        {
          tool: "message",
          provider: "slack",
          to: "channel:C1",
          text: sent,
          ...(file ? { mediaUrls: [file] } : {}),
        },
      ],
    };
    const { payloadsWithToolMedia } = prepareEmbeddedRunTerminal({
      ...createTerminalPreparationInput({
        attempt: attemptResult(
          {
            ...sends,
            assistantTexts: first ? [first, text] : [text],
            toolMediaUrls: file ? [file] : [],
            lastAssistantTextMessageIndex: 1,
            answerSegments: [
              {
                textEnd: first ? 1 : 0,
                messageEnd: 0,
                finalMessageStart: 0,
                lastAssistant: firstAssistant,
                followingInputSends: {
                  targets: sentAfterSecond,
                  texts: sentAfterSecond,
                  media: 0,
                  sourceReplies: 0,
                },
              },
            ],
          },
          assistant,
        ),
      }),
      currentAttemptCompletedAssistant: assistant,
    });
    await expectBuiltPayloads({
      ...sends,
      payloads: payloadsWithToolMedia ?? [],
      messageProvider: "slack",
      originatingTo: "channel:C1",
      expected: expected.map((answer) => ({
        text: answer,
        mediaUrl: undefined,
        mediaUrls: undefined,
      })),
    });
  });

  it("delivers distinct same-target replies when message tool target provider is generic", async () => {
    await expectBuiltPayloads({
      payloads: [{ text: "hello world!" }],
      messageProvider: "heartbeat",
      originatingChannel: "feishu",
      originatingTo: "ou_abc123",
      messagingToolSentTexts: ["different message"],
      messagingToolSentTargets: [{ tool: "message", provider: "message", to: "ou_abc123" }],
      expected: [{ text: "hello world!" }],
    });
  });

  it.each<[string, string, boolean, boolean]>([
    ["Done", "Done", false, false],
    ["Done", "Done", true, true],
    ["✅", "✅", true, true],
    ["already delivered", "already delivered", false, false],
    [
      'Sent "Deploy started, checking logs now". Logs clean.',
      "Deploy started, checking logs now",
      true,
      false,
    ],
  ])(
    "dedupes %s after send %s with routed evidence=%s: %s",
    async (text, sent, routed, suppressed) => {
      await expectBuiltPayloads({
        payloads: [{ text }],
        messageProvider: "slack",
        originatingTo: "channel:C1",
        messagingToolSentTexts: [sent],
        messagingToolSentTargets: routed
          ? [{ tool: "message", provider: "slack", to: "channel:C1", text: sent }]
          : undefined,
        expected: suppressed ? [] : [{ text }],
      });
    },
  );

  it.each<ReplyRouteDedupeCase>([
    {
      name: "dedupes against final routes when first-reply state is shared",
      channel: "slack",
      text: "result",
      payloads: [{ text: "intro" }, { text: "result" }],
      params: { replyToMode: "first", currentMessageId: "111.000" },
      target: { threadId: "111.000" },
      sharedFirstReply: true,
      expected: ["intro", "result"],
      expectedReplyIds: ["111.000", undefined],
    },
    {
      name: "dedupes an explicit Mattermost DM reply against its top-level delivery route",
      channel: "mattermost",
      text: "same reply",
      payload: { replyToId: "post-1", replyToTag: true },
      params: { replyToMode: "off", originatingChatType: "direct" },
      to: "user:U1",
      target: {},
      expected: [],
    },
    {
      name: "dedupes an implicit Mattermost send in the active thread",
      channel: "mattermost",
      text: "same reply",
      params: {
        replyToMode: "all",
        currentMessageId: "child-post",
        originatingThreadId: "root-post",
      },
      target: { threadId: "root-post", threadImplicit: true },
      expected: [],
    },
  ])("$name", async (testCase) => {
    const { channel, text, params, target } = testCase;
    const to = testCase.to ?? "channel:C1";
    const { replyPayloads } = await buildTestReplyPayloads({
      config: {},
      payloads: testCase.payloads ?? [{ text, ...testCase.payload }],
      replyToChannel: channel,
      messageProvider: channel,
      originatingTo: to,
      messagingToolSentTexts: [text],
      messagingToolSentTargets: [{ tool: channel, provider: channel, to, text, ...target }],
      ...params,
      ...(testCase.sharedFirstReply
        ? { applyReplyToMode: createReplyToModeFilterForChannel("first", channel) }
        : {}),
    });

    expect(replyPayloads.map((payload) => payload.text)).toEqual(testCase.expected);
    if (testCase.expectedReplyIds) {
      expect(replyPayloads.map((payload) => payload.replyToId)).toEqual(testCase.expectedReplyIds);
    }
  });

  it("strips media already sent by the block pipeline after normalizing both paths", async () => {
    const normalizeMediaPaths = async (payload: { mediaUrl?: string; mediaUrls?: string[] }) => {
      const rewrite = (value?: string) =>
        value === "file:///tmp/voice.ogg" ? "file:///tmp/outbound/voice.ogg" : value;
      return {
        ...payload,
        mediaUrl: rewrite(payload.mediaUrl),
        mediaUrls: payload.mediaUrls?.map((value) => rewrite(value) ?? value),
      };
    };
    const pipeline = makePipeline({
      getSentMediaUrls: () => ["file:///tmp/voice.ogg"],
    });

    await expectBuiltPayloads({
      blockStreamingEnabled: true,
      blockReplyPipeline: pipeline,
      normalizeMediaPaths,
      payloads: [{ text: "caption", mediaUrl: "file:///tmp/voice.ogg" }],
      expected: [
        {
          text: "caption",
          mediaUrl: undefined,
          mediaUrls: undefined,
        },
      ],
    });
  });

  it("suppresses already-sent text plus media before stripping block-sent media", async () => {
    const sentKey = JSON.stringify({
      text: "caption",
      mediaList: ["file:///tmp/outbound/voice.ogg"],
    });
    const pipeline = makePipeline({
      hasSentPayload: (payload) =>
        JSON.stringify({
          text: (payload.text ?? "").trim(),
          mediaList: [
            ...(payload.mediaUrl ? [payload.mediaUrl] : []),
            ...(payload.mediaUrls ?? []),
          ],
        }) === sentKey,
      getSentMediaUrls: () => ["file:///tmp/outbound/voice.ogg"],
    });

    await expectBuiltPayloads({
      blockStreamingEnabled: true,
      blockReplyPipeline: pipeline,
      normalizeMediaPaths: async (payload) => payload,
      payloads: [{ text: "caption", mediaUrl: "file:///tmp/outbound/voice.ogg" }],
      expected: [],
    });
  });

  const presentation = {
    blocks: [{ type: "buttons" as const, buttons: [{ label: "Open", value: "open" }] }],
  };
  const postStreamError = {
    text: "Agent couldn't generate a response. Please try again.",
    isError: true,
  };
  it.each([
    {
      name: "unsent text-only finals after partial streaming",
      payload: { text: "response", replyToId: "post-123" },
      expected: { text: "response" },
      rich: false,
    },
    {
      name: "rich content when only its text was streamed",
      payload: { text: "response", presentation },
      expected: { text: "response", presentation },
      rich: true,
    },
    {
      name: "post-stream errors",
      payload: postStreamError,
      expected: { ...postStreamError },
      rich: false,
    },
  ])("preserves $name", async ({ payload, expected, rich }) => {
    await expectBuiltPayloads({
      blockStreamingEnabled: true,
      blockReplyPipeline: makePipeline({
        didStream: () => true,
        hasSentPayload: () => rich,
        ...(rich ? { hasSentExactPayload: () => false } : {}),
      }),
      replyToMode: rich ? "off" : "all",
      payloads: [payload],
      expected: [expected],
    });
  });

  it.each([undefined, "https://example.com/result.png"])(
    "reports a timed-out stream once and keeps unsent media (%s)",
    async (mediaUrl) => {
      const { replyPayloads } = await buildTestReplyPayloads({
        blockStreamingEnabled: true,
        blockReplyPipeline: makePipeline({
          didStream: () => true,
          isAborted: () => true,
          isFinalPayloadRetryBlocked: (payload) => !payload.mediaUrl,
        }),
        payloads: mediaUrl
          ? [{ text: "Sent prefix and missing tail", mediaUrl }]
          : [{ text: "Sent prefix and missing tail" }, { text: "More text" }],
      });
      expect(replyPayloads).toEqual([
        ...(mediaUrl ? [expect.objectContaining({ mediaUrl, text: undefined })] : []),
        expect.objectContaining({ text: expect.stringContaining("resend"), isStatusNotice: true }),
      ]);
      expect(
        getReplyPayloadMetadata(expectDefined(replyPayloads.at(-1), "timeout notice"))
          ?.blockReplyTimeout,
      ).toBe(true);
    },
  );

  it("drops final caption and media already sent as one coalesced block payload", async () => {
    const pipeline = createBlockReplyPipeline({
      onBlockReply: async () => {},
      timeoutMs: 5000,
      coalescing: {
        minChars: 1,
        maxChars: 200,
        idleMs: 0,
        joiner: " ",
      },
    });
    pipeline.enqueue({ text: "Preview" });
    pipeline.enqueue({ text: "below" });
    pipeline.enqueue({ mediaUrls: ["file:///photo.png"] });
    await pipeline.flush({ force: true });

    await expectBuiltPayloads({
      blockStreamingEnabled: true,
      blockReplyPipeline: pipeline,
      payloads: [{ text: "Preview below", mediaUrls: ["file:///photo.png"] }],
      expected: [],
    });
  });

  const silentError = {
    text: "⚠️ write failed: Memory flush writes are restricted to memory/2026-05-05.md; use that path only.",
    isError: true,
  };
  const voice = { text: "NO_REPLY", mediaUrl: "file:///tmp/voice.opus", audioAsVoice: true };
  it.each([
    {
      name: "errors",
      payloads: [{ text: "normal maintenance reply" }, silentError],
      expected: [{ ...silentError }],
    },
    { name: "voice captions", payloads: [voice], expected: [{ ...voice }] },
    { name: "empty voice markers", payloads: [{ audioAsVoice: true }], expected: [] },
  ])("filters $name during silent turns", async ({ payloads, expected }) => {
    await expectBuiltPayloads({ silentExpected: true, payloads, expected });
  });

  it("preserves inline caption text when lifting markdown image replies into media", async () => {
    await expectBuiltPayloads({
      extractMarkdownImages: true,
      payloads: [{ text: 'Look ![chart](https://example.com/chart.png "Quarterly chart") now' }],
      expected: [
        {
          text: "Look now",
          mediaUrl: "https://example.com/chart.png",
          mediaUrls: ["https://example.com/chart.png"],
        },
      ],
    });
  });

  it("keeps markdown local file images as plain text in final replies", async () => {
    const text = "Look ![chart](file:///etc/passwd) now";
    await expectBuiltPayloads({
      extractMarkdownImages: true,
      payloads: [{ text }],
      expected: [{ text, mediaUrl: undefined, mediaUrls: undefined }],
    });
  });

  it.each<DirectBlockDedupeCase>([
    {
      name: "drops a final caption already sent with direct media (streaming: true)",
      directBlockPayloads: [indexedReply(1, { text: "response", mediaUrl: "/tmp/fetched.png" })],
      payloads: [indexedReply(1, { text: "response" })],
      params: { blockStreamingEnabled: true },
    },
    {
      name: "preserves the same caption from a different assistant message",
      directBlockPayloads: [indexedReply(1, { text: "response", mediaUrl: "/tmp/fetched.png" })],
      payloads: [indexedReply(2, { text: "response" })],
      expected: { text: "response" },
    },
    {
      name: "ignores direct status notices when matching final text",
      directBlockPayloads: [{ text: "Compacting", isStatusNotice: true }, { text: "response" }],
      payloads: [{ text: "response\n\nMEDIA:/tmp/generated.png" }],
      params: { blockStreamingEnabled: true },
      expected: { text: undefined, mediaUrls: ["/tmp/generated.png"] },
    },
    {
      name: "preserves final text when internal whitespace changed",
      directBlockPayloads: [indexedReply(1, { text: "constx=1" })],
      payloads: [indexedReply(1, { text: "const x = 1\n\nMEDIA:/tmp/generated.png" })],
      params: { blockStreamingEnabled: true },
      expected: { text: "const x = 1", mediaUrls: ["/tmp/generated.png"] },
    },
  ])("$name", async ({ payloads, directBlockPayloads, params, expected }) => {
    const { replyPayloads } = await buildTestReplyPayloads({
      directBlockDeliveries: directBlockPayloads.map((payload): DirectBlockDelivery => ({
        payload,
        outcome: "delivered",
      })),
      payloads,
      ...params,
    });

    expect(replyPayloads).toHaveLength(expected ? 1 : 0);
    if (expected) {
      expectFields(replyPayloads[0], expected);
    }
  });

  it("does not suppress same-target replies when accountId differs", async () => {
    await expectBuiltPayloads({
      payloads: [{ text: "hello world!" }],
      messageProvider: "heartbeat",
      originatingChannel: "telegram",
      originatingTo: "268300329",
      accountId: "personal",
      messagingToolSentTexts: ["hello world!"],
      messagingToolSentTargets: [
        {
          tool: "telegram",
          provider: "telegram",
          to: "268300329",
          accountId: "work",
        },
      ],
      expected: [{ text: "hello world!" }],
    });
  });
});
