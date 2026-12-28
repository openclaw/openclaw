// oxfmt-ignore
import { ttsMocks } from "./dispatch-from-config.shared.test-harness.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import * as ttsProviderRegistry from "../../tts/provider-registry.js";
import { setSpeechRuntimeAvailabilityGuard } from "../../tts/runtime-availability.js";
import * as ttsConfig from "../../tts/tts-config.js";
import * as ttsCore from "../../tts/tts-core.js";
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
