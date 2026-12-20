import { REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ as PCM } from "openclaw/plugin-sdk/realtime-voice";
import { isLiveTestEnabled } from "openclaw/plugin-sdk/test-live";
import { expect, it, vi } from "vitest";
import { GOOGLE_LIVE_DUPLEX_MODEL } from "./realtime-voice-metadata.js";
import { buildGoogleRealtimeVoiceProvider } from "./realtime-voice-provider.js";

const apiKey =
  process.env.GEMINI_API_KEY?.trim() ||
  process.env.GOOGLE_API_KEY?.trim() ||
  process.env.GEMINI_PROVIDER_API_KEY?.trim();

it.runIf(isLiveTestEnabled() && Boolean(apiKey))(
  "streams PCM and completes Gemini Live Duplex 1 with a server acknowledgement",
  async () => {
    let audioBytes = 0;
    let audible = false;
    let transcript = false;
    const events = new Set<string>();
    const errors: Error[] = [];
    const closed = vi.fn();
    const bridge = buildGoogleRealtimeVoiceProvider().createBridge({
      providerConfig: { model: GOOGLE_LIVE_DUPLEX_MODEL, apiKey, thinkingLevel: "low" },
      audioFormat: PCM,
      instructions: "Greet the caller immediately with one short spoken sentence in English.",
      language: "en-US",
      onClearAudio: () => {},
      onAudio: (chunk) => {
        audioBytes += chunk.length;
        audible ||= chunk.some((value) => value !== 0);
      },
      onTranscript: (role, text, final) => {
        if (role === "assistant" && final && text.trim()) {
          transcript = true;
        }
      },
      onEvent: (event) => events.add(event.type),
      onError: (err) => errors.push(err),
      onClose: closed,
    });
    try {
      await bridge.connect();
      expect(events.has("interaction.connected")).toBe(true);
      bridge.sendAudio(Buffer.alloc(4800));
      await vi.waitFor(
        () => {
          if (errors.length) {
            throw errors[0];
          }
          expect(audible && transcript).toBe(true);
        },
        { timeout: 20_000, interval: 100 },
      );
    } finally {
      await bridge.close();
    }
    expect(errors).toEqual([]);
    expect(audioBytes).toBeGreaterThan(4800);
    expect(events.has("interaction.completed")).toBe(true);
    expect(closed).toHaveBeenCalledExactlyOnceWith("completed");
  },
  60_000,
);
