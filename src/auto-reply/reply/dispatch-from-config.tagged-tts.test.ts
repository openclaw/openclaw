// oxfmt-ignore
import { mocks, ttsMocks } from "./dispatch-from-config.shared.test-harness.js";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createMissingReplyNotice } from "../../agents/reply-completion.js";
import {
  OutboundDeliveryError,
  PlatformMessageNotDispatchedError,
} from "../../infra/outbound/deliver-types.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import * as ttsConfig from "../../tts/tts-config.js";
import { maybeApplyTtsToPayloadCore } from "../../tts/tts-payload.js";
import * as ttsProviderResolution from "../../tts/tts-provider-resolution.js";
import * as ttsSynthesis from "../../tts/tts-synthesis.js";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import { resolveTerminalReplyDelivery } from "./agent-runner-core.js";
import { createBlockReplyPipeline } from "./block-reply-pipeline.js";
import {
  describe0BeforeEach0,
  dispatchReplyFromConfig,
  globalBeforeAll0,
  installCaptionedVoiceTestPlugin,
  setNoAbort,
} from "./dispatch-from-config.test-support.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { buildTestCtx } from "./test-ctx.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const audioPath = "https://example.com/good-night.opus";
const speech = "Good night, sleep well.";
let delivered: ReplyPayload[];
let dispatcher: ReturnType<typeof createReplyDispatcher>;

beforeAll(globalBeforeAll0);
beforeEach(() => {
  describe0BeforeEach0();
  setNoAbort();
  delivered = [];
  dispatcher = createReplyDispatcher({
    deliver: async (payload) => {
      delivered.push(payload);
    },
  });
  vi.stubEnv("OPENCLAW_TTS_PREFS", path.join(tempDirs.make("tagged-tts-"), "prefs.json"));
  ttsMocks.resolveTtsConfig.mockImplementation((cfg) => ({ mode: cfg.tts?.mode ?? "final" }));
  ttsMocks.maybeApplyTtsToPayload.mockImplementation((params) =>
    maybeApplyTtsToPayloadCore(
      params as Parameters<typeof maybeApplyTtsToPayloadCore>[0],
      async () => audioPath,
    ),
  );
  vi.spyOn(ttsProviderResolution, "resolveTtsProviderAsync").mockResolvedValue("openai");
  vi.spyOn(ttsSynthesis, "textToSpeechCore").mockResolvedValue({
    success: true,
    audioPath,
    audioAsVoice: true,
    provider: "openai",
  });
});
afterEach(restoreMocksAndEnvs);

it.each([
  { channel: "telegram", mode: "final", canonical: false },
  { channel: "telegram", mode: "all", canonical: false },
  { channel: "discord", mode: "final", canonical: false },
  { channel: "telegram", mode: "final", canonical: true },
  { channel: "telegram", mode: "all", canonical: true },
] as const)(
  "delivers tagged block speech once on $channel in $mode mode (canonical final: $canonical)",
  async ({ channel, mode, canonical }) => {
    installCaptionedVoiceTestPlugin(channel);
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: channel, Surface: channel }),
      cfg: { tts: { auto: "tagged", mode, provider: "openai" } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        const pipeline = createBlockReplyPipeline({
          onBlockReply: (payload, context) => opts?.onBlockReply?.(payload, context),
          timeoutMs: 0,
        });
        try {
          for (const text of [
            "Welcome home.",
            "Rest well.",
            `[[tts:text]]${speech}[[/tts:text]]`,
          ]) {
            pipeline.enqueue({ text });
            await pipeline.flush({ force: true });
          }
        } finally {
          pipeline.stop();
        }
        const final = { text: "See you tomorrow." };
        return canonical
          ? setReplyPayloadMetadata(final, { tts: { tagged: true, text: speech } })
          : final;
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(ttsSynthesis.textToSpeechCore).toHaveBeenCalledOnce();
    expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([
      "Welcome home.",
      "Rest well.",
      "See you tomorrow.",
    ]);
    expect(delivered.filter((payload) => payload.mediaUrl)).toEqual([
      expect.objectContaining({ mediaUrl: audioPath, audioAsVoice: true, spokenText: speech }),
    ]);
  },
);

it.each([
  { name: "once when both come from one message", blockMessage: 1, voices: ["nova"] },
  { name: "separately when the messages differ", blockMessage: 2, voices: ["nova", "echo"] },
])("speaks an earlier answer and the same words in a block $name", async (testCase) => {
  const { blockMessage, voices } = testCase;
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
    cfg: {
      tts: { auto: "tagged", provider: "openai", modelOverrides: { allowProvider: true } },
    },
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      const voice = voices.at(-1);
      await opts?.onBlockReply?.(
        setReplyPayloadMetadata(
          { text: `[[tts:provider=${voice}]][[tts:text]]${speech}[[/tts:text]]` },
          { assistantMessageIndex: blockMessage },
        ),
      );
      return [
        setReplyPayloadMetadata(
          {},
          {
            assistantMessageIndex: 1,
            precedingInputAnswer: true,
            tts: { tagged: true, text: speech, directives: [{ provider: "nova", values: {} }] },
          },
        ),
        setReplyPayloadMetadata({ text: "See you tomorrow." }, { assistantMessageIndex: 3 }),
      ];
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(
    vi
      .mocked(ttsSynthesis.textToSpeechCore)
      .mock.calls.map(([request]) => [request.text, request.overrides?.provider]),
  ).toEqual(voices.map((voice) => [speech, voice]));
  expect(delivered.filter((payload) => payload.mediaUrl)).toHaveLength(voices.length);
});

it.each([
  { name: "succeeds", retry: true, voices: 1 },
  { name: "fails too", retry: false, voices: 0 },
])(
  "retries an earlier answer's speech that was only sent as text: retry $name",
  async (testCase) => {
    const { retry, voices } = testCase;
    const synthesize = vi.mocked(ttsSynthesis.textToSpeechCore);
    synthesize.mockResolvedValueOnce({ success: false, error: "speech service failed" });
    if (!retry) {
      synthesize.mockResolvedValueOnce({ success: false, error: "speech service failed" });
    }
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto: "tagged", provider: "openai" } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        for (const [assistantMessageIndex, text] of [speech, "Sweet dreams."].entries()) {
          await opts?.onBlockReply?.(
            setReplyPayloadMetadata(
              { text: `[[tts:text]]${text}[[/tts:text]]` },
              { assistantMessageIndex },
            ),
          );
        }
        return [
          setReplyPayloadMetadata(
            {},
            {
              assistantMessageIndex: 0,
              precedingInputAnswer: true,
              tts: { tagged: true, text: speech },
            },
          ),
          setReplyPayloadMetadata({ text: "See you tomorrow." }, { assistantMessageIndex: 2 }),
        ];
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(synthesize.mock.calls.map(([request]) => request.text)).toEqual([
      speech,
      speech,
      "Sweet dreams.",
    ]);
    expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([
      speech,
      "See you tomorrow.",
    ]);
    expect(delivered.filter((payload) => payload.mediaUrl)).toHaveLength(voices + 1);
  },
);

it.each([true, false])(
  "does not replay all-mode block speech (directive parsing: %s)",
  async (enabled) => {
    vi.spyOn(ttsConfig, "shouldCleanTtsDirectiveText").mockResolvedValue(enabled);
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto: "always", mode: "all", modelOverrides: { enabled } } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        await opts?.onBlockReply?.({ text: "[[tts]]Welcome home.[[/tts]]" });
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(ttsSynthesis.textToSpeechCore).toHaveBeenCalledOnce();
    expect(delivered).toEqual([
      expect.objectContaining({ mediaUrl: audioPath, audioAsVoice: true }),
    ]);
  },
);

const steeredSpeechReplies = async (
  _ctx: unknown,
  opts?: { onBlockReply?: (payload: ReplyPayload) => unknown },
) => {
  await opts?.onBlockReply?.(
    setReplyPayloadMetadata(
      { text: `[[tts:text]]${speech}[[/tts:text]]` },
      { assistantMessageIndex: 0 },
    ),
  );
  return [
    setReplyPayloadMetadata(
      {},
      {
        assistantMessageIndex: 0,
        precedingInputAnswer: true,
        tts: { tagged: true, text: speech },
      },
    ),
    setReplyPayloadMetadata({ text: "See you tomorrow." }, { assistantMessageIndex: 1 }),
  ];
};

const notSent = new PlatformMessageNotDispatchedError("offline", { cause: undefined });
const queueOwned = Object.assign(new OutboundDeliveryError("queued", { cause: notSent }), {
  queueCustody: "held" as const,
});

describe.each([false, true])("earlier answer audio (routed: %s)", (routed) => {
  it.each([
    { name: "never sent", error: notSent, attempts: 2 },
    { name: "possibly sent", error: new Error("send outcome unknown"), attempts: 1 },
    { name: "kept by the delivery queue", error: queueOwned, attempts: 1 },
    { name: "delivered", error: undefined, attempts: 1 },
  ])("is sent $attempts time(s) when it was $name", async ({ error, attempts }) => {
    const sent: ReplyPayload[] = [];
    const send = (payload: ReplyPayload) => {
      sent.push(payload);
      return sent.length === 1 ? error : undefined;
    };
    dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        const failure = send(payload);
        if (failure) {
          throw failure;
        }
      },
    });
    mocks.routeReply.mockImplementation(async ({ payload }) => {
      const cause = send(payload);
      return cause
        ? {
            ok: false,
            delivered: false,
            error: cause.message,
            cause,
            ...(cause === queueOwned ? { queueCustody: "held" as const } : {}),
          }
        : { ok: true, delivered: true, messageId: "mock" };
    });
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({
        Provider: routed ? "slack" : "telegram",
        Surface: routed ? "slack" : "telegram",
        ...(routed ? { OriginatingChannel: "telegram", OriginatingTo: "telegram:999" } : {}),
      }),
      cfg: { tts: { auto: "tagged", provider: "openai" } },
      dispatcher,
      replyResolver: steeredSpeechReplies,
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(ttsSynthesis.textToSpeechCore).toHaveBeenCalledTimes(attempts);
    expect(sent.map(({ mediaUrl, text }) => mediaUrl ?? text)).toEqual([
      audioPath,
      "See you tomorrow.",
      ...Array.from({ length: attempts - 1 }, () => audioPath),
    ]);
  });
});

it("retries an earlier answer's speech while the follow-up is still sending", async () => {
  const followUp = createDeferred();
  dispatcher = createReplyDispatcher({
    deliver: async (payload) => {
      if (payload.text === "See you tomorrow.") {
        await followUp.promise;
      }
      delivered.push(payload);
    },
  });
  const synthesize = vi.mocked(ttsSynthesis.textToSpeechCore);
  synthesize.mockResolvedValueOnce({ success: false, error: "speech service failed" });
  const dispatch = dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
    cfg: { tts: { auto: "tagged", provider: "openai" } },
    dispatcher,
    replyResolver: steeredSpeechReplies,
  });
  try {
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    expect(delivered.map(({ mediaUrl, text }) => mediaUrl ?? text)).toEqual([speech]);
  } finally {
    followUp.resolve();
    await dispatch;
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
  }

  expect(delivered.map(({ mediaUrl, text }) => mediaUrl ?? text)).toEqual([
    speech,
    "See you tomorrow.",
    audioPath,
  ]);
});

it.each([
  { name: "is delivered", failed: [2], speechAvailable: true, arrived: audioPath },
  { name: "is recovered as audio", failed: [1, 2], speechAvailable: true, arrived: audioPath },
  { name: "is recovered as text", failed: [1, 2], speechAvailable: false, arrived: speech },
])(
  "still reports a missing follow-up after an earlier answer $name",
  async ({ failed, speechAvailable, arrived }) => {
    const attempts: Array<string | undefined> = [];
    dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        attempts.push(payload.mediaUrl ?? payload.text);
        if (failed.includes(attempts.length)) {
          throw notSent;
        }
        delivered.push(payload);
      },
    });
    const synthesize = vi.mocked(ttsSynthesis.textToSpeechCore);
    if (!speechAvailable) {
      synthesize.mockResolvedValue({ success: false, error: "speech service failed" });
    }
    const result = await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram", ChatType: "direct" }),
      cfg: { tts: { auto: "tagged", provider: "openai" } },
      dispatcher,
      replyResolver: steeredSpeechReplies,
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    const notice = createMissingReplyNotice().text;
    const original = speechAvailable ? audioPath : speech;
    expect(attempts).toEqual([
      original,
      "See you tomorrow.",
      ...(failed.length > 1 ? [arrived] : []),
      notice,
    ]);
    expect(delivered.map(({ mediaUrl, text }) => mediaUrl ?? text)).toEqual([arrived, notice]);
    expect(result.noVisibleReplyFallbackDelivered).toBe(true);
  },
);

describe.each(["off", "tagged"] as const)("earlier block with parsed speech, tts %s", (auto) => {
  it.each([
    { name: "shown speech", shown: "Report ready.", followUpFails: false },
    { name: "shown speech", shown: "Report ready.", followUpFails: true },
    { name: "speech only", shown: undefined, followUpFails: true },
  ])("delivers $name (follow-up fails: $followUpFails)", async ({ shown, followUpFails }) => {
    dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        if (followUpFails && payload.text === "See you tomorrow.") {
          throw notSent;
        }
        delivered.push(payload);
      },
    });
    const result = await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram", ChatType: "direct" }),
      cfg: { tts: { auto, provider: "openai" } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        const pipeline = createBlockReplyPipeline({
          onBlockReply: (payload) => opts?.onBlockReply?.(payload),
          timeoutMs: 5000,
          coalescing: { minChars: 1, maxChars: 200, idleMs: 0, joiner: "\n" },
        });
        pipeline.enqueue(
          setReplyPayloadMetadata(
            { text: shown },
            {
              assistantMessageIndex: 0,
              precedingInputAnswer: true,
              tts: { tagged: true, text: "Report ready.", visibleText: shown },
            },
          ),
        );
        await pipeline.flush({ force: true });
        await expect(resolveTerminalReplyDelivery({ blockReplyPipeline: pipeline })).resolves.toBe(
          "missing",
        );
        return setReplyPayloadMetadata({ text: "See you tomorrow." }, { assistantMessageIndex: 1 });
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(delivered.map(({ mediaUrl, text }) => mediaUrl ?? text)).toEqual([
      ...(shown ? [shown] : []),
      ...(followUpFails ? [] : ["See you tomorrow."]),
      ...(auto === "tagged" ? [audioPath] : []),
      ...(followUpFails ? [createMissingReplyNotice().text] : []),
    ]);
    expect(result.noVisibleReplyFallbackDelivered === true).toBe(followUpFails);
  });
});

describe.each(["all", "final"] as const)("earlier block with parsed speech, mode %s", (mode) => {
  const long = "Close it with `[[/tts:text]]`, then read the full report.";
  it.each([
    { auto: "always", shown: "Done." },
    { auto: "always", shown: "The report is done." },
    { auto: "always", shown: undefined },
    { auto: "tagged", shown: "Done." },
    { auto: "tagged", shown: undefined },
    { auto: "inbound", shown: "Done." },
  ] as const)("speaks it once with auto $auto and caption $shown", async ({ auto, shown }) => {
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto, mode, provider: "openai" } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        await opts?.onBlockReply?.(
          setReplyPayloadMetadata(
            { text: shown },
            {
              assistantMessageIndex: 0,
              precedingInputAnswer: true,
              tts: { tagged: true, text: long, visibleText: shown },
            },
          ),
        );
        return setReplyPayloadMetadata({ text: "Bye." }, { assistantMessageIndex: 1 });
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    const spoken = auto === "inbound" ? [] : [long];
    expect(
      vi.mocked(ttsSynthesis.textToSpeechCore).mock.calls.map(([request]) => request.text),
    ).toEqual(spoken);
    expect(delivered.filter((payload) => payload.mediaUrl)).toHaveLength(spoken.length);
    expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([
      ...(shown ? [shown] : []),
      "Bye.",
    ]);
  });
});

describe.each(["all", "first"] as const)("recovered speech reply target (mode: %s)", (mode) => {
  const target = { replyToId: "42", replyToCurrent: true };
  const metadata = {
    assistantMessageIndex: 0,
    precedingInputAnswer: true,
    replyToIdExplicit: true,
    replyDelivery: { replyToMode: mode },
  } as const;
  it.each([
    { name: "a failed audio send", shown: undefined, final: true, quoted: true },
    { name: "an earlier shown block", shown: "Done.", final: false, quoted: mode === "all" },
    { name: "an earlier hidden block", shown: undefined, final: false, quoted: true },
  ])("is kept after $name", async ({ shown, final, quoted }) => {
    const attempts: ReplyPayload[] = [];
    dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        attempts.push(payload);
        if (final && attempts.length === 1) {
          throw notSent;
        }
      },
    });
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto: "tagged", provider: "openai" } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        const tts = { tagged: true as const, text: speech, visibleText: shown };
        await opts?.onBlockReply?.(
          final
            ? setReplyPayloadMetadata(
                { text: `[[tts:text]]${speech}[[/tts:text]]` },
                { assistantMessageIndex: 0 },
              )
            : setReplyPayloadMetadata({ text: shown, ...target }, { ...metadata, tts }),
        );
        return [
          ...(final ? [setReplyPayloadMetadata({ ...target }, { ...metadata, tts })] : []),
          setReplyPayloadMetadata({ text: "Bye." }, { assistantMessageIndex: 1 }),
        ];
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    const recovered = attempts.at(-1);
    expect(recovered?.mediaUrl).toBe(audioPath);
    expect(recovered?.replyToId).toBe(quoted ? "42" : undefined);
    expect(getReplyPayloadMetadata(recovered ?? {})?.replyTargetSuppressed === true).toBe(!quoted);
  });
});

describe("earlier block with parsed speech when voice and text share one message", () => {
  it.each([
    { shown: undefined, followUp: true, speechAvailable: true },
    { shown: undefined, followUp: false, speechAvailable: true },
    { shown: undefined, followUp: true, speechAvailable: false },
    { shown: "Done.", followUp: true, speechAvailable: true },
    { shown: "Done.", followUp: true, speechAvailable: false },
  ])(
    "arrives once before the follow-up (caption: $shown, follow-up: $followUp, speech: $speechAvailable)",
    async ({ shown, followUp, speechAvailable }) => {
      installCaptionedVoiceTestPlugin("telegram");
      const synthesize = vi.mocked(ttsSynthesis.textToSpeechCore);
      if (!speechAvailable) {
        synthesize.mockResolvedValue({ success: false, error: "speech service failed" });
      }
      await dispatchReplyFromConfig({
        ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram", ChatType: "direct" }),
        cfg: { tts: { auto: "always", mode: "final", provider: "openai" } },
        dispatcher,
        replyResolver: async (_ctx, opts) => {
          await opts?.onBlockReply?.(
            setReplyPayloadMetadata(
              { text: shown, replyToId: "42", replyToCurrent: true },
              {
                assistantMessageIndex: 0,
                precedingInputAnswer: true,
                replyToIdExplicit: true,
                replyDelivery: { replyToMode: "first" },
                tts: { tagged: true, text: speech, visibleText: shown },
              },
            ),
          );
          return followUp
            ? setReplyPayloadMetadata({ text: "See you tomorrow." }, { assistantMessageIndex: 1 })
            : undefined;
        },
      });
      dispatcher.markComplete();
      await dispatcher.waitForIdle();

      expect(synthesize.mock.calls.map(([request]) => request.text)).toEqual([
        speech,
        ...(followUp ? ["See you tomorrow."] : []),
      ]);
      const mediaUrl = speechAvailable ? audioPath : undefined;
      expect(
        delivered.slice(0, followUp ? 2 : 1).map((payload) => [payload.text, payload.mediaUrl]),
      ).toEqual([
        [shown ?? (speechAvailable ? undefined : speech), mediaUrl],
        ...(followUp ? [["See you tomorrow.", mediaUrl]] : []),
      ]);
      expect(delivered[0]?.replyToId).toBe("42");
      expect(getReplyPayloadMetadata(delivered[0] ?? {})?.replyTargetSuppressed).not.toBe(true);
    },
  );
});

it.each([undefined, "Done."])(
  "keeps each answer's own caption when voice and text share one message (caption: %s)",
  async (shown) => {
    installCaptionedVoiceTestPlugin("telegram");
    const tts = { tagged: true as const, text: speech, visibleText: shown };
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto: "always", mode: "final", provider: "openai" } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        const answers = () => [
          setReplyPayloadMetadata(
            { text: shown },
            { assistantMessageIndex: 0, precedingInputAnswer: true, tts },
          ),
          setReplyPayloadMetadata({ text: "See you tomorrow." }, { assistantMessageIndex: 1 }),
        ];
        for (const block of answers()) {
          await opts?.onBlockReply?.(block);
        }
        return answers();
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(
      vi.mocked(ttsSynthesis.textToSpeechCore).mock.calls.map(([request]) => request.text),
    ).toEqual([speech, "See you tomorrow."]);
    expect(delivered.map((payload) => [payload.text, payload.mediaUrl])).toEqual([
      [shown, audioPath],
      ["See you tomorrow.", audioPath],
    ]);
  },
);

describe.each([false, true])("earlier block send outcome (routed: %s)", (routed) => {
  it.each([
    { name: "never sent", mode: "all", error: notSent, recovered: true },
    { name: "never sent", mode: "final", error: notSent, recovered: true },
    { name: "never sent", mode: "final", error: notSent, recovered: true, speechFails: true },
    { name: "possibly sent", mode: "all", error: new Error("?"), recovered: false },
    { name: "kept by the queue", mode: "all", error: queueOwned, recovered: false },
    { name: "delivered", mode: "all", error: undefined, recovered: false },
  ] satisfies Array<{
    name: string;
    mode: "all" | "final";
    error: Error | undefined;
    recovered: boolean;
    speechFails?: boolean;
  }>)(
    "recovers a $mode mode block that was $name: $recovered (speech fails: $speechFails)",
    async ({ mode, error, recovered, speechFails }) => {
      const shown = "Done.";
      if (speechFails) {
        vi.mocked(ttsSynthesis.textToSpeechCore).mockResolvedValue({
          success: false,
          error: "speech service failed",
        });
      }
      const sent: ReplyPayload[] = [];
      const send = (payload: ReplyPayload) => {
        sent.push(payload);
        return sent.length === 1 ? error : undefined;
      };
      dispatcher = createReplyDispatcher({
        deliver: async (payload) => {
          const failure = send(payload);
          if (failure) {
            throw failure;
          }
        },
      });
      mocks.routeReply.mockImplementation(async ({ payload }) => {
        const cause = send(payload);
        return cause
          ? {
              ok: false,
              delivered: false,
              error: cause.message,
              cause,
              ...(cause === queueOwned ? { queueCustody: "held" as const } : {}),
            }
          : { ok: true, delivered: true, messageId: "mock" };
      });
      await dispatchReplyFromConfig({
        ctx: buildTestCtx({
          Provider: routed ? "slack" : "telegram",
          Surface: routed ? "slack" : "telegram",
          ...(routed ? { OriginatingChannel: "telegram", OriginatingTo: "telegram:999" } : {}),
        }),
        cfg: { tts: { auto: "tagged", mode, provider: "openai" } },
        dispatcher,
        replyResolver: async (_ctx, opts) => {
          await opts?.onBlockReply?.(
            setReplyPayloadMetadata(
              { text: shown, replyToId: "42", replyToCurrent: true },
              {
                assistantMessageIndex: 0,
                precedingInputAnswer: true,
                replyToIdExplicit: true,
                replyDelivery: { replyToMode: "first" },
                tts: { tagged: true, text: speech, visibleText: shown },
              },
            ),
          );
          return setReplyPayloadMetadata(
            { text: "See you tomorrow." },
            { assistantMessageIndex: 1 },
          );
        },
      });
      dispatcher.markComplete();
      await dispatcher.waitForIdle();

      const first = [shown, mode === "all" ? audioPath : undefined];
      expect(sent.map((payload) => [payload.text, payload.mediaUrl])).toEqual([
        first,
        ["See you tomorrow.", undefined],
        ...(recovered ? [[shown, speechFails ? undefined : audioPath]] : []),
      ]);
      if (recovered) {
        expect(sent.at(-1)?.replyToId).toBe("42");
        expect(sent.at(-1)?.ttsSupplement).toBeUndefined();
        expect(getReplyPayloadMetadata(sent.at(-1) ?? {})?.replyTargetSuppressed).not.toBe(true);
      }
    },
  );
});

describe.each([false, true])("voice and text in one message (routed: %s)", (routed) => {
  const file = "https://example.com/report.pdf";
  const tts: { tagged: true; text: string; visibleText?: string } = { tagged: true, text: speech };
  const answer = (index: number, text: string | undefined, facts?: typeof tts) =>
    setReplyPayloadMetadata(
      { text, replyToId: String(40 + index), replyToCurrent: true },
      {
        assistantMessageIndex: index,
        ...(index < 2 ? { precedingInputAnswer: true } : {}),
        replyToIdExplicit: true,
        replyDelivery: { replyToMode: "first" },
        ...(facts ? { tts: facts } : {}),
      },
    );
  const run = async (
    failure: (payload: ReplyPayload) => Error | undefined,
    replyResolver: (
      ctx: unknown,
      opts?: { onBlockReply?: (payload: ReplyPayload) => unknown },
    ) => Promise<ReplyPayload[]>,
  ) => {
    installCaptionedVoiceTestPlugin("telegram");
    const sent: ReplyPayload[] = [];
    const send = (payload: ReplyPayload) => {
      sent.push(payload);
      return failure(payload);
    };
    dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        const cause = send(payload);
        if (cause) {
          throw cause;
        }
      },
    });
    mocks.routeReply.mockImplementation(async ({ payload }) => {
      const cause = send(payload);
      return cause
        ? { ok: false, delivered: false, error: cause.message, cause }
        : { ok: true, delivered: true, messageId: "mock" };
    });
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({
        Provider: routed ? "slack" : "telegram",
        Surface: routed ? "slack" : "telegram",
        ...(routed ? { OriginatingChannel: "telegram", OriginatingTo: "telegram:999" } : {}),
      }),
      cfg: { tts: { auto: "always", mode: "final", provider: "openai" } },
      dispatcher,
      replyResolver,
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
    return sent;
  };

  it.each([0, 1])("keeps input order when only answer %s is deferred speech", async (deferred) => {
    const sent = await run(
      () => undefined,
      async (_ctx, opts) => {
        await opts?.onBlockReply?.(answer(deferred, undefined, tts));
        return [answer(1 - deferred, "The first report."), answer(2, "See you tomorrow.")];
      },
    );
    const spoken: [string | undefined, string | undefined] = [undefined, audioPath];
    const shown: [string | undefined, string | undefined] = ["The first report.", audioPath];
    expect(sent.map((payload) => [payload.text, payload.mediaUrl])).toEqual([
      ...(deferred === 0 ? [spoken, shown] : [shown, spoken]),
      ["See you tomorrow.", audioPath],
    ]);
  });

  it.each([
    { name: "a text answer", earlier: { text: "Done." }, notes: [], captions: ["Done."] },
    { name: "a file", earlier: { mediaUrl: file }, notes: [0], captions: [undefined] },
    {
      name: "a file with streamed text",
      earlier: { mediaUrl: file },
      notes: [],
      captions: ["Checking. Done."],
    },
    { name: "nothing", earlier: undefined, notes: [0], captions: [] },
  ])("keeps old notes out of the captions after $name", async ({ earlier, notes, captions }) => {
    const sent = await run(
      () => undefined,
      async (_ctx, opts) => {
        for (const [index, text] of [
          [0, "Checking. Done."],
          [2, "See you tomorrow."],
        ] as const) {
          await opts?.onBlockReply?.(
            setReplyPayloadMetadata({ text }, { assistantMessageIndex: index }),
          );
        }
        return [
          ...(earlier ? [Object.assign(answer(0, undefined), earlier)] : []),
          answer(2, "See you tomorrow."),
        ].map((reply) => setReplyPayloadMetadata(reply, { precedingInputNoteIndexes: notes }));
      },
    );
    expect(sent.map((payload) => payload.text)).toEqual([...captions, "See you tomorrow."]);
    expect(
      vi
        .mocked(ttsSynthesis.textToSpeechCore)
        .mock.calls.map(([request]) => request.text)
        .at(-1),
    ).toBe("See you tomorrow.");
  });

  it.each([
    { name: "never sent", block: true, error: notSent, retried: true },
    { name: "never sent without a block", block: false, error: notSent, retried: true },
    { name: "never sent with its caption", block: true, error: notSent, all: true, retried: true },
    { name: "possibly sent", block: true, error: new Error("?"), retried: false },
  ])("retries only the audio that was $name", async ({ block, error, all, retried }) => {
    let failures = all ? 2 : 1;
    const sent = await run(
      () => (failures-- > 0 ? error : undefined),
      async (_ctx, opts) => {
        const shown = { ...tts, visibleText: "Done." };
        if (block) {
          await opts?.onBlockReply?.(answer(0, "Done.", shown));
        }
        return [answer(0, "Done.", shown), answer(2, "See you tomorrow.")];
      },
    );
    expect(sent.map((payload) => [payload.text, payload.mediaUrl])).toEqual([
      ["Done.", audioPath],
      ...(retried ? [["Done.", undefined]] : []),
      ...(all ? [["Done.", audioPath]] : []),
      ["See you tomorrow.", audioPath],
      ...(retried && !all ? [[undefined, audioPath]] : []),
    ]);
    if (retried) {
      const recovered = sent.at(all ? 2 : -1);
      expect(recovered?.replyToId).toBe(all ? "40" : undefined);
      expect(recovered?.ttsSupplement?.visibleTextAlreadyDelivered === true).toBe(!all);
    }
  });
});
