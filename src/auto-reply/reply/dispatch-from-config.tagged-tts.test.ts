// oxfmt-ignore
import { sessionStoreMocks, ttsMocks } from "./dispatch-from-config.shared.test-harness.js";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { SPEECH_OFF_ONLY_FALLBACK_TEXT } from "../../tts/payload-directives.js";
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
  "does not replay all-mode block speech (modelOverrides: %s)",
  async (enabled) => {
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
  expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([
    SPEECH_OFF_ONLY_FALLBACK_TEXT,
  ]);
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
  expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([
    SPEECH_OFF_ONLY_FALLBACK_TEXT,
  ]);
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
  expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([
    SPEECH_OFF_ONLY_FALLBACK_TEXT,
  ]);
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
  expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([
    SPEECH_OFF_ONLY_FALLBACK_TEXT,
  ]);
});

it.each([
  { label: "final reply", streamed: false },
  { label: "streamed block reply", streamed: true },
])(
  "ignores configured responsePrefix when checking speech-only content ($label)",
  async ({ streamed }) => {
    await useRealTtsConfigGates();
    sessionStoreMocks.currentEntry = { ttsAuto: "off" };
    const prefixedDelivered: ReplyPayload[] = [];
    const prefixedDispatcher = createReplyDispatcher({
      responsePrefix: "[Bot]",
      deliver: async (payload) => {
        prefixedDelivered.push(payload);
      },
    });

    await dispatchReplyFromConfig({
      ctx: buildTestCtx({
        Provider: "telegram",
        Surface: "telegram",
        SessionKey: "agent:main:telegram:direct:123",
      }),
      cfg: {
        messages: { responsePrefix: "[Bot]" },
        tts: { auto: "tagged", mode: "all", provider: "openai" },
      },
      dispatcher: prefixedDispatcher,
      replyResolver: async (_ctx, opts) => {
        if (streamed) {
          await opts?.onBlockReply?.({
            text: "[[tts:text]]Three orders are due today.[[/tts:text]]",
          });
          return undefined;
        }
        return { text: "[[tts:text]]Three orders are due today.[[/tts:text]]" };
      },
    });
    prefixedDispatcher.markComplete();
    await prefixedDispatcher.waitForIdle();

    expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
    expect(prefixedDelivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([
      `[Bot] ${SPEECH_OFF_ONLY_FALLBACK_TEXT}`,
    ]);
  },
);

it("preserves responsePrefix cleanly on mixed replies when speech is off", async () => {
  await useRealTtsConfigGates();
  sessionStoreMocks.currentEntry = { ttsAuto: "off" };
  const prefixedDelivered: ReplyPayload[] = [];
  const prefixedDispatcher = createReplyDispatcher({
    responsePrefix: "[Bot]",
    deliver: async (payload) => {
      prefixedDelivered.push(payload);
    },
  });

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: {
      messages: { responsePrefix: "[Bot]" },
      tts: { auto: "tagged", provider: "openai" },
    },
    dispatcher: prefixedDispatcher,
    replyResolver: async () => ({
      text: "[[tts:text]]Three orders are due today.[[/tts:text]]\nDone.",
    }),
  });
  prefixedDispatcher.markComplete();
  await prefixedDispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  expect(prefixedDelivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([
    "[Bot] Done.",
  ]);
});

it.each(["always", "off"] as const)(
  "preserves media exclusion during streamed all-mode finalization (auto: %s)",
  async (auto) => {
    await useRealTtsConfigGates();
    const imageUrl = "https://example.com/report.png";

    await dispatchReplyFromConfig({
      ctx: buildTestCtx({
        Provider: "telegram",
        Surface: "telegram",
        SessionKey: "agent:main:telegram:direct:123",
      }),
      cfg: { tts: { auto, mode: "all", provider: "openai" } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        await opts?.onBlockReply?.({
          text: "[[tts:text]]Three orders are due today.[[/tts:text]]",
          mediaUrl: imageUrl,
        });
        return undefined;
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
    expect(delivered).toEqual([
      expect.objectContaining({
        mediaUrl: imageUrl,
      }),
    ]);
    expect(delivered[0]?.text).toBeUndefined();
  },
);

it.each([
  { label: "speech off", cfg: { tts: { auto: "off" as const } } },
  {
    label: "modelOverrides disabled",
    cfg: {
      tts: {
        auto: "always" as const,
        mode: "all" as const,
        provider: "openai",
        modelOverrides: { enabled: false },
      },
    },
  },
])("preserves literal tts tags in visible tool results ($label)", async ({ cfg }) => {
  await useRealTtsConfigGates();
  const mixedTool = "Example [[tts:text]]sample[[/tts:text]]";
  const speechOnlyTool = "[[tts:text]]sample[[/tts:text]]";

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: {
      ...cfg,
      agents: { defaults: { verboseDefault: "full" } },
    },
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      await opts?.onToolResult?.({ text: mixedTool });
      await opts?.onToolResult?.({ text: speechOnlyTool });
      return { text: "Done." };
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(delivered.map((payload) => payload.text)).toEqual([mixedTool, speechOnlyTool, "Done."]);
});

it.each([
  { label: "auto off", cfg: { tts: { auto: "off" as const, mode: "final" as const } } },
  {
    label: "auto always with modelOverrides disabled",
    cfg: {
      tts: {
        auto: "always" as const,
        mode: "final" as const,
        provider: "openai",
        modelOverrides: { enabled: false },
      },
    },
  },
])(
  "does not emit a speech-off notice in final mode after streaming a separate image block ($label)",
  async ({ cfg }) => {
    await useRealTtsConfigGates();
    const imageUrl = "https://example.com/report.png";

    await dispatchReplyFromConfig({
      ctx: buildTestCtx({
        Provider: "telegram",
        Surface: "telegram",
        SessionKey: "agent:main:telegram:direct:123",
      }),
      cfg,
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        await opts?.onBlockReply?.({
          text: "[[tts:text]]Three orders are due today.[[/tts:text]]",
        });
        await opts?.onBlockReply?.({
          mediaUrl: imageUrl,
        });
        return undefined;
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
    expect(delivered).toEqual([
      expect.objectContaining({
        mediaUrl: imageUrl,
      }),
    ]);
    expect(delivered[0]?.text).toBeUndefined();
  },
);

it("deduplicates a repeated final attachment when its streamed caption was speech-only and speech is off", async () => {
  await useRealTtsConfigGates();
  const imageUrl = "https://example.com/report.png";
  const payload = {
    text: "[[tts:text]]Three orders are due today.[[/tts:text]]",
    mediaUrl: imageUrl,
  };

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: { tts: { auto: "off", mode: "final" } },
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      await opts?.onBlockReply?.(payload);
      return payload;
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatchObject({ mediaUrl: imageUrl });
  expect(delivered[0]?.text).toBeUndefined();
});

it("preserves the neutral notice on a captioned Telegram final when auto is always and modelOverrides are disabled", async () => {
  await useRealTtsConfigGates();
  installCaptionedVoiceTestPlugin("telegram");

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: {
      tts: {
        auto: "always",
        mode: "final",
        provider: "openai",
        modelOverrides: { enabled: false },
      },
    },
    dispatcher,
    replyResolver: async () => ({
      text: "[[tts:text]]Three orders are due today.[[/tts:text]]",
    }),
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([
    SPEECH_OFF_ONLY_FALLBACK_TEXT,
  ]);
});

it("strips hidden speech-only passages from live preview updates when speech is off", async () => {
  await useRealTtsConfigGates();
  const previews: Array<string | undefined> = [];

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: { tts: { auto: "off" } },
    dispatcher,
    replyOptions: {
      onPartialReply: (payload) => {
        previews.push(payload.text);
      },
    },
    replyResolver: async (_ctx, opts) => {
      await opts?.onPartialReply?.({
        text: "[[tts:text]]Three orders are due",
      });
      await opts?.onPartialReply?.({
        text: "[[tts:text]]Three orders are due today.[[/tts:text]]\nDone.",
      });
      await opts?.onPartialReply?.({
        text: "Use `[[tts:text]]sample[[/tts:text]]` in replies.",
      });
      return {
        text: "[[tts:text]]Three orders are due today.[[/tts:text]]\nDone.",
      };
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(previews).toEqual(["Done.", "Use `[[tts:text]]sample[[/tts:text]]` in replies."]);
  expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual(["Done."]);
});

it("suppresses the speech-off notice on a final speech-only payload after a streamed image block", async () => {
  await useRealTtsConfigGates();
  const imageUrl = "https://example.com/report.png";

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: { tts: { auto: "off", mode: "final" } },
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      await opts?.onBlockReply?.({ mediaUrl: imageUrl });
      return setReplyPayloadMetadata(
        { text: "" },
        { tts: { tagged: true, text: "Three orders are due today." } },
      );
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  expect(delivered).toEqual([expect.objectContaining({ mediaUrl: imageUrl })]);
  expect(delivered[0]?.text).toBeUndefined();
});

it("preserves automatic speech for visible text tool replies in all mode", async () => {
  await useRealTtsConfigGates();

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: {
      tts: { auto: "always", mode: "all", provider: "openai" },
      agents: { defaults: { verboseDefault: "full" } },
    },
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      await opts?.onToolResult?.({ text: "The report is ready." });
      return { text: "Done." };
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).toHaveBeenCalledWith(
    expect.objectContaining({ text: "The report is ready." }),
    expect.any(Function),
  );
  expect(delivered[0]).toMatchObject({
    text: "The report is ready.",
    mediaUrl: audioPath,
    audioAsVoice: true,
  });
});

it("merges deferred captioned final text without repeating a configured response prefix", async () => {
  await useRealTtsConfigGates();
  installCaptionedVoiceTestPlugin("telegram");

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: {
      tts: { auto: "always", mode: "final", provider: "openai" },
    },
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      const reply = setReplyPayloadMetadata(
        { text: "[Bot] The report is ready." },
        { responsePrefix: "[Bot] " },
      );
      await opts?.onBlockReply?.(reply);
      return reply;
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).toHaveBeenCalledWith(
    expect.objectContaining({ text: "The report is ready." }),
    expect.any(Function),
  );
  expect(delivered).toEqual([
    expect.objectContaining({
      text: "[Bot] The report is ready.",
      mediaUrl: audioPath,
      audioAsVoice: true,
    }),
  ]);
});

it("keeps bracket-prefixed and unclosed speech blocks consistent between previews and speech-off finals", async () => {
  await useRealTtsConfigGates();
  const previews: Array<string | undefined> = [];

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: { tts: { auto: "off" } },
    dispatcher,
    replyOptions: {
      onPartialReply: (payload) => {
        previews.push(payload.text);
      },
    },
    replyResolver: async (_ctx, opts) => {
      await opts?.onPartialReply?.({
        text: "[[[tts:text]]spoken words[[/tts:text]]",
      });
      await opts?.onPartialReply?.({
        text: "Done. [[tts:text]]spoken words",
      });
      return {
        text: "Done. [[tts:text]]spoken words",
      };
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(previews).toEqual(["[", "Done. "]);
  expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual(["Done."]);
});

it("emits the speech-off notice when a streamed image fails before dispatch", async () => {
  await useRealTtsConfigGates();
  const imageUrl = "https://example.com/report.png";
  const failedImageDispatcher = createReplyDispatcher({
    deliver: async (payload, info) => {
      if (info.kind === "block" && payload.mediaUrl === imageUrl) {
        throw new PlatformMessageNotDispatchedError("offline", { cause: undefined });
      }
      delivered.push(payload);
    },
  });

  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      SessionKey: "agent:main:telegram:direct:123",
    }),
    cfg: { tts: { auto: "off", mode: "final" } },
    dispatcher: failedImageDispatcher,
    replyResolver: async (_ctx, opts) => {
      await opts?.onBlockReply?.({ mediaUrl: imageUrl });
      return {
        text: "[[tts:text]]Three orders are due today.[[/tts:text]]",
      };
    },
  });
  failedImageDispatcher.markComplete();
  await failedImageDispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([
    SPEECH_OFF_ONLY_FALLBACK_TEXT,
  ]);
});
