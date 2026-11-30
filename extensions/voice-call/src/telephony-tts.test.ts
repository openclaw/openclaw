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

  it("forwards the caller abort signal to telephony synthesis", async () => {
    const controller = new AbortController();
    const textToSpeechTelephony = vi.fn(async () => audioResult);
    const provider = await createProvider(textToSpeechTelephony);

    await provider.synthesizeForTelephony("hello", controller.signal);

    expect(textToSpeechTelephony).toHaveBeenCalledWith(
      expect.objectContaining({ signal: controller.signal }),
    );
  });

  it("keeps the request shape unchanged when the caller supplies no signal", async () => {
    const textToSpeechTelephony = vi.fn<TelephonyTtsRuntime["textToSpeechTelephony"]>(
      async () => audioResult,
    );
    const provider = await createProvider(textToSpeechTelephony);

    await provider.synthesizeForTelephony("hello");

    expect(textToSpeechTelephony.mock.calls[0]?.[0]).not.toHaveProperty("signal");
  });

  it("does not start synthesis when the caller signal is already aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("barge-in");
    controller.abort(reason);
    const textToSpeechTelephony = vi.fn(async () => audioResult);
    const provider = await createProvider(textToSpeechTelephony);

    await expect(provider.synthesizeForTelephony("hello", controller.signal)).rejects.toBe(reason);
    expect(textToSpeechTelephony).not.toHaveBeenCalled();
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
