// oxfmt-ignore
import { mocks, ttsMocks } from "./dispatch-from-config.shared.test-harness.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { applyAssistantDeliveryDirectives } from "../../config/sessions/transcript-assistant-delivery.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import * as ttsProviderRegistry from "../../tts/provider-registry.js";
import { setSpeechRuntimeAvailabilityGuard } from "../../tts/runtime-availability.js";
import * as ttsConfig from "../../tts/tts-config.js";
import * as ttsCore from "../../tts/tts-core.js";
import { maybeApplyTtsToPayloadCore } from "../../tts/tts-payload.js";
import * as ttsProviderResolution from "../../tts/tts-provider-resolution.js";
import * as ttsSynthesis from "../../tts/tts-synthesis.js";
import {
  buildSavedAssistantReply,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import { createBlockReplyPipeline } from "./block-reply-pipeline.js";
import {
  describe0BeforeEach0,
  dispatchReplyFromConfig,
  globalBeforeAll0,
  installCaptionedVoiceTestPlugin,
  requireBlockReplyHandler,
  setNoAbort,
} from "./dispatch-from-config.test-support.js";
import { createBlockReplyDeliveryHandler } from "./reply-delivery.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { createReplyToModeFilterForChannel } from "./reply-threading.js";
import { createQuietTypingSignaler } from "./reply.test-helpers.js";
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

const spokenOnlyCases: {
  name: string;
  tts?: Record<string, unknown>;
  text?: string;
  payload?: ReplyPayload;
  metadata?: Parameters<typeof setReplyPayloadMetadata>[1];
  directives?: NonNullable<Parameters<typeof setReplyPayloadMetadata>[1]["tts"]>["directives"];
  inboundAudio?: boolean;
  prefs?: { maxLength: number; summarize: boolean };
  spoken: boolean;
}[] = [
  { name: "tagged", spoken: true },
  { name: "always", tts: { auto: "always" }, spoken: true },
  { name: "inbound after audio", tts: { auto: "inbound" }, inboundAudio: true, spoken: true },
  { name: "short text", text: "Hi.", spoken: true },
  { name: "long text", text: "Sleep well. ".repeat(200).trim(), spoken: true },
  { name: "voice directive", directives: [{ values: { voice: "nova" } }], spoken: true },
  { name: "auto off", tts: { auto: "off" }, spoken: false },
  { name: "inbound after text", tts: { auto: "inbound" }, spoken: false },
  { name: "final mode", tts: { mode: "final" }, spoken: false },
  { name: "overrides off", tts: { modelOverrides: { enabled: false } }, spoken: false },
  { name: "text override off", tts: { modelOverrides: { allowText: false } }, spoken: false },
  { name: "command reply", metadata: { commandReply: true }, spoken: false },
  { name: "compaction notice", payload: { isCompactionNotice: true }, spoken: false },
  { name: "media", payload: { mediaUrl: audioPath }, spoken: false },
  { name: "punctuation", text: "…", spoken: false },
  { name: "blank", text: " ", spoken: false },
  {
    name: "words within the limit",
    text: "Sleep well. ".repeat(20).trim(),
    prefs: { maxLength: 100, summarize: false },
    spoken: true,
  },
  {
    name: "words only past the limit",
    text: `${"…".repeat(100)}\n${speech}`,
    prefs: { maxLength: 100, summarize: false },
    spoken: false,
  },
];

it.each(spokenOnlyCases)(
  "uses one speech decision with and without a speech runtime ($name)",
  async ({ tts, text = speech, payload, metadata, directives, inboundAudio, prefs, spoken }) => {
    if (prefs) {
      fs.writeFileSync(process.env.OPENCLAW_TTS_PREFS!, JSON.stringify({ tts: prefs }));
    }
    const apply = (cfg: Record<string, unknown>, kind: "block" | "final" = "block") =>
      maybeApplyTtsToPayloadCore(
        {
          payload: setReplyPayloadMetadata(
            { ...payload },
            { ...metadata, tts: { tagged: true, text, ...(directives ? { directives } : {}) } },
          ),
          cfg: {
            tts: { auto: "tagged", mode: "all", provider: "openai", ...cfg, ...tts },
          } as Parameters<typeof maybeApplyTtsToPayloadCore>[0]["cfg"],
          channel: "telegram",
          kind,
          inboundAudio,
        },
        async () => audioPath,
      );
    vi.spyOn(ttsCore, "summarizeText").mockRejectedValue(new Error("no summary model"));
    await apply({});
    expect(ttsSynthesis.textToSpeechCore).toHaveBeenCalledTimes(spoken ? 1 : 0);

    vi.mocked(ttsSynthesis.textToSpeechCore).mockClear();
    vi.mocked(ttsCore.summarizeText).mockClear();
    vi.mocked(ttsProviderResolution.resolveTtsProviderAsync).mockClear();
    const listProviders = vi.spyOn(ttsProviderRegistry, "listSpeechProviders");
    setSpeechRuntimeAvailabilityGuard(() => {
      throw new Error("tts capability unavailable");
    });
    try {
      const apiKey = { source: "env", provider: "default", id: "UNRESOLVED_TTS_KEY" };
      const unresolved = { providers: { openai: { apiKey } } };
      expect((await apply(unresolved)).text).toBe(spoken ? text : undefined);
      expect((await apply(unresolved, "final")).text).toBe(
        payload?.mediaUrl || !text.trim() ? undefined : text,
      );
      expect(ttsProviderResolution.resolveTtsProviderAsync).not.toHaveBeenCalled();
      expect(listProviders).not.toHaveBeenCalled();
      expect(ttsCore.summarizeText).not.toHaveBeenCalled();
      expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
    } finally {
      setSpeechRuntimeAvailabilityGuard(undefined);
    }
  },
);

type QuotedSend = (payload: ReplyPayload, deliveryIntentId?: string) => Promise<void>;

async function runQuotedUpdates(params: {
  mode: "first" | "batched" | "all" | "off";
  tts?: Record<string, unknown>;
  run: (send: QuotedSend) => Promise<void>;
}) {
  installCaptionedVoiceTestPlugin("telegram");
  const sent: { text?: string; voice: boolean; quote?: string }[] = [];
  const record = (payload: ReplyPayload) =>
    sent.push({
      text: payload.text || undefined,
      voice: Boolean(payload.mediaUrl),
      quote: payload.replyToId,
    });
  mocks.routeReply.mockReset().mockImplementation(async ({ payload }) => {
    record(payload);
    return { ok: true, delivered: true, messageId: "sent" };
  });
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      OriginatingTo: "telegram:999",
    }),
    cfg: {
      messages: { visibleReplies: "automatic" },
      tts: { auto: "tagged", mode: "all", provider: "openai", ...params.tts },
    } as Parameters<typeof dispatchReplyFromConfig>[0]["cfg"],
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      const handler = createBlockReplyDeliveryHandler({
        onBlockReply: requireBlockReplyHandler(opts?.onBlockReply),
        currentMessageId: "current",
        normalizeStreamingText: ({ text }) => ({ text, skip: !text?.trim() }),
        applyReplyToMode: createReplyToModeFilterForChannel(params.mode, "telegram"),
        typingSignals: createQuietTypingSignaler(),
        blockStreamingEnabled: true,
        blockReplyPipeline: null,
        directBlockDeliveries: [],
      });
      await params.run((payload, deliveryIntentId) =>
        handler(payload, deliveryIntentId ? { deliveryIntentId } : undefined),
      );
      return undefined;
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();
  for (const payload of delivered.filter((reply) => !reply.isStatusNotice)) {
    record(payload);
  }
  return sent;
}

const spokenUpdate = (delivery: { replyToId?: string; replyToCurrent?: true }) =>
  buildSavedAssistantReply("", { ...delivery, tts: { tagged: true, text: speech } });

it.each(
  (["first", "batched", "all", "off"] as const).flatMap((mode) =>
    (["explicit", "implicit"] as const).flatMap((target) =>
      (["update", "block"] as const).map((next) => ({ mode, target, next })),
    ),
  ),
)(
  "leaves the quote for the next visible $next after a silent spoken update ($mode, $target)",
  async ({ mode, target, next }) => {
    const sent = await runQuotedUpdates({
      mode,
      tts: { auto: "off" },
      run: async (send) => {
        const delivery = target === "explicit" ? { replyToId: "message-7" } : {};
        await send(spokenUpdate(delivery), "silent");
        await send(
          buildSavedAssistantReply(
            "Visible.",
            target === "explicit" ? { replyToId: "message-8" } : {},
          ),
          next === "update" ? "visible" : undefined,
        );
        await send(buildSavedAssistantReply("Later.", { replyToId: "message-9" }), "later");
      },
    });
    const visible = target === "explicit" ? "message-8" : mode === "off" ? undefined : "current";
    const later = mode === "first" || mode === "batched" ? undefined : "message-9";
    expect(new Map(sent.map(({ text, quote }) => [text, quote]))).toEqual(
      new Map([
        ["Visible.", visible],
        ["Later.", later],
      ]),
    );
  },
);

it.each([
  { name: "empty text", payload: () => buildSavedAssistantReply("", { replyToId: "message-7" }) },
  {
    name: "whitespace",
    payload: () => buildSavedAssistantReply(" \n", { replyToId: "message-7" }),
  },
  {
    name: "NO_REPLY",
    payload: () =>
      setReplyPayloadMetadata(buildSavedAssistantReply("NO_REPLY", { replyToId: "message-7" }), {
        silentReply: true,
      }),
  },
  {
    name: "punctuation-only speech",
    payload: () =>
      buildSavedAssistantReply("", { replyToId: "message-7", tts: { tagged: true, text: "…" } }),
  },
])("leaves the first quote after an update with nothing to send ($name)", async ({ payload }) => {
  const sent = await runQuotedUpdates({
    mode: "first",
    run: async (send) => {
      await send(payload(), "nothing");
      await send(buildSavedAssistantReply("Visible.", { replyToId: "message-8" }), "visible");
    },
  });
  expect(sent).toEqual([{ text: "Visible.", voice: false, quote: "message-8" }]);
});

it.each([
  { name: "voice", synthesized: true, first: { text: undefined, voice: true } },
  { name: "text fallback", synthesized: false, first: { text: speech, voice: false } },
])(
  "uses the first quote once for a spoken update sent as $name",
  async ({ synthesized, first }) => {
    if (!synthesized) {
      vi.mocked(ttsSynthesis.textToSpeechCore).mockResolvedValue({ success: false, error: "down" });
    }
    const sent = await runQuotedUpdates({
      mode: "first",
      run: async (send) => {
        await send(spokenUpdate({ replyToId: "message-7" }), "spoken");
        await send(buildSavedAssistantReply("Visible.", { replyToId: "message-8" }), "visible");
      },
    });
    expect(sent).toEqual([
      { ...first, quote: "message-7" },
      { text: "Visible.", voice: false, quote: undefined },
    ]);
  },
);

it("does not quote twice when text arrives while speech is still being made", async () => {
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.mocked(ttsSynthesis.textToSpeechCore).mockImplementation(async () => {
    await ready;
    return { success: true, audioPath, audioAsVoice: true, provider: "openai" };
  });
  const sent = await runQuotedUpdates({
    mode: "first",
    run: async (send) => {
      const spoken = send(spokenUpdate({ replyToId: "message-7" }), "spoken");
      await send(buildSavedAssistantReply("Visible.", { replyToId: "message-8" }), "visible");
      finish();
      await spoken;
    },
  });
  expect(sent).toEqual([
    { text: "Visible.", voice: false, quote: undefined },
    { text: undefined, voice: true, quote: "message-7" },
  ]);
});

it.each([
  { name: "a failed send", result: { ok: false, delivered: false, error: "channel unavailable" } },
  { name: "a hook cancellation", result: { ok: true, delivered: false, suppressed: true } },
])("keeps the claimed quote for the retry after $name", async ({ result }) => {
  const sent = await runQuotedUpdates({
    mode: "first",
    run: async (send) => {
      mocks.routeReply.mockResolvedValueOnce(result);
      await expect(send(spokenUpdate({ replyToId: "message-7" }), "spoken")).rejects.toThrow();
      await send(buildSavedAssistantReply("Visible.", { replyToId: "message-8" }), "visible");
      await send(spokenUpdate({ replyToId: "message-7" }), "spoken");
    },
  });
  expect(sent).toEqual([
    { text: "Visible.", voice: false, quote: undefined },
    { text: undefined, voice: true, quote: "message-7" },
  ]);
});

function savedUpdate(text: string) {
  const message: {
    role: string;
    content: { type: string; text: string }[];
    openclawDelivery?: Parameters<typeof buildSavedAssistantReply>[1];
  } = { role: "assistant", content: [{ type: "text", text }] };
  applyAssistantDeliveryDirectives(message);
  return buildSavedAssistantReply(message.content[0]?.text ?? "", message.openclawDelivery);
}

it.each(
  (["first", "batched"] as const).flatMap((mode) =>
    [
      "[[reply_to:message-7]]",
      "[[reply_to:message-7]][[audio_as_voice]]",
      "[[audio_as_voice]]",
      "[[reply_to:message-7]][[tts:text]][[/tts:text]]",
      "[[reply_to:message-7]][[tts:text]]  [[/tts:text]]",
      "[[reply_to:message-7]][[audio_as_voice]][[tts:text]] [[/tts:text]]",
      "[[reply_to:message-7]][[tts:voice=nova]]",
      "[[reply_to:message-7]][[audio_as_voice]][[tts:voice=nova]]",
    ].map((text) => ({ mode, text })),
  ),
)(
  "settles an update of directives alone without using the quote ($mode, $text)",
  async (scenario) => {
    const sent = await runQuotedUpdates({
      mode: scenario.mode,
      run: async (send) => {
        await send(savedUpdate(scenario.text), "directives");
        await send(savedUpdate("[[reply_to:message-8]]Visible."), "visible");
      },
    });
    expect(sent).toEqual([{ text: "Visible.", voice: false, quote: "message-8" }]);
  },
);

it.each([
  { name: "channel data", content: { channelData: { telegram: { effect: "confetti" } } } },
  { name: "media", content: { mediaUrl: audioPath } },
  { name: "text", content: { text: "Words." } },
])("sends a voice-flagged update that has $name", async ({ content }) => {
  const sent = await runQuotedUpdates({
    mode: "first",
    run: async (send) => {
      const reply = { audioAsVoice: true, replyToId: "message-7", replyToTag: true, ...content };
      await send(reply, "content");
      await send(savedUpdate("[[reply_to:message-8]]Visible."), "visible");
    },
  });
  expect(sent.map(({ quote }) => quote)).toEqual(["message-7", undefined]);
});
