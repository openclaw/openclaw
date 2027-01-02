// oxfmt-ignore
import { sessionStoreMocks, ttsMocks } from "./dispatch-from-config.shared.test-harness.js";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import * as ttsConfig from "../../tts/tts-config.js";
import { maybeApplyTtsToPayloadCore } from "../../tts/tts-payload.js";
import * as ttsProviderResolution from "../../tts/tts-provider-resolution.js";
import * as ttsSynthesis from "../../tts/tts-synthesis.js";
import { setReplyPayloadMetadata, type ReplyPayload } from "../reply-payload.js";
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

it.each([true, false])(
  "does not replay all-mode block speech (directive parsing: %s)",
  async (enabled) => {
    vi.spyOn(ttsConfig, "shouldCleanTtsDirectiveText").mockResolvedValue(enabled);
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({
        Provider: "telegram",
        Surface: "telegram",
        SessionKey: "agent:main:telegram:direct:123",
      }),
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

async function useRealTtsConfigGates() {
  const actualTtsConfig =
    await vi.importActual<typeof import("../../tts/tts-config.js")>("../../tts/tts-config.js");
  ttsMocks.normalizeTtsAutoMode.mockImplementation(actualTtsConfig.normalizeTtsAutoMode);
  vi.spyOn(ttsConfig, "shouldAttemptTtsPayload").mockImplementation(
    actualTtsConfig.shouldAttemptTtsPayload,
  );
  vi.spyOn(ttsConfig, "shouldCleanTtsDirectiveText").mockImplementation(
    actualTtsConfig.shouldCleanTtsDirectiveText,
  );
}

it.each([
  { label: "global auto off", cfg: { tts: { auto: "off" as const } }, sessionAuto: undefined },
  {
    label: "session /tts chat off override",
    cfg: { tts: { auto: "tagged" as const, provider: "openai" } },
    sessionAuto: "off" as const,
  },
  {
    label: "modelOverrides disabled",
    cfg: {
      tts: { auto: "tagged" as const, provider: "openai", modelOverrides: { enabled: false } },
    },
    sessionAuto: undefined,
  },
])("strips speech-only tags without synthesizing when $label", async ({ cfg, sessionAuto }) => {
  await useRealTtsConfigGates();
  if (sessionAuto) {
    sessionStoreMocks.currentEntry = { ttsAuto: sessionAuto };
  }
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg,
    dispatcher,
    replyResolver: async () => ({
      text: "[[tts:text]]Three orders are due today.[[/tts:text]]\nDone.",
    }),
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual(["Done."]);
});

it("uses a neutral visible fallback when a final reply is speech-only and speech is off", async () => {
  await useRealTtsConfigGates();
  sessionStoreMocks.currentEntry = { ttsAuto: "off" };

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: { tts: { auto: "tagged", provider: "openai" } },
    dispatcher,
    replyResolver: async () => ({
      text: "[[tts:text]]Three orders are due today.[[/tts:text]]",
    }),
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  const texts = delivered.flatMap((payload) => (payload.text ? [payload.text] : []));
  expect(texts).toHaveLength(1);
  expect(texts[0]).not.toContain("[[tts:text]]");
  expect(texts[0]).not.toContain("Three orders are due today.");
});

it("keeps code-quoted tts tags intact when speech is off", async () => {
  await useRealTtsConfigGates();
  const literal = "Use `[[tts:text]]Three orders are due today.[[/tts:text]]` in replies.";

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: { tts: { auto: "off" } },
    dispatcher,
    replyResolver: async () => ({ text: literal }),
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([literal]);
});

it("strips speech-only blocks during streaming when /tts chat off is active", async () => {
  await useRealTtsConfigGates();
  sessionStoreMocks.currentEntry = { ttsAuto: "off" };

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: { tts: { auto: "tagged", provider: "openai" } },
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      await opts?.onBlockReply?.({
        text: "[[tts:text]]Three orders are due today.[[/tts:text]]\nDone.",
      });
      return undefined;
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual(["Done."]);
});

it("delivers a neutral fallback when streamed blocks are speech-only and speech is off", async () => {
  await useRealTtsConfigGates();
  sessionStoreMocks.currentEntry = { ttsAuto: "off" };

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: { tts: { auto: "tagged", provider: "openai" } },
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      await opts?.onBlockReply?.({
        text: "[[tts:text]]Three orders are due today.[[/tts:text]]",
      });
      return undefined;
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  const texts = delivered.flatMap((payload) => (payload.text ? [payload.text] : []));
  expect(texts).toHaveLength(1);
  expect(texts[0]).not.toContain("[[tts:text]]");
  expect(texts[0]).not.toContain("Three orders are due today.");
});

it("delivers a neutral fallback for streamed speech-only blocks when speech is off in all mode", async () => {
  await useRealTtsConfigGates();
  sessionStoreMocks.currentEntry = { ttsAuto: "off" };

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: { tts: { auto: "tagged", mode: "all", provider: "openai" } },
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      await opts?.onBlockReply?.({
        text: "[[tts:text]]Three orders are due today.[[/tts:text]]",
      });
      return undefined;
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  const texts = delivered.flatMap((payload) => (payload.text ? [payload.text] : []));
  expect(texts).toHaveLength(1);
  expect(texts[0]).not.toContain("[[tts:text]]");
  expect(texts[0]).not.toContain("Three orders are due today.");
});

it("delivers a neutral fallback when auto is always with modelOverrides disabled on a speech-only reply", async () => {
  await useRealTtsConfigGates();

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: { tts: { auto: "always", provider: "openai", modelOverrides: { enabled: false } } },
    dispatcher,
    replyResolver: async () => ({
      text: "[[tts:text]]Three orders are due today.[[/tts:text]]",
    }),
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  const texts = delivered.flatMap((payload) => (payload.text ? [payload.text] : []));
  expect(texts).toHaveLength(1);
  expect(texts[0]).not.toContain("[[tts:text]]");
  expect(texts[0]).not.toContain("Three orders are due today.");
});
