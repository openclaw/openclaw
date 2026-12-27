import { describe, expect, it, vi } from "vitest";
import { createTelephonyTtsProvider, type TelephonyTtsRuntime } from "./telephony-tts.js";

const passthroughPreparation: TelephonyTtsRuntime["prepareTtsRequest"] = async ({ cfg, text }) => ({
  cfg,
  directives: { cleanedText: text, hasDirective: false, overrides: {}, warnings: [] },
});

function createProvider(
  textToSpeechTelephony: TelephonyTtsRuntime["textToSpeechTelephony"],
  prepareTtsRequest: TelephonyTtsRuntime["prepareTtsRequest"] = passthroughPreparation,
  logger?: Parameters<typeof createTelephonyTtsProvider>[0]["logger"],
) {
  return createTelephonyTtsProvider({
    coreConfig: {},
    runtime: { prepareTtsRequest, textToSpeechTelephony },
    logger,
  });
}

const audioResult = { success: true, audioBuffer: Buffer.alloc(2), sampleRate: 8000 };

describe("createTelephonyTtsProvider", () => {
  it("passes through Gradium 8 kHz mu-law output", async () => {
    const audioBuffer = Buffer.from([0x00, 0x7f, 0xff]);
    const provider = await createProvider(async () => ({
      ...audioResult,
      audioBuffer,
      outputFormat: "ulaw_8000",
      provider: "gradium",
    }));
    await expect(provider.synthesizeForTelephony("hello")).resolves.toBe(audioBuffer);
  });

  it.each([
    [850, undefined, 850],
    [60_000, undefined, 60_000],
    [60_000, 2_000, 2_000],
  ] as const)(
    "uses the telephony budget %s below a specific TTS timeout %s",
    async (budget, specific, expected) => {
      const synthesize = vi.fn<TelephonyTtsRuntime["textToSpeechTelephony"]>(
        async () => audioResult,
      );
      const provider = await createTelephonyTtsProvider({
        coreConfig: {
          timeouts: { "plugin.voice-call.tts.synthesis": budget },
          ...(specific === undefined ? {} : { tts: { timeoutMs: specific } }),
        },
        runtime: { prepareTtsRequest: passthroughPreparation, textToSpeechTelephony: synthesize },
      });
      expect(provider.synthesisTimeoutMs).toBe(expected);
      await provider.synthesizeForTelephony("hello");
      expect(synthesize.mock.lastCall?.[0].cfg.tts?.timeoutMs).toBe(expected);
    },
  );

  it("rejects container output with provider context", async () => {
    const outputFormat = "riff-8khz-8bit-mono-mulaw";
    const provider = await createProvider(async () => ({
      ...audioResult,
      audioBuffer: Buffer.from("container"),
      outputFormat,
      provider: "example-provider",
    }));

    const synthesis = provider.synthesizeForTelephony("hello");
    await expect(synthesis).rejects.toMatchObject({
      name: "UnsupportedTelephonyTtsOutputFormatError",
      message: `Unsupported telephony TTS output format "${outputFormat}" from provider "example-provider"`,
    });
  });

  it("logs fallback metadata when telephony TTS uses a fallback provider", async () => {
    const warn = vi.fn();
    const provider = await createProvider(
      async () => ({
        ...audioResult,
        provider: "microsoft",
        fallbackFrom: "elevenlabs",
        attemptedProviders: ["elevenlabs", "microsoft"],
      }),
      passthroughPreparation,
      { warn },
    );

    await provider.synthesizeForTelephony("hello");
    expect(warn).toHaveBeenCalledWith(
      "[voice-call] Telephony TTS fallback used from=elevenlabs to=microsoft attempts=elevenlabs -> microsoft",
    );
  });

  it.each([
    ["[[tts]]Hello caller[[/tts]]", "Hello caller", undefined, { text: "Hello caller" }],
    [
      "Visible text [[tts:text]]Speak this instead[[/tts:text]]",
      "Visible text ",
      "Speak this instead",
      { text: "Speak this instead", overrides: { ttsText: "Speak this instead" } },
    ],
  ] as const)("uses prepared text for %s", async (input, cleanedText, ttsText, expected) => {
    const textToSpeechTelephony = vi.fn(async () => audioResult);
    const provider = await createProvider(textToSpeechTelephony, async ({ cfg, text }) => ({
      cfg,
      directives: {
        cleanedText: text ? cleanedText : "",
        ttsText: text ? ttsText : undefined,
        hasDirective: text.length > 0,
        overrides: text && ttsText ? { ttsText } : {},
        warnings: [],
      },
    }));

    await provider.synthesizeForTelephony(input);
    expect(textToSpeechTelephony).toHaveBeenCalledWith(expect.objectContaining(expected));
  });
});
